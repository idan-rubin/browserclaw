import { resolve } from 'node:path';

import type { BrowserContext, Page, Locator } from 'playwright-core';

import { batchViaPlaywright } from './actions/batch.js';
import type { BatchAction, BatchActionResult } from './actions/batch.js';
import { downloadViaPlaywright, waitForDownloadViaPlaywright } from './actions/download.js';
import {
  emulateMediaViaPlaywright,
  setDeviceViaPlaywright,
  setExtraHTTPHeadersViaPlaywright,
  setGeolocationViaPlaywright,
  setHttpCredentialsViaPlaywright,
  setLocaleViaPlaywright,
  setOfflineViaPlaywright,
  setTimezoneViaPlaywright,
} from './actions/emulation.js';
import { evaluateViaPlaywright, evaluateInAllFramesViaPlaywright, type FrameEvalResult } from './actions/evaluate.js';
import {
  clickViaPlaywright,
  mouseClickViaPlaywright,
  mouseMoveViaPlaywright,
  mouseButtonViaPlaywright,
  mouseWheelViaPlaywright,
  pressAndHoldViaCdp,
  clickByTextViaPlaywright,
  clickByRoleViaPlaywright,
  hoverViaPlaywright,
  typeViaPlaywright,
  selectOptionViaPlaywright,
  dragViaPlaywright,
  fillFormViaPlaywright,
  scrollIntoViewViaPlaywright,
  highlightViaPlaywright,
  setInputFilesViaPlaywright,
  armDialogViaPlaywright,
  armFileUploadViaPlaywright,
  uploadViaPlaywright,
} from './actions/interaction.js';
import { pressKeyViaPlaywright, insertTextViaPlaywright, keyTransitionViaPlaywright } from './actions/keyboard.js';
import {
  navigateViaPlaywright,
  traverseHistoryViaPlaywright,
  listPagesViaPlaywright,
  createPageViaPlaywright,
  closePageByTargetIdViaPlaywright,
  focusPageByTargetIdViaPlaywright,
  waitForTabViaPlaywright,
  resizeViewportViaPlaywright,
  clearRecordingContext,
} from './actions/navigation.js';
import type { UploadOptions } from './actions/upload-files.js';
import { waitForViaPlaywright } from './actions/wait.js';
import { detectChallengeViaPlaywright, waitForChallengeViaPlaywright } from './anti-bot.js';
import {
  getConsoleMessagesViaPlaywright,
  getPageErrorsViaPlaywright,
  getNetworkRequestsViaPlaywright,
} from './capture/activity.js';
import { withPageDocumentRead } from './capture/document-read.js';
import { pdfViaPlaywright } from './capture/pdf.js';
import { responseBodyViaPlaywright, waitForRequestViaPlaywright } from './capture/response.js';
import { takeScreenshotViaPlaywright, screenshotWithLabelsViaPlaywright } from './capture/screenshot.js';
import { getPageTextViaPlaywright } from './capture/text.js';
import { traceStartViaPlaywright, traceStopViaPlaywright } from './capture/trace.js';
import {
  launchChrome,
  stopChrome,
  checkChromeReachability,
  discoverChromeCdpUrl,
  activateMacOsWindowByPid,
} from './chrome-launcher.js';
import { bindConnectionOwner, inheritConnectionOwner, scopeConnectionOperations } from './connection-operation.js';
import {
  connectBrowser,
  acquireBrowserConnectionLease,
  getPageForTargetId,
  pageTargetId,
  normalizeTimeoutMs,
  setDialogHandler,
  getRestoredPageForTarget,
  BrowserTabNotFoundError,
  resolveActiveTargetId,
} from './connection.js';
import { createDownloadBudget, type DownloadBudget } from './download-budget.js';
import { assertKnownOptions } from './option-keys.js';
import { retainOutputPublisher } from './output-publish.js';
import { describeCdpEndpointForError } from './security.js';
import { snapshotAi } from './snapshot/ai-snapshot.js';
import { snapshotRole, snapshotAria } from './snapshot/aria-snapshot.js';
import {
  cookiesGetViaPlaywright,
  cookiesSetViaPlaywright,
  cookiesSetManyViaPlaywright,
  cookiesClearViaPlaywright,
  storageGetViaPlaywright,
  storageSetViaPlaywright,
  storageClearViaPlaywright,
} from './storage/index.js';
import { createTraceBudget, type TraceBudget } from './trace-budget.js';
import type {
  LaunchOptions,
  ConnectOptions,
  SnapshotResult,
  SnapshotOptions,
  SnapshotScope,
  AriaSnapshotResult,
  BrowserTab,
  FormField,
  ClickOptions,
  TypeOptions,
  SelectOptions,
  MouseButtonOptions,
  MouseMoveOptions,
  MouseWheelOptions,
  ActionReceipt,
  WaitOptions,
  ScreenshotOptions,
  ConsoleMessage,
  PageError,
  NetworkRequest,
  CookieData,
  StorageKind,
  RunningChrome,
  SsrfPolicy,
  DownloadResult,
  DialogOptions,
  DialogHandler,
  RequestResult,
  ResponseBodyResult,
  TraceStartOptions,
  ColorScheme,
  GeolocationOptions,
  HttpCredentials,
  ChallengeInfo,
  ChallengeWaitResult,
  AuthCheckRule,
  AuthCheckResult,
  AuthCheckDetail,
  ExitReason,
  RunTelemetry,
} from './types.js';

const LAUNCHED_BROWSER_EXITED_MESSAGE = 'The browser this handle launched has exited.';

// Adapted from ego lite (MIT): src/page-model.ts
function validateSnapshotScope(opts: SnapshotOptions = {}): SnapshotScope {
  const { root, scope } = opts;
  if (scope !== undefined && !['full_page', 'viewport', 'subtree'].includes(scope))
    throw new Error(`Unknown snapshot scope ${JSON.stringify(scope)}: use "full_page", "viewport" or "subtree".`);
  if (root !== undefined && (scope === 'full_page' || scope === 'viewport'))
    throw new Error(`root lists one element's subtree; it cannot be combined with scope "${scope}".`);
  if (scope === 'subtree' && root === undefined)
    throw new Error('scope "subtree" needs a root ref, e.g. { root: "e12" }.');
  if (root !== undefined && !/^e\d+$/.test(root))
    throw new Error(`root must be a ref from an earlier snapshot, like "e12" (got ${JSON.stringify(root)}).`);
  if (
    root !== undefined &&
    ((opts.selector !== undefined && opts.selector !== '') ||
      (opts.frameSelector !== undefined && opts.frameSelector !== ''))
  )
    throw new Error('root cannot be combined with selector or frameSelector.');
  if (scope === 'viewport' && opts.mode === 'role' && opts.refsMode !== 'aria')
    throw new Error('scope "viewport" needs the default aria snapshot; role mode supports "full_page" and "subtree".');
  if (opts.locators === true && opts.mode === 'role' && opts.refsMode !== 'aria')
    throw new Error('locators needs the default aria snapshot; role mode does not print locator hints.');
  return root !== undefined ? 'subtree' : (scope ?? 'full_page');
}

/**
 * Represents a single browser page/tab with ref-based automation.
 *
 * The workflow is: **snapshot → read refs → act on refs**.
 *
 * @example
 * ```ts
 * const page = await browser.open('https://demo.playwright.dev/todomvc');
 *
 * // 1. Take a snapshot to get refs
 * const { snapshot, refs } = await page.snapshot();
 * // snapshot: AI-readable text tree
 * // refs: { "e1": { role: "textbox", name: "What needs to be done?" }, ... }
 *
 * // 2. Act on refs
 * await page.type('e1', 'Buy groceries', { submit: true });
 * ```
 */
export class CrawlPage {
  private readonly cdpUrl: string;
  private _targetId: string;
  private readonly ssrfPolicy: SsrfPolicy | undefined;
  private readonly outputRoots: string[] | undefined;

  /** @internal */
  constructor(cdpUrl: string, targetId: string, ssrfPolicy?: SsrfPolicy, outputRoots?: string[]) {
    this.cdpUrl = cdpUrl;
    this._targetId = targetId;
    this.ssrfPolicy = ssrfPolicy;
    this.outputRoots = outputRoots;
  }

  /** The CDP target ID for this page. Use this to identify the page in multi-tab scenarios. */
  get id(): string {
    return this._targetId;
  }

  /**
   * Refresh the target ID by re-resolving the page from the browser.
   * Useful after reconnection when the old target ID may be stale.
   *
   * If the current target is gone (tab closed or replaced after a hard
   * redesign), falls back to the same tab selection as `currentPage()` when
   * `fallback: 'active'` is set. By default, throws `BrowserTabNotFoundError`
   * if the old target is gone.
   */
  async refreshTargetId(opts?: { fallback?: 'active' }): Promise<string> {
    assertKnownOptions('page.refreshTargetId', opts);
    try {
      const page = await getPageForTargetId({
        cdpUrl: this.cdpUrl,
        targetId: this._targetId,
        ssrfPolicy: this.ssrfPolicy,
      });
      const newId = await pageTargetId(page);
      if (newId !== null && newId !== '') this._targetId = newId;
      return this._targetId;
    } catch (err) {
      if (opts?.fallback !== 'active' || !(err instanceof BrowserTabNotFoundError)) throw err;
      const recovered = await resolveActiveTargetId(this.cdpUrl, { ssrfPolicy: this.ssrfPolicy });
      if (recovered === null)
        throw new BrowserTabNotFoundError(
          `Tab ${this._targetId} is gone and no fallback page is available. Call browser.tabs() or browser.open(url).`,
        );
      this._targetId = recovered;
      return this._targetId;
    }
  }

  /**
   * Re-bind this handle using the best-effort page resolver.
   *
   * Primitive for recovering from lost tab handles after navigation or
   * aggressive re-renders. Captures the page's current URL (when still
   * reachable). Recovery prefers the original target ID, then that URL,
   * then the best available content tab.
   *
   * Track `targetId` explicitly when you need deterministic tab selection.
   *
   * @returns The (possibly new) target ID
   */
  async reacquire(): Promise<string> {
    let preferUrl: string | undefined;
    try {
      const page = await getPageForTargetId({
        cdpUrl: this.cdpUrl,
        targetId: this._targetId,
        ssrfPolicy: this.ssrfPolicy,
      });
      const url = page.url();
      if (url !== '' && url !== 'about:blank') preferUrl = url;
    } catch (err) {
      if (!(err instanceof BrowserTabNotFoundError)) throw err;
      // Old target is gone — recovery proceeds with whatever the resolver finds.
    }
    const recovered = await resolveActiveTargetId(this.cdpUrl, {
      preferTargetId: this._targetId,
      preferUrl,
      ssrfPolicy: this.ssrfPolicy,
    });
    if (recovered === null)
      throw new BrowserTabNotFoundError('No pages available to reacquire. Use browser.open(url) to create a tab.');
    this._targetId = recovered;
    return this._targetId;
  }

  // ── Snapshot ──────────────────────────────────────────────────

