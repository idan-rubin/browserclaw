import { randomUUID } from 'node:crypto';
import { mkdir, rename, writeFile, symlink, rm, realpath, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, resolve, join } from 'node:path';

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import {
  isInternalUrl,
  createPinnedLookup,
  resolvePinnedHostnameWithPolicy,
  assertBrowserNavigationAllowed,
  assertBrowserServerAddressAllowed,
  assertCdpEndpointAllowed,
  scopeCdpPolicyToConfiguredEndpoint,
  BrowserCdpEndpointBlockedError,
  assertSafeOutputPath,
  resolveConfinedOutputRoot,
  assertSafeUploadPaths,
  resolveStrictExistingUploadPaths,
  resolvePathWithinRoot,
  resolveWritablePathWithinRoot,
  resolveExistingPathsWithinRoot,
  resolveStrictExistingPathsWithinRoot,
  sanitizeUntrustedFileName,
  writeConfinedOutput,
  writeViaSiblingTempPath,
  assertBrowserNavigationResultAllowed,
  assertBrowserNavigationRedirectChainAllowed,
  requiresInspectableBrowserNavigationRedirects,
  requiresInspectableBrowserNavigationRedirectsForUrl,
  withBrowserNavigationPolicy,
  InvalidBrowserNavigationUrlError,
  DEFAULT_BROWSER_TMP_DIR,
  DEFAULT_DOWNLOAD_DIR,
  DEFAULT_UPLOAD_DIR,
} from './security.js';
import type { LookupFn } from './security.js';
import type { SsrfPolicy } from './types.js';

// ── Helpers ──

/** Strict policy: private network NOT allowed */
const STRICT_POLICY: SsrfPolicy = { dangerouslyAllowPrivateNetwork: false };
const GATED_POLICY: SsrfPolicy = { ...STRICT_POLICY, requireAllowlistedHostnames: true };

/** Permissive policy: private network allowed */
const PERMISSIVE_POLICY: SsrfPolicy = { dangerouslyAllowPrivateNetwork: true };

/** Mock DNS lookup that resolves a hostname to a single public IP */
function mockPublicLookup(): LookupFn {
  return (() => Promise.resolve([{ address: '93.184.216.34', family: 4 }])) as unknown as LookupFn;
}

/** Mock DNS lookup that resolves a hostname to a loopback IP */
function mockLoopbackLookup(): LookupFn {
  return (() => Promise.resolve([{ address: '127.0.0.1', family: 4 }])) as unknown as LookupFn;
}

/** Mock DNS lookup that resolves a hostname to a private (non-loopback) IP */
function mockPrivateLookup(): LookupFn {
  return (() => Promise.resolve([{ address: '10.0.0.5', family: 4 }])) as unknown as LookupFn;
}

/** Mock DNS lookup that resolves a hostname to a caller-chosen address */
function mockLookupOf(address: string, family = 4): LookupFn {
  return (() => Promise.resolve([{ address, family }])) as unknown as LookupFn;
}

/** Mock DNS lookup that throws (simulating failed resolution) */
function mockFailingLookup(): LookupFn {
  return (() => Promise.reject(new Error('DNS resolution failed'))) as unknown as LookupFn;
}

const PROXY_ENV_KEYS = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy'] as const;

/** Run a callback with all proxy env vars temporarily cleared */
async function withoutProxyEnv(fn: () => Promise<void>): Promise<void> {
  const saved = Object.fromEntries(PROXY_ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of PROXY_ENV_KEYS) Reflect.deleteProperty(process.env, k);
  try {
    await fn();
  } finally {
    for (const k of PROXY_ENV_KEYS) {
      if (saved[k] !== undefined) process.env[k] = saved[k];
    }
  }
}

/** DNS record shape returned by pinned lookup */
interface DnsRecord {
  address: string;
  family: number;
}

// Typed callback overloads for calling pinned lookup in tests.
// dns.lookup has complex overloads; these narrow them for test convenience.

type SingleCb = (
  hostname: string,
  cb: (err: NodeJS.ErrnoException | null, address: string, family: number) => void,
) => void;

type AllCb = (
  hostname: string,
  opts: { all: true; family?: number },
  cb: (err: NodeJS.ErrnoException | null, records: DnsRecord[]) => void,
) => void;

/** Invoke pinned lookup (single-result, 2-arg form) and return a promise */
function callPinnedSingle(
  lookup: ReturnType<typeof createPinnedLookup>,
  hostname: string,
): Promise<{ err: NodeJS.ErrnoException | null; address: string; family: number }> {
  return new Promise((res) => {
    (lookup as unknown as SingleCb)(hostname, (err, address, family) => {
      res({ err, address, family });
    });
  });
}

/** Invoke pinned lookup with { all: true } and return a promise */
function callPinnedAll(
  lookup: ReturnType<typeof createPinnedLookup>,
  hostname: string,
  opts?: { family?: number },
): Promise<DnsRecord[]> {
  return new Promise((res) => {
    (lookup as unknown as AllCb)(hostname, { all: true, ...opts }, (_err, records) => {
      res(records);
    });
  });
}

// ── Temp directory helpers for filesystem tests ──

async function createTempRoot(): Promise<string> {
  const root = join(tmpdir(), `browserclaw-test-${randomUUID()}`);
  await mkdir(root, { recursive: true });
  // Resolve symlinks (macOS /tmp -> /private/tmp) so path confinement checks work
  return realpath(root);
}

// ── Tests ──

