import { describe, expect, it } from 'vitest';

import { ResponseBodyDecoder } from './response-body.js';

describe('bounded response decoding', () => {
  it('keeps a prefix when a surrogate pair crosses the character limit before another chunk', () => {
    const decoder = new ResponseBodyDecoder(2);
    decoder.write(Buffer.from('A🙂'));
    decoder.write(Buffer.from('B'));
    expect(decoder.finish()).toEqual({ body: 'A', truncated: true });
  });

  it('preserves multibyte text split between transport chunks', () => {
    const bytes = Buffer.from('A🙂B');
    const decoder = new ResponseBodyDecoder(4);
    decoder.write(bytes.subarray(0, 2));
    decoder.write(bytes.subarray(2, 4));
    decoder.write(bytes.subarray(4));
    expect(decoder.finish()).toEqual({ body: 'A🙂B', truncated: false });
  });
});
