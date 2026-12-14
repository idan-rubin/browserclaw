import { stripVTControlCharacters } from 'node:util';

import type { Page, Frame, BrowserContext, Browser, Dialog } from 'playwright-core';

import { BlockedBrowserTargetError } from './connection.js';
import { discardUnclaimedDownload } from './download-budget.js';
import {
  AmbiguousTargetError,
  BrowserTabNotFoundError,
  FieldValueRejectedError,
  NavigationRaceError,
  SnapshotHydrationError,
  StaleRefError,
  TargetNotFoundError,
} from './errors.js';
import { currentSource, observe } from './observation-source.js';
import { BrowserCdpEndpointBlockedError, InvalidBrowserNavigationUrlError } from './security.js';
import { STEALTH_SCRIPT } from './stealth.js';
import type { PageState, ContextState, NetworkRequest, DialogHandler, ActionDialog } from './types.js';
import { truncateUtf16Safe } from './utf16.js';

export { truncateUtf16Safe } from './utf16.js';

const MAX_CONSOLE_MESSAGES = 500;
const MAX_PAGE_ERRORS = 200;
const MAX_OBSERVED_PAGE_TEXT_CHARS = 2048;
const MAX_DIALOG_LOG = 20;

function truncateObservedPageText(value: string): string {
  return truncateUtf16Safe(value, MAX_OBSERVED_PAGE_TEXT_CHARS);
}

const pageStates = new WeakMap<Page, PageState>();
const contextStates = new WeakMap<BrowserContext, ContextState>();
const observedContexts = new WeakSet<BrowserContext>();
const observedPages = new WeakSet<Page>();
const contextStealthSettings = new WeakMap<BrowserContext, boolean>();
const stealthInitScriptContexts = new WeakSet<BrowserContext>();
const stealthAppliedPages = new WeakSet<Page>();
const headlessBrowsers = new WeakSet<Browser>();
const passkeyContextGuards = new WeakMap<BrowserContext, Promise<void>>();
const HEADLESS_PASSKEY_GUARD_TIMEOUT_MS = 5000;
const dialogRecords = new WeakMap<Dialog, ActionDialog>();

function recordDialog(state: PageState, dialog: Dialog, by: ActionDialog['by']): ActionDialog {
  const entry = {
    seq: (state.dialogSeq = (state.dialogSeq ?? 0) + 1),
    type: dialog.type(),
    message: truncateObservedPageText(dialog.message()),
    handled: 'pending' as ActionDialog['handled'],
    by,
  };
  const log = (state.dialogLog ??= []);
  log.push(observe(entry, currentSource('dialog')));
  if (log.length > MAX_DIALOG_LOG) log.splice(0, log.length - MAX_DIALOG_LOG);
  dialogRecords.set(dialog, entry);
  return entry;
}

/** @internal Record how a dialog was answered for the receipt of the action that opened it. */
export function markDialogHandled(dialog: Dialog, handled: 'accepted' | 'dismissed'): void {
  const entry = dialogRecords.get(dialog);
  if (entry) entry.handled = handled;
}

/** @internal Dialogs recorded after `sinceSeq`. */
export function dialogsSince(state: PageState, sinceSeq: number): ActionDialog[] {
  return (state.dialogLog ?? []).filter((entry) => (entry as ActionDialog & { seq: number }).seq > sinceSeq);
}

/** @internal Record the launch mode without extending the public connection result. */
export function markHeadlessBrowser(browser: Browser): void {
  headlessBrowsers.add(browser);
}

