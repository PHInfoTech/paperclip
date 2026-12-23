// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { ExecutionBlockerHold } from "./ExecutionBlockerHold";
import { ExecutionBlockerNotice } from "./ExecutionBlockerNotice";

// Live GET /api/issues/PHI-4552 projection 2026-12-23 (the case PHI-4907 criterion 2 is about).
const interruption = { intentId: null, responsibility: "system", state: "resolved", nextRetryAt: null, canRetry: false,
  userAction: null, sourceRunIds: ["5438e312-17ad-4ccd-8e2b-f1ad171cd035"], observedRunId: "5438e312-17ad-4ccd-8e2b-f1ad171cd035" } as any;
const blocker = { recoveryActionId: "b500b0f8-7d38-4d3f-ba66-2e59e2970c66", runId: null, agentId: null,
  cause: "legacy_execution_requires_reconciliation", canRetry: false, canContinue: false,
  nextAction: "Automatic recovery stopped. Recorded work is preserved; actions with unverified outcomes will not be repeated. Inspect the run before sending a new message to request continuation." };

// Mirrors IssueDetail.tsx chat surface at PR #5 head 3b36f667a1 (after F1 fix).
function surface(issue: { interruption: any; executionBlocker: any; activeRecoveryAction: any }) {
  return renderToStaticMarkup(<>
    {(!issue.interruption || issue.interruption.state === "resolved") && <ExecutionBlockerHold blocker={issue.executionBlocker} hasActiveRecoveryAction={Boolean(issue.activeRecoveryAction)} />}
    <ExecutionBlockerNotice presentation={issue.interruption} blockers={[]} canRetry={false} onRetry={() => {}} />
  </>);
}

describe("QA PHI-4914: PHI-4552 live shape", () => {
  it("shows cause and next action for resolved + replay=blocked (live data)", () => {
    const html = surface({ interruption, executionBlocker: blocker, activeRecoveryAction: null });
    console.log("RENDERED:", JSON.stringify(html));
    expect(html).toContain("Automatic recovery stopped");
  });
  it("control: same blocker with interruption=null shows it", () => {
    expect(surface({ interruption: null, executionBlocker: blocker, activeRecoveryAction: null })).toContain("Automatic recovery stopped");
  });
});
