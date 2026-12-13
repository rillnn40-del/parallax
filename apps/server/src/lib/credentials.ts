export function maskApiKey(rawKey: string): string {
  const trimmed = rawKey.trim();
  if (trimmed.length === 0) {
    return "";
  }
  if (trimmed.length <= 6) {
    return "******";
  }
  return `****${trimmed.slice(-4)}`;
}
