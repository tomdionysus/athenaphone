//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

/**
 * The client configuration fetch beyond clientConfig.test.ts: RFC 7235
 * challenge syntax the parser must tolerate (whitespace around "=", stray
 * characters, a challenge missing realm or nonce), RFC 7616 parameters
 * (a quoted qop list, the request target as `uri`), the request giving up
 * after its timeout, and the refusals: no answerable Digest, or a server
 * error.
 */

import {
  authorization,
  CONFIG_TIMEOUT_MS,
  fetchClientConfig,
  parseChallenges,
  usableIceServers,
} from '../src/sip/ClientConfig';

const request = {
  baseUrl: 'https://pbx.example.com:8443',
  realm: 'example.com',
  username: '1001',
  password: 'secret-1001',
};

function reply(status: number, body?: unknown, challenge?: string) {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: {
      get: (name: string) =>
        name.toLowerCase() === 'www-authenticate' ? challenge ?? null : null,
    },
    json: async () => body,
  };
}

describe('parseChallenges', () => {
  it('tolerates whitespace around "=" and reads a quoted qop list', () => {
    expect(
      parseChallenges(
        'Digest realm = "example.com",\tnonce=\t"n1", qop="auth-int, auth", algorithm=md5',
      ),
    ).toEqual([
      {
        realm: 'example.com',
        nonce: 'n1',
        algorithm: 'MD5',
        qop: ['auth-int', 'auth'],
        stale: false,
      },
    ]);
  });

  it('skips characters that cannot start a token', () => {
    expect(
      parseChallenges('(junk) Digest realm="example.com", nonce="n1"'),
    ).toEqual([expect.objectContaining({ realm: 'example.com', nonce: 'n1' })]);
  });

  it('drops a challenge without a realm or a nonce', () => {
    expect(
      parseChallenges(
        'Digest realm="example.com", Digest nonce="n1", Digest realm="ok", nonce="n2"',
      ),
    ).toEqual([expect.objectContaining({ realm: 'ok', nonce: 'n2' })]);
  });

  it('finds nothing in an empty header', () => {
    expect(parseChallenges('')).toEqual([]);
  });

  it('survives an unterminated quoted string', () => {
    expect(parseChallenges('Digest realm="example.com", nonce="n1')).toEqual([
      expect.objectContaining({ realm: 'example.com', nonce: 'n1' }),
    ]);
  });
});

describe('authorization', () => {
  const challenge = {
    realm: 'example.com',
    nonce: 'n1',
    algorithm: 'MD5',
    qop: ['auth'],
    stale: false,
  };

  it('quotes and escapes the username and leaves out opaque when not given', () => {
    const value = authorization([challenge], {
      username: 'a"b\\c',
      password: 'p',
      method: 'GET',
      uri: '/api/v1/subscriber/example.com/config',
      cnonce: 'c1',
    });

    expect(value).toMatch(/^Digest username="a\\"b\\\\c", /);
    expect(value).toContain('cnonce="c1"');
    expect(value).not.toContain('opaque=');
  });

  it('makes a fresh 32-digit hex cnonce when none is given', () => {
    const cnonce = (value?: string) =>
      /cnonce="([^"]*)"/.exec(value ?? '')?.[1];
    const digest = {
      username: 'u',
      password: 'p',
      method: 'GET',
      uri: '/',
    };

    const first = cnonce(authorization([challenge], digest));
    const second = cnonce(authorization([challenge], digest));

    expect(first).toMatch(/^[0-9a-f]{32}$/);
    expect(second).toMatch(/^[0-9a-f]{32}$/);
    expect(first).not.toBe(second);
  });

  it('declines a challenge offering only auth-int', () => {
    expect(
      authorization([{ ...challenge, qop: ['auth-int'] }], {
        username: 'u',
        password: 'p',
        method: 'GET',
        uri: '/',
      }),
    ).toBeUndefined();
  });
});

