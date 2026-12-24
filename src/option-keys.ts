// Adapted from ego lite (MIT): package/ego-browser/src/public-api-schema.ts
import { MAX_BATCH_DEPTH } from './actions/batch.js';
import type { BatchAction } from './actions/batch.js';
import type { UploadOptions } from './actions/upload-files.js';
import type { BrowserClaw, CrawlPage } from './browser.js';
import { UnknownOptionError } from './errors.js';
import type {
  ClickOptions,
  ConnectOptions,
  DialogOptions,
  FormField,
  GeolocationOptions,
  HttpCredentials,
  LaunchOptions,
  MouseButtonOptions,
  MouseMoveOptions,
  MouseWheelOptions,
  ScreenshotOptions,
  SelectOptions,
  SnapshotOptions,
  SsrfPolicy,
  TraceStartOptions,
  TypeOptions,
  WaitOptions,
} from './types.js';

type OptionKeys<T> = { readonly [K in keyof Required<T>]: undefined extends T[K] ? '?' : '' };

export type KeyMarkers = Readonly<Record<string, '?' | ''>>;

export type OptionCheck =
  | { readonly keys: KeyMarkers; readonly nested?: Readonly<Record<string, OptionCheck>> }
  | { readonly each: OptionCheck }
  | { readonly batch: true };

export interface OptionSpec {
  readonly call: string;
  readonly args: readonly (OptionCheck | null)[];
}

type Opts<C, M extends keyof C, I extends number> = C[M] extends (...args: infer P) => unknown
  ? NonNullable<P[I]>
  : never;
type PageOpts<M extends keyof CrawlPage, I extends number> = Opts<CrawlPage, M, I>;
type BrowserOpts<M extends keyof BrowserClaw, I extends number> = Opts<BrowserClaw, M, I>;

function keys<T>(markers: OptionKeys<T>, nested?: Partial<Record<keyof T, OptionCheck>>): OptionCheck {
  return nested === undefined ? { keys: markers } : { keys: markers, nested: nested as Record<string, OptionCheck> };
}

const each = (check: OptionCheck): OptionCheck => ({ each: check });
const BATCH: OptionCheck = { batch: true };

type BatchKind = BatchAction['kind'];
type VariantOf<A, K> = A extends { kind: infer Kind } ? (K extends Kind ? A : never) : never;
type BatchVariant<K extends BatchKind> = VariantOf<BatchAction, K>;
type BatchFillField = BatchVariant<'fill'>['fields'][number];

const SSRF_POLICY_KEYS: OptionKeys<SsrfPolicy> = {
  dangerouslyAllowPrivateNetwork: '?',
  allowPrivateNetwork: '?',
  allowedHostnames: '?',
  hostnameAllowlist: '?',
  blockedHostnames: '?',
  requireAllowlistedHostnames: '?',
  blockWorkers: '?',
  allowRfc2544BenchmarkRange: '?',
  allowIpv6UniqueLocalRange: '?',
};

const FORM_FIELD_KEYS: OptionKeys<FormField> & OptionKeys<BatchFillField> = { ref: '', type: '?', value: '?' };

const CLICK_KEYS: OptionKeys<ClickOptions> = {
  doubleClick: '?',
  button: '?',
  modifiers: '?',
  delayMs: '?',
  timeoutMs: '?',
  force: '?',
  signal: '?',
};

const UPLOAD_KEYS: OptionKeys<UploadOptions> = { timeoutMs: '?', signal: '?', browserFilesystemLocal: '?' };

const MOUSE_BUTTON_KEYS: OptionKeys<MouseButtonOptions> = { button: '?', clickCount: '?', signal: '?' };

const KEY_TRANSITION_KEYS: OptionKeys<PageOpts<'keyDown', 1>> & OptionKeys<PageOpts<'keyUp', 1>> = { signal: '?' };

const HISTORY_KEYS: OptionKeys<PageOpts<'reload', 0>> &
  OptionKeys<PageOpts<'goBack', 0>> &
  OptionKeys<PageOpts<'goForward', 0>> = { timeoutMs: '?' };

