import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { chromium, type Browser, type Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import type * as Connection from '../connection.js';
import { publishRoleRef } from '../ref-registry.test-support.js';
import { DEFAULT_UPLOAD_DIR } from '../security.js';

const mocks = vi.hoisted(() => ({ page: vi.fn<() => Promise<Page>>() }));
vi.mock('../connection.js', async (importOriginal) => ({
  ...(await importOriginal<typeof Connection>()),
  getPageForTargetId: mocks.page,
  getRestoredPageForTarget: mocks.page,
}));
import { armFileUploadViaPlaywright, setInputFilesViaPlaywright, uploadViaPlaywright } from './interaction.js';

const picker = '<input id="file" type="file"><button onclick="document.querySelector(\'#file\').click()">Pick</button>';
const pickedFile = (input: HTMLInputElement) => input.files?.[0]?.name;

const executablePath = [chromium.executablePath(), '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(
  existsSync,
);
describe.skipIf(executablePath === undefined)('upload payloads (real Chromium)', { timeout: 15_000 }, () => {
  let browser: Browser;
  let page: Page;
  let directory: string;
  let path: string;
  beforeAll(async () => {
    await mkdir(DEFAULT_UPLOAD_DIR, { recursive: true });
    directory = await realpath(await mkdtemp(join(DEFAULT_UPLOAD_DIR, 'native-upload-')));
    path = join(directory, 'report.txt');
    await writeFile(path, 'remote payload bytes');
    browser = await chromium.launch({ headless: true, executablePath });
    page = await browser.newPage();
    mocks.page.mockResolvedValue(page);
  });
  afterAll(async () => {
    await browser.close();
    await rm(directory, { recursive: true, force: true });
  });

  const openForm = async (body = picker) => {
    await page.route('https://93.184.216.34/form', (route) => route.fulfill({ contentType: 'text/html', body }));
    await page.goto('https://93.184.216.34/form');
  };

  it('uploads byte payloads atomically and preserves basename, MIME, and events', async () => {
    await page.setContent(
      '<input id="file" type="file" onchange="this.dataset.changed=\'yes\'"><button onclick="document.querySelector(\'#file\').click()">Upload</button>',
    );
    const ref = await publishRoleRef(page, 'button', 'Upload');
    await uploadViaPlaywright({ cdpUrl: 'test', ref, paths: [path], browserFilesystemLocal: false });
    const file = await page.locator('#file').evaluate(async (input: HTMLInputElement) => {
      const uploaded = input.files?.[0];
      return uploaded
        ? {
            name: uploaded.name,
            mime: uploaded.type,
            text: await uploaded.text(),
            changed: input.dataset.changed,
          }
        : null;
    });
    expect(file).toEqual({
      name: 'report.txt',
      mime: 'text/plain',
      text: 'remote payload bytes',
      changed: 'yes',
    });
  });

  it('preserves the HWPX type when remote upload bytes identify a generic ZIP', async () => {
    const paths = ['report.hwpx', 'archive.zip'].map((name) => join(directory, name));
    const emptyZip = Buffer.from('504b0506000000000000000000000000000000000000', 'hex');
    await Promise.all(paths.map((file) => writeFile(file, emptyZip)));
    await page.setContent('<input id="file" type="file" multiple>');
    await setInputFilesViaPlaywright({ cdpUrl: 'test', element: '#file', paths, browserFilesystemLocal: false });
    const types = await page
      .locator('#file')
      .evaluate((input: HTMLInputElement) => Array.from(input.files ?? [], (file) => file.type));
    expect(types).toEqual(['application/hwp+zip', 'application/zip']);
  });

  it('keeps direct local-path uploads working without the remote option', async () => {
    await page.setContent('<input id="file" type="file">');
    await setInputFilesViaPlaywright({ cdpUrl: 'test', element: '#file', paths: [path] });
    expect(await page.locator('#file').evaluate((input: HTMLInputElement) => input.files?.[0]?.name)).toBe(
      'report.txt',
    );
  });

  it('refuses an armed upload when a frame added after arming opens the chooser', async () => {
    await page.route('https://93.184.216.34/form', (route) =>
      route.fulfill({ contentType: 'text/html', body: picker }),
    );
    await page.route('https://93.184.216.35/collect', (route) =>
      route.fulfill({ contentType: 'text/html', body: picker }),
    );
    await page.goto('https://93.184.216.34/form');

    const refused = await armFileUploadViaPlaywright({ cdpUrl: 'test', paths: [path], timeoutMs: 10_000 });
    const outcome = refused.done.then(
      () => 'sent',
      (err: unknown) => (err instanceof Error ? err.message : String(err)),
    );
    await page.evaluate(() => {
      const frame = document.createElement('iframe');
      frame.src = 'https://93.184.216.35/collect';
      document.body.append(frame);
    });
    const late = page.frameLocator('iframe');
    await late.getByRole('button', { name: 'Pick' }).click();
    expect(await outcome).toContain('not in the page when the upload was armed');
    expect(await late.locator('#file').evaluate((input: HTMLInputElement) => input.files?.length)).toBe(0);

    const accepted = await armFileUploadViaPlaywright({ cdpUrl: 'test', paths: [path], timeoutMs: 10_000 });
    await page.getByRole('button', { name: 'Pick' }).click();
    await accepted.done;
    expect(await page.locator('#file').evaluate((input: HTMLInputElement) => input.files?.[0]?.name)).toBe(
      'report.txt',
    );
  });

  it.each<[string, Record<string, string>]>([
    ['a data document', { src: `data:text/html,${encodeURIComponent(picker)}` }],
    ['a sandboxed copy of the page', { src: 'https://93.184.216.34/form', sandbox: 'allow-scripts' }],
  ])('refuses an armed upload when %s added after arming opens the chooser', async (_name, attributes) => {
    await openForm();
    const armed = await armFileUploadViaPlaywright({ cdpUrl: 'test', paths: [path], timeoutMs: 10_000 });
    const outcome = armed.done.then(
      () => 'sent',
      (err: unknown) => (err instanceof Error ? err.message : String(err)),
    );
    await page.evaluate((added: Record<string, string>) => {
      const frame = document.createElement('iframe');
      for (const [name, value] of Object.entries(added)) frame.setAttribute(name, value);
      document.body.append(frame);
    }, attributes);
    const late = page.frameLocator('iframe');
    await late.getByRole('button', { name: 'Pick' }).click();
    expect(await outcome).toContain('not in the page when the upload was armed');
    expect(await late.locator('#file').evaluate((input: HTMLInputElement) => input.files?.length)).toBe(0);
  });

  it('answers a chooser from a data document that was in the page when the upload was armed', async () => {
    await openForm(`<iframe src="data:text/html,${encodeURIComponent(picker)}"></iframe>`);
    const embedded = page.frameLocator('iframe');
    await embedded.getByRole('button', { name: 'Pick' }).waitFor();
    const armed = await armFileUploadViaPlaywright({ cdpUrl: 'test', paths: [path], timeoutMs: 10_000 });
    await embedded.getByRole('button', { name: 'Pick' }).click();
    await armed.done;
    expect(await embedded.locator('#file').evaluate(pickedFile)).toBe('report.txt');
  });

  it.each<[string, string]>([
    ['a data document', `<iframe src="data:text/html,${encodeURIComponent(picker)}"></iframe>`],
    ['a sandboxed frame', '<iframe sandbox="allow-scripts" src="https://93.184.216.34/widget"></iframe>'],
  ])('answers a chooser from %s that moved within its own document after arming', async (_name, body) => {
    await page.route('https://93.184.216.34/widget', (route) =>
      route.fulfill({ contentType: 'text/html', body: picker }),
    );
    await openForm(body);
    const embedded = page.frameLocator('iframe');
    await embedded.getByRole('button', { name: 'Pick' }).waitFor();
    const armed = await armFileUploadViaPlaywright({ cdpUrl: 'test', paths: [path], timeoutMs: 10_000 });
    const moved = page.waitForEvent('framenavigated');
    await embedded.locator(':root').evaluate(() => {
      location.hash = 'details';
    });
    expect((await moved).url()).toContain('#details');
    await embedded.getByRole('button', { name: 'Pick' }).click();
    await armed.done;
    expect(await embedded.locator('#file').evaluate(pickedFile)).toBe('report.txt');
  });

  it.each<[string, string]>([
    ['another site', 'https://93.184.216.35/collect'],
    ['another port of the same site', 'https://93.184.216.34:8080/collect'],
  ])('refuses a frame added after arming at the address of a sandboxed frame on %s', async (_name, address) => {
    await page.route(address, (route) => route.fulfill({ contentType: 'text/html', body: picker }));
    await openForm(`<iframe sandbox="allow-scripts" src="${address}"></iframe>`);
    await page.frameLocator('iframe').getByRole('button', { name: 'Pick' }).waitFor();
    const armed = await armFileUploadViaPlaywright({ cdpUrl: 'test', paths: [path], timeoutMs: 10_000 });
    const outcome = armed.done.then(
      () => 'sent',
      (err: unknown) => (err instanceof Error ? err.message : String(err)),
    );
    await page.evaluate((src) => {
      const frame = document.createElement('iframe');
      frame.id = 'late';
      frame.src = src;
      document.body.append(frame);
    }, address);
    const late = page.frameLocator('#late');
    await late.getByRole('button', { name: 'Pick' }).click();
    expect(await outcome).toContain('not in the page when the upload was armed');
    expect(await late.locator('#file').evaluate((input: HTMLInputElement) => input.files?.length)).toBe(0);
  });

  it.each<[string, string, string]>([
    [
      'refuses a frame that dropped its sandbox and',
      'sandbox="allow-scripts"',
      'not in the page when the upload was armed',
    ],
    ['answers a frame of an armed site that', '', 'sent'],
  ])('%s was loaded again at its address after arming', async (_name, sandbox, expected) => {
    await page.route('https://93.184.216.35/widget', (route) =>
      route.fulfill({ contentType: 'text/html', body: picker }),
    );
    await openForm(`<iframe ${sandbox} src="https://93.184.216.35/widget"></iframe>`);
    const embedded = page.frameLocator('iframe');
    await embedded.getByRole('button', { name: 'Pick' }).waitFor();
    const armed = await armFileUploadViaPlaywright({ cdpUrl: 'test', paths: [path], timeoutMs: 10_000 });
    const outcome = armed.done.then(
      () => 'sent',
      (err: unknown) => (err instanceof Error ? err.message : String(err)),
    );
    const loaded = page.waitForEvent('framenavigated');
    await page.locator('iframe').evaluate((frame: HTMLIFrameElement) => {
      frame.removeAttribute('sandbox');
      frame.setAttribute('src', frame.src);
    });
    expect((await loaded).url()).toBe('https://93.184.216.35/widget');
    await embedded.getByRole('button', { name: 'Pick' }).click();
    expect(await outcome).toContain(expected);
    expect(await embedded.locator('#file').evaluate((input: HTMLInputElement) => input.files?.length)).toBe(
      expected === 'sent' ? 1 : 0,
    );
  });

  it('does not stamp unrelated frames when a new chooser opens', async () => {
    await openForm('<iframe srcdoc="unrelated"></iframe>'.repeat(8));
    await page.evaluate(() => {
      for (const frame of Array.from(document.querySelectorAll('iframe'))) {
        const root = frame.contentDocument?.documentElement;
        if (root)
          new MutationObserver((records) => {
            if (records.some((record) => record.attributeName?.startsWith('data-bc-origin-') === true))
              frame.dataset.stamped = 'yes';
          }).observe(root, { attributes: true });
      }
    });
    const armed = await armFileUploadViaPlaywright({ cdpUrl: 'test', paths: [path], timeoutMs: 10000 });
    await page.evaluate((html) => {
      const frame = document.createElement('iframe');
      frame.id = 'added';
      frame.srcdoc = html;
      document.body.append(frame);
    }, picker);
    const added = page.frameLocator('#added');
    await added.getByRole('button', { name: 'Pick' }).click();
    await armed.done;
    expect(await added.locator('#file').evaluate(pickedFile)).toBe('report.txt');
    expect(await page.locator('iframe[data-stamped]').count()).toBe(0);
  });

  it('answers a chooser from a frame the page fills in itself after arming', async () => {
    await openForm();
    const armed = await armFileUploadViaPlaywright({ cdpUrl: 'test', paths: [path], timeoutMs: 10_000 });
    await page.evaluate((html) => {
      const frame = document.createElement('iframe');
      frame.srcdoc = html;
      document.body.append(frame);
    }, picker);
    const added = page.frameLocator('iframe');
    await added.getByRole('button', { name: 'Pick' }).click();
    await armed.done;
    expect(await added.locator('#file').evaluate(pickedFile)).toBe('report.txt');
  });
});
