import { SPEECH_LIMITS, type SpeechRange, expandNameMacros } from "@parallax/shared";
import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import { AppError } from "../../lib/errors.ts";
import { stripThinkTags } from "../runtime/think-splitter.ts";

const parser = unified().use(remarkParse).use(remarkGfm);
const unclear = () => new AppError(400, "SPEECH_RANGE_UNCLEAR",
  "没有识别出边界清晰的对白，请改选全文，或用成对引号标出对白。");

function dialogue(text: string) {
  const pairs = new Map([["“", "”"], ["「", "」"], ["『", "』"], ['"', '"']]);
  const lines: string[] = [];
  const stack: string[] = [];
  let line = "";
  for (const char of text) {
    const top = stack.at(-1);
    if (top && char === top) {
      stack.pop();
      if (stack.length > 0) {
        line += char;
      } else {
        if (line.trim()) lines.push(line.trim());
        line = "";
      }
    } else if (pairs.has(char)) {
      const nextClose = pairs.get(char)!;
      if (stack.includes(nextClose)) throw unclear();
      if (stack.length > 0) line += char;
      stack.push(nextClose);
    } else if ("”」』".includes(char)) {
      throw unclear();
    } else if (stack.length > 0) {
      line += char;
    }
  }
  if (stack.length > 0 || !lines.length) throw unclear();
  return lines.join("\n");
}

export function speechText(raw: string, range: SpeechRange, names?: { character: string; user: string }) {
  // Only the message itself is read. Keep visible link/anchor text, never URLs,
  // Markdown definitions, source documents, code blocks or reasoning metadata.
  const cleaned = stripThinkTags(raw)
    .replace(/\[\[ref:[1-9]\d{0,15}(?:\|([^[\]\r\n]+))?\]\]/g, "$1")
    .replace(/\[\[image:[1-9]\d*\]\]/g, "");
  const parts: string[] = [];
  const tree = parser.parse(cleaned);
  function visit(node: typeof tree.children[number]) {
    if (node.type === "text" || node.type === "inlineCode") {
      if ("value" in node) parts.push(node.value);
      return;
    }
    if (["code", "definition", "footnoteDefinition", "html", "image"].includes(node.type)) return;
    if ("children" in node) for (const child of node.children ?? []) visit(child);
    if (["paragraph", "break", "heading", "tableRow"].includes(node.type)) parts.push("\n");
  }
  for (const child of tree.children) visit(child);
  const body = parts.join("").replace(/[ \t]+/g, " ").replace(/ *\n+ */g, "\n").trim();
  const text = names ? expandNameMacros(body, names.character, names.user) : body;
  const selected = range === "dialogue" ? dialogue(text) : text;
  if (!selected) throw new AppError(400, "SPEECH_EMPTY", "这条消息没有可朗读的正文。");
  if (Array.from(selected).length > SPEECH_LIMITS.maxChars) {
    throw new AppError(400, "SPEECH_TOO_LONG", "朗读内容超过 4096 字，请缩短正文或改选仅对白。");
  }
  return selected;
}
