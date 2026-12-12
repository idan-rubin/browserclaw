import { matchUrlPattern } from '../capture/url-pattern.js';

interface State {
  literal?: string;
  wildcard?: boolean;
  next: number[];
}

// Keep one state per pattern position, even for many overlapping brace alternatives.
function compileAlternatives(pattern: string): State[] {
  const states: State[] = [{ next: [] }];
  let open: State | undefined;
  let branches: State[] = [];
  let tail = states[0];
  const append = (state: State) => {
    tail.next.push(states.length);
    states.push(state);
    tail = state;
  };
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i];
    if (char === '{') {
      if (open) throw new Error('Invalid glob pattern: nested brace');
      open = tail;
      append({ next: [] });
    } else if (open && char === ',') {
      branches.push(tail);
      tail = open;
      append({ next: [] });
    } else if (char === '}') {
      if (!open) throw new Error('Invalid glob pattern: unmatched brace');
      for (const branch of branches) branch.next.push(states.length);
      append({ next: [] });
      branches = [];
      open = undefined;
    } else if (char === '*') {
      if (tail.wildcard !== true) append({ wildcard: true, next: [] });
    } else {
      const literal = char === '\\' && i + 1 < pattern.length ? pattern[++i] : char;
      append({ literal, next: [] });
    }
  }
  if (open) throw new Error('Invalid glob pattern: unmatched brace');
  append({ next: [] });
  return states;
}

export function waitUrlMatcher(pattern: string): (current: URL) => boolean {
  if (!/[{}\\]/.test(pattern)) return (current) => matchUrlPattern(pattern, current.href);
  const states = compileAlternatives(pattern);
  return ({ href }) => {
    let active = new Set([0]);
    let next = new Set<number>();
    for (let i = 0; i <= href.length; i++) {
      for (const index of active) {
        const state = states[index];
        if (state.literal === undefined) {
          if (state.wildcard === true) next.add(index);
          for (const dest of state.next) active.add(dest);
        } else if (state.literal === href[i]) {
          for (const dest of state.next) next.add(dest);
        }
      }
      if (i === href.length) return active.has(states.length - 1);
      if (!next.size) return false;
      active.clear();
      [active, next] = [next, active];
    }
    return false;
  };
}
