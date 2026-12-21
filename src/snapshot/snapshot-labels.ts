// Adapted from OpenClaw 2026.12.16: SensitiveSnapshotValues and SnapshotLabelFragments.
import { CONTENT_ROLES, INTERACTIVE_ROLES } from './ref-map.js';

interface Fragment {
  depth: number;
  text: string;
  mask: () => void;
  children?: Fragment[];
  group: number;
  start?: number;
}

interface Scope {
  depth: number;
  role: string;
  fragments: Fragment[];
  children?: Fragment[];
}

function compact(text: string): string {
  return text.replace(/[\s\u200b\u00ad]/g, '');
}

function appendPart(text: string, boundaries: Set<number>, offset: number): string {
  const words = text.replace(/[\u200b\u00ad]/g, '').split(/\s+/);
  for (const word of words) {
    boundaries.add(offset);
    offset += word.length;
  }
  return words.join('');
}

export class SnapshotLabelFragments {
  private readonly values = new Set<string>();
  private readonly scopes: Scope[] = [{ depth: -1, role: '', fragments: [] }];
  private readonly ancestors: Fragment[] = [];
  private remaining = 1_000_000;

  constructor(values: ReadonlySet<string>) {
    for (const value of values) {
      const text = compact(value);
      // Single characters are matched against the field's own labels during collection.
      if (text.length > 1) this.values.add(text);
    }
  }

  enter(depth: number, role: string, named: boolean): void {
    this.flush(depth);
    while ((this.ancestors.at(-1)?.depth ?? -1) >= depth) this.ancestors.pop();
    if (
      (named && this.scopes.length === 1 && role !== 'img' && role !== 'image') ||
      INTERACTIVE_ROLES.has(role) ||
      CONTENT_ROLES.has(role) ||
      role === 'paragraph'
    )
      this.scopes.push({ depth, role, fragments: [] });
  }

  add(depth: number, text: string, mask: () => void): void {
    if (!text || !this.values.size) return;
    const scope = this.scopes[this.scopes.length - 1];
    const parent = this.ancestors.at(-1);
    const owner = parent && scope.fragments[parent.group] === parent ? parent : scope;
    const fragment = { depth, text, mask, group: scope.fragments.length };
    (owner.children ??= []).push(fragment);
    scope.fragments.push(fragment);
    this.ancestors.push(fragment);
  }

  flush(depth = -1): void {
    while (this.scopes.length && this.scopes[this.scopes.length - 1].depth >= depth) {
      const scope = this.scopes.pop();
      if (scope && scope.fragments.length > 0) this.maskScope(scope);
    }
  }

  matches(text: string): boolean {
    if (!text || !this.values.size) return false;
    const boundaries = new Set<number>();
    return this.scan(appendPart(text, boundaries, 0), boundaries, this.values);
  }

  private scan(
    label: string,
    boundaries: Set<number>,
    values: ReadonlySet<string>,
    parts = 1,
    found?: (start: number, end: number) => void,
  ): boolean {
    const cost = Math.max(parts, Math.ceil(label.length / 64));
    for (const value of values) {
      for (let from = 0; from < label.length; ) {
        this.remaining -= cost;
        if (this.remaining < 0) return true;
        const start = label.indexOf(value, from);
        if (start < 0) break;
        from = start + 1;
        const end = start + value.length;
        if (
          /^\d+$/.test(value) &&
          ((!boundaries.has(start) && /\d/.test(label.charAt(start - 1))) ||
            (!boundaries.has(end) && /\d/.test(label.charAt(end))))
        )
          continue;
        if (!found) return true;
        found(start, end);
      }
    }
    return false;
  }

  private match(
    parts: Fragment[],
    values: ReadonlySet<string>,
    onMatch: (part: Fragment, matched: string) => void,
    boundaries = new Set<number>(),
  ): void {
    let length = 0;
    const chunks = parts.map(({ text }) => {
      const chunk = appendPart(text, boundaries, length);
      length += chunk.length;
      return chunk;
    });
    const label = chunks.join('');
    let first = 0;
    let offset = 0;
    const exhausted = this.scan(label, boundaries, values, parts.length, (start, end) => {
      if (start < offset) first = offset = 0;
      while (first < chunks.length && offset + chunks[first].length <= start) offset += chunks[first++].length;
      let at = offset;
      for (let i = first; i < parts.length && at < end; i++) {
        const next = at + chunks[i].length;
        onMatch(parts[i], label.slice(Math.max(start, at), Math.min(end, next)));
        at = next;
      }
    });
    if (exhausted) for (const part of parts) onMatch(part, '');
  }

  private maskScope(scope: Scope): void {
    const { fragments } = scope;
    const roots: Fragment[] = [];
    const boundaries = new Set<number>();
    let length = 0;
    for (const part of fragments) {
      const text = compact(part.text);
      let start = part.start ?? length;
      if (part.start === undefined) {
        roots.push(part);
        length += text.length;
      }
      if (!part.children) continue;
      // Accessibility names often repeat their children's text.
      const nested = compact(part.children.map((child) => child.text).join(''));
      const index = text.indexOf(nested);
      if (!nested || index < 0) continue;
      start += index;
      for (const child of part.children) {
        child.group = part.group;
        child.start = start;
        start += appendPart(child.text, boundaries, start).length;
      }
    }
    const groups = new Set<number>();
    const pieces = new Set<string>();
    const mark = (part: Fragment, piece: string) => {
      groups.add(part.group);
      if (piece) pieces.add(piece);
    };
    this.match(roots, this.values, mark, boundaries);
    const siblings = ({ children }: Scope | Fragment) => {
      if (children && children.length > 1 && children.some((child) => child.children))
        this.match(children, this.values, mark);
    };
    siblings(scope);
    fragments.forEach(siblings);
    const leaves = fragments.filter((part) => !part.children);
    if (leaves.length > 1 && leaves.length !== fragments.length) this.match(leaves, this.values, mark);
    if (!groups.size) return;
    const whole =
      scope.role === 'link' ||
      ((INTERACTIVE_ROLES.has(scope.role) || scope.role === 'heading') &&
        groups.has(0) &&
        fragments[0].depth === scope.depth);
    if (!whole && pieces.size && fragments.length > 1) {
      this.match(leaves, pieces, (part) => groups.add(part.group));
      for (const part of fragments) {
        if (part.children) this.match([part], pieces, () => groups.add(part.group));
      }
    }
    for (const part of fragments) if (whole || groups.has(part.group)) part.mask();
  }
}
