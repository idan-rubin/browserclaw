import { truncateUtf16Safe } from './utf16.js';

export const RESPONSE_BODY_DEFAULT_CHARS = 200_000;
export const RESPONSE_BODY_MAX_CHARS = 5_000_000;
export const RESPONSE_BODY_MAX_BYTES = RESPONSE_BODY_MAX_CHARS * 4;

const BASE64_CHUNK_CHARS = 64 * 1024;

export function normalizeResponseBodyMaxChars(value?: number): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(1, Math.min(RESPONSE_BODY_MAX_CHARS, Math.floor(value)))
    : RESPONSE_BODY_DEFAULT_CHARS;
}

export class ResponseBodyDecoder {
  readonly maxChars: number;
  readonly maxBytes: number;

  private readonly decoder = new TextDecoder();
  private readonly parts: string[] = [];
  private bytes = 0;
  private chars = 0;
  private done?: { body: string; truncated: boolean };
  private wasTruncated = false;
  private characterLimitReached = false;

  constructor(count?: number) {
    this.maxChars = normalizeResponseBodyMaxChars(count);
    this.maxBytes = this.maxChars * 4;
  }

  writeBase64(value: string): void {
    if (this.done !== undefined || value.length === 0) return;
    for (let offset = 0; offset < value.length; offset += BASE64_CHUNK_CHARS) {
      if (this.bytes >= this.maxBytes) {
        this.wasTruncated = true;
        return;
      }
      this.write(Buffer.from(value.slice(offset, offset + BASE64_CHUNK_CHARS), 'base64'));
    }
  }

  write(value: Uint8Array): void {
    if (this.done !== undefined || value.byteLength === 0) return;
    const remaining = this.maxBytes - this.bytes;
    if (remaining <= 0) {
      this.wasTruncated = true;
      return;
    }
    const accepted = value.subarray(0, remaining);
    this.bytes += accepted.byteLength;
    this.append(this.decoder.decode(accepted, { stream: true }));
    if (accepted.byteLength < value.byteLength) this.wasTruncated = true;
  }

  truncate(): void {
    this.wasTruncated = true;
  }

  finish(): { body: string; truncated: boolean } {
    if (this.done !== undefined) return this.done;
    this.append(this.decoder.decode());
    this.done = { body: this.parts.join(''), truncated: this.wasTruncated };
    return this.done;
  }

  private append(value: string): void {
    if (value.length === 0) return;
    if (this.characterLimitReached) return;
    const remaining = this.maxChars - this.chars;
    if (remaining <= 0) {
      this.wasTruncated = true;
      return;
    }
    const accepted = truncateUtf16Safe(value, remaining);
    if (accepted.length > 0) {
      this.parts.push(accepted);
      this.chars += accepted.length;
    }
    if (accepted.length < value.length) {
      this.wasTruncated = true;
      this.characterLimitReached = true;
    }
  }
}

export function decodeResponseBody(value: Uint8Array, count?: number): { body: string; truncated: boolean } {
  const decoder = new ResponseBodyDecoder(count);
  decoder.write(value);
  return decoder.finish();
}
