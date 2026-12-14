import type { Page } from 'playwright-core';
import { afterEach, describe, it, expect, vi } from 'vitest';

import { assertSelectedPageAllowed, isBlockedPageRef } from '../connection.js';
import { InvalidBrowserNavigationUrlError } from '../security.js';

import { createFakeNavigationFence, type FakeNavigationFence } from './navigation-fence.test-support.js';
import { assertInteractionNavigationCompletedSafely } from './navigation.js';

const START_URL = 'http://93.184.216.34/page';

afterEach(() => vi.restoreAllMocks());

function makeFakePage(): Page & { setUrl: (u: string) => void } {
  return makeFencedPage().page;
}

function makeFencedPage(): { page: Page & { setUrl: (u: string) => void }; fence: FakeNavigationFence } {
  let current = START_URL;
  const fence = createFakeNavigationFence({ url: () => current });
  const page = {
    url: () => current,
    on: () => undefined,
    off: () => undefined,
    mainFrame: () => ({}),
    close: () => Promise.resolve(),
    context: () => ({ newCDPSession: fence.newCDPSession }),
    isClosed: () => false,
    setUrl: (u: string) => {
      current = u;
    },
  };
  return { page: page as unknown as Page & { setUrl: (u: string) => void }, fence };
}

describe('assertInteractionNavigationCompletedSafely — secure by default', () => {
  it('blocks an interaction-triggered navigation to a private/metadata address with no policy', async () => {
    const page = makeFakePage();
    await expect(
      assertInteractionNavigationCompletedSafely({
        action: () => {
          page.setUrl('http://169.254.169.254/latest/meta-data/');
          return Promise.resolve();
        },
        cdpUrl: 'http://localhost:9222',
        page,
        previousUrl: START_URL,
      }),
    ).rejects.toThrow();
  });

  it('stops a delayed document request to a private address with no policy through the standing fence', async () => {
    const { page, fence } = makeFencedPage();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await assertInteractionNavigationCompletedSafely({
      action: () => Promise.resolve(),
      cdpUrl: 'http://localhost:9222',
      page,
      previousUrl: START_URL,
    });
    expect(await fence.pauseDocument('http://169.254.169.254/latest/meta-data/')).toEqual({
      continued: false,
      errorReason: 'BlockedByClient',
    });
    expect(page.url()).toBe(START_URL);
  });

  it('stops an unlisted hostname before Chromium can resolve it with the gate enabled', async () => {
    const { page, fence } = makeFencedPage();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await assertInteractionNavigationCompletedSafely({
      action: () => Promise.resolve(),
      cdpUrl: 'http://localhost:9222',
      ssrfPolicy: { requireAllowlistedHostnames: true },
      page,
      previousUrl: START_URL,
    });
    expect(await fence.pauseDocument('https://rebind.attacker.invalid/secret')).toEqual({
      continued: false,
      errorReason: 'BlockedByClient',
    });
    expect(page.url()).toBe(START_URL);
  });

  it('refuses a page left on a private URL at the next page lookup', async () => {
    const { page } = makeFencedPage();
    await assertInteractionNavigationCompletedSafely({
      action: () => Promise.resolve(),
      cdpUrl: 'http://localhost:9223',
      page,
      previousUrl: START_URL,
    });
    page.setUrl('http://169.254.169.254/latest/meta-data/');
    await expect(assertSelectedPageAllowed({ cdpUrl: 'http://localhost:9223', page })).rejects.toBeInstanceOf(
      InvalidBrowserNavigationUrlError,
    );
    expect(isBlockedPageRef('http://localhost:9223', page)).toBe(true);
  });

  it('allows an interaction-triggered navigation to a public address (non-vacuous control)', async () => {
    const page = makeFakePage();
    await expect(
      assertInteractionNavigationCompletedSafely({
        action: () => {
          page.setUrl('http://93.184.216.34/');
          return Promise.resolve();
        },
        cdpUrl: 'http://localhost:9222',
        page,
        previousUrl: START_URL,
      }),
    ).resolves.toBeUndefined();
  });

  it('does not block an interaction that triggers no navigation (no over-blocking)', async () => {
    const page = makeFakePage();
    const result = await assertInteractionNavigationCompletedSafely({
      action: () => Promise.resolve('clicked'),
      cdpUrl: 'http://localhost:9222',
      page,
      previousUrl: START_URL,
    });
    expect(result).toBe('clicked');
  });
});
