---
name: browserclaw
description: Use the browserclaw Node.js library to read and interact with websites that require a browser, including forms and JavaScript-rendered pages.
---

# Browse with the browserclaw library

browserclaw is a Node.js library (Node.js 22+, a Chromium-based browser). Its guide ships inside the package, so it always matches the installed version.

1. If `node_modules/browserclaw` is missing, run `npm install browserclaw` in the project that will run the code.
2. In that project, run `npx browserclaw skill` and read all of it before writing browser code.
3. It ends with `[browserclaw:skill] end of guide v<version> (<n> lines)`. If that line is missing or your tool shortened the output, run `npx browserclaw skill --path` and read that file.
4. If `npx browserclaw` says `could not determine executable to run`, the installed browserclaw predates the guide command: read `node_modules/browserclaw/.claude/skills/browserclaw/SKILL.md`, which is that version's full guide. Do not upgrade an existing browserclaw dependency unless the user asks; 0.21 changes refs, return types and option checking.
5. Look up a method before using it: `npx browserclaw help page.click`. `npx browserclaw help` lists every method.

## If you cannot run the guide

This example adds a to-do and checks that it appeared. Save it as `todo.mjs` and run `node todo.mjs`.

```javascript
import { BrowserClaw } from 'browserclaw';

const browser = await BrowserClaw.launch({
  url: 'https://demo.playwright.dev/todomvc',
  ssrfPolicy: { hostnameAllowlist: ['demo.playwright.dev'] },
});
try {
  const page = await browser.currentPage();
  await page.waitFor({ selector: '.new-todo' });
  const { refs } = await page.snapshot({ interactive: true, compact: true });
  const input = Object.entries(refs).find(
    ([, element]) => element.role === 'textbox' && element.name === 'What needs to be done?',
  );
  if (!input) throw new Error('Could not find the new to-do textbox');

  const list = await page.locator('.todo-list');
  const milkItems = list.getByText('Buy milk', { exact: true });
  const before = await milkItems.count();

  const [ref] = input;
  await page.type(ref, 'Buy milk', { submit: true });
  // The next matching item exists only if the list gained another “Buy milk”.
  await milkItems.nth(before).waitFor({ state: 'visible', timeout: 5000 });
  console.log('Verified: added one Buy milk item');
} finally {
  await browser.stop();
}
```

- Don't guess method names or options. Versions with the `skill` command throw `UnknownOptionError` on an unknown option, showing the expected call.
- `launch({ url })` opens the first tab; `browser.currentPage()` returns it. After `connect()`, `currentPage()` prefers the focused content tab. Use `page.goto(url)` to navigate it. `browser.open(url)` adds a tab.
- Refs are stable while the element exists. They expire when it is removed or renamed, or the page navigates; actions then fail at once with `StaleRefError`: re-snapshot.
- Call `browser.stop()` in `finally`.
- Navigation to private and loopback addresses is blocked by default. Unlisted DNS names are also blocked; put trusted public names in `hostnameAllowlist`. When the user asks for local access, allow only that host: `launch({ ssrfPolicy: { allowedHostnames: ['localhost'] } })` (list the exact host you navigate to, for example `127.0.0.1`). Use `dangerouslyAllowPrivateNetwork: true` only when the user asks for the whole private network.