// Playwright serializes this function; it must remain self-contained.
function cancelModalPasskeyRequests(
  scope: {
    CredentialsContainer?: typeof CredentialsContainer;
    DOMException?: typeof DOMException;
    Function?: { prototype: { toString: () => string } };
  } = globalThis,
): void {
  const prototype = scope.CredentialsContainer?.prototype;
  const NotAllowed = scope.DOMException;
  if (!prototype || !NotAllowed) return;
  const opensDialog = (options?: { publicKey?: unknown; mediation?: string }): boolean =>
    Boolean(options?.publicKey) && options?.mediation !== 'conditional';
  const dismissed = (): Promise<never> =>
    Promise.reject(new NotAllowed('The operation either timed out or was not allowed.', 'NotAllowedError'));
  const originals = new WeakMap<object, object>();
  const mask = <T extends object>(native: T, handler: ProxyHandler<T>): T => {
    const proxy = new Proxy(native, handler);
    originals.set(proxy, native);
    return proxy;
  };
  for (const name of ['get', 'create'] as const) {
    const native = Reflect.get(prototype, name);
    Reflect.set(
      prototype,
      name,
      mask(native, {
        apply: (target, thisArg: unknown, args: Parameters<typeof native>) =>
          opensDialog(args[0]) ? dismissed() : (Reflect.apply(target, thisArg, args) as Promise<Credential | null>),
      }),
    );
  }
  const functionPrototype = scope.Function?.prototype;
  if (!functionPrototype) return;
  functionPrototype.toString = mask(functionPrototype.toString, {
    apply: (target, thisArg: object, args: []) => Reflect.apply(target, originals.get(thisArg) ?? thisArg, args),
  });
}

/** @internal True when the connection identified a headless Chromium process. */
export function isHeadlessContext(context: BrowserContext): boolean {
  const browser = typeof context.browser === 'function' ? context.browser() : null;
  return browser !== null && headlessBrowsers.has(browser);
}

/** @internal Also covers contexts created after the initial CDP connection. */
export async function guardHeadlessContext(context: BrowserContext): Promise<void> {
  if (!isHeadlessContext(context)) return;
  const existing = passkeyContextGuards.get(context);
  if (existing) {
    await existing;
    return;
  }
  const install = context.addInitScript(cancelModalPasskeyRequests).then(
    () => {
      for (const page of context.pages())
        for (const frame of page.frames())
          void frame.evaluate(cancelModalPasskeyRequests, undefined).catch(() => undefined);
    },
    () => {
      passkeyContextGuards.delete(context);
      console.warn('[browserclaw] Passkey guard registration failed.');
    },
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const ready = Promise.race([
    install,
    new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        console.warn(
          '[browserclaw] Passkey guard registration is still waiting after 5000 ms; continuing while it finishes.',
        );
        resolve();
      }, HEADLESS_PASSKEY_GUARD_TIMEOUT_MS);
      timer.unref();
    }),
  ]).finally(() => {
    clearTimeout(timer);
  });
  passkeyContextGuards.set(context, ready);
  await ready;
}

export interface ObserveOptions {
  stealth?: boolean;
}

// ── Arm ID Counters ──

export function bumpUploadArmId(state: PageState): number {
  state.nextArmIdUpload += 1;
  return state.nextArmIdUpload;
}
export function bumpDialogArmId(state: PageState): number {
  state.nextArmIdDialog += 1;
  return state.nextArmIdDialog;
}
export function bumpDownloadArmId(state: PageState): number {
  state.nextArmIdDownload += 1;
  return state.nextArmIdDownload;
}

// ── Context State Management ──

export function ensureContextState(context: BrowserContext): ContextState {
  const existing = contextStates.get(context);
  if (existing) return existing;
  const state: ContextState = { traceActive: false };
  contextStates.set(context, state);
  return state;
}

// ── Page State Management ──

/** Read-only access to a page's state (returns undefined if not initialized). */
export function getPageState(page: Page): PageState | undefined {
  return pageStates.get(page);
}

/** Find a network request by ID in the page state. */
export function findNetworkRequestById(state: PageState, id: string): NetworkRequest | undefined {
  for (let i = state.requests.length - 1; i >= 0; i--) {
    const candidate = state.requests[i];
    if (candidate.id === id) return candidate;
  }
  return undefined;
}

