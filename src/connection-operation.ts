import { AsyncLocalStorage } from 'node:async_hooks';
import { isAsyncFunction } from 'node:util/types';

interface ConnectionOwner {
  endpoint: string;
  signal: AbortSignal;
}

const owners = new WeakMap<object, ConnectionOwner>();
const operation = new AsyncLocalStorage<ConnectionOwner>();

export function bindConnectionOwner(handle: object, owner: ConnectionOwner): void {
  owners.set(handle, { endpoint: owner.endpoint, signal: owner.signal });
}

export function inheritConnectionOwner<T extends object>(handle: object, child: T): T {
  const owner = owners.get(handle);
  if (owner) owners.set(child, owner);
  return child;
}

export function connectionOwnerSignal(endpoint: string): AbortSignal | undefined {
  const owner = operation.getStore();
  return owner?.endpoint === endpoint ? owner.signal : undefined;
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