describe('security.ts', () => {
  // ────────────────────────────────────────────────
  // Default constants
  // ────────────────────────────────────────────────

  describe('default constants', () => {
    it('should export DEFAULT_BROWSER_TMP_DIR', () => {
      expect(typeof DEFAULT_BROWSER_TMP_DIR).toBe('string');
      expect(DEFAULT_BROWSER_TMP_DIR.length).toBeGreaterThan(0);
    });

    it('should export DEFAULT_DOWNLOAD_DIR as a subdirectory of DEFAULT_BROWSER_TMP_DIR', () => {
      expect(DEFAULT_DOWNLOAD_DIR).toContain(DEFAULT_BROWSER_TMP_DIR);
      expect(DEFAULT_DOWNLOAD_DIR).toContain('downloads');
    });

    it('should export DEFAULT_UPLOAD_DIR as a subdirectory of DEFAULT_BROWSER_TMP_DIR', () => {
      expect(DEFAULT_UPLOAD_DIR).toContain(DEFAULT_BROWSER_TMP_DIR);
      expect(DEFAULT_UPLOAD_DIR).toContain('uploads');
    });
  });

  // ────────────────────────────────────────────────
  // InvalidBrowserNavigationUrlError
  // ────────────────────────────────────────────────

  describe('InvalidBrowserNavigationUrlError', () => {
    it('should be an instance of Error', () => {
      const err = new InvalidBrowserNavigationUrlError('test');
      expect(err).toBeInstanceOf(Error);
      expect(err.name).toBe('InvalidBrowserNavigationUrlError');
      expect(err.message).toBe('test');
    });
  });

  // ────────────────────────────────────────────────
  // withBrowserNavigationPolicy
  // ────────────────────────────────────────────────

  describe('withBrowserNavigationPolicy', () => {
    it('should return policy options when policy is provided', () => {
      const result = withBrowserNavigationPolicy(STRICT_POLICY);
      expect(result).toEqual({ ssrfPolicy: STRICT_POLICY });
    });

    it('should return empty options when policy is undefined', () => {
      const result = withBrowserNavigationPolicy(undefined);
      expect(result).toEqual({});
    });
  });

  // ────────────────────────────────────────────────
  // isInternalUrl — IPv4 private/reserved ranges
  // ────────────────────────────────────────────────

  describe('isInternalUrl', () => {
    describe('IPv4 loopback (127.0.0.0/8)', () => {
      it('should block 127.0.0.1', () => {
        expect(isInternalUrl('http://127.0.0.1')).toBe(true);
      });

      it('should block 127.255.255.255', () => {
        expect(isInternalUrl('http://127.255.255.255')).toBe(true);
      });

      it('should block 127.0.0.1 with port', () => {
        expect(isInternalUrl('http://127.0.0.1:8080')).toBe(true);
      });

      it('should block 127.1.2.3 (non-standard loopback)', () => {
        expect(isInternalUrl('http://127.1.2.3')).toBe(true);
      });
    });

    describe('IPv4 link-local (169.254.0.0/16)', () => {
      it('should block 169.254.0.1', () => {
        expect(isInternalUrl('http://169.254.0.1')).toBe(true);
      });

      it('should block 169.254.169.254 (cloud metadata)', () => {
        expect(isInternalUrl('http://169.254.169.254')).toBe(true);
      });

      it('should block 169.254.255.255', () => {
        expect(isInternalUrl('http://169.254.255.255')).toBe(true);
      });
    });

    describe('IPv4 RFC1918 private ranges', () => {
      it('should block 10.0.0.0/8 start', () => {
        expect(isInternalUrl('http://10.0.0.1')).toBe(true);
      });

      it('should block 10.255.255.255 end', () => {
        expect(isInternalUrl('http://10.255.255.255')).toBe(true);
      });

      it('should block 172.16.0.1 (/12 start)', () => {
        expect(isInternalUrl('http://172.16.0.1')).toBe(true);
      });

      it('should block 172.31.255.255 (/12 end)', () => {
        expect(isInternalUrl('http://172.31.255.255')).toBe(true);
      });

      it('should NOT block 172.32.0.1 (just outside /12)', () => {
        expect(isInternalUrl('http://172.32.0.1')).toBe(false);
      });

      it('should block 192.168.0.1', () => {
        expect(isInternalUrl('http://192.168.0.1')).toBe(true);
      });

      it('should block 192.168.255.255', () => {
        expect(isInternalUrl('http://192.168.255.255')).toBe(true);
      });
    });

    describe('IPv4 broadcast', () => {
      it('should block 255.255.255.255', () => {
        expect(isInternalUrl('http://255.255.255.255')).toBe(true);
      });
    });

    describe('IPv4 unspecified', () => {
      it('should block 0.0.0.0', () => {
        expect(isInternalUrl('http://0.0.0.0')).toBe(true);
      });
    });

    describe('IPv4 carrier-grade NAT (100.64.0.0/10)', () => {
      it('should block 100.64.0.1', () => {
        expect(isInternalUrl('http://100.64.0.1')).toBe(true);
      });

      it('should block 100.127.255.255', () => {
        expect(isInternalUrl('http://100.127.255.255')).toBe(true);
      });
    });

    describe('IPv4 multicast (224.0.0.0/4)', () => {
      it('should block 224.0.0.1', () => {
        expect(isInternalUrl('http://224.0.0.1')).toBe(true);
      });

      it('should block 239.255.255.255', () => {
        expect(isInternalUrl('http://239.255.255.255')).toBe(true);
      });
    });

    describe('IPv4 RFC2544 benchmark (198.18.0.0/15)', () => {
      it('should block 198.18.0.1 by default', () => {
        expect(isInternalUrl('http://198.18.0.1')).toBe(true);
      });

      it('should block 198.19.255.255 by default', () => {
        expect(isInternalUrl('http://198.19.255.255')).toBe(true);
      });

      it('should allow 198.18.0.1 when allowRfc2544BenchmarkRange is true', () => {
        expect(isInternalUrl('http://198.18.0.1', { allowRfc2544BenchmarkRange: true })).toBe(false);
      });

      it('should NOT allow 198.18.0.1 when policy does not explicitly allow it', () => {
        expect(isInternalUrl('http://198.18.0.1', {})).toBe(true);
      });
    });

    describe('valid public IPv4 addresses', () => {
      it('should allow 8.8.8.8 (Google DNS)', () => {
        expect(isInternalUrl('http://8.8.8.8')).toBe(false);
      });

      it('should allow 93.184.216.34 (public IP)', () => {
        expect(isInternalUrl('http://93.184.216.34')).toBe(false);
      });

      it('should allow 1.1.1.1 (Cloudflare DNS)', () => {
        expect(isInternalUrl('http://1.1.1.1')).toBe(false);
      });
    });

    // ────────────────────────────────────────────────
    // isInternalUrl — IPv6 ranges
    // ────────────────────────────────────────────────

    describe('IPv6 loopback', () => {
      it('should block ::1', () => {
        expect(isInternalUrl('http://[::1]')).toBe(true);
      });

      it('should block ::1 with port', () => {
        expect(isInternalUrl('http://[::1]:8080')).toBe(true);
      });
    });

    describe('IPv6 unspecified', () => {
      it('should block [::]', () => {
        expect(isInternalUrl('http://[::]')).toBe(true);
      });
    });

    describe('IPv6 link-local (fe80::/10)', () => {
      it('should block fe80::1', () => {
        expect(isInternalUrl('http://[fe80::1]')).toBe(true);
      });

      it('should block febf::1 (end of link-local)', () => {
        expect(isInternalUrl('http://[febf::1]')).toBe(true);
      });
    });

    describe('IPv6 unique-local (fc00::/7)', () => {
      it('should block fc00::1', () => {
        expect(isInternalUrl('http://[fc00::1]')).toBe(true);
      });

      it('should block fd00::1', () => {
        expect(isInternalUrl('http://[fd00::1]')).toBe(true);
      });

      it('should allow fc00::1 when allowIpv6UniqueLocalRange is true', () => {
        expect(isInternalUrl('http://[fc00::1]', { allowIpv6UniqueLocalRange: true })).toBe(false);
      });

      it('should allow fd00::1 when allowIpv6UniqueLocalRange is true', () => {
        expect(isInternalUrl('http://[fd00::1]', { allowIpv6UniqueLocalRange: true })).toBe(false);
      });

      it('should NOT allow fc00::1 when policy does not explicitly allow it', () => {
        expect(isInternalUrl('http://[fc00::1]', {})).toBe(true);
      });

      it('should still block other IPv6 ranges when only allowIpv6UniqueLocalRange is set', () => {
        expect(isInternalUrl('http://[::1]', { allowIpv6UniqueLocalRange: true })).toBe(true);
        expect(isInternalUrl('http://[fe80::1]', { allowIpv6UniqueLocalRange: true })).toBe(true);
        expect(isInternalUrl('http://[fec0::1]', { allowIpv6UniqueLocalRange: true })).toBe(true);
      });

      it('treats allowIpv6UniqueLocalRange as orthogonal to dangerouslyAllowPrivateNetwork', () => {
        // dangerouslyAllowPrivateNetwork alone does not unblock ULA at the isInternalUrl layer.
        expect(isInternalUrl('http://[fc00::1]', { dangerouslyAllowPrivateNetwork: true })).toBe(true);
        // Both flags together: ULA flag does the work, DAPN doesn't interfere.
        expect(
          isInternalUrl('http://[fc00::1]', {
            dangerouslyAllowPrivateNetwork: true,
            allowIpv6UniqueLocalRange: true,
          }),
        ).toBe(false);
      });
    });

    describe('IPv6 multicast (ff00::/8)', () => {
      it('should block ff02::1', () => {
        expect(isInternalUrl('http://[ff02::1]')).toBe(true);
      });

      it('should block ff05::1', () => {
        expect(isInternalUrl('http://[ff05::1]')).toBe(true);
      });
    });

    describe('IPv6 deprecated site-local (fec0::/10)', () => {
      it('should block fec0::1', () => {
        expect(isInternalUrl('http://[fec0::1]')).toBe(true);
      });
    });

    it.each([
      ['automatic multicast tunneling', '2001:3::1'],
      ['AS112', '2620:4f:8000::1'],
      ['deprecated ORCHID', '2001:10::1'],
      ['drone remote identification', '2001:30::1'],
      ['segment routing', '5f00::1'],
    ])('blocks the %s special-use IPv6 range', (_, address) => {
      expect(isInternalUrl(`https://[${address}]/`)).toBe(true);
    });

    it.each([
      ['IPv4-mapped', '::ffff:808:808'],
      ['IPv4-translatable', '::ffff:0:808:808'],
      ['well-known NAT64', '64:ff9b::808:808'],
      ['6to4', '2002:808:808::1'],
      ['Teredo', '2001:0::f7f7:f7f7'],
    ])('allows %s with a public embedded IPv4 address', (_, address) => {
      expect(isInternalUrl(`https://[${address}]/`)).toBe(false);
    });

    describe('IPv6 IPv4-mapped addresses (::ffff:x.x.x.x)', () => {
      it('should block ::ffff:127.0.0.1 (mapped loopback)', () => {
        expect(isInternalUrl('http://[::ffff:127.0.0.1]')).toBe(true);
      });

      it('should block ::ffff:192.168.1.1 (mapped private)', () => {
        expect(isInternalUrl('http://[::ffff:192.168.1.1]')).toBe(true);
      });

      it('should block ::ffff:10.0.0.1 (mapped RFC1918)', () => {
        expect(isInternalUrl('http://[::ffff:10.0.0.1]')).toBe(true);
      });

      it('should allow ::ffff:8.8.8.8 (mapped public)', () => {
        expect(isInternalUrl('http://[::ffff:8.8.8.8]')).toBe(false);
      });
    });

    describe('IPv6 6to4 (2002::/16) with embedded private IPv4', () => {
      // 2002:7f00:0001:: encodes 127.0.0.1
      it('should block 2002:7f00:0001:: (encodes 127.0.0.1)', () => {
        expect(isInternalUrl('http://[2002:7f00:0001::]')).toBe(true);
      });

      // 2002:c0a8:0101:: encodes 192.168.1.1
      it('should block 2002:c0a8:0101:: (encodes 192.168.1.1)', () => {
        expect(isInternalUrl('http://[2002:c0a8:0101::]')).toBe(true);
      });

      // 2002:0a00:0001:: encodes 10.0.0.1
      it('should block 2002:0a00:0001:: (encodes 10.0.0.1)', () => {
        expect(isInternalUrl('http://[2002:0a00:0001::]')).toBe(true);
      });
    });

    describe('IPv6 Teredo (2001:0000::/32) with embedded private IPv4', () => {
      // Teredo encodes IPv4 as XOR with 0xFFFF in last 32 bits
      // 127.0.0.1 = 7f.00.00.01 XOR ffff = 80ff:fffe
      it('should block 2001:0000::80ff:fffe (Teredo loopback)', () => {
        expect(isInternalUrl('http://[2001:0000::80ff:fffe]')).toBe(true);
      });
    });

    describe('IPv6 NAT64 (64:ff9b::/96)', () => {
      // 64:ff9b::127.0.0.1 — rfc6052 range with embedded loopback
      it('should block 64:ff9b::7f00:1 (NAT64 loopback)', () => {
        expect(isInternalUrl('http://[64:ff9b::7f00:1]')).toBe(true);
      });
    });

    describe('IPv6 ISATAP embedded IPv4', () => {
      // ISATAP: parts[4]=0x0000, parts[5]=0x5efe, followed by IPv4
      it('should block ::0:5efe:7f00:1 (ISATAP loopback)', () => {
        expect(isInternalUrl('http://[::5efe:127.0.0.1]')).toBe(true);
      });
    });

    describe('valid public IPv6', () => {
      it('should allow 2607:f8b0:4004:800::200e (Google)', () => {
        expect(isInternalUrl('http://[2607:f8b0:4004:800::200e]')).toBe(false);
      });
    });

    // ────────────────────────────────────────────────
    // isInternalUrl — Hostname blocking
    // ────────────────────────────────────────────────

    describe('hostname blocking', () => {
      it('should block localhost', () => {
        expect(isInternalUrl('http://localhost')).toBe(true);
      });

      it('should block localhost.localdomain', () => {
        expect(isInternalUrl('http://localhost.localdomain')).toBe(true);
      });

      it('should block metadata.google.internal', () => {
        expect(isInternalUrl('http://metadata.google.internal')).toBe(true);
      });

      it('should block *.localhost subdomains', () => {
        expect(isInternalUrl('http://foo.localhost')).toBe(true);
        expect(isInternalUrl('http://bar.baz.localhost')).toBe(true);
      });

      it('should block *.local domains', () => {
        expect(isInternalUrl('http://myhost.local')).toBe(true);
      });

      it('should block *.internal domains', () => {
        expect(isInternalUrl('http://my-service.internal')).toBe(true);
      });

      it('should block LOCALHOST (case-insensitive)', () => {
        expect(isInternalUrl('http://LOCALHOST')).toBe(true);
      });

      it('should block localhost. (trailing dot)', () => {
        expect(isInternalUrl('http://localhost.')).toBe(true);
      });
    });

    describe('valid public hostnames', () => {
      it('should allow playwright.dev', () => {
        expect(isInternalUrl('http://playwright.dev')).toBe(false);
      });

      it('should allow google.com', () => {
        expect(isInternalUrl('https://google.com')).toBe(false);
      });
    });

    // ────────────────────────────────────────────────
    // isInternalUrl — Edge cases
    // ────────────────────────────────────────────────

    describe('edge cases', () => {
      it('should treat invalid URL as internal (fail-closed)', () => {
        expect(isInternalUrl('not-a-url')).toBe(true);
      });

      it('should treat empty string as internal (fail-closed)', () => {
        expect(isInternalUrl('')).toBe(true);
      });

      it('should handle URL with path', () => {
        expect(isInternalUrl('http://127.0.0.1/admin')).toBe(true);
      });

      it('should handle URL with query string', () => {
        expect(isInternalUrl('http://192.168.1.1?foo=bar')).toBe(true);
      });

      it('should handle URL with credentials', () => {
        expect(isInternalUrl('http://user:pass@127.0.0.1')).toBe(true);
      });
    });

    // ────────────────────────────────────────────────
    // isInternalUrl — Legacy/non-canonical IPv4 literals
    // ────────────────────────────────────────────────

    describe('legacy IPv4 literals (non-canonical formats)', () => {
      it('should block octal IP format like 0177.0.0.1', () => {
        // Non-canonical formats should be blocked (fail-closed)
        expect(isInternalUrl('http://0177.0.0.1')).toBe(true);
      });

      it('should block hex IP format like 0x7f.0.0.1', () => {
        expect(isInternalUrl('http://0x7f.0.0.1')).toBe(true);
      });
    });
  });

  // ────────────────────────────────────────────────
  // assertBrowserNavigationAllowed
  // ────────────────────────────────────────────────

  describe('assertBrowserNavigationAllowed', () => {
    it('should reject empty URL', async () => {
      await expect(assertBrowserNavigationAllowed({ url: '' })).rejects.toThrow(InvalidBrowserNavigationUrlError);
    });

    it('should reject invalid URL', async () => {
      await expect(assertBrowserNavigationAllowed({ url: 'not-a-url' })).rejects.toThrow(
        InvalidBrowserNavigationUrlError,
      );
    });

    it('rejects URL-embedded credentials and points at the credentials API', async () => {
      await expect(assertBrowserNavigationAllowed({ url: 'https://user:pass@example.com/' })).rejects.toThrow(
        'URL-embedded credentials are not supported',
      );
      await expect(assertBrowserNavigationAllowed({ url: 'https://user@example.com/' })).rejects.toThrow(
        'URL-embedded credentials are not supported',
      );
    });

    it('redacts credential-bearing text from invalid-URL errors', async () => {
      await expect(assertBrowserNavigationAllowed({ url: 'http://user:pass@' })).rejects.toThrow(
        '[redacted credential-bearing URL]',
      );
    });

    it('should reject file: protocol', async () => {
      await expect(assertBrowserNavigationAllowed({ url: 'file:///etc/passwd' })).rejects.toThrow(
        'unsupported protocol',
      );
    });

    it('should reject javascript: protocol', async () => {
      await expect(assertBrowserNavigationAllowed({ url: 'javascript:alert(1)' })).rejects.toThrow(
        'unsupported protocol',
      );
    });

    it('should reject data: protocol', async () => {
      await expect(assertBrowserNavigationAllowed({ url: 'data:text/html,<h1>Hi</h1>' })).rejects.toThrow(
        'unsupported protocol',
      );
    });

    it('rejects direct navigation to a Chromium extension resource', async () => {
      await expect(
        assertBrowserNavigationAllowed({ url: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop/panel.html' }),
      ).rejects.toThrow(InvalidBrowserNavigationUrlError);
    });

    it('should reject ftp: protocol', async () => {
      await expect(assertBrowserNavigationAllowed({ url: 'ftp://ftp.playwright.dev' })).rejects.toThrow(
        'unsupported protocol',
      );
    });

    it('should allow about:blank', async () => {
      await expect(assertBrowserNavigationAllowed({ url: 'about:blank' })).resolves.toBeUndefined();
    });

    it('should allow public URL with mock DNS', async () => {
      await withoutProxyEnv(async () => {
        await expect(
          assertBrowserNavigationAllowed({
            url: 'https://playwright.dev',
            lookupFn: mockPublicLookup(),
            ssrfPolicy: { ...STRICT_POLICY, hostnameAllowlist: ['playwright.dev'] },
          }),
        ).resolves.toBeUndefined();
      });
    });

    it('should block private IP with strict policy', async () => {
      await expect(
        assertBrowserNavigationAllowed({
          url: 'http://192.168.1.1',
          lookupFn: mockPublicLookup(),
          ssrfPolicy: STRICT_POLICY,
        }),
      ).rejects.toThrow(InvalidBrowserNavigationUrlError);
    });

    it('should block when DNS resolves to loopback with strict policy', async () => {
      await expect(
        assertBrowserNavigationAllowed({
          url: 'https://evil.com',
          lookupFn: mockLoopbackLookup(),
          ssrfPolicy: { ...STRICT_POLICY, hostnameAllowlist: ['evil.com'] },
        }),
      ).rejects.toThrow(InvalidBrowserNavigationUrlError);
    });

    describe('requireAllowlistedHostnames — IP-literal / allow-list gate', () => {
      it('blocks an unlisted hostname before DNS when the gate is enabled', async () => {
        await withoutProxyEnv(async () => {
          const lookup = vi.fn(mockPublicLookup());
          await expect(
            assertBrowserNavigationAllowed({
              url: 'https://example.com',
              lookupFn: lookup as unknown as LookupFn,
              ssrfPolicy: GATED_POLICY,
            }),
          ).rejects.toThrow('requires an IP-literal URL or an allow-listed hostname');
          expect(lookup).not.toHaveBeenCalled();
        });
      });

      it('fires with the flag alone, without an explicit dangerouslyAllowPrivateNetwork', async () => {
        await withoutProxyEnv(async () => {
          await expect(
            assertBrowserNavigationAllowed({
              url: 'https://example.com',
              lookupFn: mockPublicLookup(),
              ssrfPolicy: { requireAllowlistedHostnames: true },
            }),
          ).rejects.toThrow('requires an IP-literal URL or an allow-listed hostname');
        });
      });

      it('allows an IP-literal URL', async () => {
        await withoutProxyEnv(async () => {
          await expect(
            assertBrowserNavigationAllowed({ url: 'http://93.184.216.34/', ssrfPolicy: GATED_POLICY }),
          ).resolves.toBeUndefined();
        });
      });

      it('allows an IPv6-literal URL', async () => {
        await withoutProxyEnv(async () => {
          await expect(
            assertBrowserNavigationAllowed({
              url: 'http://[2606:2800:220:1:248:1893:25c8:1946]/',
              ssrfPolicy: GATED_POLICY,
            }),
          ).resolves.toBeUndefined();
        });
      });

      it('allows an explicitly allow-listed hostname', async () => {
        await withoutProxyEnv(async () => {
          await expect(
            assertBrowserNavigationAllowed({
              url: 'https://internal.corp',
              lookupFn: mockPublicLookup(),
              ssrfPolicy: { ...GATED_POLICY, allowedHostnames: ['internal.corp'] },
            }),
          ).resolves.toBeUndefined();
        });
      });

      it('allows a hostname matching a hostnameAllowlist pattern', async () => {
        await withoutProxyEnv(async () => {
          await expect(
            assertBrowserNavigationAllowed({
              url: 'https://api.internal.corp',
              lookupFn: mockPublicLookup(),
              ssrfPolicy: { ...GATED_POLICY, hostnameAllowlist: ['*.internal.corp'] },
            }),
          ).resolves.toBeUndefined();
        });
      });

      it('does not grant private-address access to a gate-admitted hostnameAllowlist entry', async () => {
        await withoutProxyEnv(async () => {
          await expect(
            assertBrowserNavigationAllowed({
              url: 'https://private-answer.gate.example',
              lookupFn: mockPrivateLookup(),
              ssrfPolicy: { ...GATED_POLICY, hostnameAllowlist: ['*.gate.example'] },
            }),
          ).rejects.toThrow('resolves to');
        });
      });

      it('rejects an unlisted hostname even when the gate has a hostnameAllowlist pattern', async () => {
        await withoutProxyEnv(async () => {
          await expect(
            assertBrowserNavigationAllowed({
              url: 'https://outside-gate.example',
              lookupFn: mockPublicLookup(),
              ssrfPolicy: { ...GATED_POLICY, hostnameAllowlist: ['*.gate.example'] },
            }),
          ).rejects.toThrow('requires an IP-literal URL or an allow-listed hostname');
        });
      });

      it('is inert when private network access is allowed', async () => {
        await withoutProxyEnv(async () => {
          await expect(
            assertBrowserNavigationAllowed({
              url: 'https://example.com',
              lookupFn: mockPublicLookup(),
              ssrfPolicy: { ...PERMISSIVE_POLICY, requireAllowlistedHostnames: true },
            }),
          ).resolves.toBeUndefined();
        });
      });

      it.each([undefined, STRICT_POLICY, { allowedHostnames: ['other.com'] }, { requireAllowlistedHostnames: false }])(
        'accepts public DNS and rejects private DNS without the opt-in gate (%j)',
        async (ssrfPolicy) => {
          await withoutProxyEnv(async () => {
            const opts = { url: 'https://example.com', ssrfPolicy };
            await expect(
              assertBrowserNavigationAllowed({ ...opts, lookupFn: mockPublicLookup() }),
            ).resolves.toBeUndefined();
            await expect(
              assertBrowserNavigationAllowed({
                url: 'https://private.example.com',
                ssrfPolicy,
                lookupFn: mockPrivateLookup(),
              }),
            ).rejects.toThrow('internal/loopback address blocked');
          });
        },
      );
    });

    describe('proxy-routed browser fail-close', () => {
      it('blocks navigation when browserProxyMode is explicit-browser-proxy under a non-permissive policy', async () => {
        await withoutProxyEnv(async () => {
          await expect(
            assertBrowserNavigationAllowed({
              url: 'http://93.184.216.34/',
              ssrfPolicy: STRICT_POLICY,
              browserProxyMode: 'explicit-browser-proxy',
            }),
          ).rejects.toThrow('proxy-routed');
        });
      });

      it('allows proxy-routed navigation when private network is permitted', async () => {
        await withoutProxyEnv(async () => {
          await expect(
            assertBrowserNavigationAllowed({
              url: 'https://example.com',
              lookupFn: mockPublicLookup(),
              ssrfPolicy: PERMISSIVE_POLICY,
              browserProxyMode: 'explicit-browser-proxy',
            }),
          ).resolves.toBeUndefined();
        });
      });

      it('does not block when browserProxyMode is direct', async () => {
        await withoutProxyEnv(async () => {
          await expect(
            assertBrowserNavigationAllowed({
              url: 'http://93.184.216.34/',
              ssrfPolicy: STRICT_POLICY,
              browserProxyMode: 'direct',
            }),
          ).resolves.toBeUndefined();
        });
      });
    });

    it('should block when DNS fails with strict policy', async () => {
      await expect(
        assertBrowserNavigationAllowed({
          url: 'https://nonexistent.invalid',
          lookupFn: mockFailingLookup(),
          ssrfPolicy: { ...STRICT_POLICY, hostnameAllowlist: ['nonexistent.invalid'] },
        }),
      ).rejects.toThrow(InvalidBrowserNavigationUrlError);
    });

    it('should allow private IP with permissive policy', async () => {
      await expect(
        assertBrowserNavigationAllowed({
          url: 'http://192.168.1.1',
          lookupFn: mockPublicLookup(),
          ssrfPolicy: PERMISSIVE_POLICY,
        }),
      ).resolves.toBeUndefined();
    });

    it('should block when proxy env vars are set with strict policy (fail closed)', async () => {
      const original = process.env.HTTP_PROXY;
      process.env.HTTP_PROXY = 'http://proxy.playwright.dev:8080';
      try {
        await expect(
          assertBrowserNavigationAllowed({
            url: 'https://playwright.dev',
            lookupFn: mockPublicLookup(),
            ssrfPolicy: STRICT_POLICY,
          }),
        ).rejects.toThrow('proxy variables are set');
      } finally {
        if (original !== undefined) process.env.HTTP_PROXY = original;
        else delete process.env.HTTP_PROXY;
      }
    });

    it('should allow navigation when proxy env vars are set with permissive policy', async () => {
      const original = process.env.HTTP_PROXY;
      process.env.HTTP_PROXY = 'http://proxy.playwright.dev:8080';
      try {
        await expect(
          assertBrowserNavigationAllowed({
            url: 'https://playwright.dev',
            lookupFn: mockPublicLookup(),
            ssrfPolicy: PERMISSIVE_POLICY,
          }),
        ).resolves.toBeUndefined();
      } finally {
        if (original !== undefined) process.env.HTTP_PROXY = original;
        else delete process.env.HTTP_PROXY;
      }
    });
  });

  // ────────────────────────────────────────────────
  // resolvePinnedHostnameWithPolicy — DNS pinning
  // ────────────────────────────────────────────────

  describe('resolvePinnedHostnameWithPolicy', () => {
    it('should resolve a public hostname and return pinned lookup', async () => {
      const result = await resolvePinnedHostnameWithPolicy('playwright.dev', {
        lookupFn: mockPublicLookup(),
        policy: STRICT_POLICY,
      });
      expect(result.hostname).toBe('playwright.dev');
      expect(result.addresses).toContain('93.184.216.34');
      expect(typeof result.lookup).toBe('function');
    });

    it('should reject empty hostname', async () => {
      await expect(resolvePinnedHostnameWithPolicy('', { lookupFn: mockPublicLookup() })).rejects.toThrow(
        InvalidBrowserNavigationUrlError,
      );
    });

    it('should block hostname resolving to private IP with strict policy', async () => {
      await expect(
        resolvePinnedHostnameWithPolicy('evil.com', {
          lookupFn: mockLoopbackLookup(),
          policy: STRICT_POLICY,
        }),
      ).rejects.toThrow(InvalidBrowserNavigationUrlError);
    });

    it('blocks an allow-listed hostname that resolves to a cloud-metadata/link-local address', async () => {
      const metadataLookup = (() =>
        Promise.resolve([{ address: '169.254.169.254', family: 4 }])) as unknown as LookupFn;
      await expect(
        resolvePinnedHostnameWithPolicy('bastion.example', {
          lookupFn: metadataLookup,
          policy: { allowedHostnames: ['bastion.example'] },
        }),
      ).rejects.toThrow(InvalidBrowserNavigationUrlError);
    });

    it('still allows an allow-listed hostname that resolves to a normal private IP', async () => {
      const rfc1918Lookup = (() => Promise.resolve([{ address: '10.0.0.5', family: 4 }])) as unknown as LookupFn;
      const result = await resolvePinnedHostnameWithPolicy('bastion.example', {
        lookupFn: rfc1918Lookup,
        policy: { allowedHostnames: ['bastion.example'] },
      });
      expect(result.addresses).toContain('10.0.0.5');
    });

    it('should allow localhost with permissive policy', async () => {
      const result = await resolvePinnedHostnameWithPolicy('localhost', {
        lookupFn: mockLoopbackLookup(),
        policy: PERMISSIVE_POLICY,
      });
      expect(result.hostname).toBe('localhost');
      expect(result.addresses).toContain('127.0.0.1');
    });

    it('should block when DNS returns empty results', async () => {
      const emptyLookup = (() => Promise.resolve([])) as unknown as LookupFn;
      await expect(
        resolvePinnedHostnameWithPolicy('empty.com', {
          lookupFn: emptyLookup,
          policy: STRICT_POLICY,
        }),
      ).rejects.toThrow(InvalidBrowserNavigationUrlError);
    });

    it('should block when DNS lookup throws', async () => {
      await expect(
        resolvePinnedHostnameWithPolicy('fail.com', {
          lookupFn: mockFailingLookup(),
          policy: STRICT_POLICY,
        }),
      ).rejects.toThrow(InvalidBrowserNavigationUrlError);
    });

    it('should prefer IPv4 addresses over IPv6 in deduplication', async () => {
      const multiLookup = (() =>
        Promise.resolve([
          { address: '2607:f8b0:4004:800::200e', family: 6 },
          { address: '93.184.216.34', family: 4 },
          { address: '2607:f8b0:4004:800::200f', family: 6 },
        ])) as unknown as LookupFn;
      const result = await resolvePinnedHostnameWithPolicy('multi.com', {
        lookupFn: multiLookup,
        policy: STRICT_POLICY,
      });
      // IPv4 should come first
      expect(result.addresses[0]).toBe('93.184.216.34');
    });

    it('should deduplicate addresses', async () => {
      const dupLookup = (() =>
        Promise.resolve([
          { address: '93.184.216.34', family: 4 },
          { address: '93.184.216.34', family: 4 },
        ])) as unknown as LookupFn;
      const result = await resolvePinnedHostnameWithPolicy('dup.com', {
        lookupFn: dupLookup,
        policy: STRICT_POLICY,
      });
      expect(result.addresses).toHaveLength(1);
    });

    it('does not serve a permissive-ULA cached result to a strict-ULA caller', async () => {
      const ulaLookup = (() => Promise.resolve([{ address: 'fc00::1', family: 6 }])) as unknown as LookupFn;
      const hostname = `cache-iso-${randomUUID().slice(0, 8)}.test`;
      const permissive = await resolvePinnedHostnameWithPolicy(hostname, {
        lookupFn: ulaLookup,
        policy: { allowIpv6UniqueLocalRange: true },
      });
      expect(permissive.addresses).toContain('fc00::1');
      await expect(
        resolvePinnedHostnameWithPolicy(hostname, {
          lookupFn: ulaLookup,
          policy: STRICT_POLICY,
        }),
      ).rejects.toThrow(InvalidBrowserNavigationUrlError);
    });

    it('should honor hostnameAllowlist restriction', async () => {
      await expect(
        resolvePinnedHostnameWithPolicy('evil.com', {
          lookupFn: mockPublicLookup(),
          policy: { ...STRICT_POLICY, hostnameAllowlist: ['allowed.com'] },
        }),
      ).rejects.toThrow('not in the allowlist');
    });

    it('should allow hostname matching allowlist wildcard pattern', async () => {
      const result = await resolvePinnedHostnameWithPolicy('api.allowed.com', {
        lookupFn: mockPublicLookup(),
        policy: { ...STRICT_POLICY, hostnameAllowlist: ['*.allowed.com'] },
      });
      expect(result.hostname).toBe('api.allowed.com');
    });

    it('should NOT match wildcard pattern against the base domain itself', async () => {
      await expect(
        resolvePinnedHostnameWithPolicy('allowed.com', {
          lookupFn: mockPublicLookup(),
          policy: { ...STRICT_POLICY, hostnameAllowlist: ['*.allowed.com'] },
        }),
      ).rejects.toThrow('not in the allowlist');
    });

    it('should allow explicitly allowedHostnames even with private IPs', async () => {
      const result = await resolvePinnedHostnameWithPolicy('internal.myapp.com', {
        lookupFn: mockPrivateLookup(),
        policy: { ...STRICT_POLICY, allowedHostnames: ['internal.myapp.com'] },
      });
      expect(result.hostname).toBe('internal.myapp.com');
    });

    it('blocks an allow-listed hostname that resolves to a loopback address (DNS rebinding)', async () => {
      await expect(
        resolvePinnedHostnameWithPolicy('rebind-loopback.myapp.com', {
          lookupFn: mockLoopbackLookup(),
          policy: { ...STRICT_POLICY, allowedHostnames: ['rebind-loopback.myapp.com'] },
        }),
      ).rejects.toThrow('resolves to a loopback address');
    });

    it('blocks an allow-listed hostname that resolves to an IPv6-embedded loopback address', async () => {
      await expect(
        resolvePinnedHostnameWithPolicy('rebind-embedded.myapp.com', {
          lookupFn: mockLookupOf('::ffff:127.0.0.1', 6),
          policy: { ...STRICT_POLICY, allowedHostnames: ['rebind-embedded.myapp.com'] },
        }),
      ).rejects.toThrow('resolves to a loopback address');
    });

    it('blocks an allow-listed hostname that resolves to an unspecified address', async () => {
      for (const [hostname, address] of [
        ['rebind-unspec4.myapp.com', '0.0.0.0'],
        ['rebind-unspec6.myapp.com', '::'],
      ] as const) {
        await expect(
          resolvePinnedHostnameWithPolicy(hostname, {
            lookupFn: mockLookupOf(address, address.includes(':') ? 6 : 4),
            policy: { ...STRICT_POLICY, allowedHostnames: [hostname] },
          }),
        ).rejects.toThrow('resolves to an unspecified address');
      }
    });

    it('blocks an allow-listed hostname resolving to an embedded-IPv4 metadata/link-local address', async () => {
      // IPv4-mapped, CGNAT-metadata-mapped, and 6to4-embedded forms all reach the
      // metadata/link-local target once Node dials the v6 address.
      const cases: [string, string][] = [
        ['rebind-meta-mapped.myapp.com', '::ffff:169.254.169.254'],
        ['rebind-cgnat-mapped.myapp.com', '::ffff:100.100.100.200'],
        ['rebind-meta-6to4.myapp.com', '2002:a9fe:a9fe::1'],
      ];
      for (const [hostname, address] of cases) {
        await expect(
          resolvePinnedHostnameWithPolicy(hostname, {
            lookupFn: mockLookupOf(address, 6),
            policy: { ...STRICT_POLICY, allowedHostnames: [hostname] },
          }),
        ).rejects.toThrow('cloud-metadata/link-local');
      }
    });

    it('still allows an allow-listed hostname resolving to an ordinary private IP (control)', async () => {
      const result = await resolvePinnedHostnameWithPolicy('rebind-ok.myapp.com', {
        lookupFn: mockLookupOf('10.1.2.3', 4),
        policy: { ...STRICT_POLICY, allowedHostnames: ['rebind-ok.myapp.com'] },
      });
      expect(result.hostname).toBe('rebind-ok.myapp.com');
    });

    it('allows an allow-listed explicit loopback hostname to resolve to loopback', async () => {
      for (const hostname of ['localhost', '127.0.0.1', 'dev.localhost']) {
        const result = await resolvePinnedHostnameWithPolicy(hostname, {
          lookupFn: mockLoopbackLookup(),
          policy: { ...STRICT_POLICY, allowedHostnames: [hostname] },
        });
        expect(result.hostname).toBe(hostname);
      }
    });

    it('should normalize hostname (case, trailing dot) before checking', async () => {
      const result = await resolvePinnedHostnameWithPolicy('PLAYWRIGHT.DEV.', {
        lookupFn: mockPublicLookup(),
        policy: STRICT_POLICY,
      });
      expect(result.hostname).toBe('playwright.dev');
    });

    it('keeps delimiter-containing policies isolated while reusing equivalent policy entries', async () => {
      const hostname = `policy-delimiter-${randomUUID()}.example`;
      const lookup = vi.fn(() => Promise.resolve([{ address: '10.1.2.3', family: 4 }]));
      const lookupFn = lookup as unknown as LookupFn;
      const allowedHostnames = ['a.example', hostname];
      const permitted = await resolvePinnedHostnameWithPolicy(hostname, {
        lookupFn,
        policy: { allowedHostnames },
      });
      expect(permitted.addresses).toEqual(['10.1.2.3']);
      await expect(
        resolvePinnedHostnameWithPolicy(hostname, {
          lookupFn,
          policy: { allowedHostnames: [...allowedHostnames].reverse() },
        }),
      ).resolves.toBe(permitted);
      expect(lookup).toHaveBeenCalledOnce();
      await expect(
        resolvePinnedHostnameWithPolicy(hostname, {
          lookupFn,
          policy: { allowedHostnames: [allowedHostnames.join(',')] },
        }),
      ).rejects.toThrow(InvalidBrowserNavigationUrlError);
      expect(lookup).toHaveBeenCalledTimes(2);
    });

    it('does not reuse a permissive-policy cache entry for a stricter-policy caller', async () => {
      // Regression for DNS-cache-not-keyed-by-policy bypass: a prior call with
      // `dangerouslyAllowPrivateNetwork: true` must not let a later strict call
      // receive the cached pinned result (which contains a private IP).
      const hostname = `cache-bypass-${randomUUID()}.test`;
      const permissive = await resolvePinnedHostnameWithPolicy(hostname, {
        lookupFn: mockLoopbackLookup(),
        policy: PERMISSIVE_POLICY,
      });
      expect(permissive.addresses).toContain('127.0.0.1');

      await expect(
        resolvePinnedHostnameWithPolicy(hostname, {
          lookupFn: mockLoopbackLookup(),
          policy: STRICT_POLICY,
        }),
      ).rejects.toThrow(InvalidBrowserNavigationUrlError);
    });
  });

  // ────────────────────────────────────────────────
  // createPinnedLookup — DNS pinning callback
  // ────────────────────────────────────────────────

  describe('createPinnedLookup', () => {
    it('should throw if addresses array is empty', () => {
      expect(() => createPinnedLookup({ hostname: 'test.com', addresses: [] })).toThrow('at least one address');
    });

    it('should return pinned address for matching hostname', async () => {
      const lookup = createPinnedLookup({
        hostname: 'test.com',
        addresses: ['1.2.3.4'],
      });
      const result = await callPinnedSingle(lookup, 'test.com');
      expect(result.err).toBeNull();
      expect(result.address).toBe('1.2.3.4');
      expect(result.family).toBe(4);
    });

    it('should retain both pinned families for all-record lookups without a family', async () => {
      const lookup = createPinnedLookup({
        hostname: 'test.com',
        addresses: ['1.2.3.4', '2001:db8::1'],
      });
      const results = await callPinnedAll(lookup, 'test.com');
      expect(results).toEqual([
        { address: '1.2.3.4', family: 4 },
        { address: '2001:db8::1', family: 6 },
      ]);
    });

    it('should return IPv6 addresses when no IPv4 records exist', async () => {
      const lookup = createPinnedLookup({
        hostname: 'test.com',
        addresses: ['2001:db8::1', '2001:db8::2'],
      });
      const results = await callPinnedAll(lookup, 'test.com');
      expect(results).toHaveLength(2);
      expect(results[0]).toEqual({ address: '2001:db8::1', family: 6 });
      expect(results[1]).toEqual({ address: '2001:db8::2', family: 6 });
    });

    it('should return both families when family: 0 is explicitly requested', async () => {
      const lookup = createPinnedLookup({
        hostname: 'test.com',
        addresses: ['1.2.3.4', '5.6.7.8', '2001:db8::1'],
      });
      const results = await callPinnedAll(lookup, 'test.com', { family: 0 });
      expect(results).toHaveLength(3);
      expect(results.map((r) => r.address).sort()).toEqual(['1.2.3.4', '2001:db8::1', '5.6.7.8']);
    });

    it('should still prefer IPv4 for single-address lookups without a family', async () => {
      const lookup = createPinnedLookup({
        hostname: 'test.com',
        addresses: ['2001:db8::1', '1.2.3.4', '5.6.7.8'],
      });
      const results = await Promise.all(Array.from({ length: 3 }, () => callPinnedSingle(lookup, 'test.com')));
      expect(results.map((r) => [r.address, r.family])).toEqual([
        ['1.2.3.4', 4],
        ['5.6.7.8', 4],
        ['1.2.3.4', 4],
      ]);
    });

    it('should filter by requested family', async () => {
      const lookup = createPinnedLookup({
        hostname: 'test.com',
        addresses: ['1.2.3.4', '2001:db8::1'],
      });
      const results = await callPinnedAll(lookup, 'test.com', { family: 4 });
      expect(results).toHaveLength(1);
      expect(results[0].address).toBe('1.2.3.4');
    });

    it('should fall back to all records when requested family has no matches', async () => {
      const lookup = createPinnedLookup({
        hostname: 'test.com',
        addresses: ['1.2.3.4'], // only IPv4
      });
      const results = await callPinnedAll(lookup, 'test.com', { family: 6 });
      expect(results).toHaveLength(1);
      expect(results[0].address).toBe('1.2.3.4');
    });

    it('should round-robin through addresses', async () => {
      const lookup = createPinnedLookup({
        hostname: 'test.com',
        addresses: ['1.1.1.1', '2.2.2.2'],
      });
      const addresses: string[] = [];
      for (let i = 0; i < 3; i++) {
        (lookup as unknown as SingleCb)('test.com', (_err, addr) => {
          addresses.push(addr);
        });
      }
      await new Promise<void>((resolve) => {
        process.nextTick(resolve);
      });
      expect(addresses[0]).toBe('1.1.1.1');
      expect(addresses[1]).toBe('2.2.2.2');
      expect(addresses[2]).toBe('1.1.1.1');
    });

    it('should use fallback for non-matching hostnames', async () => {
      const fallback = ((_host: string, cb: (err: null, address: string, family: number) => void) => {
        cb(null, '9.9.9.9', 4);
      }) as unknown as ReturnType<typeof createPinnedLookup>;
      const lookup = createPinnedLookup({
        hostname: 'pinned.com',
        addresses: ['1.2.3.4'],
        fallback,
      });
      const result = await callPinnedSingle(lookup, 'other.com');
      expect(result.err).toBeNull();
      expect(result.address).toBe('9.9.9.9');
    });

    it('should normalize hostname for matching (case-insensitive, trailing dot)', async () => {
      const lookup = createPinnedLookup({
        hostname: 'Test.Com',
        addresses: ['1.2.3.4'],
      });
      const result = await callPinnedSingle(lookup, 'test.com');
      expect(result.err).toBeNull();
      expect(result.address).toBe('1.2.3.4');
    });
  });

  // ────────────────────────────────────────────────
  // requiresInspectableBrowserNavigationRedirects
  // ────────────────────────────────────────────────

  describe('requiresInspectableBrowserNavigationRedirects', () => {
    it('should return false when no policy is provided', () => {
      expect(requiresInspectableBrowserNavigationRedirects()).toBe(false);
    });

    it('should return true with strict policy', () => {
      expect(requiresInspectableBrowserNavigationRedirects(STRICT_POLICY)).toBe(true);
    });

    it('should return false with permissive policy', () => {
      expect(requiresInspectableBrowserNavigationRedirects(PERMISSIVE_POLICY)).toBe(false);
    });

    it('should return false with deprecated allowPrivateNetwork', () => {
      expect(requiresInspectableBrowserNavigationRedirects({ allowPrivateNetwork: true })).toBe(false);
    });

    it('should return false for policy without explicit dangerouslyAllowPrivateNetwork', () => {
      expect(requiresInspectableBrowserNavigationRedirects({})).toBe(false);
    });
  });

  // ────────────────────────────────────────────────
  // requiresInspectableBrowserNavigationRedirectsForUrl
  // ────────────────────────────────────────────────

  describe('requiresInspectableBrowserNavigationRedirectsForUrl', () => {
    it('should return true for http URL with strict policy', () => {
      expect(requiresInspectableBrowserNavigationRedirectsForUrl('http://example.com', STRICT_POLICY)).toBe(true);
    });

    it('should return true for https URL with strict policy', () => {
      expect(requiresInspectableBrowserNavigationRedirectsForUrl('https://example.com', STRICT_POLICY)).toBe(true);
    });

    it('should return false for non-network protocols with strict policy', () => {
      expect(requiresInspectableBrowserNavigationRedirectsForUrl('file:///etc/passwd', STRICT_POLICY)).toBe(false);
      expect(requiresInspectableBrowserNavigationRedirectsForUrl('about:blank', STRICT_POLICY)).toBe(false);
      expect(requiresInspectableBrowserNavigationRedirectsForUrl('data:text/plain,x', STRICT_POLICY)).toBe(false);
    });

    it('should return false when policy does not require inspection', () => {
      expect(requiresInspectableBrowserNavigationRedirectsForUrl('http://example.com', PERMISSIVE_POLICY)).toBe(false);
      expect(requiresInspectableBrowserNavigationRedirectsForUrl('http://example.com')).toBe(false);
      expect(requiresInspectableBrowserNavigationRedirectsForUrl('http://example.com', {})).toBe(false);
    });

    it('should return false for invalid URLs', () => {
      expect(requiresInspectableBrowserNavigationRedirectsForUrl('not a url', STRICT_POLICY)).toBe(false);
    });
  });

  // ────────────────────────────────────────────────
  // assertBrowserNavigationResultAllowed
  // ────────────────────────────────────────────────

  describe('assertBrowserNavigationResultAllowed', () => {
    it('should accept empty url gracefully', async () => {
      await expect(assertBrowserNavigationResultAllowed({ url: '' })).resolves.toBeUndefined();
    });

    it('should accept invalid url gracefully', async () => {
      await expect(assertBrowserNavigationResultAllowed({ url: 'not-a-url' })).resolves.toBeUndefined();
    });

    it('should block private IP result url with strict policy', async () => {
      await expect(
        assertBrowserNavigationResultAllowed({
          url: 'http://127.0.0.1',
          lookupFn: mockLoopbackLookup(),
          ssrfPolicy: STRICT_POLICY,
        }),
      ).rejects.toThrow(InvalidBrowserNavigationUrlError);
    });

    it('should allow public IP result url with strict policy', async () => {
      await withoutProxyEnv(async () => {
        await expect(
          assertBrowserNavigationResultAllowed({
            url: 'https://playwright.dev',
            lookupFn: mockPublicLookup(),
            ssrfPolicy: { ...STRICT_POLICY, allowedHostnames: ['playwright.dev'] },
          }),
        ).resolves.toBeUndefined();
      });
    });
  });

  // ────────────────────────────────────────────────
  // assertBrowserNavigationRedirectChainAllowed
  // ────────────────────────────────────────────────

  describe('assertBrowserNavigationRedirectChainAllowed', () => {
    it('should accept null request', async () => {
      await expect(
        assertBrowserNavigationRedirectChainAllowed({
          request: null,
          lookupFn: mockPublicLookup(),
          ssrfPolicy: STRICT_POLICY,
        }),
      ).resolves.toBeUndefined();
    });

    it('should accept undefined request', async () => {
      await expect(
        assertBrowserNavigationRedirectChainAllowed({
          lookupFn: mockPublicLookup(),
          ssrfPolicy: STRICT_POLICY,
        }),
      ).resolves.toBeUndefined();
    });

    it('should validate all URLs in a redirect chain', async () => {
      await withoutProxyEnv(async () => {
        const chain = {
          url: () => 'https://final.com',
          redirectedFrom: () => ({
            url: () => 'https://middle.com',
            redirectedFrom: () => ({
              url: () => 'https://start.com',
              redirectedFrom: () => null,
            }),
          }),
        };
        await expect(
          assertBrowserNavigationRedirectChainAllowed({
            request: chain,
            lookupFn: mockPublicLookup(),
            ssrfPolicy: { ...STRICT_POLICY, allowedHostnames: ['final.com', 'middle.com', 'start.com'] },
          }),
        ).resolves.toBeUndefined();
      });
    });

    it('fails closed for a proxy-routed browser under a strict policy', async () => {
      await withoutProxyEnv(async () => {
        const chain = { url: () => 'http://93.184.216.34/final', redirectedFrom: () => null };
        await expect(
          assertBrowserNavigationRedirectChainAllowed({
            request: chain,
            lookupFn: mockPublicLookup(),
            ssrfPolicy: STRICT_POLICY,
          }),
        ).resolves.toBeUndefined();
        await expect(
          assertBrowserNavigationRedirectChainAllowed({
            request: chain,
            lookupFn: mockPublicLookup(),
            ssrfPolicy: STRICT_POLICY,
            browserProxyMode: 'explicit-browser-proxy',
          }),
        ).rejects.toThrow(/proxy-routed/);
      });
    });

    it('should block if any URL in redirect chain is private', async () => {
      const chain = {
        url: () => 'http://127.0.0.1',
        redirectedFrom: () => ({
          url: () => 'https://start.com',
          redirectedFrom: () => null,
        }),
      };
      await expect(
        assertBrowserNavigationRedirectChainAllowed({
          request: chain,
          lookupFn: mockPublicLookup(),
          ssrfPolicy: STRICT_POLICY,
        }),
      ).rejects.toThrow(InvalidBrowserNavigationUrlError);
    });
  });

  // ────────────────────────────────────────────────
  // sanitizeUntrustedFileName
  // ────────────────────────────────────────────────

  describe('sanitizeUntrustedFileName', () => {
    it('should return fallback for empty string', () => {
      expect(sanitizeUntrustedFileName('', 'fallback.txt')).toBe('fallback.txt');
    });

    it('should return fallback for whitespace-only string', () => {
      expect(sanitizeUntrustedFileName('   ', 'fallback.txt')).toBe('fallback.txt');
    });

    it('should return fallback for "."', () => {
      expect(sanitizeUntrustedFileName('.', 'fallback.txt')).toBe('fallback.txt');
    });

    it('should return fallback for ".."', () => {
      expect(sanitizeUntrustedFileName('..', 'fallback.txt')).toBe('fallback.txt');
    });

    it('should strip directory traversal', () => {
      expect(sanitizeUntrustedFileName('../../../etc/passwd', 'fallback.txt')).toBe('passwd');
    });

    it('should strip Windows-style paths', () => {
      expect(sanitizeUntrustedFileName('C:\\Users\\evil\\file.exe', 'fallback.txt')).toBe('file.exe');
    });

    it('should strip control characters', () => {
      const name = 'file\x00\x01\x1f.txt';
      const result = sanitizeUntrustedFileName(name, 'fallback.txt');
      expect(result).toBe('file.txt');
      expect(result).not.toContain('\x00');
    });

    it('should strip DEL character (0x7F)', () => {
      const name = 'file\x7f.txt';
      expect(sanitizeUntrustedFileName(name, 'fallback.txt')).toBe('file.txt');
    });

    it('should truncate to 200 characters', () => {
      const longName = 'a'.repeat(300) + '.txt';
      const result = sanitizeUntrustedFileName(longName, 'fallback.txt');
      expect(result.length).toBeLessThanOrEqual(200);
    });

    it('should handle normal filenames unchanged', () => {
      expect(sanitizeUntrustedFileName('report.pdf', 'fallback.txt')).toBe('report.pdf');
    });

    it('should strip posix path prefix', () => {
      expect(sanitizeUntrustedFileName('/tmp/evil/file.txt', 'fallback.txt')).toBe('file.txt');
    });
  });

  // ────────────────────────────────────────────────
  // resolvePathWithinRoot — lexical confinement
  // ────────────────────────────────────────────────

  describe('resolvePathWithinRoot', () => {
    const root = '/safe/root';

    it('should resolve a simple file within root', () => {
      const result = resolvePathWithinRoot({ rootDir: root, requestedPath: 'file.txt', scopeLabel: 'test' });
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.path).toBe(resolve(root, 'file.txt'));
    });

    it('should resolve a nested file within root', () => {
      const result = resolvePathWithinRoot({ rootDir: root, requestedPath: 'sub/dir/file.txt', scopeLabel: 'test' });
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.path).toBe(resolve(root, 'sub/dir/file.txt'));
    });

    it('should reject path that escapes root via ..', () => {
      const result = resolvePathWithinRoot({ rootDir: root, requestedPath: '../../../etc/passwd', scopeLabel: 'test' });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain('escapes');
    });

    it('should reject empty path', () => {
      const result = resolvePathWithinRoot({ rootDir: root, requestedPath: '', scopeLabel: 'test' });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain('Empty path');
    });

    it('should use defaultFileName for empty path when provided', () => {
      const result = resolvePathWithinRoot({
        rootDir: root,
        requestedPath: '',
        scopeLabel: 'test',
        defaultFileName: 'default.txt',
      });
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.path).toBe(resolve(root, 'default.txt'));
    });

    it('should reject absolute path outside root', () => {
      const result = resolvePathWithinRoot({ rootDir: root, requestedPath: '/etc/passwd', scopeLabel: 'test' });
      expect(result.ok).toBe(false);
    });

    it('should reject whitespace-only path', () => {
      const result = resolvePathWithinRoot({ rootDir: root, requestedPath: '   ', scopeLabel: 'test' });
      expect(result.ok).toBe(false);
    });
  });

  // ────────────────────────────────────────────────
  // assertSafeOutputPath — filesystem checks
  // ────────────────────────────────────────────────

  describe('assertSafeOutputPath', () => {
    it('should reject empty path', async () => {
      await expect(assertSafeOutputPath('', [])).rejects.toThrow('Output path is required');
    });

    it('should reject null-ish path', async () => {
      await expect(assertSafeOutputPath(null as unknown as string, [])).rejects.toThrow('Output path is required');
    });

    it('should reject path with directory traversal', async () => {
      // normalize() resolves /safe/../../../etc/passwd to a path containing ..
      await expect(assertSafeOutputPath('foo/../../../etc/passwd', [])).rejects.toThrow('directory traversal');
    });

    it('rejects every path when the list of roots is empty', async () => {
      await expect(assertSafeOutputPath(join(tmpdir(), 'test.txt'), [])).rejects.toThrow('outside allowed directories');
      await expect(assertSafeOutputPath('/etc/passwd', [])).rejects.toThrow('outside allowed directories');
    });
  });

  // ────────────────────────────────────────────────
  // assertSafeOutputPath — with real filesystem
  // ────────────────────────────────────────────────

  describe('assertSafeOutputPath with allowedRoots', () => {
    let tempRoot: string;

    beforeEach(async () => {
      tempRoot = await createTempRoot();
    });

    afterEach(async () => {
      await rm(tempRoot, { recursive: true, force: true });
    });

    it('should accept a file within allowedRoots and return its root', async () => {
      const filePath = join(tempRoot, 'file.txt');
      await writeFile(filePath, 'data');
      await expect(assertSafeOutputPath(filePath, [tempRoot])).resolves.toBe(tempRoot);
    });

    it('should reject a file outside allowedRoots', async () => {
      const outsideDir = await createTempRoot();
      try {
        const outsidePath = join(outsideDir, 'file.txt');
        await writeFile(outsidePath, 'data');
        await expect(assertSafeOutputPath(outsidePath, [tempRoot])).rejects.toThrow('outside allowed directories');
      } finally {
        await rm(outsideDir, { recursive: true, force: true });
      }
    });

    it('should reject a symlink target', async () => {
      const realFile = join(tempRoot, 'real.txt');
      const linkPath = join(tempRoot, 'link.txt');
      await writeFile(realFile, 'data');
      await symlink(realFile, linkPath);
      await expect(assertSafeOutputPath(linkPath, [tempRoot])).rejects.toThrow('symbolic link');
    });
  });

  // ────────────────────────────────────────────────
  // resolveConfinedOutputRoot — configured roots, per-call narrowing
  // ────────────────────────────────────────────────

  describe('resolveConfinedOutputRoot', () => {
    let tempRoot: string;
    let outsideDir: string;

    beforeEach(async () => {
      tempRoot = await createTempRoot();
      outsideDir = await createTempRoot();
    });

    afterEach(async () => {
      await rm(tempRoot, { recursive: true, force: true });
      await rm(outsideDir, { recursive: true, force: true });
    });

    it('confines to the managed downloads directory when no roots are configured', async () => {
      await expect(resolveConfinedOutputRoot(join(tempRoot, 'file.txt'), {})).rejects.toThrow(
        /outside allowed directories.*allowedOutputRoots.*BrowserClaw\.launch\(\)/,
      );
      await expect(resolveConfinedOutputRoot('/etc/passwd', {})).rejects.toThrow('outside allowed directories');
      await expect(resolveConfinedOutputRoot(join(DEFAULT_DOWNLOAD_DIR, 'file.txt'), {})).resolves.toBe(
        await realpath(DEFAULT_DOWNLOAD_DIR),
      );
    });

    it('accepts a path inside a configured root and rejects one outside it', async () => {
      const outputRoots = [tempRoot];
      await expect(resolveConfinedOutputRoot(join(tempRoot, 'file.txt'), { outputRoots })).resolves.toBe(tempRoot);
      await expect(resolveConfinedOutputRoot(join(outsideDir, 'file.txt'), { outputRoots })).rejects.toThrow(
        'outside allowed directories',
      );
      await expect(resolveConfinedOutputRoot(join(DEFAULT_DOWNLOAD_DIR, 'file.txt'), { outputRoots })).rejects.toThrow(
        'outside allowed directories',
      );
    });

    it('rejects outside paths uniformly regardless of parent and leaf metadata', async () => {
      const regularPath = join(outsideDir, 'regular.txt');
      const symlinkPath = join(outsideDir, 'linked.txt');
      await writeFile(regularPath, 'data');
      await symlink(regularPath, symlinkPath);
      const outputRoots = [tempRoot];
      for (const path of [
        regularPath,
        join(outsideDir, 'missing.txt'),
        join(outsideDir, 'missing-parent', 'file.txt'),
        symlinkPath,
      ]) {
        await expect(resolveConfinedOutputRoot(path, { outputRoots })).rejects.toThrow(
          /outside allowed directories.*allowedOutputRoots/,
        );
      }
    });

    it('allows nothing when the configured list is empty', async () => {
      await expect(resolveConfinedOutputRoot(join(tempRoot, 'file.txt'), { outputRoots: [] })).rejects.toThrow(
        'outside allowed directories',
      );
      await expect(
        resolveConfinedOutputRoot(join(DEFAULT_DOWNLOAD_DIR, 'file.txt'), { outputRoots: [] }),
      ).rejects.toThrow('outside allowed directories');
    });

    it('lets a per-call list narrow the configured roots but never widen them', async () => {
      const inner = join(tempRoot, 'inner');
      await mkdir(inner);
      const outputRoots = [tempRoot];
      await expect(
        resolveConfinedOutputRoot(join(inner, 'file.txt'), { outputRoots, allowedOutputRoots: [inner] }),
      ).resolves.toBe(tempRoot);
      await expect(
        resolveConfinedOutputRoot(join(tempRoot, 'file.txt'), { outputRoots, allowedOutputRoots: [inner] }),
      ).rejects.toThrow('outside allowed directories');
      await expect(
        resolveConfinedOutputRoot(join(tempRoot, 'file.txt'), { outputRoots, allowedOutputRoots: [] }),
      ).rejects.toThrow('outside allowed directories');
      await expect(
        resolveConfinedOutputRoot(join(outsideDir, 'file.txt'), { outputRoots, allowedOutputRoots: [outsideDir] }),
      ).rejects.toThrow('outside allowed directories');
    });

    it('continues to a valid narrowing root after rejecting a symlink root', async () => {
      const inner = join(tempRoot, 'inner');
      const alias = join(tempRoot, 'alias');
      await mkdir(inner);
      await symlink(inner, alias);
      await expect(
        resolveConfinedOutputRoot(join(alias, 'file.txt'), {
          outputRoots: [tempRoot],
          allowedOutputRoots: [alias, tempRoot],
        }),
      ).resolves.toBe(tempRoot);
    });

    it('accepts narrowing through either spelling of a configured root with an aliased parent', async () => {
      const physical = join(tempRoot, 'physical');
      const physicalRoot = join(physical, 'out');
      const alias = join(tempRoot, 'alias');
      const aliasedRoot = join(alias, 'out');
      await mkdir(join(physicalRoot, 'inner'), { recursive: true });
      await symlink(physical, alias);
      for (const targetRoot of [physicalRoot, aliasedRoot]) {
        for (const narrowingRoot of [physicalRoot, aliasedRoot]) {
          await expect(
            resolveConfinedOutputRoot(join(targetRoot, 'inner', 'file.txt'), {
              outputRoots: [aliasedRoot],
              allowedOutputRoots: [join(narrowingRoot, 'inner')],
            }),
          ).resolves.toBe(physicalRoot);
        }
      }
    });

    it('rejects a path that leaves the root through a symlinked directory', async () => {
      await symlink(outsideDir, join(tempRoot, 'link'));
      await expect(
        resolveConfinedOutputRoot(join(tempRoot, 'link', 'file.txt'), { outputRoots: [tempRoot] }),
      ).rejects.toThrow('outside allowed directories');
    });

    it('rejects a root that is itself a symbolic link', async () => {
      const linkedRoot = join(tempRoot, 'linked-root');
      await symlink(outsideDir, linkedRoot);
      await expect(
        resolveConfinedOutputRoot(join(linkedRoot, 'file.txt'), { outputRoots: [linkedRoot] }),
      ).rejects.toThrow('outside allowed directories');
    });
  });

  // ────────────────────────────────────────────────
  // assertSafeUploadPaths
  // ────────────────────────────────────────────────

  describe('assertSafeUploadPaths', () => {
    let tempRoot: string;

    beforeEach(async () => {
      tempRoot = await createTempRoot();
    });

    afterEach(async () => {
      await rm(tempRoot, { recursive: true, force: true });
    });

    it('should accept existing regular files', async () => {
      const filePath = join(tempRoot, 'upload.txt');
      await writeFile(filePath, 'content');
      await expect(assertSafeUploadPaths([filePath])).resolves.toBeUndefined();
    });

    it('should reject nonexistent file', async () => {
      await expect(assertSafeUploadPaths([join(tempRoot, 'nonexistent.txt')])).rejects.toThrow(
        'does not exist or is inaccessible',
      );
    });

    it('should reject symlinks', async () => {
      const realFile = join(tempRoot, 'real.txt');
      const linkPath = join(tempRoot, 'link.txt');
      await writeFile(realFile, 'data');
      await symlink(realFile, linkPath);
      await expect(assertSafeUploadPaths([linkPath])).rejects.toThrow('symbolic link');
    });

    it('should reject directories', async () => {
      const dirPath = join(tempRoot, 'subdir');
      await mkdir(dirPath);
      await expect(assertSafeUploadPaths([dirPath])).rejects.toThrow('not a regular file');
    });
  });

  // ────────────────────────────────────────────────
  // resolveStrictExistingUploadPaths
  // ────────────────────────────────────────────────

  describe('resolveStrictExistingUploadPaths', () => {
    let tempRoot: string;

    beforeEach(async () => {
      tempRoot = await createTempRoot();
    });

    afterEach(async () => {
      await rm(tempRoot, { recursive: true, force: true });
    });

    it('should return ok:true for valid files', async () => {
      const filePath = join(tempRoot, 'file.txt');
      await writeFile(filePath, 'data');
      const result = await resolveStrictExistingUploadPaths({ requestedPaths: [filePath] });
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.paths).toEqual([filePath]);
    });

    it('should return ok:false for nonexistent files', async () => {
      const result = await resolveStrictExistingUploadPaths({
        requestedPaths: [join(tempRoot, 'missing.txt')],
      });
      expect(result.ok).toBe(false);
    });
  });

  // ────────────────────────────────────────────────
  // resolveWritablePathWithinRoot — async filesystem checks
  // ────────────────────────────────────────────────

  describe('resolveWritablePathWithinRoot', () => {
    let tempRoot: string;

    beforeEach(async () => {
      tempRoot = await createTempRoot();
    });

    afterEach(async () => {
      await rm(tempRoot, { recursive: true, force: true });
    });

    it('should accept a writable file within root', async () => {
      const filePath = join(tempRoot, 'output.txt');
      await writeFile(filePath, 'data');
      const result = await resolveWritablePathWithinRoot({
        rootDir: tempRoot,
        requestedPath: 'output.txt',
        scopeLabel: 'test',
      });
      expect(result.ok).toBe(true);
    });

    it('should accept a new file (not yet created) within root', async () => {
      const result = await resolveWritablePathWithinRoot({
        rootDir: tempRoot,
        requestedPath: 'new-file.txt',
        scopeLabel: 'test',
      });
      expect(result.ok).toBe(true);
    });

    it('should reject symlink target', async () => {
      const realFile = join(tempRoot, 'real.txt');
      const linkPath = join(tempRoot, 'link.txt');
      await writeFile(realFile, 'data');
      await symlink(realFile, linkPath);
      const result = await resolveWritablePathWithinRoot({
        rootDir: tempRoot,
        requestedPath: 'link.txt',
        scopeLabel: 'test',
      });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toMatch(/symlink|symbolic link/);
    });

    it('should reject path that escapes root lexically', async () => {
      const result = await resolveWritablePathWithinRoot({
        rootDir: tempRoot,
        requestedPath: '../../etc/passwd',
        scopeLabel: 'test',
      });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain('escapes');
    });

    it.skipIf(process.getuid?.() === 0)('should return error when stat fails with non-ENOENT error', async () => {
      // Create a file inside an inaccessible directory to trigger EACCES on lstat
      const subdir = join(tempRoot, 'noaccess');
      await mkdir(subdir);
      await writeFile(join(subdir, 'file.txt'), 'data');
      const { chmod } = await import('node:fs/promises');
      await chmod(subdir, 0o000);
      try {
        const result = await resolveWritablePathWithinRoot({
          rootDir: tempRoot,
          requestedPath: 'noaccess/file.txt',
          scopeLabel: 'test',
        });
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.error).toContain('Cannot stat');
      } finally {
        await chmod(subdir, 0o755);
      }
    });
  });

  // ────────────────────────────────────────────────
  // resolveExistingPathsWithinRoot
  // ────────────────────────────────────────────────

  describe('resolveExistingPathsWithinRoot', () => {
    let tempRoot: string;

    beforeEach(async () => {
      tempRoot = await createTempRoot();
    });

    afterEach(async () => {
      await rm(tempRoot, { recursive: true, force: true });
    });

    it('should resolve existing files within root', async () => {
      const filePath = join(tempRoot, 'file.txt');
      await writeFile(filePath, 'data');
      const result = await resolveExistingPathsWithinRoot({
        rootDir: tempRoot,
        requestedPaths: ['file.txt'],
        scopeLabel: 'test',
      });
      expect(result.ok).toBe(true);
    });

    it('should allow missing files (returns fallback resolved path)', async () => {
      const result = await resolveExistingPathsWithinRoot({
        rootDir: tempRoot,
        requestedPaths: ['missing.txt'],
        scopeLabel: 'test',
      });
      expect(result.ok).toBe(true);
    });

    it('should reject path that escapes root', async () => {
      const result = await resolveExistingPathsWithinRoot({
        rootDir: tempRoot,
        requestedPaths: ['../../../etc/passwd'],
        scopeLabel: 'test',
      });
      expect(result.ok).toBe(false);
    });
  });

  // ────────────────────────────────────────────────
  // resolveStrictExistingPathsWithinRoot
  // ────────────────────────────────────────────────

  describe('resolveStrictExistingPathsWithinRoot', () => {
    let tempRoot: string;

    beforeEach(async () => {
      tempRoot = await createTempRoot();
    });

    afterEach(async () => {
      await rm(tempRoot, { recursive: true, force: true });
    });

    it('should resolve existing files', async () => {
      const filePath = join(tempRoot, 'file.txt');
      await writeFile(filePath, 'data');
      const result = await resolveStrictExistingPathsWithinRoot({
        rootDir: tempRoot,
        requestedPaths: ['file.txt'],
        scopeLabel: 'test',
      });
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.paths[0]).toBe(filePath);
    });

    it('should accept files under a symlinked root', async () => {
      const linkedRoot = join(dirname(tempRoot), `link-root-${basename(tempRoot)}`);
      await symlink(tempRoot, linkedRoot);
      try {
        const filePath = join(tempRoot, 'file.txt');
        await writeFile(filePath, 'data');
        const result = await resolveStrictExistingPathsWithinRoot({
          rootDir: linkedRoot,
          requestedPaths: ['file.txt'],
          scopeLabel: 'test',
        });
        expect(result.ok).toBe(true);
        if (result.ok) expect(result.paths[0]).toBe(filePath);
      } finally {
        await rm(linkedRoot, { force: true });
      }
    });

    it('should reject missing files', async () => {
      const result = await resolveStrictExistingPathsWithinRoot({
        rootDir: tempRoot,
        requestedPaths: ['missing.txt'],
        scopeLabel: 'test',
      });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain('does not exist');
    });

    it('should reject symlinks pointing outside root', async () => {
      const outsideDir = await createTempRoot();
      try {
        const outsideFile = join(outsideDir, 'secret.txt');
        await writeFile(outsideFile, 'secret');
        const linkPath = join(tempRoot, 'link.txt');
        await symlink(outsideFile, linkPath);
        const result = await resolveStrictExistingPathsWithinRoot({
          rootDir: tempRoot,
          requestedPaths: ['link.txt'],
          scopeLabel: 'test',
        });
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.error).toMatch(/symlink|escapes/);
      } finally {
        await rm(outsideDir, { recursive: true, force: true });
      }
    });

    it('should reject directories', async () => {
      const dirPath = join(tempRoot, 'subdir');
      await mkdir(dirPath);
      const result = await resolveStrictExistingPathsWithinRoot({
        rootDir: tempRoot,
        requestedPaths: ['subdir'],
        scopeLabel: 'test',
      });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toMatch(/not a regular file|symlink/);
    });

    it('should reject path escaping root', async () => {
      const result = await resolveStrictExistingPathsWithinRoot({
        rootDir: tempRoot,
        requestedPaths: ['../../etc/passwd'],
        scopeLabel: 'test',
      });
      expect(result.ok).toBe(false);
    });

    it.skipIf(process.getuid?.() === 0)('should return error when realpath fails with non-ENOENT error', async () => {
      const subdir = join(tempRoot, 'noaccess');
      await mkdir(subdir);
      await writeFile(join(subdir, 'file.txt'), 'data');
      const { chmod } = await import('node:fs/promises');
      await chmod(subdir, 0o000);
      try {
        const result = await resolveStrictExistingPathsWithinRoot({
          rootDir: tempRoot,
          requestedPaths: ['noaccess/file.txt'],
          scopeLabel: 'test',
        });
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.error).toContain('Cannot resolve');
      } finally {
        await chmod(subdir, 0o755);
      }
    });
  });

  // ────────────────────────────────────────────────
  // writeViaSiblingTempPath — atomic writes
  // ────────────────────────────────────────────────

  describe('writeViaSiblingTempPath', () => {
    let tempRoot: string;

    beforeEach(async () => {
      tempRoot = await createTempRoot();
    });

    afterEach(async () => {
      await rm(tempRoot, { recursive: true, force: true });
    });

    it('rejects a substituted output root before staging', async () => {
      const root = join(tempRoot, 'approved');
      const other = join(tempRoot, 'other');
      await mkdir(root);
      await mkdir(other);
      const targetPath = join(root, 'file.txt');
      const rootDir = await resolveConfinedOutputRoot(targetPath, { outputRoots: [root] });
      await rename(root, join(tempRoot, 'original'));
      await symlink(other, root, 'junction');
      const writeTemp = vi.fn((path: string) => writeFile(path, 'content'));
      await expect(writeConfinedOutput({ rootDir, targetPath, writeTemp })).rejects.toThrow(/root/);
      await expect(writeViaSiblingTempPath({ rootDir, targetPath, writeTemp })).rejects.toThrow(/root/);
      expect(writeTemp).not.toHaveBeenCalled();
    });

    it('refuses publication if the output parent changes during staging', async () => {
      const parent = join(tempRoot, 'staging');
      const other = join(tempRoot, 'other');
      await mkdir(parent);
      await mkdir(other);
      const targetPath = join(parent, 'out.txt');
      const rootDir = await resolveConfinedOutputRoot(targetPath, { outputRoots: [tempRoot] });
      await expect(
        writeConfinedOutput({
          rootDir,
          targetPath,
          writeTemp: async (path) => {
            await writeFile(path, 'staged');
            await rename(parent, join(tempRoot, 'previous'));
            await symlink(other, parent, 'junction');
          },
        }),
      ).rejects.toThrow('parent changed');
    });

    it('rejects a replacement directory with the same canonical name', async () => {
      const parent = join(tempRoot, 'destination');
      await mkdir(parent);
      const targetPath = join(parent, 'document.txt');
      await expect(
        writeViaSiblingTempPath({
          rootDir: tempRoot,
          targetPath,
          writeTemp: async (path) => {
            await writeFile(path, 'content');
            await rename(parent, join(tempRoot, 'old'));
            await mkdir(parent);
          },
        }),
      ).rejects.toThrow('parent changed');
      expect(await readdir(parent)).toEqual([]);
    });

    it('rejects a non-file staged output and leaves the destination intact', async () => {
      const targetPath = join(tempRoot, 'document.txt');
      await writeFile(targetPath, 'existing');
      await expect(
        writeViaSiblingTempPath({
          rootDir: tempRoot,
          targetPath,
          writeTemp: async (path) => {
            await mkdir(path);
          },
        }),
      ).rejects.toThrow('Unsafe temporary output file');
      expect(await readFile(targetPath, 'utf8')).toBe('existing');
    });

    it('publishes concurrent requests in their own verified directories', async () => {
      await Promise.all(
        ['first', 'second', 'third'].map(async (name) => {
          const parent = join(tempRoot, name);
          await mkdir(parent);
          const targetPath = join(parent, 'same.txt');
          await writeViaSiblingTempPath({ rootDir: tempRoot, targetPath, writeTemp: (file) => writeFile(file, name) });
          expect(await readFile(targetPath, 'utf8')).toBe(name);
          expect(await readdir(parent)).toEqual(['same.txt']);
        }),
      );
    });

    it('stages output privately until the destination directory is verified', async () => {
      const parent = join(tempRoot, 'destination');
      await mkdir(parent);
      const targetPath = join(parent, 'document.txt');
      await writeViaSiblingTempPath({
        rootDir: tempRoot,
        targetPath,
        writeTemp: async (path) => {
          await writeFile(path, 'content', { flag: 'wx' });
          expect(await readdir(parent)).toEqual([]);
        },
      });
      expect(await readFile(targetPath, 'utf8')).toBe('content');
    });

    it('should write file atomically', async () => {
      const targetPath = join(tempRoot, 'output.txt');
      await writeViaSiblingTempPath({
        rootDir: tempRoot,
        targetPath,
        writeTemp: async (tempPath) => {
          await writeFile(tempPath, 'atomic content');
        },
      });
      const { readFile } = await import('node:fs/promises');
      const content = await readFile(targetPath, 'utf-8');
      expect(content).toBe('atomic content');
    });

    it('should reject target path outside root', async () => {
      const outsidePath = join(tmpdir(), `outside-${randomUUID()}`, 'file.txt');
      await expect(
        writeViaSiblingTempPath({
          rootDir: tempRoot,
          targetPath: outsidePath,
          writeTemp: async (tempPath) => {
            await writeFile(tempPath, 'data');
          },
        }),
      ).rejects.toThrow('outside the allowed root');
    });

    it('should clean up temp file on write failure', async () => {
      const targetPath = join(tempRoot, 'output.txt');
      await expect(
        writeViaSiblingTempPath({
          rootDir: tempRoot,
          targetPath,
          writeTemp: () => Promise.reject(new Error('Write failed')),
        }),
      ).rejects.toThrow('Write failed');
      // Verify temp file is cleaned up
      const { readdir } = await import('node:fs/promises');
      const files = await readdir(tempRoot);
      const partFiles = files.filter((f) => f.includes('.part'));
      expect(partFiles).toHaveLength(0);
    });
  });

  // ────────────────────────────────────────────────
  // isInternalUrl — SSRF policy interaction
  // ────────────────────────────────────────────────

  describe('isInternalUrl with policy', () => {
    it('should still block private IP even when policy has no relevant flags', () => {
      expect(isInternalUrl('http://127.0.0.1', {})).toBe(true);
    });

    it('should respect allowRfc2544BenchmarkRange in policy', () => {
      expect(isInternalUrl('http://198.18.0.1', { allowRfc2544BenchmarkRange: true })).toBe(false);
      expect(isInternalUrl('http://198.18.0.1', { allowRfc2544BenchmarkRange: false })).toBe(true);
    });

    it('should respect allowIpv6UniqueLocalRange in policy', () => {
      expect(isInternalUrl('http://[fc00::1]', { allowIpv6UniqueLocalRange: true })).toBe(false);
      expect(isInternalUrl('http://[fc00::1]', { allowIpv6UniqueLocalRange: false })).toBe(true);
    });
  });

  // ────────────────────────────────────────────────
  // IPv4 boundary addresses
  // ────────────────────────────────────────────────

  describe('IPv4 boundary addresses', () => {
    it('should block 10.0.0.0 (start of /8)', () => {
      expect(isInternalUrl('http://10.0.0.0')).toBe(true);
    });

    it('should NOT block 11.0.0.0 (just outside 10/8)', () => {
      expect(isInternalUrl('http://11.0.0.0')).toBe(false);
    });

    it('should block 172.16.0.0 (start of /12)', () => {
      expect(isInternalUrl('http://172.16.0.0')).toBe(true);
    });

    it('should NOT block 172.15.255.255 (just below /12)', () => {
      expect(isInternalUrl('http://172.15.255.255')).toBe(false);
    });

    it('should block 192.168.0.0 (start of /16)', () => {
      expect(isInternalUrl('http://192.168.0.0')).toBe(true);
    });

    it('should NOT block 192.167.255.255 (just below /16)', () => {
      expect(isInternalUrl('http://192.167.255.255')).toBe(false);
    });

    it('should block 169.254.0.0 (start of link-local)', () => {
      expect(isInternalUrl('http://169.254.0.0')).toBe(true);
    });

    it('should NOT block 169.253.255.255 (just below link-local)', () => {
      expect(isInternalUrl('http://169.253.255.255')).toBe(false);
    });
  });

  // ────────────────────────────────────────────────
  // assertSafeOutputPath — traversal detection
  //
  // Security model: normalize first, then check for remaining '..' segments.
  // Relative traversal that survives normalize is caught lexically.
  // Absolute-path security (e.g. /tmp/../etc/passwd) is enforced by the
  // allowedRoots containment check, not by the lexical '..' test — because
  // normalize('/tmp/../etc/passwd') === '/etc/passwd' (no '..' remains).
  // ────────────────────────────────────────────────

  describe('assertSafeOutputPath — traversal detection', () => {
    let tempRoot: string;

    beforeEach(async () => {
      tempRoot = await createTempRoot();
    });

    afterEach(async () => {
      await rm(tempRoot, { recursive: true, force: true });
    });

    it('rejects relative path whose traversal survives normalize', async () => {
      // normalize('foo/../../../etc/passwd') === '../../etc/passwd' — '..' remains
      await expect(assertSafeOutputPath('foo/../../../etc/passwd', [tempRoot])).rejects.toThrow('directory traversal');
    });

    it('accepts <root>/bar/../baz (normalize collapses it cleanly)', async () => {
      // normalize('<root>/bar/../baz') === '<root>/baz' — no '..' left, not a traversal
      await expect(assertSafeOutputPath(`${tempRoot}/bar/../baz`, [tempRoot])).resolves.toBe(tempRoot);
    });

    it('rejects /tmp/../etc/passwd through containment (normalize strips the ..)', async () => {
      // normalize('/tmp/../etc/passwd') === '/etc/passwd' — no '..' left, so the roots decide.
      await expect(assertSafeOutputPath('/tmp/../etc/passwd', [tempRoot])).rejects.toThrow(
        'outside allowed directories',
      );
    });

    it('still accepts a clean absolute path with no traversal', async () => {
      await expect(assertSafeOutputPath(join(tempRoot, 'output.zip'), [tempRoot])).resolves.toBe(tempRoot);
    });
  });

  describe('assertSafeOutputPath — allowedRoots blocks absolute traversal', () => {
    let tempRoot: string;
    let sibling: string;

    beforeEach(async () => {
      tempRoot = await createTempRoot();
      sibling = await createTempRoot();
    });

    afterEach(async () => {
      await rm(tempRoot, { recursive: true, force: true });
      await rm(sibling, { recursive: true, force: true });
    });

    it('rejects a path that resolves outside allowedRoots after normalize strips ..', async () => {
      // Construct a path that uses .. to escape tempRoot into sibling.
      // normalize() removes the .., leaving a path inside sibling — which is
      // outside tempRoot. The realpath containment check catches this.
      const { basename: pathBasename } = await import('node:path');
      const traversal = join(tempRoot, '..', pathBasename(sibling), 'file.txt');
      await expect(assertSafeOutputPath(traversal, [tempRoot])).rejects.toThrow('outside allowed directories');
    });
  });

  // ────────────────────────────────────────────────
  // writeViaSiblingTempPath — regression: UNC path bypass
  // Bug: local isAbsolute() only checked '/' prefix and 'C:' pattern,
  // missing Windows UNC paths like \\server\share\file.
  // Fix: replaced with pathIsAbsolute() from node:path.
  // ────────────────────────────────────────────────

  describe('writeViaSiblingTempPath — UNC path rejection (regression)', () => {
    let tempRoot: string;

    beforeEach(async () => {
      tempRoot = await createTempRoot();
    });

    afterEach(async () => {
      await rm(tempRoot, { recursive: true, force: true });
    });

    it('rejects a Windows UNC path as targetPath', async () => {
      // \\server\share\file — pathIsAbsolute() returns true on all platforms for
      // UNC paths; the old local isAbsolute() returned false (only checked /
      // and drive letters), allowing the path to bypass the root containment check.
      const uncPath = '\\\\server\\share\\file.zip';
      await expect(
        writeViaSiblingTempPath({
          rootDir: tempRoot,
          targetPath: uncPath,
          writeTemp: async (p) => {
            const { writeFile } = await import('node:fs/promises');
            await writeFile(p, 'data');
          },
        }),
      ).rejects.toThrow('outside the allowed root');
    });
  });

  describe('assertCdpEndpointAllowed', () => {
    it('allows configured loopback and blocks private endpoints when no policy is provided', async () => {
      await expect(assertCdpEndpointAllowed('http://localhost:9222')).resolves.toBeUndefined();
      await expect(assertCdpEndpointAllowed('http://192.168.1.100:9222')).rejects.toThrow(
        BrowserCdpEndpointBlockedError,
      );
    });

    it('blocks a discovered endpoint whose authority differs from the configured endpoint', async () => {
      await expect(
        assertCdpEndpointAllowed('ws://192.168.1.100:9222/devtools/browser/abc', STRICT_POLICY, {
          source: 'discovered',
          configuredUrl: 'http://127.0.0.1:9222',
        }),
      ).rejects.toThrow('discovered CDP endpoint changed configured authority');
    });

    it('blocks a discovered endpoint that keeps the hostname but changes the port', async () => {
      await expect(
        assertCdpEndpointAllowed('ws://127.0.0.1:6379/devtools/browser/abc', STRICT_POLICY, {
          source: 'discovered',
          configuredUrl: 'http://127.0.0.1:9222',
        }),
      ).rejects.toThrow('discovered CDP endpoint changed configured authority');
    });

    it('allows a discovered endpoint with the same authority under a scoped policy', async () => {
      const scoped = scopeCdpPolicyToConfiguredEndpoint('http://127.0.0.1:9222', STRICT_POLICY);
      await expect(
        assertCdpEndpointAllowed('ws://127.0.0.1:9222/devtools/browser/abc', scoped, {
          source: 'discovered',
          configuredUrl: 'http://127.0.0.1:9222',
        }),
      ).resolves.toBeUndefined();
    });

    it('scopes discovery to a public CDP host without granting it a private-IP exemption', async () => {
      const scoped = scopeCdpPolicyToConfiguredEndpoint('http://cdp.example.com:9222', STRICT_POLICY);
      expect(scoped.allowedHostnames).toEqual([]);
      expect(scoped.hostnameAllowlist).toEqual(['cdp.example.com']);
      await expect(
        resolvePinnedHostnameWithPolicy('cdp.example.com', { lookupFn: mockPrivateLookup(), policy: scoped }),
      ).rejects.toThrow(InvalidBrowserNavigationUrlError);
    });

    it('control: allow-listing the configured host would admit the rebound private answer', async () => {
      await expect(
        resolvePinnedHostnameWithPolicy('cdp.example.com', {
          lookupFn: mockPrivateLookup(),
          policy: { ...STRICT_POLICY, allowedHostnames: ['cdp.example.com'] },
        }),
      ).resolves.toBeDefined();
    });

    it('keeps the private exemption for a loopback host and for a caller-allow-listed host', async () => {
      expect(scopeCdpPolicyToConfiguredEndpoint('http://127.0.0.1:9222', STRICT_POLICY).allowedHostnames).toEqual([
        '127.0.0.1',
      ]);
      const allowListed = scopeCdpPolicyToConfiguredEndpoint('http://cdp.corp.example:9222', {
        ...STRICT_POLICY,
        allowedHostnames: ['cdp.corp.example'],
      });
      expect(allowListed.allowedHostnames).toEqual(['cdp.corp.example']);
      await expect(
        resolvePinnedHostnameWithPolicy('cdp.corp.example', { lookupFn: mockPrivateLookup(), policy: allowListed }),
      ).resolves.toBeDefined();
    });

    it.each([
      'ws://192.168.1.100:9222/devtools/browser/abc',
      'ws://169.254.169.254/devtools/browser/abc',
      'ws://93.184.216.34:9222/devtools/browser/abc',
      'ws://127.0.0.1:9333/devtools/browser/abc',
    ])('rejects a changed discovery authority without a policy (%s)', async (url) => {
      await expect(
        assertCdpEndpointAllowed(url, undefined, {
          source: 'discovered',
          configuredUrl: 'http://127.0.0.1:9222',
        }),
      ).rejects.toThrow('discovered CDP endpoint changed configured authority');
    });

    it('does not enforce discovered-authority matching when private network is allowed', async () => {
      await expect(
        assertCdpEndpointAllowed('ws://192.168.1.100:9222/devtools/browser/abc', PERMISSIVE_POLICY, {
          source: 'discovered',
          configuredUrl: 'http://127.0.0.1:9222',
        }),
      ).resolves.toBeUndefined();
    });

    it.each(['ws://127.0.0.1:6379/devtools/browser/abc', 'wss://127.0.0.1:9222/devtools/browser/abc'])(
      'retains explicit-host authority restrictions for %s through nested policy scoping',
      async (discoveredUrl) => {
        const configuredUrl = 'http://127.0.0.1:9222';
        const policy = { dangerouslyAllowPrivateNetwork: true, allowedHostnames: [' ', '127.0.0.1'] };
        const scoped = scopeCdpPolicyToConfiguredEndpoint(configuredUrl, policy);
        const nested = scopeCdpPolicyToConfiguredEndpoint(configuredUrl, scoped);
        for (const candidate of [policy, scoped, nested]) {
          await expect(
            assertCdpEndpointAllowed(discoveredUrl, candidate, { source: 'discovered', configuredUrl }),
          ).rejects.toThrow('discovered CDP endpoint changed configured authority');
        }
        await expect(
          assertCdpEndpointAllowed('ws://127.0.0.1:9222/devtools/browser/abc', nested, {
            source: 'discovered',
            configuredUrl,
          }),
        ).resolves.toBeUndefined();
      },
    );

    it.each([undefined, [], [' ', '\t']])(
      'keeps broad private authority when original allowedHostnames is %j, even after nested scoping',
      async (allowedHostnames) => {
        const configuredUrl = 'http://127.0.0.1:9222';
        const scoped = scopeCdpPolicyToConfiguredEndpoint(configuredUrl, {
          dangerouslyAllowPrivateNetwork: true,
          allowedHostnames,
          hostnameAllowlist: ['127.0.0.1'],
        });
        const nested = scopeCdpPolicyToConfiguredEndpoint(configuredUrl, scoped);
        await expect(
          assertCdpEndpointAllowed('ws://127.0.0.1:6379/devtools/browser/abc', nested, {
            source: 'discovered',
            configuredUrl,
          }),
        ).resolves.toBeUndefined();
        await expect(
          assertCdpEndpointAllowed('ws://192.168.1.100:6379/devtools/browser/abc', nested, {
            source: 'discovered',
            configuredUrl,
          }),
        ).rejects.toThrow('not in the allowlist');
      },
    );

    it('permits same-authority loopback discovery using the default policy', async () => {
      const configuredUrl = 'http://127.0.0.1:9222';
      const scoped = scopeCdpPolicyToConfiguredEndpoint(configuredUrl);
      await expect(
        assertCdpEndpointAllowed('ws://127.0.0.1:9222/devtools/browser/abc', scoped, {
          source: 'discovered',
          configuredUrl,
        }),
      ).resolves.toBeUndefined();
    });

    it('allows loopback hostnames even under a strict policy', async () => {
      await expect(assertCdpEndpointAllowed('http://localhost:9222', {})).resolves.toBeUndefined();
      await expect(assertCdpEndpointAllowed('http://127.0.0.1:9222', {})).resolves.toBeUndefined();
      await expect(assertCdpEndpointAllowed('ws://[::1]:9222/devtools/browser/abc', {})).resolves.toBeUndefined();
    });

    it('blocks non-loopback private IPs under a strict policy', async () => {
      await expect(assertCdpEndpointAllowed('http://192.168.1.100:9222', {})).rejects.toThrow(
        BrowserCdpEndpointBlockedError,
      );
    });

    it('allows loopback when dangerouslyAllowPrivateNetwork is true', async () => {
      await expect(
        assertCdpEndpointAllowed('http://127.0.0.1:9222', { dangerouslyAllowPrivateNetwork: true }),
      ).resolves.toBeUndefined();
    });

    it('allows ws:// loopback when dangerouslyAllowPrivateNetwork is true', async () => {
      await expect(
        assertCdpEndpointAllowed('ws://127.0.0.1:9222/devtools/browser/abc', {
          dangerouslyAllowPrivateNetwork: true,
        }),
      ).resolves.toBeUndefined();
    });

    it('rejects unsupported protocols even with permissive policy', async () => {
      await expect(
        assertCdpEndpointAllowed('file:///tmp/cdp.sock', { dangerouslyAllowPrivateNetwork: true }),
      ).rejects.toThrow(BrowserCdpEndpointBlockedError);
      await expect(
        assertCdpEndpointAllowed('javascript:alert(1)', { dangerouslyAllowPrivateNetwork: true }),
      ).rejects.toThrow(/protocol/);
    });

    it('rejects malformed URLs with a clear error', async () => {
      await expect(assertCdpEndpointAllowed('not a url', {})).rejects.toThrow(BrowserCdpEndpointBlockedError);
      await expect(assertCdpEndpointAllowed('not a url', {})).rejects.toThrow(/invalid URL/);
    });

    it('error message points users at the dangerouslyAllowPrivateNetwork fix', async () => {
      try {
        await assertCdpEndpointAllowed('http://192.168.1.100:9222', {});
        expect.fail('expected throw');
      } catch (err) {
        expect(err).toBeInstanceOf(BrowserCdpEndpointBlockedError);
        expect((err as Error).message).toContain('dangerouslyAllowPrivateNetwork');
      }
    });

    it('preserves the underlying error as cause', async () => {
      try {
        await assertCdpEndpointAllowed('http://192.168.1.100:9222', {});
        expect.fail('expected throw');
      } catch (err) {
        expect(err).toBeInstanceOf(BrowserCdpEndpointBlockedError);
        expect((err as { cause?: unknown }).cause).toBeDefined();
      }
    });

    // The loopback carve-out under a strict policy must respect an explicit user
    // allowlist — otherwise a user who sets `allowedHostnames: ['gateway']` or
    // `hostnameAllowlist: ['gateway']` expecting "only this host" would find
    // localhost silently reachable.
    it('respects explicit allowedHostnames: does not auto-allow loopback', async () => {
      await expect(
        assertCdpEndpointAllowed('http://localhost:9222', { allowedHostnames: ['cdp-gateway.internal'] }),
      ).rejects.toThrow(BrowserCdpEndpointBlockedError);
      await expect(
        assertCdpEndpointAllowed('http://127.0.0.1:9222', { allowedHostnames: ['cdp-gateway.internal'] }),
      ).rejects.toThrow(BrowserCdpEndpointBlockedError);
    });

    it('respects explicit hostnameAllowlist: loopback rejected when not in the allowlist', async () => {
      await expect(
        assertCdpEndpointAllowed('http://localhost:9222', { hostnameAllowlist: ['cdp-gateway.internal'] }),
      ).rejects.toThrow(BrowserCdpEndpointBlockedError);
    });

    it('treats empty allowlist arrays as "no explicit allowlist" (loopback allowed)', async () => {
      await expect(
        assertCdpEndpointAllowed('http://localhost:9222', { allowedHostnames: [] }),
      ).resolves.toBeUndefined();
      await expect(
        assertCdpEndpointAllowed('http://localhost:9222', { hostnameAllowlist: [] }),
      ).resolves.toBeUndefined();
    });

    // hostnameAllowlist is a restrictive *filter*, not a private-network carve-out.
    // Passing the filter does not bypass the loopback/private-address block — users
    // must pair it with `allowedHostnames` or `dangerouslyAllowPrivateNetwork`.
    it('hostnameAllowlist alone does not bypass the loopback block (regression)', async () => {
      await expect(
        assertCdpEndpointAllowed('http://localhost:9222', { hostnameAllowlist: ['localhost'] }),
      ).rejects.toThrow(BrowserCdpEndpointBlockedError);
    });

    it('hostnameAllowlist + allowedHostnames both listing loopback reaches it', async () => {
      await expect(
        assertCdpEndpointAllowed('http://localhost:9222', {
          hostnameAllowlist: ['localhost'],
          allowedHostnames: ['localhost'],
        }),
      ).resolves.toBeUndefined();
    });

    it('hostnameAllowlist + dangerouslyAllowPrivateNetwork reaches loopback', async () => {
      await expect(
        assertCdpEndpointAllowed('http://localhost:9222', {
          hostnameAllowlist: ['localhost'],
          dangerouslyAllowPrivateNetwork: true,
        }),
      ).resolves.toBeUndefined();
    });
  });
});

