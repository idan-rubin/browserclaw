import { EventEmitter } from 'node:events';

import type { Page } from 'playwright-core';
import { describe, expect, it, vi } from 'vitest';

import { FieldWatchHandover } from './field-watch-handover.js';

function fakePage() {
  const main = {};
  const events = new EventEmitter();
  const page = Object.assign(events, { mainFrame: () => main }) as unknown as Page;
  return { page, main, events };
}

function fakeWatch() {
  const state = { armed: 0, tornDown: 0 };
  const arm = vi.fn(async (capture: () => Promise<string>) => {
    state.armed += 1;
    try {
      return await capture();
    } finally {
      await new Promise((resolve) => setTimeout(resolve, 5));
      state.tornDown += 1;
    }
  });
  return { state, arm };
}

const voided = new Error('A child frame changed during capture.');
const fail = () => Promise.reject(voided);
const text = () => Promise.resolve('- textbox "City": Lisbon');

describe('FieldWatchHandover', () => {
  it('runs the next capture inside the watch a failed capture left armed', async () => {
    const { page } = fakePage();
    const { state, arm } = fakeWatch();
    const handover = new FieldWatchHandover();
    await expect(handover.capture(page, arm, fail, true, 1000)).rejects.toBe(voided);
    expect(state).toEqual({ armed: 1, tornDown: 0 });
    expect(await handover.capture(page, arm, text, true, 1000)).toBe('- textbox "City": Lisbon');
    expect(state).toEqual({ armed: 1, tornDown: 1 });
    await handover.release();
    expect(state).toEqual({ armed: 1, tornDown: 1 });
  });

  it('keeps the watch armed while child frames change', async () => {
    const { page, events } = fakePage();
    const { state, arm } = fakeWatch();
    const handover = new FieldWatchHandover();
    await expect(handover.capture(page, arm, fail, true, 1000)).rejects.toBe(voided);
    events.emit('framenavigated', {});
    expect(await handover.capture(page, arm, text, true, 1000)).toContain('Lisbon');
    expect(state).toEqual({ armed: 1, tornDown: 1 });
  });

  it('arms a new watch once the main document has been replaced', async () => {
    const { page, main, events } = fakePage();
    const { state, arm } = fakeWatch();
    const handover = new FieldWatchHandover();
    await expect(handover.capture(page, arm, fail, true, 1000)).rejects.toBe(voided);
    events.emit('framenavigated', main);
    const tornDownBeforeSecondArm: number[] = [];
    const second = (capture: () => Promise<string>) => {
      tornDownBeforeSecondArm.push(state.tornDown);
      return arm(capture);
    };
    expect(await handover.capture(page, second, text, true, 1000)).toContain('Lisbon');
    expect(tornDownBeforeSecondArm).toEqual([1]);
    expect(state).toEqual({ armed: 2, tornDown: 2 });
  });

  it('tears a watch down at once when the main document is replaced during its capture', async () => {
    const { page, main, events } = fakePage();
    const { state, arm } = fakeWatch();
    const handover = new FieldWatchHandover();
    const replaced = () => {
      events.emit('framenavigated', main);
      return fail();
    };
    await expect(handover.capture(page, arm, replaced, true, 1000)).rejects.toBe(voided);
    expect(state).toEqual({ armed: 1, tornDown: 1 });
  });

  it('arms a new watch when the waiting one has ended on its own', async () => {
    const { page } = fakePage();
    const state = { armed: 0 };
    let expire: (error: Error) => void = () => undefined;
    const arm = (capture: () => Promise<string>) => {
      state.armed += 1;
      return Promise.race([
        capture(),
        new Promise<never>((_resolve, reject) => {
          expire = reject;
        }),
      ]);
    };
    const handover = new FieldWatchHandover();
    await expect(handover.capture(page, arm, fail, true, 1000)).rejects.toBe(voided);
    expire(new Error('The watch ran out of time'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(await handover.capture(page, arm, text, true, 1000)).toContain('Lisbon');
    expect(state.armed).toBe(2);
  });

  it('reports a watch that fails while a later capture is running', async () => {
    const { page } = fakePage();
    let expire: (error: Error) => void = () => undefined;
    const arm = (capture: () => Promise<string>) =>
      Promise.race([
        capture(),
        new Promise<never>((_resolve, reject) => {
          expire = reject;
        }),
      ]);
    const handover = new FieldWatchHandover();
    await expect(handover.capture(page, arm, fail, true, 1000)).rejects.toBe(voided);
    const failure = new Error('Field sensitivity changed during the snapshot.');
    const slow = () =>
      new Promise<string>((resolve) => {
        expire(failure);
        setTimeout(() => {
          resolve('late');
        }, 20);
      });
    await expect(handover.capture(page, arm, slow, true, 1000)).rejects.toBe(failure);
  });

  it('runs the current capture again when the watch asks for another sample', async () => {
    const { page } = fakePage();
    const arm = async (capture: () => Promise<string>) => {
      await capture();
      return await capture();
    };
    const handover = new FieldWatchHandover();
    const first = vi.fn(fail);
    await expect(handover.capture(page, arm, first, true, 1000)).rejects.toBe(voided);
    const second = vi.fn(text);
    expect(await handover.capture(page, arm, second, true, 1000)).toContain('Lisbon');
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(2);
  });

  it('tears down a waiting watch before a capture that cannot share it', async () => {
    const { page } = fakePage();
    const { state, arm } = fakeWatch();
    const handover = new FieldWatchHandover();
    await expect(handover.capture(page, arm, fail, true, 1000)).rejects.toBe(voided);
    const tornDownBeforeSecondArm: number[] = [];
    const second = (capture: () => Promise<string>) => {
      tornDownBeforeSecondArm.push(state.tornDown);
      return arm(capture);
    };
    expect(await handover.capture(page, second, text, false, 1000)).toContain('Lisbon');
    expect(tornDownBeforeSecondArm).toEqual([1]);
    expect(state).toEqual({ armed: 2, tornDown: 2 });
  });

  it('arms a new watch when the waiting one would expire before the next capture may end', async () => {
    const { page } = fakePage();
    const { state, arm } = fakeWatch();
    const handover = new FieldWatchHandover();
    await expect(handover.capture(page, arm, fail, true, 1000)).rejects.toBe(voided);
    const tornDownBeforeSecondArm: number[] = [];
    const second = (capture: () => Promise<string>) => {
      tornDownBeforeSecondArm.push(state.tornDown);
      return arm(capture);
    };
    expect(await handover.capture(page, second, text, true, 1001)).toContain('Lisbon');
    expect(tornDownBeforeSecondArm).toEqual([1]);
    expect(state).toEqual({ armed: 2, tornDown: 2 });
  });

  it('keeps the watch for a capture that must end sooner', async () => {
    const { page } = fakePage();
    const { state, arm } = fakeWatch();
    const handover = new FieldWatchHandover();
    await expect(handover.capture(page, arm, fail, true, 1000)).rejects.toBe(voided);
    expect(await handover.capture(page, arm, text, true, 999)).toContain('Lisbon');
    expect(state).toEqual({ armed: 1, tornDown: 1 });
  });

  it('keeps no watch whose capture covers more than the main document', async () => {
    const { page } = fakePage();
    const { state, arm } = fakeWatch();
    const handover = new FieldWatchHandover();
    await expect(handover.capture(page, arm, fail, false, 1000)).rejects.toBe(voided);
    expect(state).toEqual({ armed: 1, tornDown: 1 });
  });

  it('tears down a watch that no later capture used when it is released', async () => {
    const { page } = fakePage();
    const { state, arm } = fakeWatch();
    const handover = new FieldWatchHandover();
    await expect(handover.capture(page, arm, fail, true, 1000)).rejects.toBe(voided);
    await handover.release();
    expect(state).toEqual({ armed: 1, tornDown: 1 });
    await expect(arm.mock.results[0].value).rejects.toBe(voided);
  });

  it('keeps no watch after it has been released', async () => {
    const { page } = fakePage();
    const { state, arm } = fakeWatch();
    const handover = new FieldWatchHandover();
    await handover.release();
    await expect(handover.capture(page, arm, fail, true, 1000)).rejects.toBe(voided);
    expect(state).toEqual({ armed: 1, tornDown: 1 });
  });
});
