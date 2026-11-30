//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

/**
 * Call ids are RFC 4122 version 4 UUIDs (CallKeep rejects anything else on
 * iOS): 122 random bits from the platform CSPRNG, the version nibble set to
 * 4 and the variant bits to 10 (RFC 4122 section 4.4), in the canonical
 * lower-case 8-4-4-4-12 form (section 3).
 */

import { uuidv4 } from '../src/utils/id';

const UUID_V4 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

afterEach(() => jest.restoreAllMocks());

function withRandom(fill: (bytes: Uint8Array) => void) {
  jest
    .spyOn(crypto, 'getRandomValues')
    .mockImplementation(<T extends ArrayBufferView | null>(array: T): T => {
      fill(array as unknown as Uint8Array);
      return array;
    });
}

describe('uuidv4', () => {
  it('is a canonical version 4, variant 10 UUID', () => {
    for (let i = 0; i < 200; i++) {
      expect(uuidv4()).toMatch(UUID_V4);
    }
  });

  it('does not repeat', () => {
    const ids = new Set(Array.from({ length: 1000 }, () => uuidv4()));
    expect(ids.size).toBe(1000);
  });

  it('draws its bits from crypto.getRandomValues', () => {
    withRandom(bytes => bytes.fill(0));
    expect(uuidv4()).toBe('00000000-0000-4000-8000-000000000000');

    withRandom(bytes => bytes.fill(0xff));
    expect(uuidv4()).toBe('ffffffff-ffff-4fff-bfff-ffffffffffff');
  });

  it('keeps every random byte in its place, overriding only version and variant', () => {
    withRandom(bytes => bytes.forEach((_, i) => (bytes[i] = i * 17)));

    // Bytes 0x00, 0x11, ... 0xff; byte 6 (0x66) becomes 0x46 and byte 8
    // (0x88) stays 0x88, already variant 10.
    expect(uuidv4()).toBe('00112233-4455-4677-8899-aabbccddeeff');
  });
});