describe('assertBrowserServerAddressAllowed', () => {
  const url = 'https://example.com/data';

  it.each(['127.0.0.1', '[::1]', '10.0.0.5', '169.254.169.254'])('rejects a public host served from %s', (address) => {
    expect(() => {
      assertBrowserServerAddressAllowed({ url, address });
    }).toThrow(InvalidBrowserNavigationUrlError);
    expect(() => {
      assertBrowserServerAddressAllowed({ url, address, ssrfPolicy: { dangerouslyAllowPrivateNetwork: false } });
    }).toThrow('resolves to an internal address');
  });

  it('accepts a public serving address (control)', () => {
    expect(() => {
      assertBrowserServerAddressAllowed({ url, address: '93.184.216.34' });
    }).not.toThrow();
  });

  it('accepts a private serving address when the policy allows private networks', () => {
    expect(() => {
      assertBrowserServerAddressAllowed({
        url,
        address: '127.0.0.1',
        ssrfPolicy: { dangerouslyAllowPrivateNetwork: true },
      });
    }).not.toThrow();
  });

  it('accepts a private address for an allow-listed hostname but never loopback or metadata', () => {
    const ssrfPolicy = { allowedHostnames: ['example.com'] };
    expect(() => {
      assertBrowserServerAddressAllowed({ url, address: '10.0.0.5', ssrfPolicy });
    }).not.toThrow();
    expect(() => {
      assertBrowserServerAddressAllowed({ url, address: '127.0.0.1', ssrfPolicy });
    }).toThrow('resolves to a loopback address');
    expect(() => {
      assertBrowserServerAddressAllowed({ url, address: '169.254.169.254', ssrfPolicy });
    }).toThrow('cloud-metadata/link-local');
  });

  it('rejects a serving address in the blocklist even when private networks are allowed', () => {
    expect(() => {
      assertBrowserServerAddressAllowed({
        url,
        address: '::ffff:10.0.0.5',
        ssrfPolicy: { dangerouslyAllowPrivateNetwork: true, blockedHostnames: ['10.0.0.5'] },
      });
    }).toThrow('resolves to an address in the configured blocklist');
  });
});

