import type { ToolResultSummary } from "@parallax/shared";
import { Braces, Dices, FileCode2, FileDiff, FileText, FileWarning, Terminal } from "lucide-react";

export interface ResultKindIconProps {
  readonly kind?: ToolResultSummary["kind"];
  readonly className?: string;
}

export function ResultKindIcon({
  kind = "text",
  className = "size-3.5 shrink-0",
}: ResultKindIconProps) {
  switch (kind) {
    case "dice":
      return <Dices className={className} aria-hidden="true" />;
    case "json":
      return <Braces className={className} aria-hidden="true" />;
    case "workspace_file":
      return <FileCode2 className={className} aria-hidden="true" />;
    case "workspace_diff":
      return <FileDiff className={className} aria-hidden="true" />;
    case "program_run":
      return <Terminal className={className} aria-hidden="true" />;
    case "document_excerpt":
      return <FileText className={className} aria-hidden="true" />;
    case "unavailable":
      return <FileWarning className={className} aria-hidden="true" />;
    default:
      return <FileText className={className} aria-hidden="true" />;
  }
}