  /**
   * Take an AI-readable snapshot of the page.
   *
   * Returns a text tree with numbered refs (`e1`, `e2`, ...) that map to
   * interactive elements. Use these refs with actions like `click()` and `type()`.
   *
   * @param opts - Snapshot options (mode, filtering, node, depth and character limits)
   * @returns Snapshot text, ref map, and statistics
   *
   * @example
   * ```ts
   * // Default snapshot (aria mode)
   * const { snapshot, refs } = await page.snapshot();
   *
   * // Interactive elements only, compact
   * const result = await page.snapshot({ interactive: true, compact: true });
   *
   * // Role-based mode (uses native DOM identity resolution)
   * const result = await page.snapshot({ mode: 'role' });
   *
   * // Only what is on screen, ending with a line that says whether more is above or below
   * const onScreen = await page.snapshot({ scope: 'viewport', interactive: true });
   *
   * // One container and its descendants (a ref from an earlier snapshot)
   * const dialog = await page.snapshot({ root: 'e12' });
   * ```
   */
  async snapshot(opts?: SnapshotOptions): Promise<SnapshotResult> {
    assertKnownOptions('page.snapshot', opts);
    const scope = validateSnapshotScope(opts);
    if (opts?.mode === 'role') {
      return snapshotRole({
        cdpUrl: this.cdpUrl,
        targetId: this._targetId,
        selector: opts.selector,
        frameSelector: opts.frameSelector,
        refsMode: opts.refsMode,
        scope,
        root: opts.root,
        locators: opts.locators,
        signal: opts.signal,
        timeoutMs: opts.timeoutMs,
        maxChars: opts.maxChars,
        limit: opts.limit,
        options: {
          interactive: opts.interactive,
          compact: opts.compact,
          maxDepth: opts.maxDepth,
        },
        ssrfPolicy: this.ssrfPolicy,
      });
    }
    if (
      (opts?.selector !== undefined && opts.selector !== '') ||
      (opts?.frameSelector !== undefined && opts.frameSelector !== '')
    ) {
      throw new Error(
        'selector and frameSelector are only supported in role mode. Use { mode: "role" } or omit these options.',
      );
    }
    return snapshotAi({
      cdpUrl: this.cdpUrl,
      targetId: this._targetId,
      signal: opts?.signal,
      maxChars: opts?.maxChars,
      limit: opts?.limit,
      timeoutMs: opts?.timeoutMs,
      options: {
        interactive: opts?.interactive,
        compact: opts?.compact,
        maxDepth: opts?.maxDepth,
        waitForHydration: opts?.waitForHydration,
        minInteractiveRefs: opts?.minInteractiveRefs,
        scope,
        root: opts?.root,
        locators: opts?.locators,
      },
      ssrfPolicy: this.ssrfPolicy,
    });
  }

  /**
   * Take a raw ARIA accessibility tree snapshot via CDP.
   *
   * Unlike `snapshot()`, this returns structured node data rather than
   * an AI-readable text tree. Useful for programmatic accessibility analysis.
   * Node `axN` IDs are capture-local labels and are not accepted by action methods.
   *
   * @param opts - Options (limit: max nodes to return, default 500)
   * @returns Array of accessibility tree nodes
   */
  async ariaSnapshot(opts?: { limit?: number; timeoutMs?: number; signal?: AbortSignal }): Promise<AriaSnapshotResult> {
    assertKnownOptions('page.ariaSnapshot', opts);
    return snapshotAria({
      cdpUrl: this.cdpUrl,
      targetId: this._targetId,
      limit: opts?.limit,
      signal: opts?.signal,
      timeoutMs: opts?.timeoutMs,
      ssrfPolicy: this.ssrfPolicy,
    });
  }

  // ── Interactions ─────────────────────────────────────────────

  /**
   * Click an element by ref.
   *
   * @param ref - A ref from `snapshot()` (`'e1'`), or a locator hint from `snapshot({ locators: true })` (`'loc=…'`)
   * @param opts - Click options (double-click, button, modifiers)
   *
   * @example
   * ```ts
   * await page.click('e1');
   * await page.click('e2', { doubleClick: true });
   * await page.click('e3', { button: 'right' });
   * await page.click('e4', { modifiers: ['Control'] });
   * ```
   */
  async click(ref: string, opts?: ClickOptions): Promise<ActionReceipt> {
    assertKnownOptions('page.click', ref, opts);
    return clickViaPlaywright({
      cdpUrl: this.cdpUrl,
      targetId: this._targetId,
      ref,
      doubleClick: opts?.doubleClick,
      button: opts?.button,
      modifiers: opts?.modifiers,
      delayMs: opts?.delayMs,
      timeoutMs: opts?.timeoutMs,
      force: opts?.force,
      signal: opts?.signal,
      ssrfPolicy: this.ssrfPolicy,
    });
  }

  /**
   * Click an element by CSS selector (no snapshot/ref needed).
   *
   * Finds and clicks atomically — no stale ref problem.
   *
   * @param selector - CSS selector (e.g. `'#submit-btn'`, `'.modal button'`)
   * @param opts - Click options (double-click, button, modifiers)
   *
   * @example
   * ```ts
   * await page.clickBySelector('#submit-btn');
   * await page.clickBySelector('.modal .close', { button: 'right' });
   * ```
   */
  async clickBySelector(selector: string, opts?: ClickOptions): Promise<ActionReceipt> {
    assertKnownOptions('page.clickBySelector', selector, opts);
    return clickViaPlaywright({
      cdpUrl: this.cdpUrl,
      targetId: this._targetId,
      selector,
      doubleClick: opts?.doubleClick,
      button: opts?.button,
      modifiers: opts?.modifiers,
      delayMs: opts?.delayMs,
      timeoutMs: opts?.timeoutMs,
      force: opts?.force,
      signal: opts?.signal,
      ssrfPolicy: this.ssrfPolicy,
    });
  }

  /**
   * Click at specific page coordinates.
   *
   * Useful for canvas elements, custom widgets, or elements without ARIA roles.
   *
   * @param x - X coordinate in pixels
   * @param y - Y coordinate in pixels
   * @param opts - Click options (button, clickCount up to 100, delayMs up to 5000)
   *
   * @example
   * ```ts
   * await page.mouseClick(100, 200);
   * await page.mouseClick(100, 200, { button: 'right' });
   * await page.mouseClick(100, 200, { clickCount: 2 }); // double-click
   * ```
   */
  async mouseClick(
    x: number,
    y: number,
    opts?: { button?: 'left' | 'right' | 'middle'; clickCount?: number; delayMs?: number; signal?: AbortSignal },
  ): Promise<ActionReceipt> {
    assertKnownOptions('page.mouseClick', x, y, opts);
    return mouseClickViaPlaywright({
      cdpUrl: this.cdpUrl,
      targetId: this._targetId,
      x,
      y,
      button: opts?.button,
      clickCount: opts?.clickCount,
      delayMs: opts?.delayMs,
      signal: opts?.signal,
      ssrfPolicy: this.ssrfPolicy,
    });
  }

  /**
   * Move the pointer to viewport coordinates, dispatching real mouse events.
   *
   * @param x - X coordinate in CSS pixels
   * @param y - Y coordinate in CSS pixels
   * @param opts - Options (steps: intermediate move events, 1–100)
   */
  async mouseMove(x: number, y: number, opts?: MouseMoveOptions): Promise<ActionReceipt> {
    assertKnownOptions('page.mouseMove', x, y, opts);
    return mouseMoveViaPlaywright({
      cdpUrl: this.cdpUrl,
      targetId: this._targetId,
      x,
      y,
      steps: opts?.steps,
      signal: opts?.signal,
      ssrfPolicy: this.ssrfPolicy,
    });
  }

  /**
   * Press a mouse button at the pointer position and keep it down until `mouseUp()`.
   * Combine with `mouseMove()` for sliders, canvases and custom drags.
   *
   * @example
   * ```ts
   * await page.mouseMove(100, 200);
   * await page.mouseDown();
   * await page.mouseMove(300, 200, { steps: 10 });
   * await page.mouseUp();
   * ```
   */
  async mouseDown(opts?: MouseButtonOptions): Promise<ActionReceipt> {
    assertKnownOptions('page.mouseDown', opts);
    return mouseButtonViaPlaywright({
      cdpUrl: this.cdpUrl,
      targetId: this._targetId,
      direction: 'down',
      button: opts?.button,
      clickCount: opts?.clickCount,
      signal: opts?.signal,
      ssrfPolicy: this.ssrfPolicy,
    });
  }

  /** Release a mouse button pressed with `mouseDown()`. */
  async mouseUp(opts?: MouseButtonOptions): Promise<ActionReceipt> {
    assertKnownOptions('page.mouseUp', opts);
    return mouseButtonViaPlaywright({
      cdpUrl: this.cdpUrl,
      targetId: this._targetId,
      direction: 'up',
      button: opts?.button,
      clickCount: opts?.clickCount,
      signal: opts?.signal,
      ssrfPolicy: this.ssrfPolicy,
    });
  }

  /**
   * Scroll with a real wheel event, at the pointer position or at `opts.x`/`opts.y`.
   * It scrolls whatever is under the pointer: a scrollable panel, a map or the page.
   * Resolves after the scroll has applied.
   *
   * @param deltaX - Horizontal scroll in CSS pixels (positive scrolls right)
   * @param deltaY - Vertical scroll in CSS pixels (positive scrolls down)
   *
   * @example
   * ```ts
   * await page.mouseWheel(0, 600, { x: 400, y: 300 });
   * ```
   */
  async mouseWheel(deltaX: number, deltaY: number, opts?: MouseWheelOptions): Promise<ActionReceipt> {
    assertKnownOptions('page.mouseWheel', deltaX, deltaY, opts);
    return mouseWheelViaPlaywright({
      cdpUrl: this.cdpUrl,
      targetId: this._targetId,
      deltaX,
      deltaY,
      x: opts?.x,
      y: opts?.y,
      signal: opts?.signal,
      ssrfPolicy: this.ssrfPolicy,
    });
  }

  /**
   * Press and hold at page coordinates using raw CDP events.
   *
   * Bypasses Playwright's automation layer by dispatching CDP
   * `Input.dispatchMouseEvent` directly — useful for anti-bot challenges
   * that detect automated clicks.
   *
   * @param x - X coordinate in CSS pixels
   * @param y - Y coordinate in CSS pixels
   * @param opts - Options (delay: ms before press, at most 5000; holdMs: hold duration, at most 30000;
   *   signal: aborting releases the button)
   *
   * @example
   * ```ts
   * await page.pressAndHold(400, 300, { delay: 150, holdMs: 5000 });
   * ```
   */
  async pressAndHold(
    x: number,
    y: number,
    opts?: { delay?: number; holdMs?: number; signal?: AbortSignal },
  ): Promise<ActionReceipt> {
    assertKnownOptions('page.pressAndHold', x, y, opts);
    return pressAndHoldViaCdp({
      cdpUrl: this.cdpUrl,
      targetId: this._targetId,
      x,
      y,
      delay: opts?.delay,
      holdMs: opts?.holdMs,
      signal: opts?.signal,
      ssrfPolicy: this.ssrfPolicy,
    });
  }

  /**
   * Click an element by its visible text content (no snapshot/ref needed).
   *
   * An exact text match wins, then an exact `title`, then substring matches. Only visible
   * elements in the main document count. Several matches in the deciding tier throw
   * `AmbiguousTargetError` listing the candidates; pass `index` to pick one.
   *
   * @param text - Text content to match
   * @param opts - Options (exact: only exact matches, index: 0-based among the visible matches, button, modifiers)
   *
   * @example
   * ```ts
   * await page.clickByText('Submit');
   * await page.clickByText('Save Changes', { exact: true });
   * await page.clickByText('Remove', { index: 1 });
   * ```
   */
  async clickByText(
    text: string,
    opts?: {
      exact?: boolean;
      /** 0-based index among the visible matches; skips the ambiguity error. */
      index?: number;
      button?: 'left' | 'right' | 'middle';
      modifiers?: ('Alt' | 'Control' | 'ControlOrMeta' | 'Meta' | 'Shift')[];
      timeoutMs?: number;
    },
  ): Promise<ActionReceipt> {
    assertKnownOptions('page.clickByText', text, opts);
    return clickByTextViaPlaywright({
      cdpUrl: this.cdpUrl,
      targetId: this._targetId,
      text,
      exact: opts?.exact,
      index: opts?.index,
      button: opts?.button,
      modifiers: opts?.modifiers,
      timeoutMs: opts?.timeoutMs,
      ssrfPolicy: this.ssrfPolicy,
    });
  }

