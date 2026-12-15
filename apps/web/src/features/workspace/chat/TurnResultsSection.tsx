import type { ReactNode } from "react";
import { ReplyFooter, type ReplySources } from "./ReplyReferences.tsx";

export interface TurnResultsSectionProps {
  readonly isDiagnosticEmpty: boolean;
  readonly isEditing: boolean;
  readonly sources?: ReplySources;
  readonly approvalsSlot?: ReactNode;
  readonly executionsSlot?: ReactNode;
}

export function TurnResultsSection({
  isDiagnosticEmpty,
  isEditing,
  sources,
  approvalsSlot,
  executionsSlot,
}: TurnResultsSectionProps) {
  if (isEditing) {
    return null;
  }
  return (
    <>
      {approvalsSlot}
      {executionsSlot}
      {isDiagnosticEmpty && sources ? <ReplyFooter sources={sources} /> : null}
    </>
  );
}
