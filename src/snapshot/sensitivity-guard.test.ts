import type { CDPSession, Page } from 'playwright-core';
import { describe, expect, it, vi } from 'vitest';

import {
  passwordFieldMemory,
  rememberPasswordField,
  rememberedPasswordFields,
  trimPasswordHistory,
} from './password-field-memory.js';
import { withStableFieldSensitivity } from './sensitivity-guard.js';

const PASSWORD_FIELD = 7;
const DOCUMENT = {
  nodeId: 1,
  nodeType: 9,
  backendNodeId: 1,
  nodeName: '#document',
  localName: '',
  children: [
    {
      nodeId: 2,
      nodeType: 1,
      backendNodeId: PASSWORD_FIELD,
      nodeName: 'INPUT',
      localName: 'input',
      attributes: ['type', 'password'],
    },
  ],
};

interface Params {
  objectId?: string;
  backendNodeId?: number;
  returnByValue?: boolean;
  arguments?: { objectId?: string }[];
}

function renderer() {
  const state = { frame: 'main', loaderId: 'first-document', fresh: 1, gone: false };
  const send = vi.fn((method: string, params: Params = {}): Promise<unknown> => {
    if (method === 'DOM.getDocument') return Promise.resolve({ root: DOCUMENT });
    if (method === 'Page.getFrameTree')
      return Promise.resolve({ frameTree: { frame: { id: state.frame, loaderId: state.loaderId } } });
    if (method === 'Page.createIsolatedWorld') return Promise.resolve({ executionContextId: 3 });
    if (method === 'DOM.resolveNode')
      return state.gone
        ? Promise.reject(new Error('No node with given id found'))
        : Promise.resolve({ object: { objectId: `kept-${String(params.backendNodeId)}` } });
    if (method === 'Runtime.callFunctionOn') {
      if (params.objectId === undefined) return Promise.resolve({ result: { objectId: 'observer' } });
      if (params.returnByValue === true)
        return Promise.resolve({
          result: { value: { sensitivityChanged: false, elementsAdded: false, detached: 0, fresh: state.fresh } },
        });
      return Promise.resolve({ result: { objectId: 'fresh' } });
    }
    if (method === 'Runtime.getProperties')
      return Promise.resolve({ result: [{ name: '0', value: { objectId: 'field' } }, { name: 'length' }] });
    if (method === 'DOM.describeNode') return Promise.resolve({ node: { backendNodeId: PASSWORD_FIELD } });
    return Promise.resolve({});
  });
  const session = { send, on: vi.fn(), off: vi.fn() } as unknown as CDPSession;
  const capture = (page: Page) => {
    send.mockClear();
    return withStableFieldSensitivity(session, 1000, () => Promise.resolve('captured'), page);
  };
  const resolved = () =>
    send.mock.calls.flatMap(([method, params]) => (method === 'DOM.resolveNode' ? [params?.backendNodeId] : []));
  const marked = () =>
    send.mock.calls
      .filter(([method, params]) => method === 'Runtime.callFunctionOn' && params?.objectId === undefined)
      .flatMap(([, params]) => (params?.arguments ?? []).flatMap(({ objectId }) => objectId ?? []));
  return { state, capture, resolved, marked };
}

const page = (): Page => ({ frames: () => [] }) as unknown as Page;

describe('password fields kept between captures', () => {
  it('marks a password field again in the next capture of its page, through the node id kept for it', async () => {
    const { state, capture, resolved, marked } = renderer();
    const first = page();
    expect(await capture(first)).toBe('captured');
    expect(resolved()).toEqual([]);

    state.fresh = 0;
    expect(await capture(first)).toBe('captured');
    expect(resolved()).toEqual([PASSWORD_FIELD]);
    expect(marked()).toEqual([`kept-${String(PASSWORD_FIELD)}`]);

    await capture(page());
    expect(resolved()).toEqual([]);
  });

  it('keeps the password fields of a document while its frame shows another, for when the frame shows it again', async () => {
    const { state, capture, resolved, marked } = renderer();
    const shown = page();
    await capture(shown);
    state.fresh = 0;
    await capture(shown);
    expect(resolved()).toEqual([PASSWORD_FIELD]);

    state.loaderId = 'second-document';
    await capture(shown);
    expect(resolved()).toEqual([]);
    state.loaderId = 'first-document';
    await capture(shown);
    expect(resolved()).toEqual([PASSWORD_FIELD]);
    expect(marked()).toEqual([`kept-${String(PASSWORD_FIELD)}`]);
  });

  it('keeps every active frame while limiting inactive documents to the most recent 32', () => {
    const shown = page();
    const memory = passwordFieldMemory(shown);
    const documents = new Map<string, string>();
    for (let i = 0; i < 33; i++) {
      const frame = String(i);
      documents.set(frame, 'current');
      rememberPasswordField(memory, frame, 'current', i);
    }
    for (let i = 0; i < 40; i++) rememberPasswordField(memory, '0', String(i), i);
    trimPasswordHistory(memory, documents, shown);
    for (const frame of documents.keys())
      expect(rememberedPasswordFields(memory, frame, 'current')).toEqual([Number(frame)]);
    expect(rememberedPasswordFields(memory, '0', '7')).toEqual([]);
    expect(rememberedPasswordFields(memory, '0', '8')).toEqual([8]);
    expect(memory.size).toBe(65);
  });

  it('preserves unseen frames during a partial capture and expires detached frames after a full capture', () => {
    const shown = { frames: () => [{}, {}] } as unknown as Page;
    const memory = passwordFieldMemory(shown);
    for (let i = 0; i < 40; i++) rememberPasswordField(memory, String(i), 'current', i);
    const documents = new Map([['39', 'current']]);
    trimPasswordHistory(memory, documents, shown);
    expect(memory.size).toBe(40);
    documents.set('38', 'current');
    trimPasswordHistory(memory, documents, shown);
    expect(memory.size).toBe(34);
    expect(rememberedPasswordFields(memory, '0', 'current')).toEqual([]);
  });

  it('forgets the documents shown longest ago once a tab has shown many with password fields', async () => {
    const { state, capture, resolved } = renderer();
    const shown = page();
    await capture(shown);
    for (let later = 0; later < 100; later++) {
      state.loaderId = `later-document-${String(later)}`;
      await capture(shown);
    }
    state.fresh = 0;
    await capture(shown);
    expect(resolved()).toEqual([PASSWORD_FIELD]);

    state.loaderId = 'first-document';
    await capture(shown);
    expect(resolved()).toEqual([]);
  });

  it('keeps the password fields of every frame on the page, however many frames hold them', async () => {
    const { state, capture, resolved } = renderer();
    const shown = page();
    for (let frame = 0; frame < 100; frame++) {
      state.frame = `frame-${String(frame)}`;
      await capture(shown);
    }
    state.fresh = 0;
    state.frame = 'frame-0';
    await capture(shown);
    expect(resolved()).toEqual([PASSWORD_FIELD]);
  });

  it('forgets a password field whose node is gone', async () => {
    const { state, capture, resolved, marked } = renderer();
    const shown = page();
    await capture(shown);
    state.fresh = 0;
    state.gone = true;
    await capture(shown);
    expect(resolved()).toEqual([PASSWORD_FIELD]);
    expect(marked()).toEqual([]);

    await capture(shown);
    expect(resolved()).toEqual([]);
  });
});
