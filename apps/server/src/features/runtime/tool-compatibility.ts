const TOOLS_UNSUPPORTED_RE =
  /tool(?:s|\s*calling|\s*use)?\s*(?:is|are)?\s*(?:not\s+supported|unsupported|disabled)|does\s+not\s+support\s+(?:tools|function)|function\s*call(?:ing)?\s*(?:is)?\s*(?:not\s+supported|unsupported)|unknown\s+field.*tools/i;

const STATUS_CODE_IN_ERROR_RE = /\b(400|404|422)\b/;

export function isToolsUnsupportedError(
  httpStatus: number | null,
  message: string | null,
): boolean {
  if (message === null || !TOOLS_UNSUPPORTED_RE.test(message)) {
    return false;
  }
  if (httpStatus === 400 || httpStatus === 422 || httpStatus === 404) {
    return true;
  }
  return httpStatus === null && STATUS_CODE_IN_ERROR_RE.test(message);
}