export function ensurePageState(page: Page): PageState {
  const existing = pageStates.get(page);
  if (existing) return existing;

  const state: PageState = {
    console: [],
    errors: [],
    requests: [],
    requestIds: new WeakMap(),
    nextRequestId: 0,
    armIdUpload: 0,
    armIdDialog: 0,
    armIdDownload: 0,
    nextArmIdUpload: 0,
    nextArmIdDialog: 0,
    nextArmIdDownload: 0,
    downloadWaiterDepth: 0,
  };
  pageStates.set(page, state);

  if (!observedPages.has(page)) {
    observedPages.add(page);

    page.on('console', (msg) => {
      const location = msg.location();
      state.console.push(
        observe(
          {
            type: truncateObservedPageText(msg.type()),
            text: truncateObservedPageText(msg.text()),
            timestamp: new Date().toISOString(),
            location: { ...location, url: truncateObservedPageText(location.url) },
          },
          currentSource('console'),
        ),
      );
      // Evict oldest entries in bulk to avoid O(n) shift() on every overflow
      if (state.console.length > MAX_CONSOLE_MESSAGES + 50) state.console.splice(0, 50);
    });

    page.on('pageerror', (err) => {
      state.errors.push(
        observe(
          {
            message: truncateObservedPageText(err.message !== '' ? err.message : String(err)),
            name: err.name !== '' ? truncateObservedPageText(err.name) : undefined,
            stack: err.stack !== undefined && err.stack !== '' ? truncateObservedPageText(err.stack) : undefined,
            timestamp: new Date().toISOString(),
          },
          currentSource('error'),
        ),
      );
      if (state.errors.length > MAX_PAGE_ERRORS + 20) state.errors.splice(0, 20);
    });

    page.on('dialog', (dialog) => {
      const entry = recordDialog(
        state,
        dialog,
        state.armIdDialog > 0 ? 'armDialog' : state.dialogHandler ? 'onDialog' : 'default',
      );
      // If a one-shot armDialog is active, let it handle the dialog.
      if (state.armIdDialog > 0) return;

      // If a persistent onDialog handler is registered, invoke it.
      if (state.dialogHandler) {
        const handler = state.dialogHandler;
        let handled = false;
        const event = {
          type: dialog.type(),
          message: dialog.message(),
          defaultValue: dialog.defaultValue(),
          accept: (promptText?: string) => {
            handled = true;
            entry.handled = 'accepted';
            return dialog.accept(promptText);
          },
          dismiss: () => {
            handled = true;
            entry.handled = 'dismissed';
            return dialog.dismiss();
          },
        };
        Promise.resolve()
          .then(() => handler(event))
          .then(() => {
            if (!handled) {
              entry.handled = 'dismissed';
              dialog.dismiss().catch((err: unknown) => {
                console.warn(
                  `[browserclaw] Failed to auto-dismiss dialog: ${err instanceof Error ? err.message : String(err)}`,
                );
              });
            }
          })
          .catch((err: unknown) => {
            console.warn(`[browserclaw] onDialog handler error: ${err instanceof Error ? err.message : String(err)}`);
            if (!handled) {
              entry.handled = 'dismissed';
              dialog.dismiss().catch((dismissErr: unknown) => {
                console.warn(
                  `[browserclaw] Failed to dismiss dialog after handler error: ${dismissErr instanceof Error ? dismissErr.message : String(dismissErr)}`,
                );
              });
            }
          });
        return;
      }

      // Default: auto-dismiss unexpected dialogs.
      entry.handled = 'dismissed';
      dialog.dismiss().catch((err: unknown) => {
        console.warn(`[browserclaw] Failed to dismiss dialog: ${err instanceof Error ? err.message : String(err)}`);
      });
    });

    // Synchronous on purpose: a listener returning a promise turns its rejection into a process crash.
    page.on('framenavigated', (frame: Frame) => {
      state.refs?.frameNavigated(frame);
    });
    page.on('framedetached', (frame: Frame) => {
      state.refs?.frameDetached(frame);
    });

    page.on('close', () => {
      pageStates.delete(page);
      observedPages.delete(page);
      stealthAppliedPages.delete(page);
    });
  }

  return state;
}

