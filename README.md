<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo-tagline-dark.png" />
    <img src="assets/logo-tagline.png" alt="browserclaw: efficient browsing for AI agents" width="480" />
  </picture>
</p>

<p align="center">
  <b>Snapshot in, ref out.</b> browserclaw turns any page into text with numbered refs.<br />
  Your agent picks a ref, and browserclaw clicks or types on exactly that element.<br />
  A fraction of the tokens of a screenshot, with no vision model and no selectors.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/browserclaw"><img src="https://img.shields.io/npm/v/browserclaw.svg" alt="npm version" /></a>
  <a href="https://www.npmjs.com/package/browserclaw"><img src="https://img.shields.io/npm/dw/browserclaw" alt="npm downloads" /></a>
  <a href="https://github.com/idan-rubin/browserclaw/actions/workflows/ci.yml"><img src="https://github.com/idan-rubin/browserclaw/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT" /></a>
  <a href="https://github.com/idan-rubin/browserclaw/stargazers"><img src="https://img.shields.io/github/stars/idan-rubin/browserclaw" alt="GitHub stars" /></a>
</p>

<p align="center">
  <a href="https://browserclaw.org"><b>Live playground</b></a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="./docs/api.md">API reference</a> ·
  <a href="./examples">Examples</a> ·
  <a href="#security">Security</a>
</p>

<p align="center">
  <a href="#security">
    <picture>
      <source media="(max-width: 620px)" srcset="assets/security-narrow.svg" />
      <img src="assets/security.svg" width="626" alt="Protected by OpenAI Daybreak through automated commit monitoring." />
    </picture>
  </a>
</p>

```typescript
import { BrowserClaw } from 'browserclaw';

const browser = await BrowserClaw.launch({ url: 'https://demo.playwright.dev/todomvc' });
const page = await browser.currentPage();

const { snapshot } = await page.snapshot({ interactive: true }); // the page, as text
const ref = await yourModel(snapshot); // your model picks a ref, like "e6"
await page.type(ref, 'Buy groceries', { submit: true }); // act on exactly that element

await browser.stop();
```

## How it works

<p align="center">
  <picture>
    <source media="(max-width: 600px)" srcset="assets/how-it-works-narrow.svg" />
    <img src="assets/how-it-works.svg" alt="How browserclaw works: snapshot() turns the page into text where every control has a numbered ref, your model reads it and picks refs, and browserclaw acts on exactly those elements through Playwright locators" width="880" />
  </picture>
</p>

## Why browserclaw

Most other tools in this space ship a complete AI agent: they take your task, own the LLM loop, decide what to click, and click it. Great — until you already _have_ an agent. Then you've got two brains fighting over who's in charge.

browserclaw is the browser tool, not the agent. Your model reads text, the thing it's best at, and hands back a ref. browserclaw resolves that ref to one exact element through a Playwright locator and acts. The reasoning stays in _your_ code.

<table>
  <tr>
    <td width="50%" valign="top">
      <b>Deterministic</b><br />
      One ref, one element. Same page state, same ref, same result. No coordinate guessing, no LLM re-interpreting which element it meant.
    </td>
    <td width="50%" valign="top">
      <b>Cheap and fast</b><br />
      A text snapshot is a fraction of the tokens of a screenshot, and there is no vision API round-trip in the targeting loop.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <b>Refs that fail loudly</b><br />
      A ref stays with its element across snapshots and is never reused. Once the element is gone, the ref fails at once instead of clicking whatever took its place.
    </td>
    <td width="50%" valign="top">
      <b>Secure by default</b><br />
      Private-network addresses are blocked, including through redirects and in tabs a page opens. Password, one-time-code and card values reach your model as <code>[redacted]</code>.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <b>Built on Playwright</b><br />
      Playwright's auto-wait and locator engine, not homegrown DOM poking. Need something browserclaw doesn't wrap? <code>page.playwrightPage()</code> hands you the raw page.
    </td>
    <td width="50%" valign="top">
      <b>Yours to compose</b><br />
      No framework opinions, no agent loop, no hosted platform. An npm library that runs headless on a server, in CI, or in a container, with your code deciding every action.
    </td>
  </tr>
</table>

## Quick start

```bash
npm install browserclaw
```

Needs Node.js 22 or newer and a Chromium-based browser you already have (Chrome, Brave, Edge, or Chromium). There are no Playwright browsers to download: browserclaw drives your installed browser, and falls back to a Chromium in Playwright's browser cache if it finds none.

No model needed for a first run. This opens a to-do app, prints what your model would read, and adds an item by ref:

