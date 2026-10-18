/** Keeps the end of `text` (where test failures and stack traces usually are). */
export function tail(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `…[${text.length - maxChars} chars truncated]…\n${text.slice(-maxChars)}`;
}

export function normalizeNewlines(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}