export const BATCH_ACTION_KEYS: { readonly [K in BatchKind]: OptionKeys<BatchVariant<K>> } = {
  mouseClick: {
    kind: '',
    x: '',
    y: '',
    button: '?',
    clickCount: '?',
    delayMs: '?',
    targetId: '?',
    signal: '?',
  },
  mouseMove: { kind: '', x: '', y: '', steps: '?', targetId: '?', signal: '?' },
  mouseDown: { kind: '', button: '?', clickCount: '?', targetId: '?', signal: '?' },
  mouseUp: { kind: '', button: '?', clickCount: '?', targetId: '?', signal: '?' },
  mouseWheel: { kind: '', deltaX: '', deltaY: '', x: '?', y: '?', targetId: '?', signal: '?' },
  keyDown: { kind: '', key: '', targetId: '?', signal: '?' },
  keyUp: { kind: '', key: '', targetId: '?', signal: '?' },
  click: {
    kind: '',
    ref: '?',
    selector: '?',
    targetId: '?',
    doubleClick: '?',
    button: '?',
    modifiers: '?',
    delayMs: '?',
    timeoutMs: '?',
  },
  type: {
    kind: '',
    ref: '?',
    selector: '?',
    text: '',
    targetId: '?',
    submit: '?',
    slowly: '?',
    timeoutMs: '?',
  },
  press: { kind: '', key: '', targetId: '?', delayMs: '?', signal: '?' },
  insertText: { kind: '', text: '', targetId: '?', signal: '?' },
  hover: { kind: '', ref: '?', selector: '?', targetId: '?', timeoutMs: '?' },
  scrollIntoView: { kind: '', ref: '?', selector: '?', targetId: '?', timeoutMs: '?' },
  drag: {
    kind: '',
    startRef: '?',
    startSelector: '?',
    endRef: '?',
    endSelector: '?',
    targetId: '?',
    timeoutMs: '?',
  },
  select: { kind: '', ref: '?', selector: '?', values: '', targetId: '?', timeoutMs: '?' },
  fill: { kind: '', fields: '', targetId: '?', timeoutMs: '?' },
  resize: { kind: '', width: '', height: '', targetId: '?' },
  wait: {
    kind: '',
    timeMs: '?',
    text: '?',
    textGone: '?',
    selector: '?',
    state: '?',
    url: '?',
    loadState: '?',
    fn: '?',
    arg: '?',
    signal: '?',
    targetId: '?',
    timeoutMs: '?',
  },
  evaluate: { kind: '', fn: '', ref: '?', targetId: '?', timeoutMs: '?' },
  close: { kind: '', targetId: '?' },
  batch: { kind: '', actions: '', targetId: '?', stopOnError: '?' },
};

const BATCH_ACTION_NESTED: { readonly [K in BatchKind]?: Partial<Record<keyof BatchVariant<K>, OptionCheck>> } = {
  fill: { fields: each({ keys: FORM_FIELD_KEYS }) },
  batch: { actions: BATCH },
};

