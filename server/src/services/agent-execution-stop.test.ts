import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, heartbeatRunEvents, heartbeatRuns, type Db } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import { agentExecutionStopBlocker } from "./agent-execution-stop.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;

describeEmbeddedPostgres("agent execution stop proof for legacy conversation runs", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("agent-execution-stop-");
    db = createDb(database.connectionString);
  }, 30_000);

  afterAll(async () => {
    await database?.cleanup();
  }, 30_000);

  async function seed(options: {
    adapterType?: string;
    executionStage?: string;
    events?: Array<{ eventType: string; sourceEventId?: string }>;
    acknowledged?: boolean;
  } = {}) {
    const companyId = randomUUID(), agentId = randomUUID(), runId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: `Stop proof ${companyId.slice(0, 8)}`,
      issuePrefix: `S${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Support", role: "engineer", status: "paused",
      adapterType: "pi_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
    const events = options.events ?? [];
    await db.insert(heartbeatRuns).values({
      id: runId, companyId, agentId, invocationSource: "assignment", status: "cancelled",
      runtimeMode: "legacy", executionStage: options.executionStage ?? "settled",
      startedAt: new Date(Date.now() - 60_000), finishedAt: new Date(Date.now() - 30_000),
      errorCode: "cancelled", nextEventSeq: events.length + 1,
      runnerProfileJson: { adapterDispatch: { adapterType: options.adapterType ?? "pi_local" } },
      resultJson: { stopReason: "cancelled", ...(options.acknowledged ? {
        executionCancellation: { state: "acknowledged", proof: "preparation_settled" },
      } : {}) },
    });
    for (const [index, event] of events.entries()) {
      await db.insert(heartbeatRunEvents).values({ companyId, runId, agentId, seq: index + 1,
        eventType: event.eventType, stream: "system", level: "info", message: event.eventType,
        sourceEventId: event.sourceEventId ?? null });
    }
    return { companyId, agentId, runId };
  }

  it("accepts a settled cancelled pi_local run that never recorded a provider execution start", async () => {
    const fixture = await seed();
    expect(await agentExecutionStopBlocker(db, [fixture.agentId])).toBeNull();
  });

  it("accepts an acknowledged cancellation without consulting launch evidence", async () => {
    const fixture = await seed({ acknowledged: true, events: [{ eventType: "adapter.invoke" }] });
    expect(await agentExecutionStopBlocker(db, [fixture.agentId])).toBeNull();
  });

  it("keeps the hold when the run recorded adapter.invoke", async () => {
    const fixture = await seed({ events: [{ eventType: "adapter.invoke" }] });
    expect(await agentExecutionStopBlocker(db, [fixture.agentId])).toBe("legacy_stop_unproven");
  });

  it("keeps the hold when any event carries a source event id", async () => {
    const fixture = await seed({ events: [{ eventType: "lifecycle", sourceEventId: randomUUID() }] });
    expect(await agentExecutionStopBlocker(db, [fixture.agentId])).toBe("legacy_stop_unproven");
  });

  it("keeps the hold when a dispatch-stage run has no launch evidence", async () => {
    const fixture = await seed({ executionStage: "dispatching" });
    expect(await agentExecutionStopBlocker(db, [fixture.agentId])).toBe("legacy_stop_unproven");
  });

  it("still accepts a settled run for a non-conversation adapter", async () => {
    const fixture = await seed({ adapterType: "paperclip_runner", events: [{ eventType: "adapter.invoke" }] });
    expect(await agentExecutionStopBlocker(db, [fixture.agentId])).toBeNull();
  });
});