describe('fetchClientConfig', () => {
  afterEach(() => jest.useRealTimers());

  it('asks for JSON with GET on the realm route', async () => {
    const impl = jest.fn(async () => reply(200, { ice_servers: [] }));

    await fetchClientConfig({
      ...request,
      fetchImpl: impl as unknown as typeof fetch,
    });

    expect(impl).toHaveBeenCalledWith(
      'https://pbx.example.com:8443/api/v1/subscriber/example.com/config',
      expect.objectContaining({
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: expect.anything(),
      }),
    );
  });

  it('refuses when the server offers no Digest it can answer', async () => {
    const impl = jest.fn(async () =>
      reply(
        401,
        undefined,
        'Digest realm="example.com", nonce="n1", qop="auth", algorithm=SHA-256',
      ),
    );

    await expect(
      fetchClientConfig({
        ...request,
        fetchImpl: impl as unknown as typeof fetch,
      }),
    ).rejects.toThrow('no Digest this phone can answer');
    expect(impl).toHaveBeenCalledTimes(1);
  });

  it('refuses when a 401 carries no challenge at all', async () => {
    const impl = jest.fn(async () => reply(401));

    await expect(
      fetchClientConfig({
        ...request,
        fetchImpl: impl as unknown as typeof fetch,
      }),
    ).rejects.toThrow('no Digest');
  });

  it('reports a server error with its status', async () => {
    const impl = jest.fn(async () => reply(503));

    await expect(
      fetchClientConfig({
        ...request,
        fetchImpl: impl as unknown as typeof fetch,
      }),
    ).rejects.toThrow('503');
  });

  it('rejects an answer that is not an object', async () => {
    const impl = jest.fn(async () => reply(200, null));

    await expect(
      fetchClientConfig({
        ...request,
        fetchImpl: impl as unknown as typeof fetch,
      }),
    ).rejects.toThrow('ice_servers');
  });

  it('gives up after the timeout, and by default after CONFIG_TIMEOUT_MS', async () => {
    jest.useFakeTimers();
    const hang = jest.fn(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () =>
            reject(new Error('aborted')),
          );
        }),
    );
    const impl = hang as unknown as typeof fetch;

    const custom = fetchClientConfig({
      ...request,
      fetchImpl: impl,
      timeoutMs: 500,
    });
    const settled = jest.fn();
    custom.catch(settled);
    jest.advanceTimersByTime(499);
    await Promise.resolve();
    expect(settled).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    await expect(custom).rejects.toThrow('aborted');

    const fallback = fetchClientConfig({ ...request, fetchImpl: impl });
    const fallbackSettled = jest.fn();
    fallback.catch(fallbackSettled);
    jest.advanceTimersByTime(CONFIG_TIMEOUT_MS - 1);
    await Promise.resolve();
    expect(fallbackSettled).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    await expect(fallback).rejects.toThrow('aborted');
  });

  it('clears its timer once answered', async () => {
    jest.useFakeTimers();
    const impl = jest.fn(async () => reply(200, { ice_servers: [] }));

    await fetchClientConfig({
      ...request,
      fetchImpl: impl as unknown as typeof fetch,
    });

    expect(jest.getTimerCount()).toBe(0);
  });
});

describe('usableIceServers', () => {
  it('judges a list of URLs as TURN if any of them is, case-insensitively', () => {
    expect(
      usableIceServers([
        { urls: ['stun:192.0.2.10:3478', 'TURN:192.0.2.10:3478'] },
        {
          urls: ['turns:192.0.2.10:5349'],
          username: 'u',
          credential: 'c',
        },
      ]),
    ).toEqual([
      { urls: ['turns:192.0.2.10:5349'], username: 'u', credential: 'c' },
    ]);
  });

  it('drops TURN with a username but no credential', () => {
    expect(
      usableIceServers([{ urls: 'turn:192.0.2.10:3478', username: 'u' }]),
    ).toEqual([]);
  });
});
