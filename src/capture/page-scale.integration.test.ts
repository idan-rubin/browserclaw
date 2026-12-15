import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  launchScratchBrowser,
  realBrowserExecutable,
  startTestSite,
  type ScratchBrowser,
  type TestSite,
} from '../actions/real-browser.test-support.js';

describe.skipIf(realBrowserExecutable === undefined)('large page operations', () => {
  let scratch: ScratchBrowser;
  let site: TestSite;
  beforeAll(async () => {
    site = await startTestSite();
    scratch = await launchScratchBrowser();
  }, 30000);
  afterAll(async () => {
    await scratch.stop();
    await site.close();
  });
  it('returns limited snapshots of a 2000 row table', async () => {
    site.page(
      '/table',
      '<h1>Products</h1><table>' + '<tr><td>Example product</td><td>In stock</td></tr>'.repeat(2000) + '</table>',
    );
    const page = await scratch.browser.open(site.origin + '/table');
    for (const mode of [undefined, 'role'] as const) {
      const result = await page.snapshot({ mode, maxChars: 20000, timeoutMs: 20000 });
      expect(result.snapshot).toContain('Products');
      expect(result.snapshot.length).toBeLessThanOrEqual(20000);
      expect(result.truncated).toBe(true);
    }
    const result = await page.ariaSnapshot({ limit: 500, timeoutMs: 20000 });
    expect(result.nodes).toHaveLength(500);
  }, 30000);
  it('captures the bottom of a 20000 pixel full page', async () => {
    site.page(
      '/tall',
      '<!doctype html><style>body{margin:0;height:20000px;background:linear-gradient(white 19900px,red 19900px)}</style>',
    );
    const page = await scratch.browser.open(site.origin + '/tall');
    const image = await page.screenshot({ fullPage: true });
    expect(image.readUInt32BE(20)).toBe(20000);
    const pixel = await page.evaluate(
      `async()=>{const i=new Image();i.src="data:image/png;base64,${image.toString('base64')}";await i.decode();const c=document.createElement('canvas').getContext('2d');c.drawImage(i,0,-19999);return [...c.getImageData(0,0,1,1).data]}`,
    );
    expect(pixel).toEqual([255, 0, 0, 255]);
  }, 15000);
  it('keeps the session alive after a large console entry and a large evaluation result', async () => {
    site.page('/large', '<title>Ready</title>');
    const page = await scratch.browser.open(site.origin + '/large');
    await page.evaluate("()=>console.log('x'.repeat(9*1024*1024))");
    expect(await page.evaluate('()=>document.title')).toBe('Ready');
    for (const size of [9, 40]) {
      const result = await page.evaluate(`()=>'y'.repeat(${String(size)}*1024*1024)`);
      expect(result).toHaveLength(size * 1024 * 1024);
    }
    expect(await page.evaluate('()=>document.title')).toBe('Ready');
  }, 20000);
});
