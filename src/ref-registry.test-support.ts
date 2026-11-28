import type { Page } from 'playwright-core';

import { refRegistryFor } from './ref-resolver.js';

/** Publish one role-kind ref, as an aria snapshot does for a line Playwright gave no ref. */
export async function publishRoleRef(page: Page, role: string, name: string): Promise<string> {
  const registry = refRegistryFor(page);
  const frame = page.mainFrame();
  const { epoch } = await registry.documentEpoch(frame, (work) => work);
  const capture = registry.beginCapture({ complete: false, namespace: 'e' });
  const id = capture.register({
    kind: 'role',
    frame,
    epoch,
    identity: `${role}|${name}|0`,
    roleMatch: { role, name, occurrence: 0, total: 1 },
    info: { role, name },
  });
  capture.commit();
  return id;
}
