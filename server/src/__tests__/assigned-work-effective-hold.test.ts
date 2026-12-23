import { describe, expect, it } from "vitest";
import { evaluateAssignedWork, type AssignedWorkFacts } from "../services/recovery/assigned-work-invariant.js";

const now = new Date("2026-12-23T08:00:00Z");
function facts(status: string, hold: AssignedWorkFacts["effectiveExecutionHold"]): AssignedWorkFacts {
  const old = new Date(now.getTime() - 3 * 3_600_000);
  return {
    issue: { status, assigneeAgentId: "a", assigneeUserId: null, hidden: false, blockedTransitionAt: old, updatedAt: old,
      createdAt: old, unblockOwner: null, monitorNextCheckAt: null, isConversation: false, awaitingFirstMessage: false },
    activeRuns: [], latestRun: null, pendingWakes: 0, nativeRecoveryPending: false, pendingHandoff: false, sessionGoal: null,
    interruption: null, pendingInteractions: 0, pendingApprovals: 0, openBlockers: 0, openChildren: 0, reviewPending: false,
    activeRecoveryAction: null, effectiveExecutionHold: hold, agent: { status: "idle", invokable: true },
    companyPaused: false, pauseHold: false, budgetStop: false, blockedBy: null,
  } as AssignedWorkFacts;
}

describe("assigned-work invariant: effective no-replay hold (PHI-4907)", () => {
  const hold = { cause: "legacy_execution_requires_reconciliation", ownerType: "board" };
  it("resolved action with replay=blocked waits for a person, no unknown_block", () => {
    expect(evaluateAssignedWork(facts("blocked", hold), now)).toEqual({ kind: "ok", clause: "waiting", reason: "board_confirmation" });
  });
  it("without the hold the same blocked task is still an unknown_block (control)", () => {
    expect(evaluateAssignedWork(facts("blocked", null), now)).toMatchObject({ kind: "violation", reason: "unknown_block" });
  });
  it("cancelled task is out of scope even with a hold", () => {
    expect(evaluateAssignedWork(facts("cancelled", hold), now)).toEqual({ kind: "not_applicable" });
  });
});