export const OPTION_SPECS = {
  'page.refreshTargetId': {
    call: 'page.refreshTargetId(options?)',
    args: [keys<PageOpts<'refreshTargetId', 0>>({ fallback: '?' })],
  },
  'page.snapshot': {
    call: 'page.snapshot(options?)',
    args: [
      keys<SnapshotOptions>({
        signal: '?',
        interactive: '?',
        compact: '?',
        maxDepth: '?',
        limit: '?',
        maxChars: '?',
        selector: '?',
        frameSelector: '?',
        mode: '?',
        timeoutMs: '?',
        refsMode: '?',
        waitForHydration: '?',
        minInteractiveRefs: '?',
        scope: '?',
        root: '?',
        locators: '?',
      }),
    ],
  },
  'page.ariaSnapshot': {
    call: 'page.ariaSnapshot(options?)',
    args: [keys<PageOpts<'ariaSnapshot', 0>>({ limit: '?', timeoutMs: '?', signal: '?' })],
  },
  'page.click': { call: 'page.click(ref, options?)', args: [null, { keys: CLICK_KEYS }] },
  'page.clickBySelector': { call: 'page.clickBySelector(selector, options?)', args: [null, { keys: CLICK_KEYS }] },
  'page.mouseClick': {
    call: 'page.mouseClick(x, y, options?)',
    args: [null, null, keys<PageOpts<'mouseClick', 2>>({ button: '?', clickCount: '?', delayMs: '?', signal: '?' })],
  },
  'page.mouseMove': {
    call: 'page.mouseMove(x, y, options?)',
    args: [null, null, keys<MouseMoveOptions>({ steps: '?', signal: '?' })],
  },
  'page.mouseDown': { call: 'page.mouseDown(options?)', args: [{ keys: MOUSE_BUTTON_KEYS }] },
  'page.mouseUp': { call: 'page.mouseUp(options?)', args: [{ keys: MOUSE_BUTTON_KEYS }] },
  'page.mouseWheel': {
    call: 'page.mouseWheel(deltaX, deltaY, options?)',
    args: [null, null, keys<MouseWheelOptions>({ x: '?', y: '?', signal: '?' })],
  },
  'page.pressAndHold': {
    call: 'page.pressAndHold(x, y, options?)',
    args: [null, null, keys<PageOpts<'pressAndHold', 2>>({ delay: '?', holdMs: '?', signal: '?' })],
  },
  'page.clickByText': {
    call: 'page.clickByText(text, options?)',
    args: [
      null,
      keys<PageOpts<'clickByText', 1>>({ exact: '?', index: '?', button: '?', modifiers: '?', timeoutMs: '?' }),
    ],
  },
  'page.clickByRole': {
    call: 'page.clickByRole(role, name?, options?)',
    args: [null, null, keys<PageOpts<'clickByRole', 2>>({ index: '?', button: '?', modifiers: '?', timeoutMs: '?' })],
  },
  'page.type': {
    call: 'page.type(ref, text, options?)',
    args: [null, null, keys<TypeOptions>({ signal: '?', submit: '?', slowly: '?', timeoutMs: '?' })],
  },
  'page.hover': {
    call: 'page.hover(ref, options?)',
    args: [null, keys<PageOpts<'hover', 1>>({ timeoutMs: '?', signal: '?' })],
  },
  'page.select': {
    call: 'page.select(ref, values, options?)',
    args: [null, null, keys<SelectOptions>({ timeoutMs: '?', signal: '?' })],
  },
  'page.drag': {
    call: 'page.drag(startRef, endRef, options?)',
    args: [null, null, keys<PageOpts<'drag', 2>>({ timeoutMs: '?', signal: '?' })],
  },
  'page.fill': {
    call: 'page.fill(fields, options?)',
    args: [each({ keys: FORM_FIELD_KEYS }), keys<PageOpts<'fill', 1>>({ signal: '?' })],
  },
  'page.scrollIntoView': {
    call: 'page.scrollIntoView(ref, options?)',
    args: [null, keys<PageOpts<'scrollIntoView', 1>>({ timeoutMs: '?', signal: '?' })],
  },
  'page.uploadFile': { call: 'page.uploadFile(ref, paths, options?)', args: [null, null, { keys: UPLOAD_KEYS }] },
  'page.upload': { call: 'page.upload(ref, paths, options?)', args: [null, null, { keys: UPLOAD_KEYS }] },
  'page.armDialog': {
    call: 'page.armDialog(options)',
    args: [
      keys<DialogOptions>({
        accept: '',
        frameRef: '?',
        expectedMessage: '?',
        expectedType: '?',
        promptText: '?',
        timeoutMs: '?',
      }),
    ],
  },
  'page.armFileUpload': { call: 'page.armFileUpload(paths?, options?)', args: [null, { keys: UPLOAD_KEYS }] },
  'page.batch': {
    call: 'page.batch(actions, options?)',
    args: [BATCH, keys<PageOpts<'batch', 1>>({ stopOnError: '?', evaluateEnabled: '?', signal: '?' })],
  },
  'page.press': {
    call: 'page.press(key, options?)',
    args: [null, keys<PageOpts<'press', 1>>({ delayMs: '?', signal: '?' })],
  },
  'page.keyDown': { call: 'page.keyDown(key, options?)', args: [null, { keys: KEY_TRANSITION_KEYS }] },
  'page.keyUp': { call: 'page.keyUp(key, options?)', args: [null, { keys: KEY_TRANSITION_KEYS }] },
  'page.insertText': {
    call: 'page.insertText(text, options?)',
    args: [null, keys<PageOpts<'insertText', 1>>({ signal: '?' })],
  },
  'page.text': {
    call: 'page.text(options?)',
    args: [keys<PageOpts<'text', 0>>({ selector: '?', maxChars: '?', signal: '?' })],
  },
  'page.goto': { call: 'page.goto(url, options?)', args: [null, keys<PageOpts<'goto', 1>>({ timeoutMs: '?' })] },
  'page.reload': { call: 'page.reload(options?)', args: [{ keys: HISTORY_KEYS }] },
  'page.goBack': { call: 'page.goBack(options?)', args: [{ keys: HISTORY_KEYS }] },
  'page.goForward': { call: 'page.goForward(options?)', args: [{ keys: HISTORY_KEYS }] },
  'page.waitFor': {
    call: 'page.waitFor(options)',
    args: [
      keys<WaitOptions>({
        timeMs: '?',
        text: '?',
        textGone: '?',
        selector: '?',
        state: '?',
        url: '?',
        loadState: '?',
        fn: '?',
        arg: '?',
        timeoutMs: '?',
        signal: '?',
      }),
    ],
  },
  'page.evaluate': {
    call: 'page.evaluate(fn, options?)',
    args: [null, keys<PageOpts<'evaluate', 1>>({ ref: '?', timeoutMs: '?', signal: '?' })],
  },
  'page.evaluateInAllFrames': {
    call: 'page.evaluateInAllFrames(fn, options?)',
    args: [null, keys<PageOpts<'evaluateInAllFrames', 1>>({ timeoutMs: '?' })],
  },
  'page.screenshot': {
    call: 'page.screenshot(options?)',
    args: [
      keys<ScreenshotOptions>({
        fullPage: '?',
        ref: '?',
        element: '?',
        type: '?',
        labels: '?',
        timeoutMs: '?',
        signal: '?',
      }),
    ],
  },
  'page.screenshotWithLabels': {
    call: 'page.screenshotWithLabels(refs, options?)',
    args: [null, keys<PageOpts<'screenshotWithLabels', 1>>({ maxLabels: '?', type: '?', timeoutMs: '?' })],
  },
  'page.pdf': {
    call: 'page.pdf(options?)',
    args: [keys<PageOpts<'pdf', 0>>({ timeoutMs: '?', maxBytes: '?' })],
  },
  'page.traceStart': {
    call: 'page.traceStart(options?)',
    args: [keys<TraceStartOptions>({ screenshots: '?', snapshots: '?', sources: '?' })],
  },
  'page.traceStop': {
    call: 'page.traceStop(path, options?)',
    args: [null, keys<PageOpts<'traceStop', 1>>({ allowedOutputRoots: '?' })],
  },
  'page.responseBody': {
    call: 'page.responseBody(url, options?)',
    args: [null, keys<PageOpts<'responseBody', 1>>({ timeoutMs: '?', maxChars: '?', signal: '?' })],
  },
  'page.waitForRequest': {
    call: 'page.waitForRequest(url, options?)',
    args: [null, keys<PageOpts<'waitForRequest', 1>>({ method: '?', timeoutMs: '?', maxChars: '?' })],
  },
  'page.consoleLogs': {
    call: 'page.consoleLogs(options?)',
    args: [keys<PageOpts<'consoleLogs', 0>>({ level: '?', clear: '?' })],
  },
  'page.pageErrors': { call: 'page.pageErrors(options?)', args: [keys<PageOpts<'pageErrors', 0>>({ clear: '?' })] },
  'page.networkRequests': {
    call: 'page.networkRequests(options?)',
    args: [keys<PageOpts<'networkRequests', 0>>({ filter: '?', clear: '?' })],
  },
  'page.resize': {
    call: 'page.resize(width, height, options?)',
    args: [null, null, keys<PageOpts<'resize', 2>>({ signal: '?' })],
  },
  'page.setCookies': {
    call: 'page.setCookies(cookies, options?)',
    args: [null, keys<PageOpts<'setCookies', 1>>({ signal: '?' })],
  },
  'page.storageGet': {
    call: 'page.storageGet(kind, key?, options?)',
    args: [null, null, keys<PageOpts<'storageGet', 2>>({ timeoutMs: '?' })],
  },
  'page.storageSet': {
    call: 'page.storageSet(kind, key, value, options?)',
    args: [null, null, null, keys<PageOpts<'storageSet', 3>>({ timeoutMs: '?' })],
  },
  'page.storageClear': {
    call: 'page.storageClear(kind, options?)',
    args: [null, keys<PageOpts<'storageClear', 1>>({ timeoutMs: '?' })],
  },
  'page.download': {
    call: 'page.download(ref, path, options?)',
    args: [null, null, keys<PageOpts<'download', 2>>({ timeoutMs: '?', allowedOutputRoots: '?', signal: '?' })],
  },
  'page.waitForDownload': {
    call: 'page.waitForDownload(options?)',
    args: [keys<PageOpts<'waitForDownload', 0>>({ path: '?', timeoutMs: '?', allowedOutputRoots: '?', signal: '?' })],
  },
  'page.setHttpCredentials': {
    call: 'page.setHttpCredentials(options)',
    args: [
      keys<Pick<HttpCredentials, keyof HttpCredentials>>({ username: '?', password: '?', origin: '?', clear: '?' }),
    ],
  },
  'page.setGeolocation': {
    call: 'page.setGeolocation(options)',
    args: [keys<GeolocationOptions>({ latitude: '?', longitude: '?', accuracy: '?', origin: '?', clear: '?' })],
  },
  'page.emulateMedia': {
    call: 'page.emulateMedia(options)',
    args: [keys<PageOpts<'emulateMedia', 0>>({ colorScheme: '' })],
  },
  'page.setDevice': {
    call: 'page.setDevice(name, options?)',
    args: [null, keys<PageOpts<'setDevice', 1>>({ signal: '?' })],
  },
  'page.waitForChallenge': {
    call: 'page.waitForChallenge(options?)',
    args: [keys<PageOpts<'waitForChallenge', 0>>({ timeoutMs: '?', pollMs: '?' })],
  },
  'BrowserClaw.launch': {
    call: 'BrowserClaw.launch(options?)',
    args: [
      keys<LaunchOptions>(
        {
          url: '?',
          headless: '?',
          executablePath: '?',
          cdpPort: '?',
          noSandbox: '?',
          userDataDir: '?',
          profileName: '?',
          profileColor: '?',
          chromeArgs: '?',
          ignoreHTTPSErrors: '?',
          ciDefaults: '?',
          stealth: '?',
          isolated: '?',
          ssrfPolicy: '?',
          allowInternal: '?',
          recordVideo: '?',
          allowedOutputRoots: '?',
          maxDownloadBytes: '?',
          maxTotalDownloadBytes: '?',
          maxTraceDurationMs: '?',
          maxTraceBytes: '?',
          maxTotalTraceBytes: '?',
        },
        { ssrfPolicy: { keys: SSRF_POLICY_KEYS } },
      ),
    ],
  },
  'BrowserClaw.connect': {
    call: 'BrowserClaw.connect(cdpUrl?, options?)',
    args: [
      null,
      keys<ConnectOptions>(
        {
          ssrfPolicy: '?',
          allowInternal: '?',
          authToken: '?',
          recordVideo: '?',
          stealth: '?',
          allowedOutputRoots: '?',
          maxDownloadBytes: '?',
          maxTotalDownloadBytes: '?',
          maxTraceDurationMs: '?',
          maxTraceBytes: '?',
          maxTotalTraceBytes: '?',
        },
        { ssrfPolicy: { keys: SSRF_POLICY_KEYS } },
      ),
    ],
  },
  'browser.waitForTab': {
    call: 'browser.waitForTab(options)',
    args: [keys<BrowserOpts<'waitForTab', 0>>({ urlContains: '?', titleContains: '?', timeoutMs: '?' })],
  },
} as const satisfies Readonly<Record<string, OptionSpec>>;

