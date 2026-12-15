import { readFileSync } from 'node:fs';
import path from 'node:path';

import ts from 'typescript';
import { beforeAll, describe, expect, it } from 'vitest';

import type { ApiProperty, ApiReference } from './agent-docs/api-format.js';
import { generateApiReference } from './agent-docs/api-reference.js';
import { BrowserClaw, CrawlPage } from './browser.js';
import { UnknownOptionError } from './errors.js';
import {
  assertKnownOptions,
  BATCH_ACTION_KEYS,
  OPTION_SPECS,
  type KeyMarkers,
  type OptionApi,
  type OptionCheck,
} from './option-keys.js';

const root = path.resolve(import.meta.dirname, '..');
const APIS = Object.keys(OPTION_SPECS) as OptionApi[];
const UNCHECKED_DATA_PAYLOADS = ['page.setCookie'];

function caught(fn: () => void): UnknownOptionError {
  try {
    fn();
  } catch (err) {
    if (err instanceof UnknownOptionError) return err;
    throw err;
  }
  throw new Error('expected UnknownOptionError');
}

function sample(check: OptionCheck): unknown {
  if ('keys' in check) {
    return Object.fromEntries(
      Object.keys(check.keys).map((key) => {
        const nested = check.nested?.[key];
        return [key, nested === undefined ? 1 : sample(nested)];
      }),
    );
  }
  if ('each' in check) return [sample(check.each), sample(check.each)];
  return Object.entries(BATCH_ACTION_KEYS).map(([kind, markers]) => ({
    ...Object.fromEntries(Object.keys(markers).map((key) => [key, 1])),
    kind,
    ...(kind === 'fill' ? { fields: [{ ref: 'e1', type: 'text', value: 'x' }] } : {}),
    ...(kind === 'batch' ? { actions: [{ kind: 'click', ref: 'e1' }] } : {}),
  }));
}

const names = (markers: KeyMarkers): string[] => Object.keys(markers);
const optional = (markers: KeyMarkers): string[] => Object.keys(markers).filter((key) => markers[key] === '?');
const propNames = (props: ApiProperty[]): string[] => props.map((p) => p.name);
const propOptional = (props: ApiProperty[]): string[] => props.filter((p) => p.optional).map((p) => p.name);