// ── Dialog Handler ──

/**
 * Set or clear a persistent dialog handler for a page.
 * When set, this handler is called for every dialog that is not covered by armDialog().
 * Pass `undefined` to clear the handler and restore default auto-dismiss.
 */
export function setDialogHandlerOnPage(page: Page, handler?: DialogHandler): void {
  const state = ensurePageState(page);
  state.dialogHandler = handler;
}

// ── Stealth ──

function resolveContextStealth(context: BrowserContext, opts?: ObserveOptions): boolean {
  const current = contextStealthSettings.get(context) ?? false;
  if (opts?.stealth === true && !current) contextStealthSettings.set(context, true);
  return contextStealthSettings.get(context) ?? false;
}

function contextStealthEnabled(context: BrowserContext): boolean {
  return contextStealthSettings.get(context) ?? false;
}

async function installStealthInitScript(context: BrowserContext): Promise<void> {
  if (stealthInitScriptContexts.has(context)) return;
  stealthInitScriptContexts.add(context);
  try {
    await context.addInitScript(STEALTH_SCRIPT);
  } catch (e: unknown) {
    stealthInitScriptContexts.delete(context);
    if (process.env.DEBUG !== undefined && process.env.DEBUG !== '')
      console.warn('[browserclaw] stealth initScript failed:', e instanceof Error ? e.message : String(e));
  }
}

async function applyStealthToPage(page: Page, stealthEnabled: boolean): Promise<void> {
  if (!stealthEnabled) return;
  if (stealthAppliedPages.has(page)) return;
  try {
    await page.evaluate(STEALTH_SCRIPT);
    stealthAppliedPages.add(page);
  } catch (e: unknown) {
    if (process.env.DEBUG !== undefined && process.env.DEBUG !== '')
      console.warn('[browserclaw] stealth evaluate failed:', e instanceof Error ? e.message : String(e));
  }
}

export async function observeContext(context: BrowserContext, opts?: ObserveOptions): Promise<void> {
  await guardHeadlessContext(context);
  const stealthEnabled = resolveContextStealth(context, opts);
  ensureContextState(context);

  if (stealthEnabled) await installStealthInitScript(context);

  for (const page of context.pages()) {
    ensurePageState(page);
    await applyStealthToPage(page, stealthEnabled);
  }

  if (observedContexts.has(context)) return;
  observedContexts.add(context);

  const onPage = (page: Page) => {
    ensurePageState(page);
    applyStealthToPage(page, contextStealthEnabled(context)).catch(() => {
      /* noop — best-effort stealth for new pages */
    });
  };
  context.on('download', discardUnclaimedDownload);
  context.on('page', onPage);
  context.once('close', () => {
    context.off('download', discardUnclaimedDownload);
    context.off('page', onPage);
    stealthInitScriptContexts.delete(context);
  });
}

export async function observeBrowser(browser: Browser, opts?: ObserveOptions): Promise<void> {
  for (const context of browser.contexts()) await observeContext(context, opts);
}

// ── Error Helpers ──

const BLOCKER_ATTRIBUTES = ['id', 'role', 'aria-label', 'aria-modal', 'title'] as const;
const MAX_BLOCKER_ATTRIBUTE_CHARS = 80;

interface ElementPreview {
  tag: string;
  attributes: Map<string, string>;
}