export type OptionApi = keyof typeof OPTION_SPECS;

interface Location {
  readonly path: string;
  readonly label: string;
}

interface Finding {
  readonly key: string;
  readonly clause: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function shape(markers: KeyMarkers): string {
  return `{ ${Object.entries(markers)
    .map(([key, marker]) => `${key}${marker}`)
    .join(', ')} }`;
}

const join = (path: string, key: string): string => (path === '' ? key : `${path}.${key}`);

function inspect(
  check: OptionCheck,
  value: unknown,
  at: Location,
  clause: (markers: KeyMarkers) => string,
  found: Finding[],
  depth: number,
): void {
  if ('keys' in check) {
    if (!isPlainObject(value)) return;
    for (const key of Object.keys(value)) {
      const child = value[key];
      if (!Object.hasOwn(check.keys, key)) {
        if (child !== undefined) found.push({ key: join(at.path, key), clause: clause(check.keys) });
        continue;
      }
      const nested = check.nested?.[key];
      if (nested !== undefined) {
        const path = join(at.path, key);
        inspect(nested, child, { path, label: path }, (m) => `${path}: ${shape(m)}`, found, depth);
      }
    }
    return;
  }
  if (!Array.isArray(value)) return;
  if ('each' in check) {
    const label = `${at.label}[i]`;
    value.forEach((element: unknown, index) => {
      inspect(
        check.each,
        element,
        { path: `${at.path}[${String(index)}]`, label },
        (m) => `${label}: ${shape(m)}`,
        found,
        depth,
      );
    });
    return;
  }
  if (depth > MAX_BATCH_DEPTH) return;
  value.forEach((action: unknown, index) => {
    if (!isPlainObject(action) || typeof action.kind !== 'string' || !Object.hasOwn(BATCH_ACTION_KEYS, action.kind))
      return;
    const kind = action.kind as BatchKind;
    const path = `${at.path}[${String(index)}]`;
    const label = `${path} (kind "${kind}")`;
    const nested = BATCH_ACTION_NESTED[kind] as Readonly<Record<string, OptionCheck>> | undefined;
    inspect(
      { keys: BATCH_ACTION_KEYS[kind], nested },
      action,
      { path, label: path },
      (m) => `${label}: ${shape(m)}`,
      found,
      depth + 1,
    );
  });
}

function paramNames(call: string): string[] {
  const inner = call.slice(call.indexOf('(') + 1, call.lastIndexOf(')'));
  return inner === '' ? [] : inner.split(', ');
}

export function assertKnownOptions(api: OptionApi, ...args: readonly unknown[]): void {
  const spec: OptionSpec = OPTION_SPECS[api];
  const found: Finding[] = [];
  spec.args.forEach((check, index) => {
    if (check === null) return;
    const name = (paramNames(spec.call)[index] ?? `arg${String(index)}`).replace(/\?$/, '');
    const topLevel = (markers: KeyMarkers): string =>
      `${api}(${paramNames(spec.call)
        .map((param, i) => (i === index ? shape(markers) : param))
        .join(', ')})`;
    const at = 'keys' in check ? { path: '', label: '' } : { path: name, label: name };
    inspect(check, args[index], at, topLevel, found, 0);
  });
  if (found.length === 0) return;
  const clauses = [...new Set(found.map((f) => f.clause))];
  throw new UnknownOptionError({ api, options: found.map((f) => f.key), expected: clauses.join('; ') });
}
