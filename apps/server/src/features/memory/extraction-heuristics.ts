import {
  type MemoryCategory,
  type MessageNodeDto,
} from "@parallax/shared";
import { stripThinkTags } from "../runtime/think-splitter.ts";
import type { StagedMemoryOp } from "./consolidation.ts";
import { clampUnit } from "./vec-store.ts";

interface ExtractedCandidate {
  readonly content: string;
  readonly category: MemoryCategory;
  readonly salience: number;
  readonly fromUser: boolean;
}

export function classifyMemoryCategory(text: string): MemoryCategory {
  if (
    /(信任|好感|约定|承诺|答应|朋友|同伴|恋人|背叛|仇敌|感谢|关系|凭证|trust|promise|ally|bond|friend|betray|love)/i.test(
      text,
    )
  ) {
    return "relationship";
  }
  if (
    /(星门|观测台|地点|进入|来到|解锁|开启|关闭|警报|天气|子夜|夜晚|风暴|舱室|航道|局势|location|entered|opened|gate|storm|station|unlocked)/i.test(
      text,
    )
  ) {
    return "world_state";
  }
  if (
    /(钥匙|胸针|怀表|密码|暗码|秘密|日志|身份|名字|物品|规则|发现|得知|携带|拥有|key|secret|password|name|brooch|artifact|fact)/i.test(
      text,
    )
  ) {
    return "fact";
  }
  return "episodic";
}

const QUOTE_OPEN_TO_CLOSE: Readonly<Record<string, string>> = {
  "“": "”",
  "‘": "’",
  "「": "」",
  "『": "』",
  "《": "》",
  "（": "）",
  "(": ")",
};
const SENTENCE_DELIMITERS = new Set(["。", "！", "？", "!", "?"]);
const DIALOGUE_OPEN_QUOTES = new Set(["“", "「", "『", '"']);

function splitQuoteAwareSentences(raw: string): string[] {
  const results: string[] = [];
  let current = "";
  const quoteStack: string[] = [];

  const flushCurrent = () => {
    const normalized = current.replace(/\s+/g, " ").trim();
    if (normalized.length >= 6) {
      results.push(normalized);
    }
    current = "";
  };

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (ch === "\n" || ch === "\r") {
      quoteStack.length = 0;
      flushCurrent();
      continue;
    }

    const topExpectedClose = quoteStack.at(-1);
    if (ch === '"') {
      current += ch;
      if (topExpectedClose === '"') {
        quoteStack.pop();
        const prevChar = i > 0 ? raw[i - 1]! : "";
        const nextChar = raw.slice(i + 1).trimStart()[0] ?? "";
        if (
          quoteStack.length === 0 &&
          SENTENCE_DELIMITERS.has(prevChar) &&
          (nextChar.length === 0 || DIALOGUE_OPEN_QUOTES.has(nextChar))
        ) {
          flushCurrent();
        }
      } else {
        quoteStack.push('"');
      }
      continue;
    }

    const pairedClose = QUOTE_OPEN_TO_CLOSE[ch];
    if (pairedClose !== undefined) {
      quoteStack.push(pairedClose);
      current += ch;
      continue;
    }

    if (topExpectedClose !== undefined && ch === topExpectedClose) {
      quoteStack.pop();
      current += ch;
      const prevChar = i > 0 ? raw[i - 1]! : "";
      if (quoteStack.length === 0 && SENTENCE_DELIMITERS.has(prevChar)) {
        const nextChar = raw.slice(i + 1).trimStart()[0] ?? "";
        if (nextChar.length === 0 || DIALOGUE_OPEN_QUOTES.has(nextChar)) {
          flushCurrent();
        }
      }
      continue;
    }

    if (quoteStack.length === 0 && SENTENCE_DELIMITERS.has(ch)) {
      current += ch;
      flushCurrent();
      continue;
    }

    current += ch;
  }

  flushCurrent();
  return results;
}

function buildHeuristicCandidate(
  text: string,
  fromUser: boolean,
  starred: boolean,
): ExtractedCandidate {
  const truncated = text.slice(0, 240);
  const category = classifyMemoryCategory(truncated);
  let salience = 0.64;
  if (category === "relationship" || category === "fact") {
    salience += 0.1;
  }
  if (starred) {
    salience += 0.12;
  }
  if (!fromUser) {
    salience += 0.04;
  }
  return {
    content: truncated,
    category,
    salience: clampUnit(salience, 0.7),
    fromUser,
  };
}

function extractHeuristicMemories(
  parentUserNode: MessageNodeDto | null,
  confirmedNode: MessageNodeDto,
): ExtractedCandidate[] {
  const cleanAssistant = stripThinkTags(confirmedNode.content).trim();
  const cleanUser = parentUserNode
    ? stripThinkTags(parentUserNode.content).trim()
    : "";

  const assistantSegments = splitQuoteAwareSentences(cleanAssistant);
  const userSegments = splitQuoteAwareSentences(cleanUser);

  const results: ExtractedCandidate[] = [];
  const seenNormalized = new Set<string>();

  const tryPush = (text: string, fromUser: boolean): boolean => {
    const truncated = text.slice(0, 240);
    const dedupeKey = truncated.normalize("NFKC").toLowerCase();
    if (seenNormalized.has(dedupeKey)) {
      return false;
    }
    seenNormalized.add(dedupeKey);
    results.push(
      buildHeuristicCandidate(truncated, fromUser, confirmedNode.starred),
    );
    return true;
  };

  // Reserve at least 1 of the 3 candidate slots for the user turn when present
  const initialAssistantCap = userSegments.length > 0 ? 2 : 3;
  let assistantAdded = 0;
  for (const seg of assistantSegments) {
    if (assistantAdded >= initialAssistantCap) {
      break;
    }
    if (tryPush(seg, false)) {
      assistantAdded += 1;
    }
  }

  for (const seg of userSegments) {
    if (results.length >= 3) {
      break;
    }
    tryPush(seg, true);
  }

  // Fill any remaining headroom from assistant segments
  for (const seg of assistantSegments) {
    if (results.length >= 3) {
      break;
    }
    tryPush(seg, false);
  }

  if (results.length === 0) {
    const fallback = (cleanAssistant || cleanUser).replace(/\s+/g, " ").trim();
    if (fallback.length >= 2) {
      results.push({
        content: fallback.slice(0, 240),
        category: classifyMemoryCategory(fallback),
        salience: confirmedNode.starred ? 0.8 : 0.6,
        fromUser: cleanAssistant.length === 0 && cleanUser.length > 0,
      });
    }
  }

  return results;
}

export function buildHeuristicOps(
  parentUserNode: MessageNodeDto | null,
  confirmedNode: MessageNodeDto,
): StagedMemoryOp[] {
  return extractHeuristicMemories(parentUserNode, confirmedNode).map(
    (candidate) => ({
      action: "add",
      content: candidate.content,
      category: candidate.category,
      salience: candidate.salience,
      epistemicType: "fact",
      holders: candidate.fromUser ? ["user"] : ["*"],
    }),
  );
}