  /**
   * Click an element by its ARIA role and accessible name (no snapshot/ref needed).
   *
   * An exact name match wins over substring matches. Only visible elements in the main
   * document count. Several matches in the deciding tier throw `AmbiguousTargetError`
   * listing the candidates; pass `index` to pick one.
   *
   * @param role - ARIA role (e.g. `'button'`, `'link'`, `'menuitem'`)
   * @param name - Accessible name to match (optional)
   * @param opts - Click options (index: 0-based among the visible matches)
   *
   * @example
   * ```ts
   * await page.clickByRole('button', 'Save');
   * await page.clickByRole('link', 'Settings');
   * await page.clickByRole('menuitem', 'Delete', { index: 1 });
   * ```
   */
  async clickByRole(
    role: string,
    name?: string,
    opts?: {
      /** 0-based index among the visible matches; skips the ambiguity error. */
      index?: number;
      button?: 'left' | 'right' | 'middle';
      modifiers?: ('Alt' | 'Control' | 'ControlOrMeta' | 'Meta' | 'Shift')[];
      timeoutMs?: number;
    },
  ): Promise<ActionReceipt> {
    assertKnownOptions('page.clickByRole', role, name, opts);
    return clickByRoleViaPlaywright({
      cdpUrl: this.cdpUrl,
      targetId: this._targetId,
      role,
      name,
      index: opts?.index,
      button: opts?.button,
      modifiers: opts?.modifiers,
      timeoutMs: opts?.timeoutMs,
      ssrfPolicy: this.ssrfPolicy,
    });
  }

  /**
   * Type text into an input element by ref.
   *
   * By default, uses Playwright's `fill()` for instant input. Use `slowly: true`
   * to simulate real keystroke typing with a 75ms delay per character.
   *
   * @param ref - Ref ID of the input element (e.g. `'e3'`, or a `loc=…` locator hint)
   * @param text - Text to type
   * @param opts - Type options (submit, slowly)
   *
   * @example
   * ```ts
   * await page.type('e3', 'hello world');
   * await page.type('e3', 'slow typing', { slowly: true });
   * await page.type('e3', 'search query', { submit: true }); // press Enter after
   * ```
   */
  async type(ref: string, text: string, opts?: TypeOptions): Promise<ActionReceipt> {
    assertKnownOptions('page.type', ref, text, opts);
    return typeViaPlaywright({
      cdpUrl: this.cdpUrl,
      targetId: this._targetId,
      ref,
      text,
      submit: opts?.submit,
      slowly: opts?.slowly,
      signal: opts?.signal,
      timeoutMs: opts?.timeoutMs,
      ssrfPolicy: this.ssrfPolicy,
    });
  }

  /**
   * Hover over an element by ref.
   *
   * @param ref - Ref ID from a snapshot (or a `loc=…` locator hint)
   * @param opts - Timeout options
   */
  async hover(ref: string, opts?: { timeoutMs?: number; signal?: AbortSignal }): Promise<ActionReceipt> {
    assertKnownOptions('page.hover', ref, opts);
    return hoverViaPlaywright({
      cdpUrl: this.cdpUrl,
      targetId: this._targetId,
      ref,
      timeoutMs: opts?.timeoutMs,
      signal: opts?.signal,
      ssrfPolicy: this.ssrfPolicy,
    });
  }

  /**
   * Select option(s) in a `<select>` dropdown by ref.
   *
   * @param ref - Ref ID of the select element (or a `loc=…` locator hint)
   * @param values - One or more option labels/values to select
   *
   * @example
   * ```ts
   * await page.select('e5', 'Option A');
   * await page.select('e5', 'Option A', 'Option B'); // multi-select
   * await page.select('e5', ['Option A'], { timeoutMs: 3000 });
   * ```
   */
  async select(ref: string, ...values: string[]): Promise<ActionReceipt>;
  async select(ref: string, values: string[], opts?: SelectOptions): Promise<ActionReceipt>;
  async select(ref: string, ...args: (string | string[] | SelectOptions | undefined)[]): Promise<ActionReceipt> {
    assertKnownOptions('page.select', ref, ...args);
    const [first, opts] = args;
    const values = Array.isArray(first)
      ? first
      : args.map((value) => {
          if (typeof value !== 'string') throw new Error('select values must be strings');
          return value;
        });
    const options = Array.isArray(first) && typeof opts === 'object' && !Array.isArray(opts) ? opts : undefined;
    return selectOptionViaPlaywright({
      cdpUrl: this.cdpUrl,
      targetId: this._targetId,
      ref,
      values,
      timeoutMs: options?.timeoutMs,
      signal: options?.signal,
      ssrfPolicy: this.ssrfPolicy,
    });
  }

