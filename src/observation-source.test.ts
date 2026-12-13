import { describe, expect, it } from 'vitest';

import { currentResponseIdentity, currentSource, dispatchObservation } from './observation-source.js';

describe('response identity and provenance', () => {
  it('keeps identity paired with its source across asynchronous dispatch and clears it afterward', async () => {
    const responseIdentity = {};
    const source = ['https://example.test'];
    await dispatchObservation({ kind: 'response', source, responseIdentity }, async () => {
      await Promise.resolve();
      expect(currentResponseIdentity()).toBe(responseIdentity);
      expect(currentSource('response')).toBe(source);
    });
    expect(currentResponseIdentity()).toBeUndefined();
    expect(currentSource('response')).toBeUndefined();
  });
});
