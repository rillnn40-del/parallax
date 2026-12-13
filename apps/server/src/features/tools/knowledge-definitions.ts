import { MAX_MUST_INCLUDE_TERMS } from "../lorebooks/bm25f-retriever.ts";

export const MAX_CHAR_OFFSET = 200_000;
export const MAX_SEARCH_LIMIT = 15;
export const MAX_PAST_TURN_RADIUS = 4;

export const ACTOR_READ_DESCRIPTION =
  'Read the full text of a single lorebook entry (kind="lorebook", id using short code such as "L01" or exact title) or surrounding out-of-window dialogue turns (kind="past_turn", id, windowRadius 0..4).';
export const SEARCH_ONLY_DESCRIPTION =
  "Search unshown lorebook entries (hybrid semantic + lexical), actor-visible memories, and out-of-window dialogue turns. Separate multiple keywords (especially Chinese terms) with spaces. Returns compact summaries";
export const SEARCH_DESCRIPTION = `${SEARCH_ONLY_DESCRIPTION} and IDs for read_entry.`;

export const READ_ENTRY_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    kind: {
      type: "string",
      enum: ["lorebook", "past_turn"],
      description: "Target record category to read verbatim.",
    },
    id: {
      type: "string",
      description: "Exact lorebook entry ID or out-of-window message nodeId.",
    },
    windowRadius: {
      type: "integer",
      minimum: 0,
      maximum: MAX_PAST_TURN_RADIUS,
      description:
        "For kind='past_turn', turns before and after the target node (default 2, clamped 0..4).",
    },
    charOffset: {
      type: "integer",
      minimum: 0,
      maximum: MAX_CHAR_OFFSET,
      description:
        "For kind='lorebook', optional 0-based character offset to continue reading a truncated entry.",
    },
  },
  required: ["kind", "id"],
} as const;

export const SEARCH_ARCHIVE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    query: {
      type: "string",
      description: "Focused entity name, alias, or fact phrase to search.",
    },
    scope: {
      type: "string",
      enum: ["all", "lorebook", "memory", "past_turns"],
      description: "Archive source filter (default 'all').",
    },
    limit: {
      type: "integer",
      minimum: 1,
      maximum: MAX_SEARCH_LIMIT,
      description:
        "Maximum lorebook hits (1..15, default 10). Memories and past turns stay capped at 6 when scope='all'.",
    },
    mustInclude: {
      type: "array",
      maxItems: MAX_MUST_INCLUDE_TERMS,
      items: {
        type: "string",
      },
      description:
        "Optional list of up to 4 required keywords for strict multi-condition intersection across lorebook entries (falls back softly if none match all terms).",
    },
  },
  required: ["query"],
} as const;