  /**
   * Drag one element to another.
   *
   * @param startRef - Ref ID of the element to drag (or a `loc=…` locator hint)
   * @param endRef - Ref ID of the drop target (or a `loc=…` locator hint)
   * @param opts - Timeout options
   */
  async drag(
    startRef: string,
    endRef: string,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<ActionReceipt> {
    assertKnownOptions('page.drag', startRef, endRef, opts);
    return dragViaPlaywright({
      cdpUrl: this.cdpUrl,
      targetId: this._targetId,
      startRef,
      endRef,
      signal: opts?.signal,
      timeoutMs: opts?.timeoutMs,
      ssrfPolicy: this.ssrfPolicy,
    });
  }

  /**
   * Fill multiple form fields at once.
   *
   * Supports text inputs, checkboxes, and radio buttons.
   *
   * @param fields - Array of form fields to fill
   *
   * @example
   * ```ts
   * await page.fill([
   *   { ref: 'e2', type: 'text', value: 'Jane Doe' },
   *   { ref: 'e4', type: 'text', value: 'jane@acme.test' },
   *   { ref: 'e6', type: 'checkbox', value: true },
   * ]);
   * ```
   */
  async fill(fields: FormField[], opts?: { signal?: AbortSignal }): Promise<ActionReceipt> {
    assertKnownOptions('page.fill', fields, opts);
    return fillFormViaPlaywright({
      cdpUrl: this.cdpUrl,
      targetId: this._targetId,
      fields,
      signal: opts?.signal,
      ssrfPolicy: this.ssrfPolicy,
    });
  }

  /**
   * Scroll an element into the visible viewport.
   *
   * @param ref - Ref ID of the element to scroll to (or a `loc=…` locator hint)
   * @param opts - Timeout options
   */
  async scrollIntoView(ref: string, opts?: { timeoutMs?: number; signal?: AbortSignal }): Promise<void> {
    assertKnownOptions('page.scrollIntoView', ref, opts);
    return scrollIntoViewViaPlaywright({
      signal: opts?.signal,
      cdpUrl: this.cdpUrl,
      targetId: this._targetId,
      ref,
      timeoutMs: opts?.timeoutMs,
      ssrfPolicy: this.ssrfPolicy,
    });
  }

  /**
   * Highlight an element in the browser (Playwright built-in highlight).
   *
   * @param ref - Ref ID of the element to highlight (or a `loc=…` locator hint)
   */
  async highlight(ref: string): Promise<void> {
    return highlightViaPlaywright({
      cdpUrl: this.cdpUrl,
      targetId: this._targetId,
      ref,
      ssrfPolicy: this.ssrfPolicy,
    });
  }

  /**
   * Set files on an `<input type="file">` element.
   *
   * @param ref - Ref ID of the file input element (or a `loc=…` locator hint)
   * @param paths - Array of file paths to upload
   */
  async uploadFile(ref: string, paths: string[], opts?: UploadOptions): Promise<void> {
    assertKnownOptions('page.uploadFile', ref, paths, opts);
    return setInputFilesViaPlaywright({
      ...opts,
      cdpUrl: this.cdpUrl,
      targetId: this._targetId,
      ref,
      paths,
      ssrfPolicy: this.ssrfPolicy,
    });
  }

  /**
   * Click a ref and complete its file chooser as one operation.
   * Throws without sending files when the chooser is not opened by the exact frame and document containing the clicked ref.
   */
  async upload(ref: string, paths: string[], opts?: UploadOptions): Promise<void> {
    assertKnownOptions('page.upload', ref, paths, opts);
    return uploadViaPlaywright({
      ...opts,
      cdpUrl: this.cdpUrl,
      targetId: this._targetId,
      ref,
      paths,
      ssrfPolicy: this.ssrfPolicy,
    });
  }

  /**
   * Arm a one-shot dialog handler (alert, confirm, prompt). Fire-and-forget:
   * returns immediately once the arm is registered. The dialog is handled in
   * the background when it fires.
   *
   * Call this BEFORE triggering the action that opens the dialog. The arm applies
   * to the current top-level document unless `frameRef` selects an iframe.
   *
   * @param opts - Dialog options (accept/dismiss, prompt text, timeout)
   *
   * @example
   * ```ts
   * await page.armDialog({ accept: true }); // registers the handler, returns immediately
   * await page.click('e5');                 // triggers confirm() — handled in background
   * ```
   */
  async armDialog(opts: DialogOptions): Promise<void> {
    assertKnownOptions('page.armDialog', opts);
    return armDialogViaPlaywright({
      cdpUrl: this.cdpUrl,
      targetId: this._targetId,
      accept: opts.accept,
      frameRef: opts.frameRef,
      expectedMessage: opts.expectedMessage,
      expectedType: opts.expectedType,
      promptText: opts.promptText,
      timeoutMs: opts.timeoutMs,
      ssrfPolicy: this.ssrfPolicy,
    });
  }

  /**
   * Register a persistent dialog handler for all dialogs (alert, confirm, prompt, beforeunload).
   *
   * Unlike `armDialog()` which handles a single expected dialog, `onDialog()` handles
   * every dialog that appears until cleared. This prevents unexpected dialogs from
   * blocking the page.
   *
   * The handler receives a `DialogEvent` with `accept()` and `dismiss()` methods.
   * If the handler throws or doesn't call either, the dialog is auto-dismissed.
   *
   * Pass `undefined` or `null` to clear the handler and restore default auto-dismiss.
   *
   * Note: `armDialog()` takes priority — if a one-shot handler is armed, it handles
   * the next dialog instead of the persistent handler.
   *
   * @param handler - Callback for dialog events, or `undefined`/`null` to clear
   *
   * @example
   * ```ts
   * // Accept all confirm dialogs, dismiss everything else
   * page.onDialog((event) => {
   *   if (event.type === 'confirm') event.accept();
   *   else event.dismiss();
   * });
   *
   * // Log and auto-accept all dialogs
   * page.onDialog(async (event) => {
   *   console.log(`Dialog: ${event.type} — ${event.message}`);
   *   await event.accept();
   * });
   *
   * // Clear the handler (restore default auto-dismiss)
   * page.onDialog(undefined);
   * ```
   */
  async onDialog(handler: DialogHandler | undefined | null): Promise<void> {
    return setDialogHandler({
      cdpUrl: this.cdpUrl,
      targetId: this._targetId,
      handler: handler ?? undefined,
      ssrfPolicy: this.ssrfPolicy,
    });
  }

  /**
   * Arm a one-shot file chooser handler. Two-phase API:
   *
   *   1. `await page.armFileUpload(...)` resolves once the filechooser listener
   *      is armed. Only then is it safe to trigger the picker.
   *   2. The returned `done` promise resolves after the files have been set on
   *      the chooser (or rejects on timeout or invalid paths).
   *
   * Files go only to a chooser opened by a document whose origin was in the page
   * when the upload was armed; any other chooser is dismissed and `done` rejects.
   *
   * The outer await closes a previously-present race where the listener was
   * registered after `armFileUpload` had already returned to the caller.
   *
   * @param paths - File paths to set when the chooser appears (empty to clear)
   * @param opts - Timeout options
   * @returns `{ done }` — `done` resolves when files are set
   *
   * @example
   * ```ts
   * const { done } = await page.armFileUpload(['/path/to/file.pdf']);
   * await page.click('e3'); // triggers file picker
   * await done;             // wait for files to be set
   * ```
   */
  async armFileUpload(paths?: string[], opts?: UploadOptions): Promise<{ done: Promise<void> }> {
    assertKnownOptions('page.armFileUpload', paths, opts);
    return armFileUploadViaPlaywright({
      cdpUrl: this.cdpUrl,
      targetId: this._targetId,
      paths,
      timeoutMs: opts?.timeoutMs,
      signal: opts?.signal,
      browserFilesystemLocal: opts?.browserFilesystemLocal,
      ssrfPolicy: this.ssrfPolicy,
    });
  }

  /**
   * Execute multiple browser actions in sequence.
   * If a target navigates or closes, the first action skipped as a result receives an error.
   *
   * @param actions - Array of actions to execute
   * @param opts - Options (stopOnError: stop on first failure, default true)
   * @returns An object with a `results` array of per-action outcomes
   */
  async batch(
    actions: BatchAction[],
    opts?: { stopOnError?: boolean; evaluateEnabled?: boolean; signal?: AbortSignal },
  ): Promise<{ results: BatchActionResult[] }> {
    assertKnownOptions('page.batch', actions, opts);
    return batchViaPlaywright({
      cdpUrl: this.cdpUrl,
      targetId: this._targetId,
      actions,
      stopOnError: opts?.stopOnError,
      evaluateEnabled: opts?.evaluateEnabled,
      signal: opts?.signal,
      ssrfPolicy: this.ssrfPolicy,
    });
  }

  // ── Keyboard ─────────────────────────────────────────────────

  /**
   * Press a keyboard key or key combination.
   *
   * Uses Playwright's key names. Supports combinations with `+`.
   *
   * @param key - Key to press (e.g. `'Enter'`, `'Tab'`, `'Control+a'`, `'Meta+c'`)
   * @param opts - Options (delayMs: hold time between keydown and keyup, up to 5000)
   *
   * @example
   * ```ts
   * await page.press('Enter');
   * await page.press('Control+a');
   * await page.press('Meta+Shift+p');
   * ```
   */
  async press(key: string, opts?: { delayMs?: number; signal?: AbortSignal }): Promise<ActionReceipt> {
    assertKnownOptions('page.press', key, opts);
    return pressKeyViaPlaywright({
      cdpUrl: this.cdpUrl,
      targetId: this._targetId,
      key,
      delayMs: opts?.delayMs,
      signal: opts?.signal,
      ssrfPolicy: this.ssrfPolicy,
    });
  }

  /**
   * Hold a key down until `keyUp(key)`, for shortcuts and games that read held keys.
   * Modifiers held this way apply to later `press()`, `mouseClick()` and `mouseDown()` calls.
   *
   * @example
   * ```ts
   * await page.keyDown('Shift');
   * await page.mouseClick(100, 200);
   * await page.keyUp('Shift');
   * ```
   */
  async keyDown(key: string, opts?: { signal?: AbortSignal }): Promise<ActionReceipt> {
    assertKnownOptions('page.keyDown', key, opts);
    return keyTransitionViaPlaywright({
      cdpUrl: this.cdpUrl,
      targetId: this._targetId,
      key,
      direction: 'down',
      signal: opts?.signal,
      ssrfPolicy: this.ssrfPolicy,
    });
  }

  /** Release a key held with `keyDown()`. */
  async keyUp(key: string, opts?: { signal?: AbortSignal }): Promise<ActionReceipt> {
    assertKnownOptions('page.keyUp', key, opts);
    return keyTransitionViaPlaywright({
      cdpUrl: this.cdpUrl,
      targetId: this._targetId,
      key,
      direction: 'up',
      signal: opts?.signal,
      ssrfPolicy: this.ssrfPolicy,
    });
  }

  /** Paste text into the focused editable control without simulating individual keystrokes. */
  async insertText(text: string, opts?: { signal?: AbortSignal }): Promise<ActionReceipt> {
    assertKnownOptions('page.insertText', text, opts);
    return insertTextViaPlaywright({
      cdpUrl: this.cdpUrl,
      targetId: this._targetId,
      text,
      signal: opts?.signal,
      ssrfPolicy: this.ssrfPolicy,
    });
  }

  /** Read visible article/main/body text, or a chosen selector, capped at 40,000 characters. */
  async text(opts?: {
    selector?: string;
    maxChars?: number;
    signal?: AbortSignal;
  }): Promise<{ text: string; truncated: boolean }> {
    assertKnownOptions('page.text', opts);
    return getPageTextViaPlaywright({
      ...opts,
      cdpUrl: this.cdpUrl,
      targetId: this._targetId,
      ssrfPolicy: this.ssrfPolicy,
    });
  }

  // ── Navigation ───────────────────────────────────────────────

  /**
   * Get the current URL of the page.
   */
  async url(): Promise<string> {
    const opts = { cdpUrl: this.cdpUrl, targetId: this._targetId, ssrfPolicy: this.ssrfPolicy };
    const page = await getPageForTargetId({ ...opts, bindDocument: true });
    return withPageDocumentRead({ ...opts, page, run: () => Promise.resolve(page.url()) });
  }

  /**
   * Get the page title.
   */
  async title(): Promise<string> {
    const opts = { cdpUrl: this.cdpUrl, targetId: this._targetId, ssrfPolicy: this.ssrfPolicy };
    const page = await getPageForTargetId({ ...opts, bindDocument: true });
    return withPageDocumentRead({ ...opts, page, run: () => page.title() });
  }

  /**
   * Navigate to a URL.
   *
   * @param url - The URL to navigate to
   * @param opts - Timeout options
   * @returns The final URL after navigation (may differ due to redirects)
   */
  async goto(url: string, opts?: { timeoutMs?: number }): Promise<{ url: string; download?: DownloadResult }> {
    assertKnownOptions('page.goto', url, opts);
    return navigateViaPlaywright({
      cdpUrl: this.cdpUrl,
      targetId: this._targetId,
      url,
      timeoutMs: opts?.timeoutMs,
      ssrfPolicy: this.ssrfPolicy,
    });
  }

  /**
   * Reload the current page.
   *
   * @param opts - Timeout options
   */
  async reload(opts?: { timeoutMs?: number }): Promise<void> {
    assertKnownOptions('page.reload', opts);
    await this.traverseHistory('reload', opts);
  }

  /**
   * Navigate back in browser history.
   *
   * @param opts - Timeout options
   */
  async goBack(opts?: { timeoutMs?: number }): Promise<void> {
    assertKnownOptions('page.goBack', opts);
    await this.traverseHistory('goBack', opts);
  }

  /**
   * Navigate forward in browser history.
   *
   * @param opts - Timeout options
   */
  async goForward(opts?: { timeoutMs?: number }): Promise<void> {
    assertKnownOptions('page.goForward', opts);
    await this.traverseHistory('goForward', opts);
  }

  private async traverseHistory(move: 'reload' | 'goBack' | 'goForward', opts?: { timeoutMs?: number }): Promise<void> {
    await traverseHistoryViaPlaywright({
      cdpUrl: this.cdpUrl,
      targetId: this._targetId,
      move,
      timeoutMs: normalizeTimeoutMs(opts?.timeoutMs, 20000),
      ssrfPolicy: this.ssrfPolicy,
    });
  }

  // ── Wait ─────────────────────────────────────────────────────

  /**
   * Wait for various conditions on the page.
   *
   * Multiple conditions can be specified — they are checked in order.
   *
   * @param opts - Wait conditions (text, URL, load state, selector, etc.)
   *
   * @example
   * ```ts
   * await page.waitFor({ loadState: 'networkidle' });
   * await page.waitFor({ text: 'Welcome back' });
   * await page.waitFor({ url: '**\/dashboard' });
   * await page.waitFor({ timeMs: 1000 }); // sleep
   * ```
   */
  async waitFor(opts: WaitOptions): Promise<void> {
    assertKnownOptions('page.waitFor', opts);
    return waitForViaPlaywright({
      cdpUrl: this.cdpUrl,
      targetId: this._targetId,
      ...opts,
      ssrfPolicy: this.ssrfPolicy,
    });
  }

  // ── Evaluate ─────────────────────────────────────────────────

  /**
   * Run JavaScript in the browser page context.
   *
   * The function string is evaluated in the browser's sandbox, not in Node.js.
   * Pass a `ref` to receive the element as the first argument.
   *
   * @param fn - JavaScript function body as a string
   * @param opts - Options (ref: scope evaluation to a specific element)
   * @returns The return value of the evaluated function
   *
   * @example
   * ```ts
   * const title = await page.evaluate('() => document.title');
   * const text = await page.evaluate('(el) => el.textContent', { ref: 'e1' });
   * const count = await page.evaluate('() => document.querySelectorAll("img").length');
   * ```
   */
  async evaluate(fn: string, opts?: { ref?: string; timeoutMs?: number; signal?: AbortSignal }): Promise<unknown> {
    assertKnownOptions('page.evaluate', fn, opts);
    return evaluateViaPlaywright({
      cdpUrl: this.cdpUrl,
      targetId: this._targetId,
      fn,
      ref: opts?.ref,
      timeoutMs: opts?.timeoutMs,
      signal: opts?.signal,
      ssrfPolicy: this.ssrfPolicy,
    });
  }

  /**
   * Run JavaScript in ALL frames on the page (including cross-origin iframes).
   *
   * Playwright can access cross-origin frames via CDP, bypassing the same-origin policy.
   * This is essential for filling payment iframes (Stripe, etc.).
   *
   * @param fn - JavaScript function body as a string
   * @param opts.timeoutMs - Total evaluation budget across all frames (default: 20 seconds)
   * @returns Array of results from each frame where evaluation succeeded
   *
   * @example
   * ```ts
   * const results = await page.evaluateInAllFrames(`() => {
   *   const el = document.querySelector('input[name="cardnumber"]');
   *   return el ? 'found' : null;
   * }`);
   * ```
   */
  async evaluateInAllFrames(fn: string, opts?: { timeoutMs?: number }): Promise<FrameEvalResult[]> {
    assertKnownOptions('page.evaluateInAllFrames', fn, opts);
    return evaluateInAllFramesViaPlaywright({
      cdpUrl: this.cdpUrl,
      targetId: this._targetId,
      fn,
      timeoutMs: opts?.timeoutMs,
      ssrfPolicy: this.ssrfPolicy,
    });
  }

  // ── Capture ──────────────────────────────────────────────────

  /**
   * Take a screenshot of the page or a specific element.
   *
   * @param opts - Screenshot options (fullPage, ref, element, type)
   * @returns PNG or JPEG image as a Buffer
   *
   * @example
   * ```ts
   * const screenshot = await page.screenshot();
   * const fullPage = await page.screenshot({ fullPage: true });
   * const element = await page.screenshot({ ref: 'e1' });
   * ```
   */
  async screenshot(opts?: ScreenshotOptions): Promise<Buffer> {
    assertKnownOptions('page.screenshot', opts);
    const result = await takeScreenshotViaPlaywright({
      cdpUrl: this.cdpUrl,
      targetId: this._targetId,
      fullPage: opts?.fullPage,
      ref: opts?.ref,
      element: opts?.element,
      type: opts?.type,
      timeoutMs: opts?.timeoutMs,
      signal: opts?.signal,
      ssrfPolicy: this.ssrfPolicy,
    });
    return result.buffer;
  }

  /**
   * Export the page as a PDF.
   *
   * Only works in headless mode. Throws when the export takes longer than
   * `timeoutMs` or the document is larger than `maxBytes`.
   *
   * @param opts - Options (timeoutMs, maxBytes)
   * @returns PDF document as a Buffer
   */
  async pdf(opts?: {
    /** Time allowed for the export in milliseconds. Default: `30000` (500–120000) */
    timeoutMs?: number;
    /** Largest PDF to return, in bytes. Default: `67108864` (64 MiB) */
    maxBytes?: number;
  }): Promise<Buffer> {
    assertKnownOptions('page.pdf', opts);
    const result = await pdfViaPlaywright({
      cdpUrl: this.cdpUrl,
      targetId: this._targetId,
      timeoutMs: opts?.timeoutMs,
      maxBytes: opts?.maxBytes,
      ssrfPolicy: this.ssrfPolicy,
    });
    return result.buffer;
  }

  /**
   * Take a screenshot with numbered labels overlaid on referenced elements.
   *
   * Useful for visual debugging — each ref gets a numbered badge and border.
   *
   * @param refs - Array of ref IDs to label
   * @param opts - Options (maxLabels: limit, type: image format)
   * @returns Screenshot buffer, label positions, and any skipped refs
   *
   * @example
   * ```ts
   * const { buffer, labels, skipped } = await page.screenshotWithLabels(['e1', 'e2', 'e3']);
   * fs.writeFileSync('labeled.png', buffer);
   * ```
   */
  async screenshotWithLabels(
    refs: string[],
    opts?: { maxLabels?: number; type?: 'png' | 'jpeg'; timeoutMs?: number },
  ): Promise<{
    buffer: Buffer;
    labels: { ref: string; index: number; box: { x: number; y: number; width: number; height: number } }[];
    skipped: string[];
  }> {
    assertKnownOptions('page.screenshotWithLabels', refs, opts);
    return screenshotWithLabelsViaPlaywright({
      cdpUrl: this.cdpUrl,
      targetId: this._targetId,
      refs,
      maxLabels: opts?.maxLabels,
      type: opts?.type,
      timeoutMs: opts?.timeoutMs,
      ssrfPolicy: this.ssrfPolicy,
    });
  }

  /**
   * Start recording a Playwright trace.
   *
   * Traces capture screenshots, DOM snapshots, and network activity.
   * Call `traceStop()` before the time and size limits to save the trace file.
   *
   * @param opts - Trace options (screenshots, snapshots, sources)
   */
  async traceStart(opts?: TraceStartOptions): Promise<void> {
    assertKnownOptions('page.traceStart', opts);
    return traceStartViaPlaywright({
      cdpUrl: this.cdpUrl,
      targetId: this._targetId,
      screenshots: opts?.screenshots,
      snapshots: opts?.snapshots,
      sources: opts?.sources,
      ssrfPolicy: this.ssrfPolicy,
    });
  }

  /**
   * Stop recording a trace and save it to a file.
   *
   * The path must be inside the output directories set with `allowedOutputRoots` at
   * `BrowserClaw.launch()` or `BrowserClaw.connect()` (default: `DEFAULT_DOWNLOAD_DIR`).
   *
   * @param path - File path to save the trace (e.g. `join(DEFAULT_DOWNLOAD_DIR, 'trace.zip')`)
   * @param opts - Options (allowedOutputRoots: narrow the output directories further for this call)
   */
  async traceStop(path: string, opts?: { allowedOutputRoots?: string[] }): Promise<void> {
    assertKnownOptions('page.traceStop', path, opts);
    return traceStopViaPlaywright({
      cdpUrl: this.cdpUrl,
      targetId: this._targetId,
      path,
      outputRoots: this.outputRoots,
      allowedOutputRoots: opts?.allowedOutputRoots,
      ssrfPolicy: this.ssrfPolicy,
    });
  }

  /**
   * Wait for a network response matching a URL pattern and return its body.
   *
   * Throws when the response, a redirect hop before it, or the address that served it
   * is outside the navigation policy.
   *
   * @param url - URL string or pattern to match
   * @param opts - Options (timeoutMs, maxChars)
   * @returns Response body, status, headers, and truncation info
   *
   * @example
   * ```ts
   * const resp = await page.responseBody('/api/data');
   * console.log(resp.status, resp.body);
   * ```
   */
  async responseBody(
    url: string,
    opts?: { timeoutMs?: number; maxChars?: number; signal?: AbortSignal },
  ): Promise<ResponseBodyResult> {
    assertKnownOptions('page.responseBody', url, opts);
    return responseBodyViaPlaywright({
      cdpUrl: this.cdpUrl,
      targetId: this._targetId,
      url,
      timeoutMs: opts?.timeoutMs,
      maxChars: opts?.maxChars,
      signal: opts?.signal,
      ssrfPolicy: this.ssrfPolicy,
    });
  }

  /**
   * Wait for a network request matching a URL pattern and return request + response details.
   *
   * Unlike `networkRequests()` which only captures metadata, this method captures
   * the full request body (POST data) and response body.
   *
   * Throws when the response, a redirect hop before it, or the address that served it
   * is outside the navigation policy.
   *
   * @param url - URL string or pattern to match (supports `*` wildcards and substring matching)
   * @param opts - Options (method filter, timeoutMs, maxChars for response body)
   * @returns Request method, postData, response status, and response body
   *
   * @example
   * ```ts
   * const reqPromise = page.waitForRequest('/api/submit', { method: 'POST' });
   * await page.click('e5'); // submit a form
   * const req = await reqPromise;
   * console.log(req.postData); // form body
   * console.log(req.status, req.responseBody); // response
   * ```
   */
  async waitForRequest(
    url: string,
    opts?: { method?: string; timeoutMs?: number; maxChars?: number },
  ): Promise<RequestResult> {
    assertKnownOptions('page.waitForRequest', url, opts);
    return waitForRequestViaPlaywright({
      cdpUrl: this.cdpUrl,
      targetId: this._targetId,
      url,
      method: opts?.method,
      timeoutMs: opts?.timeoutMs,
      maxChars: opts?.maxChars,
      ssrfPolicy: this.ssrfPolicy,
    });
  }

  /**
   * Get console messages captured from the page.
   *
   * Messages are buffered automatically. Use `level` to filter by minimum severity.
   *
   * @param opts - Filter options (level, clear)
   * @returns Array of captured console messages
   */
  async consoleLogs(opts?: { level?: string; clear?: boolean }): Promise<ConsoleMessage[]> {
    assertKnownOptions('page.consoleLogs', opts);
    return getConsoleMessagesViaPlaywright({
      cdpUrl: this.cdpUrl,
      targetId: this._targetId,
      level: opts?.level,
      clear: opts?.clear,
      ssrfPolicy: this.ssrfPolicy,
    });
  }

  /**
   * Get uncaught errors from the page.
   *
   * @param opts - Options (clear: reset the error buffer after reading)
   * @returns Array of captured page errors
   */
  async pageErrors(opts?: { clear?: boolean }): Promise<PageError[]> {
    assertKnownOptions('page.pageErrors', opts);
    const result = await getPageErrorsViaPlaywright({
      cdpUrl: this.cdpUrl,
      targetId: this._targetId,
      clear: opts?.clear,
      ssrfPolicy: this.ssrfPolicy,
    });
    return result.errors;
  }

  /**
   * Get network requests captured from the page.
   *
   * @param opts - Options (filter: URL substring match, clear: reset the buffer)
   * @returns Array of captured network requests
   *
   * @example
   * ```ts
   * const all = await page.networkRequests();
   * const apiCalls = await page.networkRequests({ filter: '/api/' });
   * const fresh = await page.networkRequests({ clear: true }); // read and clear
   * ```
   */
  async networkRequests(opts?: { filter?: string; clear?: boolean }): Promise<NetworkRequest[]> {
    assertKnownOptions('page.networkRequests', opts);
    const result = await getNetworkRequestsViaPlaywright({
      cdpUrl: this.cdpUrl,
      targetId: this._targetId,
      filter: opts?.filter,
      clear: opts?.clear,
      ssrfPolicy: this.ssrfPolicy,
    });
    return result.requests;
  }

  // ── Viewport ─────────────────────────────────────────────────

  /**
   * Resize the browser viewport.
   *
   * @param width - Viewport width in pixels
   * @param height - Viewport height in pixels
   */
  async resize(width: number, height: number, opts?: { signal?: AbortSignal }): Promise<void> {
    assertKnownOptions('page.resize', width, height, opts);
    return resizeViewportViaPlaywright({
      cdpUrl: this.cdpUrl,
      targetId: this._targetId,
      width,
      height,
      signal: opts?.signal,
      ssrfPolicy: this.ssrfPolicy,
    });
  }

  // ── Storage ──────────────────────────────────────────────────

  /**
   * Get all cookies for the current browser context.
   *
   * @returns Array of cookie objects
   */
  async cookies(): Promise<Awaited<ReturnType<BrowserContext['cookies']>>> {
    const result = await cookiesGetViaPlaywright({
      cdpUrl: this.cdpUrl,
      targetId: this._targetId,
      ssrfPolicy: this.ssrfPolicy,
    });
    return result.cookies;
  }

  /**
   * Set a cookie in the browser context.
   *
   * @param cookie - Cookie data (must include `name`, `value`, and either `url` or `domain`+`path`)
   *
   * @example
   * ```ts
   * await page.setCookie({
   *   name: 'token',
   *   value: 'abc123',
   *   url: 'https://demo.playwright.dev/todomvc',
   * });
   * ```
   */
  async setCookie(cookie: CookieData): Promise<void> {
    return cookiesSetViaPlaywright({
      cdpUrl: this.cdpUrl,
      targetId: this._targetId,
      cookie,
      ssrfPolicy: this.ssrfPolicy,
    });
  }

  /** Import cookies in bounded batches and report how many were accepted. */
  async setCookies(cookies: CookieData[], opts?: { signal?: AbortSignal }): Promise<{ added: number }> {
    assertKnownOptions('page.setCookies', cookies, opts);
    return cookiesSetManyViaPlaywright({
      cdpUrl: this.cdpUrl,
      targetId: this._targetId,
      cookies,
      signal: opts?.signal,
      ssrfPolicy: this.ssrfPolicy,
    });
  }

  /** Clear all cookies in the browser context. */
  async clearCookies(): Promise<void> {
    return cookiesClearViaPlaywright({ cdpUrl: this.cdpUrl, targetId: this._targetId, ssrfPolicy: this.ssrfPolicy });
  }

  /**
   * Get values from localStorage or sessionStorage.
   *
   * @param kind - `'local'` for localStorage, `'session'` for sessionStorage
   * @param key - Optional specific key to retrieve (returns all if omitted)
   * @param opts - Options (timeoutMs)
   * @returns Key-value map of storage entries
   */
  async storageGet(
    kind: StorageKind,
    key?: string,
    opts?: {
      /** Time allowed for the page to answer in milliseconds. Default: `8000` (500–60000) */
      timeoutMs?: number;
    },
  ): Promise<Record<string, string>> {
    assertKnownOptions('page.storageGet', kind, key, opts);
    const result = await storageGetViaPlaywright({
      cdpUrl: this.cdpUrl,
      targetId: this._targetId,
      kind,
      key,
      timeoutMs: opts?.timeoutMs,
      ssrfPolicy: this.ssrfPolicy,
    });
    return result.values;
  }

  /**
   * Set a value in localStorage or sessionStorage.
   *
   * @param kind - `'local'` for localStorage, `'session'` for sessionStorage
   * @param key - Storage key
   * @param value - Storage value
   * @param opts - Options (timeoutMs)
   */
  async storageSet(
    kind: StorageKind,
    key: string,
    value: string,
    opts?: {
      /** Time allowed for the page to answer in milliseconds. Default: `8000` (500–60000) */
      timeoutMs?: number;
    },
  ): Promise<void> {
    assertKnownOptions('page.storageSet', kind, key, value, opts);
    return storageSetViaPlaywright({
      cdpUrl: this.cdpUrl,
      targetId: this._targetId,
      kind,
      key,
      value,
      timeoutMs: opts?.timeoutMs,
      ssrfPolicy: this.ssrfPolicy,
    });
  }

  /**
   * Clear all entries in localStorage or sessionStorage.
   *
   * @param kind - `'local'` for localStorage, `'session'` for sessionStorage
   * @param opts - Options (timeoutMs)
   */
  async storageClear(
    kind: StorageKind,
    opts?: {
      /** Time allowed for the page to answer in milliseconds. Default: `8000` (500–60000) */
      timeoutMs?: number;
    },
  ): Promise<void> {
    assertKnownOptions('page.storageClear', kind, opts);
    return storageClearViaPlaywright({
      cdpUrl: this.cdpUrl,
      targetId: this._targetId,
      kind,
      timeoutMs: opts?.timeoutMs,
      ssrfPolicy: this.ssrfPolicy,
    });
  }

  // ── Downloads ───────────────────────────────────────────────

  /**
   * Click a ref and save the resulting file download.
   *
   * The path must be inside the output directories set with `allowedOutputRoots` at
   * `BrowserClaw.launch()` or `BrowserClaw.connect()` (default: `DEFAULT_DOWNLOAD_DIR`).
   *
   * @param ref - Ref ID of the element that triggers the download (or a `loc=…` locator hint)
   * @param path - Local file path to save the download to
   * @param opts - Options (timeoutMs, allowedOutputRoots: narrow the output directories further for this call)
   * @returns Download result with URL, suggested filename, and saved path
   *
   * @example
   * ```ts
   * const result = await page.download('e7', join(DEFAULT_DOWNLOAD_DIR, 'report.pdf'));
   * console.log(result.suggestedFilename); // 'report.pdf'
   * ```
   */
  async download(
    ref: string,
    path: string,
    opts?: { timeoutMs?: number; allowedOutputRoots?: string[]; signal?: AbortSignal },
  ): Promise<DownloadResult> {
    assertKnownOptions('page.download', ref, path, opts);
    return downloadViaPlaywright({
      cdpUrl: this.cdpUrl,
      targetId: this._targetId,
      ref,
      path,
      timeoutMs: opts?.timeoutMs,
      outputRoots: this.outputRoots,
      allowedOutputRoots: opts?.allowedOutputRoots,
      signal: opts?.signal,
      ssrfPolicy: this.ssrfPolicy,
    });
  }

  /**
   * Wait for the next download event (without clicking).
   *
   * Returns a promise — store it (don't await), trigger the download, then await it.
   *
   * Without `path` the file is saved under a unique name in `DEFAULT_DOWNLOAD_DIR`. A `path` must be inside the
   * output directories set with `allowedOutputRoots` at `BrowserClaw.launch()` or `BrowserClaw.connect()`.
   *
   * @param opts - Options (path: save location, timeoutMs, allowedOutputRoots: narrow the output directories further)
   * @returns Download result with URL, suggested filename, and saved path
   */
  async waitForDownload(opts?: {
    path?: string;
    timeoutMs?: number;
    allowedOutputRoots?: string[];
    signal?: AbortSignal;
  }): Promise<DownloadResult> {
    assertKnownOptions('page.waitForDownload', opts);
    return waitForDownloadViaPlaywright({
      cdpUrl: this.cdpUrl,
      targetId: this._targetId,
      path: opts?.path,
      timeoutMs: opts?.timeoutMs,
      outputRoots: this.outputRoots,
      allowedOutputRoots: opts?.allowedOutputRoots,
      signal: opts?.signal,
      ssrfPolicy: this.ssrfPolicy,
    });
  }

  // ── Emulation ───────────────────────────────────────────────

  /**
   * Set the browser to offline or online mode.
   *
   * @param offline - `true` to go offline, `false` to go online
   */
  async setOffline(offline: boolean): Promise<void> {
    return setOfflineViaPlaywright({
      cdpUrl: this.cdpUrl,
      targetId: this._targetId,
      offline,
      ssrfPolicy: this.ssrfPolicy,
    });
  }

  /**
   * Set extra HTTP headers for all requests.
   *
   * @param headers - Headers to add to every request
   *
   * @example
   * ```ts
   * await page.setExtraHeaders({ 'X-Custom': 'value' });
   * ```
   */
  async setExtraHeaders(headers: Record<string, string>): Promise<void> {
    return setExtraHTTPHeadersViaPlaywright({
      cdpUrl: this.cdpUrl,
      targetId: this._targetId,
      headers,
      ssrfPolicy: this.ssrfPolicy,
    });
  }

  /**
   * Set HTTP authentication credentials for one HTTP(S) origin in this browser context.
   *
   * @param opts - Username, password, and the explicit HTTP(S) origin allowed to receive them. Use `{ clear: true }` to remove the context credentials.
   */
  async setHttpCredentials(opts: HttpCredentials): Promise<void> {
    assertKnownOptions('page.setHttpCredentials', opts);
    return setHttpCredentialsViaPlaywright({
      cdpUrl: this.cdpUrl,
      targetId: this._targetId,
      username: opts.username,
      password: opts.password,
      origin: opts.origin,
      clear: opts.clear,
      ssrfPolicy: this.ssrfPolicy,
    });
  }

  /**
   * Emulate a geolocation.
   *
   * @param opts - Geolocation coordinates or `{ clear: true }` to clear
   *
   * @example
   * ```ts
   * await page.setGeolocation({ latitude: 48.8566, longitude: 2.3522 }); // Paris
   * await page.setGeolocation({ clear: true }); // reset
   * ```
   */
  async setGeolocation(opts: GeolocationOptions): Promise<void> {
    assertKnownOptions('page.setGeolocation', opts);
    return setGeolocationViaPlaywright({
      cdpUrl: this.cdpUrl,
      targetId: this._targetId,
      latitude: opts.latitude,
      longitude: opts.longitude,
      accuracy: opts.accuracy,
      origin: opts.origin,
      clear: opts.clear,
      ssrfPolicy: this.ssrfPolicy,
    });
  }

  /**
   * Emulate a preferred color scheme.
   *
   * @param opts - Color scheme options
   *
   * @example
   * ```ts
   * await page.emulateMedia({ colorScheme: 'dark' });
   * ```
   */
  async emulateMedia(opts: { colorScheme: ColorScheme }): Promise<void> {
    assertKnownOptions('page.emulateMedia', opts);
    return emulateMediaViaPlaywright({
      cdpUrl: this.cdpUrl,
      targetId: this._targetId,
      colorScheme: opts.colorScheme,
      ssrfPolicy: this.ssrfPolicy,
    });
  }

  /**
   * Override the browser locale.
   *
   * @param locale - BCP-47 locale string (e.g. `'fr-FR'`, `'ja-JP'`)
   */
  async setLocale(locale: string): Promise<void> {
    return setLocaleViaPlaywright({
      cdpUrl: this.cdpUrl,
      targetId: this._targetId,
      locale,
      ssrfPolicy: this.ssrfPolicy,
    });
  }

  /**
   * Override the browser timezone.
   *
   * @param timezoneId - IANA timezone ID (e.g. `'America/New_York'`, `'Asia/Tokyo'`)
   */
  async setTimezone(timezoneId: string): Promise<void> {
    return setTimezoneViaPlaywright({
      cdpUrl: this.cdpUrl,
      targetId: this._targetId,
      timezoneId,
      ssrfPolicy: this.ssrfPolicy,
    });
  }

  /**
   * Emulate a specific device (viewport + user agent).
   *
   * @param name - Playwright device name (e.g. `'iPhone 13'`, `'Pixel 5'`)
   *
   * @example
   * ```ts
   * await page.setDevice('iPhone 13');
   * ```
   */
  async setDevice(name: string, opts?: { signal?: AbortSignal }): Promise<void> {
    assertKnownOptions('page.setDevice', name, opts);
    return setDeviceViaPlaywright({
      cdpUrl: this.cdpUrl,
      targetId: this._targetId,
      name,
      signal: opts?.signal,
      ssrfPolicy: this.ssrfPolicy,
    });
  }

  // ── Anti-Bot ──────────────────────────────────────────────────

  /**
   * Detect whether the page is showing an anti-bot challenge
   * (Cloudflare, hCaptcha, reCAPTCHA, access-denied, rate-limit, etc.).
   *
   * Returns `null` if no challenge is detected.
   *
   * @example
   * ```ts
   * const challenge = await page.detectChallenge();
   * if (challenge) {
   *   console.log(challenge.kind);    // 'cloudflare-js'
   *   console.log(challenge.message); // 'Cloudflare JS challenge'
   * }
   * ```
   */
  async detectChallenge(): Promise<ChallengeInfo | null> {
    return detectChallengeViaPlaywright({ cdpUrl: this.cdpUrl, targetId: this._targetId, ssrfPolicy: this.ssrfPolicy });
  }

  /**
   * Wait for an anti-bot challenge to resolve on its own.
   *
   * Cloudflare JS challenges typically auto-resolve in ~5 seconds.
   * CAPTCHA challenges will only resolve if solved in a visible browser window.
   *
   * @param opts.timeoutMs - Maximum wait time (default: `15000`)
   * @param opts.pollMs - Poll interval (default: `500`)
   * @returns Whether the challenge resolved, and the remaining challenge info if not
   *
   * @example
   * ```ts
   * await page.goto('https://demo.playwright.dev/todomvc');
   * const challenge = await page.detectChallenge();
   * if (challenge?.kind === 'cloudflare-js') {
   *   const { resolved } = await page.waitForChallenge({ timeoutMs: 20000 });
   *   if (!resolved) throw new Error('Challenge did not resolve');
   * }
   * ```
   */
  async waitForChallenge(opts?: { timeoutMs?: number; pollMs?: number }): Promise<ChallengeWaitResult> {
    assertKnownOptions('page.waitForChallenge', opts);
    return waitForChallengeViaPlaywright({
      cdpUrl: this.cdpUrl,
      targetId: this._targetId,
      ssrfPolicy: this.ssrfPolicy,
      timeoutMs: opts?.timeoutMs,
      pollMs: opts?.pollMs,
    });
  }

  // ── Auth Health ──────────────────────────────────────────────

  /**
   * Check whether the current page session appears authenticated.
   *
   * Evaluates one or more rules against the page state. All rules must pass
   * for `authenticated` to be `true`. Returns per-rule details for debugging.
   *
   * @param rules - Array of auth check rules (url, cookie, selector, text, textGone, fn)
   * @returns Authentication status and per-rule check details
   *
   * @example
   * ```ts
   * // Check by URL and absence of login text
   * const result = await page.isAuthenticated([
   *   { url: '/dashboard' },
   *   { textGone: 'Sign in' },
   * ]);
   * if (!result.authenticated) {
   *   console.log('Auth failed:', result.checks.filter(c => !c.passed));
   * }
   *
   * // Check by cookie presence
   * const result = await page.isAuthenticated([{ cookie: 'session_id' }]);
   *
   * // Check with custom JS function
   * const result = await page.isAuthenticated([
   *   { fn: '() => !!document.querySelector("[data-user-id]")' },
   * ]);
   * ```
   */
  async isAuthenticated(rules: AuthCheckRule[]): Promise<AuthCheckResult> {
    if (!rules.length) return { authenticated: true, checks: [] };

    const page = await getRestoredPageForTarget({
      cdpUrl: this.cdpUrl,
      targetId: this._targetId,
      ssrfPolicy: this.ssrfPolicy,
    });
    const checks: AuthCheckDetail[] = [];

    // Pre-fetch body text once if any rule needs it, to avoid redundant evaluations
    const needsBodyText = rules.some((r) => r.text !== undefined || r.textGone !== undefined);
    let bodyText: string | null = null;
    if (needsBodyText) {
      try {
        const raw = await evaluateViaPlaywright({
          cdpUrl: this.cdpUrl,
          targetId: this._targetId,
          fn: '() => { const b = document.body; return b ? b.innerText : ""; }',
          ssrfPolicy: this.ssrfPolicy,
        });
        bodyText = typeof raw === 'string' ? raw : null;
      } catch (err) {
        console.warn(
          `[browserclaw] isAuthenticated body text fetch failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    for (const rule of rules) {
      if (rule.url !== undefined) {
        const currentUrl = page.url();
        const passed = currentUrl.includes(rule.url);
        checks.push({ rule: 'url', passed, detail: passed ? currentUrl : `expected "${rule.url}" in "${currentUrl}"` });
      }

      if (rule.cookie !== undefined) {
        const cookies = await page.context().cookies();
        const found = cookies.some((c) => c.name === rule.cookie && c.value !== '');
        checks.push({
          rule: 'cookie',
          passed: found,
          detail: found ? `cookie "${rule.cookie}" present` : `cookie "${rule.cookie}" missing or empty`,
        });
      }

      if (rule.selector !== undefined) {
        try {
          const count = await page.locator(rule.selector).count();
          const passed = count > 0;
          checks.push({
            rule: 'selector',
            passed,
            detail: passed ? `"${rule.selector}" found (${String(count)})` : `"${rule.selector}" not found`,
          });
        } catch (err) {
          console.warn(
            `[browserclaw] isAuthenticated selector check failed: ${err instanceof Error ? err.message : String(err)}`,
          );
          checks.push({ rule: 'selector', passed: false, detail: `"${rule.selector}" error during evaluation` });
        }
      }

      if (rule.text !== undefined || rule.textGone !== undefined) {
        if (rule.text !== undefined) {
          if (bodyText === null) {
            checks.push({ rule: 'text', passed: false, detail: `"${rule.text}" error during evaluation` });
          } else {
            const passed = bodyText.includes(rule.text);
            checks.push({
              rule: 'text',
              passed,
              detail: passed ? `"${rule.text}" found` : `"${rule.text}" not found in page text`,
            });
          }
        }

        if (rule.textGone !== undefined) {
          if (bodyText === null) {
            checks.push({ rule: 'textGone', passed: false, detail: `"${rule.textGone}" error during evaluation` });
          } else {
            const passed = !bodyText.includes(rule.textGone);
            checks.push({
              rule: 'textGone',
              passed,
              detail: passed ? `"${rule.textGone}" absent (good)` : `"${rule.textGone}" still present`,
            });
          }
        }
      }

      if (rule.fn !== undefined) {
        try {
          const result: unknown = await evaluateViaPlaywright({
            cdpUrl: this.cdpUrl,
            targetId: this._targetId,
            fn: rule.fn,
            ssrfPolicy: this.ssrfPolicy,
          });
          const passed = Boolean(result);
          checks.push({
            rule: 'fn',
            passed,
            detail: passed ? 'function returned truthy' : `function returned ${JSON.stringify(result)}`,
          });
        } catch (err) {
          checks.push({
            rule: 'fn',
            passed: false,
            detail: `function threw: ${err instanceof Error ? err.message : String(err)}`,
          });
        }
      }
    }

    return {
      authenticated: checks.length > 0 && checks.every((c) => c.passed),
      checks,
    };
  }

  // ── Playwright Escape Hatches ─────────────────────────────────

  /**
   * Get the underlying Playwright `Page` object for this tab.
   *
   * Use this when browserclaw's API doesn't cover your use case and you need
   * direct access to Playwright's full API (custom locator strategies,
   * frame manipulation, request interception, etc.).
   *
   * **Warning:** Modifications made via the raw Playwright page may conflict
   * with browserclaw's internal state (e.g. ref tracking). Use with care.
   *
   * @returns The Playwright `Page` instance
   *
   * @example
   * ```ts
   * const pwPage = await page.playwrightPage();
   *
   * // Use Playwright's full API directly
   * await pwPage.locator('.my-component').waitFor({ state: 'visible' });
   * await pwPage.route('**\/api/**', route => route.fulfill({ body: '{}' }));
   *
   * // Access frames
   * const frame = pwPage.frameLocator('#my-iframe');
   * ```
   */
  async playwrightPage(): Promise<Page> {
    return getRestoredPageForTarget({
      cdpUrl: this.cdpUrl,
      targetId: this._targetId,
      ssrfPolicy: this.ssrfPolicy,
    });
  }

  /**
   * Create a Playwright `Locator` for a CSS selector on this page.
   *
   * Convenience method that returns a Playwright locator without needing
   * to first obtain the Page object. Useful for one-off Playwright operations.
   *
   * @param selector - CSS selector or Playwright selector string
   * @returns A Playwright `Locator` instance
   *
   * @example
   * ```ts
   * const loc = await page.locator('.modal-dialog button.confirm');
   * await loc.waitFor({ state: 'visible' });
   * await loc.click();
   *
   * // Use Playwright selectors
   * const input = await page.locator('input[name="email"]');
   * await input.fill('test@acme.test');
   * ```
   */
  async locator(selector: string): Promise<Locator> {
    const pwPage = await getRestoredPageForTarget({
      cdpUrl: this.cdpUrl,
      targetId: this._targetId,
      ssrfPolicy: this.ssrfPolicy,
    });
    return pwPage.locator(selector);
  }
}

/**
 * Main entry point for browserclaw.
 *
 * Launch or connect to a browser, then open pages and automate them
 * using the snapshot + ref pattern.
 *
 * @example
 * ```ts
 * import { BrowserClaw } from 'browserclaw';
 *
 * const browser = await BrowserClaw.launch({ url: 'https://demo.playwright.dev/todomvc' });
 * const page = await browser.currentPage();
 *
 * const { snapshot, refs } = await page.snapshot();
 * console.log(snapshot); // AI-readable page tree
 * console.log(refs);     // { "e1": { role: "textbox", name: "What needs to be done?" }, ... }
 *
 * await page.click('e1');
 * await browser.stop();
 * ```
 */
export class BrowserClaw {
  private readonly cdpUrl: string;
  private readonly ssrfPolicy: SsrfPolicy | undefined;
  private readonly recordVideo: { dir: string; size?: { width: number; height: number } } | undefined;
  private readonly stealth: boolean;
  private readonly outputRoots: string[] | undefined;
  private chrome: RunningChrome | null;
  private readonly _telemetry: RunTelemetry;
  private readonly releaseConnection: () => Promise<boolean>;

  private constructor(
    cdpUrl: string,
    chrome: RunningChrome | null,
    telemetry: RunTelemetry,
    lease: ReturnType<typeof acquireBrowserConnectionLease>,
    ssrfPolicy?: SsrfPolicy,
    recordVideo?: { dir: string; size?: { width: number; height: number } },
    stealth = false,
    outputRoots?: string[],
    downloads?: DownloadBudget,
    traces?: TraceBudget,
  ) {
    this.cdpUrl = cdpUrl;
    this.chrome = chrome;
    this._telemetry = telemetry;
    this.ssrfPolicy = ssrfPolicy;
    this.recordVideo = recordVideo;
    this.stealth = stealth;
    this.outputRoots = outputRoots;
    this.releaseConnection = lease.release;
    retainOutputPublisher(lease.signal, outputRoots !== undefined && outputRoots.length > 0);
    bindConnectionOwner(this, {
      downloads,
      traces,
      endpoint: lease.endpoint,
      signal: lease.signal,
      cdpPolicy: chrome ? {} : (ssrfPolicy ?? {}),
    });
  }

  /**
   * Launch a new Chrome instance and connect to it.
   *
   * Automatically detects Chrome, Brave, Edge, or Chromium on the system.
   * Creates a dedicated browser profile to avoid conflicts with your daily browser.
   *
   * @param opts - Launch options (headless, executablePath, cdpPort, etc.)
   * @returns A connected BrowserClaw instance
   *
   * @example
   * ```ts
   * // Launch and navigate to a URL
   * const browser = await BrowserClaw.launch({ url: 'https://demo.playwright.dev/todomvc' });
   *
   * // Headless mode
   * const browser = await BrowserClaw.launch({ url: 'https://demo.playwright.dev/todomvc', headless: true });
   *
   * // Specific browser
   * const browser = await BrowserClaw.launch({
   *   url: 'https://demo.playwright.dev/todomvc',
   *   executablePath: '/usr/bin/google-chrome',
   * });
   * ```
   */
  static async launch(opts: LaunchOptions = {}): Promise<BrowserClaw> {
    assertKnownOptions('BrowserClaw.launch', opts);
    const downloads = createDownloadBudget(opts);
    const traces = createTraceBudget(opts);
    const outputRoots = opts.allowedOutputRoots?.map((root) => resolve(root));
    const startedAt = new Date().toISOString();
    const stealth = opts.stealth === true;
    const ssrfPolicy = structuredClone(
      // eslint-disable-next-line @typescript-eslint/no-deprecated
      opts.allowInternal === true
        ? { ...opts.ssrfPolicy, dangerouslyAllowPrivateNetwork: true }
        : (opts.ssrfPolicy ?? {}),
    );
    const chrome = await launchChrome(opts, ssrfPolicy);
    let releaseConnectionOnLaunchFailure: (() => Promise<boolean>) | undefined;
    try {
      const cdpUrl = chrome.cdpUrl;
      const lease = acquireBrowserConnectionLease(cdpUrl, {});
      releaseConnectionOnLaunchFailure = lease.release;
      // Once the launched browser is gone, its port can belong to any other local process.
      const releaseOnExit = (): void => {
        void lease.release(LAUNCHED_BROWSER_EXITED_MESSAGE).catch(() => undefined);
      };
      chrome.proc.once('exit', releaseOnExit);
      if (chrome.proc.exitCode !== null || chrome.proc.signalCode !== null)
        throw new Error(LAUNCHED_BROWSER_EXITED_MESSAGE);
      const connected = await connectBrowser(cdpUrl, undefined, undefined, { stealth }, undefined, 'own');
      lease.bind(connected.browser);
      const telemetry: RunTelemetry = {
        launchMs: chrome.launchMs,
        timestamps: { startedAt, launchedAt: new Date().toISOString() },
      };
      const browser = new BrowserClaw(
        cdpUrl,
        chrome,
        telemetry,
        lease,
        ssrfPolicy,
        opts.recordVideo,
        stealth,
        outputRoots,
        downloads,
        traces,
      );
      if (opts.url !== undefined && opts.url !== '') {
        const navT0 = Date.now();
        if (opts.recordVideo !== undefined) {
          // Playwright records video at the BrowserContext level, set when the context
          // is created. Chrome's initial blank tab lives in the default context, so
          // navigating it via currentPage().goto() would skip recording. Open a fresh
          // page (which goes through the recording context) and close the blank tab.
          const blankTargetId = await browser
            .currentPage()
            .then((p) => p.id)
            .catch(() => null);
          await browser.open(opts.url);
          if (blankTargetId !== null) {
            await browser.close(blankTargetId).catch(() => {
              /* best-effort cleanup */
            });
          }
        } else {
          const page = await browser.currentPage();
          await page.goto(opts.url);
        }
        telemetry.navMs = Date.now() - navT0;
        telemetry.timestamps.navigatedAt = new Date().toISOString();
      }
      return browser;
    } catch (err) {
      await releaseConnectionOnLaunchFailure?.().catch(() => undefined);
      await stopChrome(chrome).catch(() => {
        /* noop — best-effort cleanup */
      });
      throw err;
    }
  }

  /**
   * Connect to an already-running Chrome instance via its CDP endpoint.
   *
   * The Chrome instance must have been started with `--remote-debugging-port`.
   * By default, list trusted hosts in `ssrfPolicy.hostnameAllowlist` and expect
   * new workers to be blocked in managed HTML documents. Set `ssrfPolicy.blockWorkers`
   * to false only if the browser's network controls cover worker traffic.
   *
   * @param cdpUrl - CDP endpoint URL (e.g. `'http://localhost:9222'`)
   * @returns A connected BrowserClaw instance
   *
   * @example
   * ```ts
   * // Include the CDP gateway and the sites Chrome will visit.
   * const browser = await BrowserClaw.connect('https://chrome.example.com', {
   *   ssrfPolicy: { hostnameAllowlist: ['chrome.example.com', 'demo.playwright.dev'] },
   * });
   * const page = await browser.currentPage(); // the tab in front
   * await page.goto('https://demo.playwright.dev/todomvc'); // stays in that tab; browser.open(url) would add one
   * ```
   */
  static async connect(cdpUrl?: string, opts?: ConnectOptions): Promise<BrowserClaw> {
    assertKnownOptions('BrowserClaw.connect', cdpUrl, opts);
    const downloads = createDownloadBudget(opts);
    const traces = createTraceBudget(opts);
    const outputRoots = opts?.allowedOutputRoots?.map((root) => resolve(root));
    const startedAt = new Date().toISOString();
    const stealth = opts?.stealth === true;
    const connectT0 = Date.now();
    let resolvedUrl = cdpUrl;
    if (resolvedUrl === undefined || resolvedUrl.trim() === '') {
      if (opts?.authToken !== undefined) throw new Error('authToken requires an explicit CDP URL.');
      const discovered = await discoverChromeCdpUrl();
      if (discovered === null) {
        throw new Error(
          'No Chrome instance found on common CDP ports (9222-9226, 9229). Start Chrome with --remote-debugging-port=9222, or pass a CDP URL.',
        );
      }
      resolvedUrl = discovered;
    }
    /* eslint-disable @typescript-eslint/no-deprecated -- backward-compat bridge for allowInternal */
    const ssrfPolicy =
      opts?.allowInternal === true
        ? { ...opts.ssrfPolicy, dangerouslyAllowPrivateNetwork: true }
        : { ...opts?.ssrfPolicy, requireAllowlistedHostnames: opts?.ssrfPolicy?.requireAllowlistedHostnames ?? true };
    /* eslint-enable @typescript-eslint/no-deprecated */
    const lease = acquireBrowserConnectionLease(resolvedUrl, { authToken: opts?.authToken });
    try {
      if (!(await checkChromeReachability(resolvedUrl, 3000, opts?.authToken, ssrfPolicy))) {
        throw new Error(
          `Cannot connect to Chrome at ${describeCdpEndpointForError(resolvedUrl)}. Is Chrome running with --remote-debugging-port?`,
        );
      }
      const connected = await connectBrowser(resolvedUrl, opts?.authToken, ssrfPolicy, { stealth }, undefined, 'own');
      lease.bind(connected.browser);
      const telemetry: RunTelemetry = {
        connectMs: Date.now() - connectT0,
        timestamps: { startedAt, connectedAt: new Date().toISOString() },
      };
      return new BrowserClaw(
        resolvedUrl,
        null,
        telemetry,
        lease,
        ssrfPolicy,
        opts?.recordVideo,
        stealth,
        outputRoots,
        downloads,
        traces,
      );
    } catch (error) {
      await lease.release().catch(() => undefined);
      throw error;
    }
  }

  /**
   * Add a tab, load a URL in it and return its page handle.
   *
   * To load a URL in the tab that is already open, which is the usual case in
   * a browser you attached to with `connect()`, use `currentPage()` then
   * `page.goto(url)` instead: every `open()` leaves one more tab behind.
   *
   * @param url - URL to navigate to
   * @returns A CrawlPage for the new tab
   *
   * @example
   * ```ts
   * const second = await browser.open('https://demo.playwright.dev/svgtodo');
   * const { snapshot, refs } = await second.snapshot();
   * ```
   */
  async open(url: string): Promise<CrawlPage> {
    const tab = await createPageViaPlaywright({
      cdpUrl: this.cdpUrl,
      url,
      ssrfPolicy: this.ssrfPolicy,
      recordVideo: this.recordVideo,
      stealth: this.stealth,
    });
    return this.page(tab.targetId);
  }

  /**
   * Get a handle to the focused content tab, when Chrome can identify it.
   *
   * Content tabs take priority over blank and new-tab pages. Chrome reports the selected tab in each window.
   * When several windows qualify or tab metadata is unavailable, BrowserClaw uses the endpoint's recent tab order.
   * Indistinguishable tabs keep their existing order. Call `page.goto(url)`
   * to navigate the selected tab, or `browser.open(url)` to add a tab.
   *
   * @returns A handle to the selected tab
   */
  async currentPage(): Promise<CrawlPage> {
    const connectT0 = Date.now();
    await connectBrowser(this.cdpUrl, undefined, this.ssrfPolicy, { stealth: this.stealth });
    if (this._telemetry.connectMs === undefined) {
      this._telemetry.connectMs = Date.now() - connectT0;
      this._telemetry.timestamps.connectedAt = new Date().toISOString();
    }
    const tid = await resolveActiveTargetId(this.cdpUrl, { ssrfPolicy: this.ssrfPolicy });
    if (tid === null) throw new BrowserTabNotFoundError('No pages available. Use browser.open(url) to create a tab.');
    return this.page(tid);
  }

  /**
   * List all open tabs.
   *
   * A tab whose address the navigation policy blocks is listed with an empty title and URL.
   *
   * @returns Array of tab information objects
   */
  async tabs(): Promise<BrowserTab[]> {
    return listPagesViaPlaywright({ cdpUrl: this.cdpUrl, ssrfPolicy: this.ssrfPolicy });
  }

  /**
   * Wait for a tab matching the given criteria and return a page handle.
   *
   * Polls open tabs until one matches, then focuses it and returns a CrawlPage.
   * A tab whose address the navigation policy blocks never matches.
   *
   * @param opts - At least one nonempty URL or title substring (`urlContains`, `titleContains`), and an optional timeout
   * @returns A CrawlPage for the matched tab
   *
   * @example
   * ```ts
   * await page.click('e5'); // opens a new tab
   * const appPage = await browser.waitForTab({ urlContains: 'app-web' });
   * const { snapshot } = await appPage.snapshot();
   * ```
   */
  async waitForTab(opts: { urlContains?: string; titleContains?: string; timeoutMs?: number }): Promise<CrawlPage> {
    assertKnownOptions('browser.waitForTab', opts);
    const tab = await waitForTabViaPlaywright({
      cdpUrl: this.cdpUrl,
      urlContains: opts.urlContains,
      titleContains: opts.titleContains,
      timeoutMs: opts.timeoutMs,
      ssrfPolicy: this.ssrfPolicy,
    });
    await focusPageByTargetIdViaPlaywright({
      cdpUrl: this.cdpUrl,
      targetId: tab.targetId,
      ssrfPolicy: this.ssrfPolicy,
    });
    return this.page(tab.targetId);
  }

  /**
   * Bring a tab to the foreground.
   *
   * @param targetId - CDP target ID of the tab (from `tabs()` or `page.id`)
   */
  async focus(targetId: string): Promise<void> {
    await focusPageByTargetIdViaPlaywright({ cdpUrl: this.cdpUrl, targetId, ssrfPolicy: this.ssrfPolicy });
    if (process.platform === 'darwin' && this.chrome?.pid !== undefined) {
      await activateMacOsWindowByPid(this.chrome.pid);
    }
  }

  /**
   * Close a tab.
   *
   * @param targetId - CDP target ID of the tab to close
   */
  async close(targetId: string): Promise<void> {
    return closePageByTargetIdViaPlaywright({ cdpUrl: this.cdpUrl, targetId, ssrfPolicy: this.ssrfPolicy });
  }

  /**
   * Get a CrawlPage handle for a specific tab by its target ID.
   *
   * Unlike `open()`, this doesn't create a new tab — it wraps an existing one.
   *
   * @param targetId - CDP target ID of the tab
   * @returns CrawlPage for the specified tab
   */
  page(targetId: string): CrawlPage {
    return inheritConnectionOwner(this, new CrawlPage(this.cdpUrl, targetId, this.ssrfPolicy, this.outputRoots));
  }

  /** The CDP endpoint URL for this browser connection. */
  get url(): string {
    return this.cdpUrl;
  }

  /**
   * Stop the browser and clean up all resources.
   *
   * If the browser was launched by `BrowserClaw.launch()`, the Chrome process
   * will be terminated. If connected via `BrowserClaw.connect()`, its lease is
   * released; the shared Playwright adapter closes when the last handle stops.
   *
   * @param exitReason - Optional structured reason for stopping. One of: `'success'`, `'auth_failed'`, `'timeout'`, `'error'`, `'manual'`, `'nav_failed'`, `'crash'`, `'disconnected'`
   */
  async stop(exitReason?: ExitReason | (string & {})): Promise<void> {
    this._telemetry.timestamps.stoppedAt = new Date().toISOString();
    if (exitReason !== undefined) this._telemetry.exitReason = exitReason;
    try {
      try {
        const lastHandle = await this.releaseConnection();
        if (lastHandle) clearRecordingContext(this.cdpUrl);
      } finally {
        if (this.chrome) {
          clearRecordingContext(this.cdpUrl);
          await stopChrome(this.chrome);
          this.chrome = null;
        }
      }
      this._telemetry.cleanupOk = true;
    } catch (err) {
      this._telemetry.cleanupOk = false;
      throw err;
    }
  }

  /**
   * Get structured telemetry for this browser session.
   *
   * Returns timing data, timestamps, and exit information collected
   * throughout the session lifecycle. Useful for diagnosing startup
   * latency, auth failures, and cleanup issues in cron/unattended runs.
   *
   * @returns Telemetry envelope with launch/connect/nav timings and exit info
   *
   * @example
   * ```ts
   * const browser = await BrowserClaw.launch({ url: 'https://example.com' });
   * const page = await browser.currentPage();
   *
   * // ... do work ...
   *
   * const auth = await page.isAuthenticated([{ cookie: 'session' }]);
   * browser.recordAuthResult(auth.authenticated);
   *
   * await browser.stop(auth.authenticated ? 'success' : 'auth_failed');
   * console.log(browser.telemetry());
   * // { launchMs: 1823, connectMs: 45, navMs: 620, authOk: true,
   * //   exitReason: 'success', cleanupOk: true, timestamps: { ... } }
   * ```
   */
  telemetry(): Readonly<RunTelemetry> {
    return this._telemetry;
  }

  /**
   * Record the result of an authentication check in the telemetry envelope.
   *
   * @param ok - Whether authentication was successful
   */
  recordAuthResult(ok: boolean): void {
    this._telemetry.authOk = ok;
  }
}

scopeConnectionOperations(CrawlPage.prototype);
scopeConnectionOperations(BrowserClaw.prototype, ['stop']);