describe('OpenClaw 2026.9.6 SSRF hardening', () => {
  it.each(['64:ff9b:1::808:808', '64:ff9b:1:abcd:ef01:2345:6789:abcd'])(
    'blocks the entire local-use NAT64 prefix: %s',
    async (address) => {
      const hostname = `nat64-${randomUUID()}.example`;
      expect(isInternalUrl(`https://[${address}]/`)).toBe(true);
      await expect(
        resolvePinnedHostnameWithPolicy(hostname, {
          lookupFn: mockLookupOf(address, 6),
          policy: { allowedHostnames: [hostname] },
        }),
      ).rejects.toThrow('special-use IPv6');
      // The same DNS record is admitted by the explicit private-network opt-in.
      await expect(
        resolvePinnedHostnameWithPolicy(hostname, {
          lookupFn: mockLookupOf(address, 6),
          policy: PERMISSIVE_POLICY,
        }),
      ).resolves.toMatchObject({ addresses: [address] });
    },
  );

  it('retains public NAT64 and ordinary private ULA controls', async () => {
    expect(isInternalUrl('https://[64:ff9b::808:808]/')).toBe(false);
    const hostname = `ula-control-${randomUUID()}.example`;
    await expect(
      resolvePinnedHostnameWithPolicy(hostname, {
        lookupFn: mockLookupOf('fd00:1234::1', 6),
        policy: { allowIpv6UniqueLocalRange: true },
      }),
    ).resolves.toMatchObject({ addresses: ['fd00:1234::1'] });
  });

  it('blocks cloud metadata even when private ULA addresses are enabled', async () => {
    expect(isInternalUrl('https://[fd00:ec2::254]/', { allowIpv6UniqueLocalRange: true })).toBe(true);
    await expect(
      resolvePinnedHostnameWithPolicy(`metadata-${randomUUID()}.example`, {
        lookupFn: mockLookupOf('fd00:ec2::254', 6),
        policy: { allowIpv6UniqueLocalRange: true },
      }),
    ).rejects.toThrow(InvalidBrowserNavigationUrlError);
  });

  it('blocks trusted hostnames resolving to deprecated site-local IPv6', async () => {
    const hostname = `site-local-${randomUUID()}.example`;
    await expect(
      resolvePinnedHostnameWithPolicy(hostname, {
        lookupFn: mockLookupOf('fec0::1', 6),
        policy: { allowedHostnames: [hostname] },
      }),
    ).rejects.toThrow('special-use IPv6');
  });

  it.each(['127.0.0.1', '::ffff:127.0.0.1', '2130706433', '0x7f.0.0.1'])(
    'matches a blocked address written as %s',
    async (hostname) => {
      await expect(
        resolvePinnedHostnameWithPolicy(hostname, {
          lookupFn: mockLoopbackLookup(),
          policy: { ...PERMISSIVE_POLICY, blockedHostnames: ['127.0.0.1'] },
        }),
      ).rejects.toThrow('configured blocklist');
    },
  );

  it('blocks a hostname that resolves to a blocked address', async () => {
    const hostname = `alias-${randomUUID()}.example`;
    for (const blocked of ['10.0.0.5', '::ffff:10.0.0.5']) {
      await expect(
        resolvePinnedHostnameWithPolicy(hostname, {
          lookupFn: mockPrivateLookup(),
          policy: { ...PERMISSIVE_POLICY, blockedHostnames: [blocked] },
        }),
      ).rejects.toThrow('resolves to an address in the configured blocklist');
    }
    await expect(
      resolvePinnedHostnameWithPolicy(hostname, {
        lookupFn: mockPrivateLookup(),
        policy: { ...PERMISSIVE_POLICY, blockedHostnames: ['10.0.0.6'] },
      }),
    ).resolves.toMatchObject({ addresses: ['10.0.0.5'] });
  });

  it('keeps the resolved address out of the denial message', async () => {
    const hostname = `internal-${randomUUID()}.example`;
    const denial = await resolvePinnedHostnameWithPolicy(hostname, {
      lookupFn: mockPrivateLookup(),
      policy: STRICT_POLICY,
    }).catch((error: unknown) => error);
    expect(denial).toBeInstanceOf(InvalidBrowserNavigationUrlError);
    expect((denial as Error).message).toContain('resolves to an internal address');
    expect((denial as Error).message).not.toContain('10.0.0.5');
  });

  it('gives up on a DNS lookup that never answers', async () => {
    const deadline = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(AbortSignal.abort());
    try {
      await expect(
        resolvePinnedHostnameWithPolicy(`slow-${randomUUID()}.example`, {
          lookupFn: (() => new Promise(() => undefined)) as unknown as LookupFn,
          policy: STRICT_POLICY,
        }),
      ).rejects.toThrow('unable to resolve');
      expect(deadline).toHaveBeenCalledWith(10_000);
    } finally {
      deadline.mockRestore();
    }
  });

  it('makes the blocklist override exemptions and previously cached DNS results', async () => {
    const hostname = `blocked-${randomUUID()}.example`;
    await expect(
      resolvePinnedHostnameWithPolicy(hostname, {
        lookupFn: mockPrivateLookup(),
        policy: { allowedHostnames: [hostname] },
      }),
    ).resolves.toMatchObject({ addresses: ['10.0.0.5'] });
    for (const policy of [
      { allowedHostnames: [hostname], blockedHostnames: [hostname.toUpperCase() + '.'] },
      { ...PERMISSIVE_POLICY, blockedHostnames: ['*.example'] },
    ]) {
      await expect(
        resolvePinnedHostnameWithPolicy(hostname, {
          lookupFn: mockPrivateLookup(),
          policy,
        }),
      ).rejects.toThrow('configured blocklist');
    }
    await expect(
      resolvePinnedHostnameWithPolicy('example', {
        lookupFn: mockPublicLookup(),
        policy: { blockedHostnames: ['*.example'] },
      }),
    ).resolves.toMatchObject({ hostname: 'example' });
  });

  it('runs pinned callbacks asynchronously for single and all-record lookups', async () => {
    const lookup = createPinnedLookup({ hostname: 'callback.example', addresses: ['8.8.8.8'] });
    let synchronous = true;
    const single = new Promise<void>((resolve) => {
      (lookup as unknown as SingleCb)('callback.example', () => {
        expect(synchronous).toBe(false);
        resolve();
      });
    });
    const all = new Promise<void>((resolve) => {
      (lookup as unknown as AllCb)('callback.example', { all: true }, () => {
        expect(synchronous).toBe(false);
        resolve();
      });
    });
    synchronous = false;
    await Promise.all([single, all]);
  });

  it('aborts stalled DNS without converting the cancellation into a policy error', async () => {
    const controller = new AbortController();
    const reason = new Error('cancel DNS preflight');
    let finishLookup!: (value: { address: string; family: number }[]) => void;
    const hostname = `abort-${randomUUID()}.example`;
    const lookupFn = (() =>
      new Promise<{ address: string; family: number }[]>((resolve) => {
        finishLookup = resolve;
      })) as unknown as LookupFn;
    const pending = resolvePinnedHostnameWithPolicy(hostname, { lookupFn, signal: controller.signal });
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    finishLookup([{ address: '8.8.8.8', family: 4 }]);
    // Late DNS success must not populate the cache for the cancelled request.
    await expect(resolvePinnedHostnameWithPolicy(hostname, { lookupFn: mockLoopbackLookup() })).rejects.toThrow(
      InvalidBrowserNavigationUrlError,
    );
  });

  it('checks cancellation even before non-network navigation and cached DNS returns', async () => {
    const controller = new AbortController();
    const reason = new Error('already cancelled');
    const hostname = `abort-cache-${randomUUID()}.example`;
    await resolvePinnedHostnameWithPolicy(hostname, { lookupFn: mockPublicLookup() });
    controller.abort(reason);
    await expect(resolvePinnedHostnameWithPolicy(hostname, { signal: controller.signal })).rejects.toBe(reason);
    await expect(assertBrowserNavigationAllowed({ url: 'about:blank', signal: controller.signal })).rejects.toBe(
      reason,
    );
    await expect(assertBrowserNavigationResultAllowed({ url: '', signal: controller.signal })).rejects.toBe(reason);
    await expect(assertBrowserNavigationRedirectChainAllowed({ signal: controller.signal })).rejects.toBe(reason);
  });
});
