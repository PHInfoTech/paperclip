// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { ExecutionBlockerHold } from "./ExecutionBlockerHold";

const blocker = { recoveryActionId: null, runId: null, agentId: null, cause: "no_replay_hold", nextAction: "Board member decides whether to replay" };

describe("ExecutionBlockerHold", () => {
  it("shows cause and next action when no active recovery action exists (resolved + blocked)", () => {
    const html = renderToStaticMarkup(<ExecutionBlockerHold blocker={blocker} hasActiveRecoveryAction={false} />);
    expect(html).toContain("no replay hold");
    expect(html).toContain("Board member decides whether to replay");
    expect(html).toContain('data-testid="execution-blocker-hold"');
  });
  it("renders nothing when an active recovery action owns the surface", () => {
    expect(renderToStaticMarkup(<ExecutionBlockerHold blocker={blocker} hasActiveRecoveryAction />)).toBe("");
  });
  it("renders nothing without a blocker", () => {
    expect(renderToStaticMarkup(<ExecutionBlockerHold blocker={null} hasActiveRecoveryAction={false} />)).toBe("");
  });
});