```typescript
import { BrowserClaw } from 'browserclaw';

const browser = await BrowserClaw.launch({ url: 'https://demo.playwright.dev/todomvc' });
try {
  const page = await browser.currentPage();
  await page.waitFor({ text: 'todos' });
  const { snapshot, refs } = await page.snapshot();
  console.log(snapshot);
  const input = Object.entries(refs).find(
    ([, element]) => element.role === 'textbox' && element.name === 'What needs to be done?',
  );
  if (!input) throw new Error('Could not find the new to-do textbox');
  await page.type(input[0], 'Buy groceries', { submit: true });
} finally {
  await browser.stop();
}
```

It prints the page the way your model reads it. These are the lines for the to-do box:

```text
  - generic [ref=e4]:
    - heading "todos" [level=1] [ref=e5]
    - textbox "What needs to be done?" [active] [ref=e6]
```

In 0.23, `launch()` checks the destination IP when Chrome connects. With `connect()`, Chrome controls DNS, so the default policy requires trusted hostnames. Include the CDP endpoint, website and asset hosts in `ssrfPolicy.hostnameAllowlist`. Restricted connections also block new workers by default. If network controls cover worker traffic, set `ssrfPolicy.blockWorkers: false` to allow them. See the [navigation policy](docs/api.md#ssrf-policy-navigating-agent-supplied-urls).

Pointing it at your own dev server? Private-network addresses are blocked by default, and `localhost` is one of them. Allow it by name:

```typescript
const browser = await BrowserClaw.launch({
  url: 'http://localhost:3000',
  ssrfPolicy: { allowedHostnames: ['localhost'] },
});
```

### Use it from your coding agent

Claude Code, Codex, Cursor and other coding agents can drive a browser with browserclaw from your project:

```bash
npm install browserclaw
npx skills add idan-rubin/browserclaw
```

Prefer plugins? In Claude Code:

```text
/plugin marketplace add idan-rubin/browserclaw
/plugin install browserclaw@browserclaw
```

In Codex:

```bash
codex plugin marketplace add idan-rubin/browserclaw
codex plugin add browserclaw@browserclaw
```

Then ask your agent:

```text
Use browserclaw to open https://demo.playwright.dev/todomvc, add "Buy milk", and check that it appears.
```

The skill has the agent run `npx browserclaw skill`, which prints the guide for the version you installed, and `npx browserclaw help page.click` for any method. Unknown options fail with the right call instead of being ignored.

browserclaw starts its own browser with a separate profile, or `connect()`s to one you started with remote debugging. It is not a desktop browser that works inside your everyday signed-in tabs; for that, see ego lite in the comparison below.

### Roar (CEF browser)

Roar is a CEF browser for macOS. Its CDP endpoint is always on at `127.0.0.1:9222`, gated behind an `X-Roar-Token` header, and it never writes `DevToolsActivePort`: every launch records the browser URL in the newest `*.cdp.json` under `~/Library/Application Support/Roar/agent-mcp/`. Auto-discovery therefore finds nothing; give `connect()` the origin and allow the private network:

```typescript
const browser = await BrowserClaw.connect('http://127.0.0.1:9222', {
  ssrfPolicy: { dangerouslyAllowPrivateNetwork: true },
});
```

The token is the open piece, verified live on 2026-12-23: Roar answers `/json/version` with 200 for `X-Roar-Token` and with 403 for `Authorization: Bearer`, `Authorization: Basic` and no header at all, which are the three auth shapes `connect()` can send today (`authToken` becomes Bearer, URL credentials become Basic). So `connect()` reaches Roar's door and stops at its 403 until `ConnectOptions` grows a header option (or Roar starts accepting `Authorization`). The websocket side has the same gap: the dial sends the same auth headers, and Roar's upgrade answer is 101 with `X-Roar-Token`, 403 without.

## Bring your own agent loop, or use ours

browserclaw never calls an LLM or decides anything; you do. Here is the whole loop wired to a real model. Install `@anthropic-ai/sdk` and set `ANTHROPIC_API_KEY` and `ANTHROPIC_MODEL` to a model available to your account:

```typescript
import { BrowserClaw } from 'browserclaw';
import Anthropic from '@anthropic-ai/sdk';

const llm = new Anthropic();
const model = process.env.ANTHROPIC_MODEL;
if (!model) throw new Error('Set ANTHROPIC_MODEL to a model available to your account');
const browser = await BrowserClaw.launch({ url: 'https://news.ycombinator.com' });
try {
  const page = await browser.currentPage();

  for (let step = 0; step < 20; step++) {
    const { snapshot } = await page.snapshot();
    const res = await llm.messages.create({
      model,
      max_tokens: 1024,
      system: 'You drive a browser. Reply with JSON: { "action": "click" | "type" | "done", "ref"?, "text"? }.',
      messages: [{ role: 'user', content: `Task: open the top story.\n\n${snapshot}` }],
    });
    const block = res.content[0];
    const action = JSON.parse(block.type === 'text' ? block.text : '{}');
    if (action.action === 'done') break;
    if (action.action === 'type') await page.type(action.ref, action.text);
    if (action.action === 'click') await page.click(action.ref);
  }
} finally {
  await browser.stop();
}
```

Swap Anthropic for any model: the snapshot is plain text in, a ref is plain text out. **Layered, not bundled:** the LLM, this library, and the agent are three independent pieces.

Don't want to write the loop? Use [browserclaw-agent](https://github.com/idan-rubin/browserclaw-agent), the open-source driver that adds obstacle recovery and learns a reusable skill per site. Bring your own brain, or use ours.

## What your model sees

Here's a real snapshot of a signup page, trimmed to the interactive rows. This is the exact text the model reads, with the `[ref=eN]` markers it points back at:

```text
- navigation "Primary" [ref=e3]:
  - link "Features" [ref=e4]
  - link "Pricing" [ref=e5]
  - link "Docs" [ref=e6]
  - link "Sign in" [ref=e7]
- heading "Create your workspace" [level=1] [ref=e9]
- textbox "Full name" [ref=e12]
- textbox "Work email" [ref=e14]
- textbox "Password" [ref=e16]
- combobox "Plan" [ref=e18]
- checkbox "I agree to the Terms of Service" [ref=e20]
- button "Create workspace" [ref=e21]
```

The full snapshot of that page, 26 elements of which 14 are interactive, is **1,371 characters**: about 1.4 kB of text. A screenshot of the same page is tens of kilobytes per step and needs a vision model to read it.

- **Long page?** `scope: 'viewport'` lists only what is on screen: a few thousand characters instead of tens of thousands on a 300-row list.
- **Saving a script?** `locators: true` prints a durable `loc=` locator next to elements. Unlike a ref, it still works after a reload or in a new session.
- **Secrets stay out.** A password, one-time-code or card field prints as `[redacted]`, so the field you just filled does not hand the secret to the model or your logs.
- **Marked as untrusted.** Every snapshot carries `untrusted: true`, so your agent can treat page text as potentially adversarial.

All snapshot options are in the [API reference](./docs/api.md#snapshot-core-feature).

## How browserclaw compares

Choose by what your application needs to integrate:

| Tool                                                          | What you integrate                                                                                                           | How an element gets picked                                                   |
| ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| **[browserclaw](https://github.com/idan-rubin/browserclaw)**  | JS/TS library; your code owns the loop                                                                                       | Snapshot refs resolved to Playwright locators; no model calls in the library |
| [browser-use](https://github.com/browser-use/browser-use)     | Python agent library, plus a [Python/TypeScript Cloud SDK](https://github.com/browser-use/sdk) for hosted tasks and browsers | The agent decides, or your code drives a managed browser                     |
| [Stagehand](https://github.com/browserbase/stagehand)         | SDK with browser methods and AI primitives; local or Browserbase browsers                                                    | Locators, plus natural-language `act`, `observe` and `extract`               |
| [Playwright MCP](https://github.com/microsoft/playwright-mcp) | MCP server and tools                                                                                                         | Snapshot refs or selectors, through Playwright tools                         |
| [ego lite](https://github.com/citrolabs/ego-lite)             | Desktop browser app for macOS and Windows; agent CLIs drive it inside your signed-in profile                                 | Agent-written JavaScript calling in-page tools (snapshot, click, fill)       |

<sub>Checked against each project's official documentation on October 10, 2026 (ego lite on November 24, 2026).</sub>

browserclaw exposes snapshots and actions directly in application code. It ships no agent loop or hosted browser service. browser-use, Stagehand, and Playwright MCP also support composing browser operations into your application; their APIs, hosting options, and model involvement differ.

Playwright MCP is the closest in approach: it also targets elements by snapshot ref. Use it when your agent speaks MCP. Use browserclaw when you are writing the loop yourself and want the browser as plain function calls in your own process.

ego lite solves a different problem. It is a browser you install so a coding agent on your own computer (Claude Code, Codex, Cursor) can work in the sites you are already signed in to, in its own workspace beside your tabs. If that is the job, use it. browserclaw is what you build with: an npm library that runs headless on a server, in CI, or in a container, against any Chromium-based browser, with your code deciding every action. By default it also blocks private-network addresses, including through redirects and in tabs a page opens ([how it works](./docs/api.md#ssrf-policy-navigating-agent-supplied-urls)).

## Everything in the box

One library covers the whole browser session. Each row links to its part of the [API reference](./docs/api.md), and `npx browserclaw help page.click` prints any method's signature and options in your terminal.

| Area                                                                       | What you get                                                                                                          |
| -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| [Launch and connect](./docs/api.md#launch--connect)                        | Launch your installed browser or attach to a running one; isolated per-run profiles; stealth patches; video recording |
| [Pages and tabs](./docs/api.md#pages--tabs)                                | Open, list, focus, wait for and close tabs; recover a handle when an app replaces its tab                             |
| [Snapshots](./docs/api.md#snapshot-core-feature)                           | Interactive-only, viewport-only or one container; durable locators; the raw ARIA tree                                 |
| [Actions](./docs/api.md#actions)                                           | Click, type, fill, select, drag, hover, press keys, upload files, answer dialogs; batch several in one call           |
| [Navigation and waiting](./docs/api.md#navigation--waiting)                | Go to, reload, back and forward; wait for text, a URL, a selector or a load state                                     |
| [Capture](./docs/api.md#capture)                                           | Screenshots, PDFs, Playwright traces, response bodies                                                                 |
| [Storage and downloads](./docs/api.md#storage)                             | Cookies and web storage; downloads written only to the folders you allow                                              |
| [Activity](./docs/api.md#activity-monitoring)                              | Console messages, page errors and network requests, buffered for you                                                  |
| [Emulation](./docs/api.md#emulation)                                       | Devices, color scheme, geolocation, locale, timezone, offline, extra headers                                          |
| [Challenge detection](./docs/api.md#anti-bot--challenge-detection)         | Spot Cloudflare and CAPTCHA pages so your agent reacts instead of acting on them                                      |
| [Network policy](./docs/api.md#ssrf-policy-navigating-agent-supplied-urls) | Private-network block that follows redirects and new tabs, with allowlists when you need them                         |
| [Session health](./docs/api.md#session-health-auth-checks--telemetry)      | Logged-in checks and timing telemetry for cron and unattended runs                                                    |
| [Structured errors](./docs/api.md#errors)                                  | Typed errors that say what went wrong, so your loop can recover instead of guessing                                   |
| [Raw Playwright](./docs/api.md#escape-hatch-raw-playwright)                | The underlying Playwright page and locators whenever you need them                                                    |

## See it running

- **[browserclaw.org](https://browserclaw.org)** is the live playground. Type a prompt and watch an AI agent drive a real browser with browserclaw. No setup, no API keys, just a text box and a browser stream.
- **[browserclaw-agent](https://github.com/idan-rubin/browserclaw-agent)** is the open-source agent behind it. Spin it up with Docker or Node.js. Supports Groq, Gemini, OpenAI, and Anthropic out of the box.
- **[beelz.ai](https://beelz.ai)** is a bill pay proof of concept. The agent is built to log in to a biller's own website, fill the payment form, and pay, with no per-provider integration.
- **[tovli.ai](https://tovli.ai)** is a charitable giving proof of concept. The agent is built to complete the donation form on each nonprofit's own website.

The playground runs on this library in production, and browserclaw stays current by syncing with the upstream [OpenClaw](https://github.com/openclaw/openclaw) browser SDK.

## Examples

See the [`examples/`](./examples) directory for runnable demos:

- **[basic.ts](./examples/basic.ts)** — Navigate, snapshot, and add a to-do by ref
- **[form-fill.ts](./examples/form-fill.ts)** — Fill a multi-field form using refs
- **[ai-agent.ts](./examples/ai-agent.ts)** — AI agent loop pattern with Claude/GPT

Run from the source tree:

```bash
npx tsx examples/basic.ts
```

If your agent needs to sign in, see [Keep credentials out of model history](./docs/credential-handling.md).

## Security

[OpenAI Daybreak](https://help.openai.com/en/articles/20001107-codex-security) monitors
commits to `main` for potential security issues. We prioritize fixes for findings
rated **High** or **Critical**.

To report a vulnerability, see [SECURITY.md](./SECURITY.md).

## Contributing

See [CONTRIBUTING.md](./CONTRIBUTING.md). Coding agents working on this repo: [AGENTS.md](./AGENTS.md).

## Acknowledgments

browserclaw was born from the browser automation module in [OpenClaw](https://github.com/openclaw/openclaw), built by [Peter Steinberger](https://github.com/steipete) and an [amazing community of contributors](https://github.com/openclaw/openclaw?tab=readme-ov-file#community). The snapshot + ref system, CDP connection management, and Playwright integration originate from that project.

## License

[MIT](./LICENSE)

---

<p align="center">
  <a href="https://browserclaw.org"><b>Try the playground</b></a> ·
  <a href="https://github.com/idan-rubin/browserclaw/stargazers">Star on GitHub</a> ·
  <a href="https://github.com/idan-rubin/browserclaw/issues">Report an issue</a>
</p>

_Not affiliated with browserclaw.com in any way — no connection to that site; we recommend treating it with caution._
