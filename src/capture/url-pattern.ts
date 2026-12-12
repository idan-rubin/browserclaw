/** Match in one pass, without backtracking; Browserclaw's single `*` also spans `/` (KD7). */
export function matchUrlPattern(pattern: string, url: string): boolean {
  if (!pattern || !url) return false;
  if (pattern === url) return true;
  if (!pattern.includes('*')) return url.includes(pattern);
  const literals = pattern.split(/\*+/);
  const first = literals[0] ?? '';
  const last = literals.at(-1) ?? '';
  if (url.length < first.length + last.length || !url.startsWith(first) || !url.endsWith(last)) return false;
  const end = url.length - last.length;
  let cursor = first.length;
  for (const literal of literals.slice(1, -1)) {
    const at = url.indexOf(literal, cursor);
    if (at === -1 || at + literal.length > end) return false;
    cursor = at + literal.length;
  }
  return true;
}
