// QA PHI-4912 (PHI-4907 criterion 3): the liveness sweep, the status gate and the
// board release agree on a resolved recovery action whose replay is blocked.
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { activityLog, agents, agentWakeupRequests, companies, createDb, heartbeatRuns, issueRecoveryActions, issues } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import { assignedWorkSweep } from "../services/recovery/assigned-work-sweep.js";
import { executionBlockerPredicate } from "../services/execution-blocker.js";

const support = await getEmbeddedPostgresTestSupport();
const HOUR = 3_600_000;

describe.skipIf(!support.supported)("assigned-work sweep honours the effective no-replay hold (Postgres, PHI-4907)", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let logRoot: string;

  beforeAll(async () => {
    logRoot = await fs.mkdtemp(path.join(os.tmpdir(), "phi-4912-oplogs-"));
    process.env.WORKSPACE_OPERATION_LOG_BASE_PATH = logRoot;
    database = await startEmbeddedPostgresTestDatabase("phi-4912-effective-hold-");
    db = createDb(database.connectionString);
  }, 240_000);
  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await database?.cleanup();
    await fs.rm(logRoot, { recursive: true, force: true });
  });

  function app(actor: Record<string, unknown>) {
    const server = express();
    server.use(express.json());
    server.use((req, _res, next) => { (req as any).actor = actor; next(); });
    server.use("/api", issueRoutes(db, {} as any, {}));
    server.use(errorHandler);
    return server;
  }

  async function seed(options: { status?: string; hold?: "resolved_blocked" | "resolved_released" | "none"; cause?: string } = {}) {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID(), failedRunId = randomUUID();
    const prefix = `Q${companyId.replaceAll("-", "").slice(0, 6).toUpperCase()}`;
    await db.insert(companies).values({ id: companyId, name: "QA hold", issuePrefix: prefix, requireBoardApprovalForNewAgents: false });
    await db.insert(agents).values({ id: agentId, companyId, name: "Coder", role: "engineer", status: "idle",
      adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
    const old = new Date(Date.now() - 3 * HOUR);
    await db.insert(issues).values({ id: issueId, companyId, title: "Held task", status: options.status ?? "blocked", priority: "medium",
      assigneeAgentId: agentId, issueNumber: 1, identifier: `${prefix}-1`, createdAt: old, updatedAt: old,
      blockedTransitionAt: (options.status ?? "blocked") === "blocked" ? old : null });
    await db.insert(heartbeatRuns).values({ id: failedRunId, companyId, agentId, invocationSource: "manual", status: "failed",
      startedAt: new Date(old.getTime() - HOUR), finishedAt: new Date(old.getTime() - HOUR / 2), createdAt: new Date(old.getTime() - HOUR),
      contextSnapshot: { issueId } });
    let holdId: string | null = null;
    if ((options.hold ?? "resolved_blocked") !== "none") {
      const blocked = (options.hold ?? "resolved_blocked") === "resolved_blocked";
      const [hold] = await db.insert(issueRecoveryActions).values({ companyId, sourceIssueId: issueId, kind: "active_run_watchdog",
        status: "resolved", outcome: "blocked", ownerType: "board", returnOwnerAgentId: agentId,
        cause: options.cause ?? "uncertain_external_action", fingerprint: failedRunId, nextAction: "Preserve recorded work without replay.",
        evidence: blocked ? { runId: failedRunId, automaticRecovery: { replay: "blocked", actionOutcome: "unknown" } } : { runId: failedRunId },
        resolvedAt: old, createdAt: old, updatedAt: old }).returning();
      holdId = hold!.id;
    }
    const enqueueWakeup = vi.fn(async () => null);
    const sweep = assignedWorkSweep(db, { enqueueWakeup });
    return { companyId, agentId, issueId, failedRunId, holdId, enqueueWakeup, sweep };
  }

  const wakesFor = async (issueId: string) => (await db.select().from(agentWakeupRequests)
    .where(sql`${agentWakeupRequests.payload}->>'issueId' = ${issueId}`)).length;

  it.each(["uncertain_external_action", "legacy_execution_requires_reconciliation", "provider_failure_meaning_unverified"])(
    "resolved + replay=blocked (%s): sweep waits for a person, no wake, no continuation", async cause => {
      const f = await seed({ cause });
      const check = await f.sweep.checkIssue({ companyId: f.companyId, issueId: f.issueId });
      expect(check).toMatchObject({ outcome: "ok", verdict: { kind: "ok", clause: "waiting", reason: "board_confirmation" } });
      expect(f.enqueueWakeup).not.toHaveBeenCalled();
      expect(await wakesFor(f.issueId)).toBe(0);
      const [row] = await db.select().from(issues).where(eq(issues.id, f.issueId));
      expect(row!.status).toBe("blocked");
      const report = await f.sweep.report(f.companyId);
      expect(report).toMatchObject({ checked: 1, violationCount: 0 });
      expect(report.ok).toEqual({ "waiting:board_confirmation": 1 });
    });

  it("control: same blocked task without the hold is a violation (not board_confirmation)", async () => {
    const f = await seed({ hold: "none" });
    const facts = (await f.sweep.loadFacts(f.companyId, [(await db.select().from(issues).where(eq(issues.id, f.issueId)))[0] as never]))
      .get(f.issueId)!;
    expect(facts.effectiveExecutionHold).toBeNull();
    const report = await f.sweep.report(f.companyId);
    expect(report.violationCount).toBe(1);
  });

  it("control: resolved action whose replay is NOT blocked does not hold the task", async () => {
    const f = await seed({ hold: "resolved_released" });
    const report = await f.sweep.report(f.companyId);
    expect(report.ok?.["waiting:board_confirmation"]).toBeUndefined();
    expect(report.violationCount).toBe(1);
  });

  it("cancelled task with a resolved replay=blocked hold stays out of scope", async () => {
    const f = await seed({ status: "cancelled" });
    const check = await f.sweep.checkIssue({ companyId: f.companyId, issueId: f.issueId });
    expect(check === null || check.verdict.kind === "not_applicable").toBe(true);
    expect((await f.sweep.listSuspects({ companyId: f.companyId }, null, 100)).map(s => s.id)).not.toContain(f.issueId);
    const report = await f.sweep.report(f.companyId);
    expect(report.violationCount).toBe(0);
    expect(f.enqueueWakeup).not.toHaveBeenCalled();
    const [row] = await db.select().from(issues).where(eq(issues.id, f.issueId));
    expect(row!.status).toBe("cancelled");
  });

  it("agent PATCH out of blocked is refused (409); board reconciliation releases the hold and the sweep stops holding", async () => {
    const f = await seed();
    const agentRunId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: agentRunId, companyId: f.companyId, agentId: f.agentId, invocationSource: "manual",
      status: "running", startedAt: new Date() });
    const agent = app({ type: "agent", source: "agent_jwt", companyId: f.companyId, agentId: f.agentId, runId: agentRunId });
    for (const status of ["in_progress", "todo"]) {
      const denied = await request(agent).patch(`/api/issues/${f.issueId}`).send({ status });
      expect(denied.status).toBe(409);
      expect(denied.body.details).toMatchObject({ recoveryActionId: f.holdId });
    }
    expect((await db.select().from(issues).where(eq(issues.id, f.issueId)))[0]!.status).toBe("blocked");
    // The agent cannot self-release through the resolve route either.
    const selfRelease = await request(agent).post(`/api/issues/${f.issueId}/recovery-actions/resolve`).send({ actionId: f.holdId,
      outcome: "false_positive", sourceIssueStatus: "todo" });
    expect(selfRelease.status).toBeGreaterThanOrEqual(400);
    expect((await db.select().from(issues).where(eq(issues.id, f.issueId)))[0]!.status).toBe("blocked");

    const board = app({ type: "board", source: "local_implicit" });
    const released = await request(board).post(`/api/issues/${f.issueId}/recovery-actions/resolve`).send({ actionId: f.holdId,
      outcome: "restored", sourceIssueStatus: "todo", executionReconciliation: { runId: f.failedRunId, providerStopped: true,
        actionOutcome: "not_performed", outcomeEvidence: "QA: provider receipts confirm nothing was submitted; process stopped." } });
    expect(released.status).toBe(200);
    expect(released.body.issue.status).toBe("todo");
    const [hold] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, f.holdId!));
    expect(hold!.evidence).not.toHaveProperty("automaticRecovery");
    const [stillHeld] = await db.select({ id: issueRecoveryActions.id }).from(issueRecoveryActions)
      .where(sql`${issueRecoveryActions.sourceIssueId} = ${f.issueId} and ${executionBlockerPredicate()}`);
    expect(stillHeld).toBeUndefined();
    const facts = (await f.sweep.loadFacts(f.companyId, [(await db.select().from(issues).where(eq(issues.id, f.issueId)))[0] as never]))
      .get(f.issueId)!;
    expect(facts.effectiveExecutionHold ?? null).toBeNull();
    const audit = await db.select().from(activityLog).where(eq(activityLog.entityId, f.issueId));
    expect(audit.length).toBeGreaterThan(0);
  });

  it("cost: hold query per sweep batch on 2,000 blocked tasks / 6,000 recovery actions", async () => {
    const companyId = randomUUID(), agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Cost", issuePrefix: `C${companyId.slice(0, 7)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "A", adapterType: "codex_local", status: "idle", adapterConfig: {} });
    const old = new Date(Date.now() - 3 * HOUR);
    const ids: string[] = [];
    const rows = Array.from({ length: 2_000 }, (_, index) => { const id = randomUUID(); ids.push(id);
      return { id, companyId, title: `T${index}`, status: "blocked", assigneeAgentId: agentId, issueNumber: index + 1,
        identifier: `C${companyId.slice(0, 4)}-${index + 1}`, createdAt: old, updatedAt: old, blockedTransitionAt: old }; });
    for (let i = 0; i < rows.length; i += 500) await db.insert(issues).values(rows.slice(i, i + 500));
    const actions = ids.flatMap((issueId, index) => [0, 1, 2].map(n => ({ companyId, sourceIssueId: issueId, kind: "active_run_watchdog",
      status: "resolved", outcome: "blocked", ownerType: "board", cause: n === 0 ? "uncertain_external_action" : "successful_run_missing_issue_disposition",
      fingerprint: `${issueId}:${n}`, nextAction: "x",
      evidence: n === 0 && index % 2 === 0 ? { automaticRecovery: { replay: "blocked" } } : {}, resolvedAt: old, createdAt: old, updatedAt: old })));
    for (let i = 0; i < actions.length; i += 1_000) await db.insert(issueRecoveryActions).values(actions.slice(i, i + 1_000));
    await db.execute(sql`analyze`);
    const indexes = await db.execute(sql`select indexname, indexdef from pg_indexes where tablename = 'issue_recovery_actions' order by 1`);
    const batch = ids.slice(0, 100);
    const query = db.select({ issueId: issueRecoveryActions.sourceIssueId, id: issueRecoveryActions.id }).from(issueRecoveryActions)
      .where(sql`${issueRecoveryActions.companyId} = ${companyId} and ${issueRecoveryActions.sourceIssueId} in (${sql.join(batch.map(id => sql`${id}`), sql`, `)}) and ${executionBlockerPredicate()}`)
      .orderBy(sql`${issueRecoveryActions.updatedAt} desc`);
    const compiled = query.toSQL();
    const plan = await db.$client.unsafe(`explain (analyze, buffers, format text) ${compiled.sql}`, compiled.params as never[]);
    const timings: number[] = [];
    for (let run = 0; run < 20; run += 1) { const t = performance.now(); await query; timings.push(performance.now() - t); }
    timings.sort((a, b) => a - b);
    const sweep = assignedWorkSweep(db, { enqueueWakeup: vi.fn(async () => null) });
    const t0 = performance.now(); const report = await sweep.report(companyId); const reportMs = performance.now() - t0;
    console.info(JSON.stringify({ phi4912Cost: { batchSize: batch.length, holdRows: (await query).length,
      p50ms: +timings[10]!.toFixed(2), p95ms: +timings[19]!.toFixed(2), fullReport2000ms: Math.round(reportMs),
      reportOk: report.ok, indexes: (indexes as unknown as Array<{ indexname: string }>).map(r => r.indexname) } }));
    console.info((plan as unknown as Array<Record<string, string>>).map(r => r["QUERY PLAN"]).join("\n"));
    expect(report.ok?.["waiting:board_confirmation"]).toBe(1_000);
    expect(timings[19]!).toBeLessThan(250);
  }, 300_000);
});
