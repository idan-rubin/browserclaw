type GlobToken =
  | { kind: 'literal'; text: string }
  | { kind: 'star' }
  | { kind: 'globstar' }
  | { kind: 'segments' }
  | { kind: 'group'; alternatives: GlobToken[][] };

function pushLiteral(tokens: GlobToken[], text: string): void {
  const last = tokens.at(-1);
  if (last?.kind === 'literal') {
    last.text += text;
  } else {
    tokens.push({ kind: 'literal', text });
  }
}

function tokenizeGlob(glob: string, mode: 'wait' | 'capture' | 'literal-braces'): GlobToken[] | undefined {
  const playwright = mode === 'wait';
  const tokens: GlobToken[] = [];
  let group: GlobToken[][] | undefined;
  let current = tokens;
  for (let i = 0; i < glob.length; i += 1) {
    const char = glob.charAt(i);
    if (playwright && char === '\\' && i + 1 < glob.length) {
      i += 1;
      pushLiteral(current, glob.charAt(i));
      continue;
    }
    if (char === '*') {
      const charBefore = glob[i - 1];
      let stars = 1;
      while (glob[i + 1] === '*') {
        stars += 1;
        i += 1;
      }
      if (stars === 1) {
        current.push({ kind: mode === 'capture' ? 'globstar' : 'star' });
      } else if (glob[i + 1] !== '/') {
        current.push({ kind: 'globstar' });
      } else {
        i += 1;
        if (playwright && charBefore === '/') {
          current.push({ kind: 'segments' });
        } else {
          current.push({ kind: 'globstar' });
          pushLiteral(current, '/');
        }
      }
      continue;
    }
    if (playwright && char === '{') {
      if (group !== undefined) {
        return undefined;
      }
      current = [];
      group = [current];
      continue;
    }
    if (playwright && char === '}') {
      if (group === undefined) {
        return undefined;
      }
      tokens.push({ kind: 'group', alternatives: group });
      group = undefined;
      current = tokens;
      continue;
    }
    if (group !== undefined && char === ',') {
      current = [];
      group.push(current);
      continue;
    }
    pushLiteral(current, char);
  }
  return group !== undefined ? undefined : tokens;
}

function normalizeGlobBase(pattern: string): string {
  if (pattern.startsWith('*')) {
    return pattern;
  }
  const value = pattern.replaceAll(/\\\\\?/g, '?');
  if (/^(?:about|data|chrome|edge|file):/.test(value)) {
    return value;
  }
  const placeholders = new Map<string, string>();
  const placeholder = (original: string, replacement: string) => {
    if (original === '') {
      return '';
    }
    placeholders.set(replacement, original);
    return replacement;
  };
  const relative = value
    .split('/')
    .map((segment, index) => {
      if (segment === '.' || segment === '..' || segment === '') {
        return segment;
      }
      if (index === 0 && segment.endsWith(':')) {
        return /[*{]/.test(segment) ? placeholder(segment, 'http:') : segment;
      }
      if (!/[*?{}\\]/.test(segment)) {
        return segment;
      }
      const query = segment.indexOf('?');
      if (query === -1) {
        return placeholder(segment, `$_${String(index)}_$`);
      }
      return (
        placeholder(segment.slice(0, query), `$_${String(index)}_$`) +
        placeholder(segment.slice(query), `?$_${String(index)}_$`)
      );
    })
    .join('/');
  let parsed: URL;
  try {
    parsed = new URL(relative);
  } catch {
    return value;
  }
  let resolved = parsed.toString();
  for (const [token, original] of placeholders) {
    const replacement = parsed.origin.includes(token) ? original.toLowerCase() : original;
    resolved = resolved.replace(token, () => replacement);
  }
  return resolved;
}

function stepToken(token: GlobToken, url: string, reach: Uint8Array): Uint8Array {
  const next = new Uint8Array(url.length + 1);
  if (token.kind === 'group') {
    for (const alternative of token.alternatives) {
      const reached = stepTokens(alternative, url, reach);
      for (let pos = 0; pos <= url.length; pos += 1) {
        if (reached[pos] === 1) {
          next[pos] = 1;
        }
      }
    }
    return next;
  }
  if (token.kind === 'literal') {
    const width = token.text.length;
    for (let pos = url.indexOf(token.text); pos !== -1; pos = url.indexOf(token.text, pos + 1)) {
      if (reach[pos] === 1) {
        next[pos + width] = 1;
      }
    }
    return next;
  }
  let seen = false;
  for (let pos = 0; pos <= url.length; pos += 1) {
    if (token.kind === 'segments') {
      seen ||= pos >= 2 && reach[pos - 2] === 1;
      next[pos] = reach[pos] === 1 || (seen && url[pos - 1] === '/') ? 1 : 0;
    } else {
      const carried = pos > 0 && next[pos - 1] === 1 && (token.kind === 'globstar' || url[pos - 1] !== '/');
      next[pos] = reach[pos] === 1 || carried ? 1 : 0;
    }
  }
  return next;
}

function stepTokens(tokens: readonly GlobToken[], url: string, reach: Uint8Array): Uint8Array {
  let current = reach;
  for (const token of tokens) {
    current = stepToken(token, url, current);
  }
  return current;
}

function matchesTokens(tokens: GlobToken[], url: string): boolean {
  const start = new Uint8Array(url.length + 1);
  start[0] = 1;
  return stepTokens(tokens, url, start)[url.length] === 1;
}

export function createUrlWaitMatcher(pattern: string): (url: URL) => boolean {
  const glob = normalizeGlobBase(pattern);
  const tokens = tokenizeGlob(glob, 'wait') ?? tokenizeGlob(glob, 'literal-braces') ?? [];
  return (url) => matchesTokens(tokens, url.href);
}

/** Match without backtracking; Browserclaw's single `*` also spans `/` (KD7). */
export function matchUrlPattern(pattern: string, url: string): boolean {
  if (!pattern || !url) return false;
  if (!pattern.includes('*')) return url.includes(pattern);
  return matchesTokens(tokenizeGlob(pattern, 'capture') ?? [], url);
}
