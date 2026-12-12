import type { CDPSession } from 'playwright-core';
import { describe, expect, it } from 'vitest';

import {
  isSensitiveFieldDescriptor,
  PASSWORD_FIELD_MARKER_ATTRIBUTE,
  PASSWORD_FIELD_SELECTOR,
  SENSITIVE_FIELD_SELECTOR,
} from './field-descriptor.js';
import type { AXNode } from './native-tree.js';
import { REDACTED_FIELD_VALUE, redactSensitiveAXNodeValues } from './sensitive-field-values.js';

describe('a field that was a password field', () => {
  it.each([
    [{ tagName: 'INPUT', type: 'text', marked: true }, true],
    [{ tagName: 'INPUT', type: null, marked: true }, true],
    [{ tagName: 'INPUT', type: 'text', marked: false }, false],
    [{ tagName: 'INPUT', type: 'text' }, false],
    [{ tagName: 'DIV', type: null, marked: true }, false],
  ])('%o -> %s', (field, sensitive) => {
    expect(isSensitiveFieldDescriptor(field)).toBe(sensitive);
  });

  it('stays in the sensitive selector through its marker', () => {
    expect(PASSWORD_FIELD_SELECTOR).toBe('input[type="password" i]');
    expect(SENSITIVE_FIELD_SELECTOR.split(', ')).toContain(`input[${PASSWORD_FIELD_MARKER_ATTRIBUTE}]`);
  });

  it('keeps its value masked in the accessibility tree once its type is text', async () => {
    const attributes: Record<number, string[]> = {
      7: ['type', 'text', PASSWORD_FIELD_MARKER_ATTRIBUTE, ''],
      8: ['type', 'text'],
    };
    const session = {
      send: (_method: string, { backendNodeId }: { backendNodeId: number }) =>
        Promise.resolve({ node: { nodeName: 'INPUT', attributes: attributes[backendNodeId] } }),
    } as unknown as CDPSession;
    const nodes: AXNode[] = [
      { nodeId: '1', role: { value: 'textbox' }, value: { value: 'hunter2-secret' }, backendDOMNodeId: 7 },
      { nodeId: '2', role: { value: 'textbox' }, value: { value: 'Lisbon-visible' }, backendDOMNodeId: 8 },
    ];
    await redactSensitiveAXNodeValues(session, nodes);
    expect(nodes.map((node) => node.value?.value)).toEqual([REDACTED_FIELD_VALUE, 'Lisbon-visible']);
  });
});
