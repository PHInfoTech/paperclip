import type { ExecutionBlocker } from "@paperclipai/shared";
import { AlertCircle } from "lucide-react";
import { cn } from "../lib/utils";

/**
 * Names the effective hold (cause + next action) when the server reports an
 * executionBlocker but no active recovery action exists (for example a
 * resolved action whose no-replay hold is still in force). Without this the
 * task shows no reason and no owner for the wait.
 */
export function ExecutionBlockerHold({ blocker, hasActiveRecoveryAction, className }: {
  blocker: ExecutionBlocker | null | undefined;
  hasActiveRecoveryAction: boolean;
  className?: string;
}) {
  if (!blocker || hasActiveRecoveryAction) return null;
  const cause = blocker.cause.replace(/_/g, " ");
  return (
    <div className={cn("pt-4", className)}>
      <div role="status" aria-label="Execution hold" data-testid="execution-blocker-hold"
        className="flex items-start gap-3 rounded-lg bg-destructive/10 p-4 text-sm text-foreground">
        <AlertCircle className="mt-0.5 size-5 shrink-0 text-destructive" aria-hidden="true" />
        <div className="min-w-0 flex-1 space-y-1">
          <p><span className="font-medium">Cause:</span> <span data-testid="execution-blocker-cause">{cause}</span></p>
          <p><span className="font-medium">Next action:</span> <span data-testid="execution-blocker-next-action">{blocker.nextAction}</span></p>
        </div>
      </div>
    </div>
  );
}
