import { AsyncLocalStorage } from 'node:async_hooks';
import { isAsyncFunction } from 'node:util/types';

import type { DownloadBudget } from './download-budget.js';
import type { TraceBudget } from './trace-budget.js';
import type { SsrfPolicy } from './types.js';

interface ConnectionOwner {
  downloads?: DownloadBudget;
  traces?: TraceBudget;
  cdpPolicy: SsrfPolicy;
  endpoint: string;
  signal: AbortSignal;
}

const owners = new WeakMap<object, ConnectionOwner>();
const operation = new AsyncLocalStorage<ConnectionOwner>();

export function bindConnectionOwner(handle: object, owner: ConnectionOwner): void {
  owners.set(handle, owner);
}

export function inheritConnectionOwner<T extends object>(handle: object, child: T): T {
  const owner = owners.get(handle);
  if (owner) owners.set(child, owner);
  return child;
}

export function currentTraceOwner() {
  return operation.getStore();
}

export function currentDownloadBudget(): DownloadBudget | undefined {
  return operation.getStore()?.downloads;
}

export function connectionOwner(endpoint: string): ConnectionOwner | undefined {
  const owner = operation.getStore();
  return owner?.endpoint === endpoint ? owner : undefined;
}

// A handle's asynchronous API runs under one owner, including retries resumed after an await.
export function scopeConnectionOperations<T extends object>(prototype: T, unscoped: (keyof T)[] = []): void {
  for (const key of Object.getOwnPropertyNames(prototype)) {
    if (unscoped.includes(key as keyof T)) continue;
    const descriptor = Object.getOwnPropertyDescriptor(prototype, key);
    const method: unknown = descriptor?.value;
    if (!descriptor || !isAsyncFunction(method)) continue;
    const invoke = method as (this: T, ...args: unknown[]) => Promise<unknown>;
    Object.defineProperty(prototype, key, {
      ...descriptor,
      async value(this: T, ...args: unknown[]): Promise<unknown> {
        const owner = owners.get(this);
        if (!owner) return await invoke.apply(this, args);
        owner.signal.throwIfAborted();
        return await operation.run(owner, () => invoke.apply(this, args));
      },
    });
  }
}