describe('assertKnownOptions', () => {
  it('accepts every declared key of every registry entry', () => {
    for (const api of APIS) {
      const args = OPTION_SPECS[api].args.map((check) => (check === null ? 'x' : sample(check)));
      expect(() => {
        assertKnownOptions(api, ...args);
      }, api).not.toThrow();
    }
  });

  it('ignores unknown keys whose value is undefined', () => {
    expect(() => {
      assertKnownOptions('page.click', 'e1', { timeout: undefined, timeoutMs: 5 });
    }).not.toThrow();
    expect(() => {
      assertKnownOptions('BrowserClaw.launch', { ssrfPolicy: { hostnameAllowList: undefined } });
    }).not.toThrow();
  });

  it('rejects unknown keys and lists all of them in one error', () => {
    const err = caught(() => {
      assertKnownOptions('page.click', 'e1', { timeout: 1, delay: 2, force: true });
    });
    expect(err.options).toEqual(['timeout', 'delay']);
    expect(err.message).toMatch(/^page\.click\(\) got unknown options "timeout", "delay"\. Expected: /);
  });

  it('message names the method, the expected call and the help command', () => {
    const err = caught(() => {
      assertKnownOptions('page.click', 'e1', { timeout: 1 });
    });
    expect(err.message).toBe(
      'page.click() got unknown option "timeout". Expected: page.click(ref, { doubleClick?, button?, modifiers?, delayMs?, timeoutMs?, force?, signal? }). Details: npx browserclaw help page.click',
    );
  });

  it('message for a nested ssrfPolicy key lists the SsrfPolicy keys', () => {
    const err = caught(() => {
      assertKnownOptions('BrowserClaw.launch', { headless: true, ssrfPolicy: { hostnameAllowList: ['example.com'] } });
    });
    expect(err.message).toBe(
      'BrowserClaw.launch() got unknown option "ssrfPolicy.hostnameAllowList". Expected ssrfPolicy: { dangerouslyAllowPrivateNetwork?, allowPrivateNetwork?, allowedHostnames?, hostnameAllowlist?, blockedHostnames?, requireAllowlistedHostnames?, blockWorkers?, allowRfc2544BenchmarkRange?, allowIpv6UniqueLocalRange? }. Details: npx browserclaw help BrowserClaw.launch',
    );
  });

  it('UnknownOptionError is a TypeError named UnknownOptionError with api, options and expected', () => {
    const err = caught(() => {
      assertKnownOptions('page.hover', 'e1', { timeout: 1 });
    });
    expect(err).toBeInstanceOf(TypeError);
    expect(err.name).toBe('UnknownOptionError');
    expect(err.api).toBe('page.hover');
    expect(err.options).toEqual(['timeout']);
    expect(err.expected).toBe('page.hover(ref, { timeoutMs?, signal? })');
  });

  it('checks nested ssrfPolicy keys for launch and connect', () => {
    expect(
      caught(() => {
        assertKnownOptions('BrowserClaw.connect', 'http://127.0.0.1:9', {
          ssrfPolicy: { dangerouslyAllowPrivateNetwrok: true },
        });
      }).options,
    ).toEqual(['ssrfPolicy.dangerouslyAllowPrivateNetwrok']);
    const both = caught(() => {
      assertKnownOptions('BrowserClaw.launch', { headles: true, ssrfPolicy: { allowedHostname: ['localhost'] } });
    });
    expect(both.options).toEqual(['headles', 'ssrfPolicy.allowedHostname']);
    expect(both.expected).toMatch(
      /^BrowserClaw\.launch\(\{ url\?, headless\?, .*allowedOutputRoots\?, maxDownloadBytes\?, maxTotalDownloadBytes\?, maxTraceDurationMs\?, maxTraceBytes\?, maxTotalTraceBytes\? \}\); ssrfPolicy: \{ /,
    );
    expect(both.message).toContain('Expected: BrowserClaw.launch({ url?, ');
  });

  it('rejects fill fields with text instead of value and reports fields[0].text', () => {
    const err = caught(() => {
      assertKnownOptions('page.fill', [
        { ref: 'e1', text: 'Jane' },
        { ref: 'e2', value: 'ok' },
        { ref: 'e3', text: 'x' },
      ]);
    });
    expect(err.options).toEqual(['fields[0].text', 'fields[2].text']);
    expect(err.message).toBe(
      'page.fill() got unknown options "fields[0].text", "fields[2].text". Expected fields[i]: { ref, type?, value? }. Details: npx browserclaw help page.fill',
    );
  });

  it('checks batch actions by kind, including nested batch actions', () => {
    const err = caught(() => {
      assertKnownOptions('page.batch', [
        { kind: 'type', ref: 'e1', text: 'a' },
        { kind: 'click', ref: 'e2', timeout: 1 },
        {
          kind: 'batch',
          actions: [
            { kind: 'press', key: 'Enter' },
            { kind: 'fill', fields: [{ ref: 'e3', text: 'x' }] },
          ],
        },
      ]);
    });
    expect(err.options).toEqual(['actions[1].timeout', 'actions[2].actions[1].fields[0].text']);
    expect(err.expected).toBe(
      'actions[1] (kind "click"): { kind, ref?, selector?, targetId?, doubleClick?, button?, modifiers?, delayMs?, timeoutMs? }; actions[2].actions[1].fields[i]: { ref, type?, value? }',
    );
    expect(() => {
      assertKnownOptions('page.batch', [{ kind: 'click', ref: 'e1' }], { stopOnError: false, retries: 1 });
    }).toThrow('got unknown option "retries"');
  });

  it('leaves unknown batch kinds to batch own validation', () => {
    expect(() => {
      assertKnownOptions('page.batch', [{ kind: 'teleport', anywhere: true }, 'not an action', null]);
    }).not.toThrow();
  });

  it('does not inspect arrays, null, primitives or class instances in an options slot', () => {
    class Opts {
      bogus = 1;
    }
    for (const value of [[{ bogus: 1 }], null, undefined, 'bogus', 42, new Opts(), new Map([['bogus', 1]])])
      expect(() => {
        assertKnownOptions('page.click', 'e1', value);
      }).not.toThrow();
    expect(() => {
      assertKnownOptions('page.click', 'e1', Object.assign(Object.create(null) as object, { bogus: 1 }));
    }).toThrow(UnknownOptionError);
  });

  it('rejects nth on clickByText and clickByRole and accepts index on clickByRole', () => {
    expect(
      caught(() => {
        assertKnownOptions('page.clickByText', 'Save', { nth: 1 });
      }).options,
    ).toEqual(['nth']);
    expect(
      caught(() => {
        assertKnownOptions('page.clickByRole', 'button', 'Save', { nth: 1 });
      }).options,
    ).toEqual(['nth']);
    expect(() => {
      assertKnownOptions('page.clickByRole', 'button', 'Save', { index: 1 });
    }).not.toThrow();
  });

  it('covered methods reject before they connect to a browser', async () => {
    const page = new CrawlPage('http://127.0.0.1:9', 'missing-target');
    await expect(page.click('e1', { timeout: 1 } as never)).rejects.toThrow(UnknownOptionError);
    await expect(page.fill([{ ref: 'e1', text: 'x' }] as never)).rejects.toThrow('fields[0].text');
    await expect(BrowserClaw.connect('http://127.0.0.1:9', { authTokn: 'x' } as never)).rejects.toThrow(
      UnknownOptionError,
    );
  });
});

describe('option registry', () => {
  let ref: ApiReference;
  beforeAll(() => {
    ref = generateApiReference(root);
  }, 60_000);

  it('registry matches api.json', () => {
    for (const api of APIS) {
      const entry = ref.entries.find((e) => e.name === api);
      expect(entry, api).toBeDefined();
      const spec = OPTION_SPECS[api];
      spec.args.forEach((check: OptionCheck | null, index) => {
        if (check === null) return;
        if ('keys' in check) {
          const props = entry?.options?.properties ?? [];
          expect(propNames(props), api).toEqual(names(check.keys));
          expect(propOptional(props), api).toEqual(optional(check.keys));
          for (const [key, nested] of Object.entries(check.nested ?? {})) {
            const nestedProps = props.find((p) => p.name === key)?.properties ?? [];
            if (!('keys' in nested)) throw new Error(`${api}.${key}: expected a keys check`);
            expect(propNames(nestedProps), `${api} ${key}`).toEqual(names(nested.keys));
          }
          return;
        }
        const param = entry?.params[index]?.name;
        const elements = entry?.elements?.find((e) => e.param === param);
        if ('each' in check && 'keys' in check.each) {
          expect(propNames(elements?.properties ?? []), api).toEqual(names(check.each.keys));
          expect(propOptional(elements?.properties ?? []), api).toEqual(optional(check.each.keys));
          return;
        }
        const variants = elements?.variants ?? [];
        expect(variants.map((v) => v.kind).sort(), api).toEqual(Object.keys(BATCH_ACTION_KEYS).sort());
        for (const variant of variants) {
          const markers = BATCH_ACTION_KEYS[variant.kind as keyof typeof BATCH_ACTION_KEYS];
          expect(propNames(variant.properties), variant.kind).toEqual(names(markers));
          expect(propOptional(variant.properties), variant.kind).toEqual(optional(markers));
        }
      });
    }
    const withOptions = ref.entries.filter((e) => e.options !== undefined).map((e) => e.name);
    expect(withOptions.filter((name) => !(name in OPTION_SPECS)).sort()).toEqual(UNCHECKED_DATA_PAYLOADS);
  });

  it('every covered public method starts with assertKnownOptions for its own api name and parameters', () => {
    const file = path.join(root, 'src/browser.ts');
    const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
    const covered = new Set<string>();
    for (const statement of source.statements) {
      if (!ts.isClassDeclaration(statement) || statement.name === undefined) continue;
      const receiver = statement.name.text === 'CrawlPage' ? 'page' : 'browser';
      for (const member of statement.members) {
        if (!ts.isMethodDeclaration(member) || member.body === undefined || !ts.isIdentifier(member.name)) continue;
        const isStatic = member.modifiers?.some((m) => m.kind === ts.SyntaxKind.StaticKeyword) === true;
        const api = `${isStatic ? 'BrowserClaw' : receiver}.${member.name.text}`;
        if (!(api in OPTION_SPECS)) continue;
        covered.add(api);
        const first = member.body.statements.at(0);
        const call = first !== undefined && ts.isExpressionStatement(first) ? first.expression : undefined;
        expect(call !== undefined && ts.isCallExpression(call), api).toBe(true);
        if (call === undefined || !ts.isCallExpression(call)) continue;
        const expected = [
          `'${api}'`,
          ...member.parameters.map((p) => `${p.dotDotDotToken === undefined ? '' : '...'}${p.name.getText(source)}`),
        ];
        expect(call.expression.getText(source), api).toBe('assertKnownOptions');
        expect(
          call.arguments.map((a) => a.getText(source)),
          api,
        ).toEqual(expected);
      }
    }
    expect([...covered].sort()).toEqual([...APIS].sort());
  });
});