function parseElementPreview(preview: string): ElementPreview | undefined {
  const head = /^<([a-z][a-z0-9-]*)/i.exec(preview);
  if (!head) return undefined;
  const attributes = new Map<string, string>();
  let rest = preview.slice(head[0].length);
  for (;;) {
    if (rest.startsWith('>') || rest.startsWith('/>')) break;
    const token = /^ ([^\s="'>/]+)(?:="([^"]*)")?/.exec(rest);
    if (!token) {
      // Playwright trims long attribute lists with an ellipsis; the attributes before it are whole.
      if (!rest.includes('\u2026')) attributes.clear();
      break;
    }
    const name = token[1].toLowerCase();
    if ((BLOCKER_ATTRIBUTES as readonly string[]).includes(name) && !attributes.has(name))
      attributes.set(name, truncateUtf16Safe(token.at(2) ?? '', MAX_BLOCKER_ATTRIBUTE_CHARS));
    rest = rest.slice(token[0].length);
  }
  return { tag: head[1].toLowerCase(), attributes };
}

function renderElementPreview(preview: ElementPreview): string {
  const attributes = BLOCKER_ATTRIBUTES.flatMap((name) => {
    const value = preview.attributes.get(name);
    return value === undefined ? [] : [` ${name}="${value}"`];
  }).join('');
  return `<${preview.tag}${attributes}>`;
}

// Adapted from ego lite (MIT): src/driver/action-target.ts
function describeInterceptedClick(label: string, diagnostic: string): Error | undefined {
  const suffix = ' intercepts pointer events';
  if (!diagnostic.endsWith(suffix) || !diagnostic.startsWith('<')) return undefined;
  const body = diagnostic.slice(0, -suffix.length);
  let hitText = body;
  let blockerText = body;
  if (body.endsWith(' subtree')) {
    const within = body.slice(0, -' subtree'.length);
    let split = within.indexOf(' from <');
    while (split !== -1 && !within.slice(0, split).endsWith('>')) split = within.indexOf(' from <', split + 1);
    if (split === -1) return undefined;
    hitText = within.slice(0, split);
    blockerText = within.slice(split + ' from '.length);
  }
  const blocker = parseElementPreview(blockerText);
  if (!blocker) return undefined;
  const hit = hitText !== blockerText ? parseElementPreview(hitText) : undefined;
  const role = blocker.attributes.get('role');
  const name = blocker.attributes.get('aria-label') ?? blocker.attributes.get('title');
  const next =
    role === 'dialog' ||
    role === 'alertdialog' ||
    blocker.attributes.get('aria-modal') === 'true' ||
    blocker.tag === 'dialog'
      ? `It is a dialog${name !== undefined && name !== '' ? ` ("${name}")` : ''}: close or answer it (find its close, accept or cancel button in a new snapshot, or press Escape), then retry. If the dialog is what you meant to use, act on its controls instead.`
      : blocker.tag === 'iframe'
        ? 'It is an embedded frame (for example an ad or chat widget): close it or scroll the element clear of it, then retry.'
        : 'Close or dismiss that element (look for its close or accept button in a new snapshot, or press Escape), then retry. If it is the control you meant, act on it instead.';
  return new Error(
    `Element "${label}" is not interactable (covered): ${renderElementPreview(blocker)} intercepts pointer events${hit ? ` at the click point (${renderElementPreview(hit)})` : ''}. ${next}`,
  );
}

/** `timeoutMs`, when given, is the caller's budget reported in timeout messages. */
export function toAIFriendlyError(error: unknown, selector: string, timeoutMs?: number): Error {
  if (
    error instanceof BrowserTabNotFoundError ||
    error instanceof NavigationRaceError ||
    error instanceof SnapshotHydrationError ||
    error instanceof StaleRefError ||
    error instanceof TargetNotFoundError ||
    error instanceof FieldValueRejectedError ||
    error instanceof AmbiguousTargetError ||
    error instanceof InvalidBrowserNavigationUrlError ||
    error instanceof BrowserCdpEndpointBlockedError ||
    error instanceof BlockedBrowserTargetError
  )
    return error;

  const message = stripVTControlCharacters(error instanceof Error ? error.message : String(error));
  const headline = (message.split('\n', 1)[0] ?? message).replace(
    /^(?:Error:\s*)?(?:(?:locator(?:\([^)]*\))?\.)?\w+:\s*)?(?:Error:\s*)?/,
    '',
  );
  const label = truncateUtf16Safe(stripVTControlCharacters(selector), 200);
  const timeoutMatch = /^Timeout (\d+)ms exceeded(?:\.|\s|$)/.exec(headline);
  if (headline.startsWith('strict mode violation')) {
    const countMatch = /resolved to (\d+) elements/.exec(headline);
    const count = countMatch ? countMatch[1] : 'multiple';
    return new Error(
      `Selector "${label}" matched ${count} elements. Run a new snapshot to get updated refs, or use a different ref.`,
    );
  }

  const inputFailures: readonly (readonly [RegExp, string])[] = [
    [
      /^Element is not an <input>/i,
      'is not editable: this control does not support text input. Use an editable input, textarea, or contenteditable element.',
    ],
    [/^Cannot type text into input\[type=number\]/i, 'requires a numeric value. Use a valid number instead of text.'],
    [
      /^Input of type "[^"]+" cannot be filled/i,
      'has an input type that cannot be filled. Use the interaction appropriate for this control.',
    ],
    [/^Malformed value/i, 'rejected the value format. Use a value supported by this input type.'],
  ];
  for (const [pattern, detail] of inputFailures) {
    if (pattern.test(headline)) return new Error(`Element "${label}" ${detail}`);
  }

  // The final retry diagnostic describes the state at timeout, not an earlier transient failure.
  const diagnostics = timeoutMatch ? message.split('\n').reverse() : [headline];
  for (const line of diagnostics) {
    const diagnostic = line.trim().replace(/^(?:-\s*|\d+\s*×\s*)/, '');
    const intercepted = describeInterceptedClick(label, diagnostic);
    if (intercepted) return intercepted;
    const state = /^element is not (editable|enabled|visible|stable)$/i.exec(diagnostic)?.[1]?.toLowerCase();
    if (state === 'editable')
      return new Error(`Element "${label}" is not editable (for example, read-only). Use an editable control.`);
    if (state === 'enabled')
      return new Error(`Element "${label}" is not enabled. Complete any prerequisites that enable the control.`);
    if (state === 'stable')
      return new Error(
        `Element "${label}" is not stable. Wait for movement or animation to finish before interacting.`,
      );
    if (
      state === 'visible' ||
      /^(?:<.*>.*|element )intercepts pointer events$/i.test(diagnostic) ||
      /^Element is not (?:receiving|receive) pointer events/i.test(diagnostic)
    ) {
      return new Error(
        `Element "${label}" is not interactable (hidden or covered). Try scrolling it into view, closing overlays, or re-snapshotting.`,
      );
    }
  }
  // Do not infer visibility from a generic "waiting for locator" (known difference #66).
  if (timeoutMatch && !message.includes('locator resolved to') && message.includes('to be visible')) {
    return new Error(`Element "${label}" not found or not visible. Run a new snapshot to see current page elements.`);
  }
  if (timeoutMatch) {
    return new Error(
      `Element "${label}" timed out after ${timeoutMs !== undefined ? String(timeoutMs) : timeoutMatch[1]}ms — element may be hidden or not interactable. Run a new snapshot to see current page elements.`,
    );
  }
  // Playwright's call log echoes the arguments of the failed action, typed values included.
  const callLogStart = message.search(/\r?\n\s*Call log:/);
  // Strip Playwright locator internals so AI agents don't see implementation details
  const cleaned = (callLogStart === -1 ? message : message.slice(0, callLogStart))
    .replace(/locator\([^)]*\)\./g, '')
    .replace(/waiting for locator\([^)]*\)/g, '')
    .trim();
  if (callLogStart === -1 && error instanceof Error && cleaned === error.message) return error;
  return new Error(cleaned || (callLogStart === -1 ? message : `Action on "${label}" failed.`));
}

export function normalizeTimeoutMs(timeoutMs: number | undefined, fallback: number, maxMs = 120000): number {
  return Math.max(500, Math.min(maxMs, timeoutMs ?? fallback));
}
