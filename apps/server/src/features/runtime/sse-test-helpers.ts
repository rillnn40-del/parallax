import { type SseFrame, SseFrameSchema } from "@parallax/shared";
import * as v from "valibot";

export function parseSseTranscript(raw: string): {
  readonly frames: SseFrame[];
  readonly pingCount: number;
} {
  const blocks = raw.split(/\r?\n\r?\n/);
  const frames: SseFrame[] = [];
  let pingCount = 0;

  for (const block of blocks) {
    const trimmed = block.trim();
    if (!trimmed) continue;
    if (trimmed === ": ping") {
      pingCount += 1;
      continue;
    }
    const eventNames: string[] = [];
    const dataLines: string[] = [];
    for (const line of trimmed.split(/\r?\n/)) {
      if (line.startsWith("event:")) {
        eventNames.push(line.slice("event:".length).trim());
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice("data:".length).trim());
      }
    }
    if (dataLines.length > 0) {
      const parsedJson: unknown = JSON.parse(dataLines.join("\n"));
      const parsedFrame = v.parse(SseFrameSchema, parsedJson);
      if (eventNames[0] !== parsedFrame.type) {
        throw new Error(`Expected SSE event name ${parsedFrame.type}, received ${eventNames[0]}`);
      }
      frames.push(parsedFrame);
    }
  }

  return { frames, pingCount };
}
