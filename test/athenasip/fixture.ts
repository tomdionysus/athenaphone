//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

import fs from 'node:fs';
import path from 'node:path';

import { accountDefaults } from '../../src/store/accountStore';
import type { SipAccount, SipTransport } from '../../src/types';

/**
 * The live AthenaSIP node the suite runs against.
 *
 * Everything comes from the environment the AthenaSIP runner exports from
 * `../athenasip/test/interop/generated/fixture.env`; nothing here starts,
 * stops or assumes a node. Unset ports fall back to the fixture's defaults so
 * a developer who sourced fixture.env by hand gets the same behaviour.
 */
const env = process.env;

export const NODE_HOST =
  env.ATHENA_INTEROP_PUBLIC_ADDRESS || env.ATHENA_INTEROP_BIND || '127.0.0.1';
export const REALM = env.ATHENA_INTEROP_REALM || NODE_HOST;
export const PASSWORD = env.ATHENA_INTEROP_PASSWORD || 'athenaphone';

export const PORTS = {
  udp: Number(env.ATHENA_INTEROP_SIP_PORT || 5060),
  tcp: Number(env.ATHENA_INTEROP_SIP_PORT || 5060),
  tls: Number(env.ATHENA_INTEROP_TLS_PORT || 5061),
  ws: Number(env.ATHENA_INTEROP_WS_PORT || 8088),
  // The fixture serves plain WS only; a WSS port appears if it gains one.
  wss: env.ATHENA_INTEROP_WSS_PORT
    ? Number(env.ATHENA_INTEROP_WSS_PORT)
    : undefined,
};

/**
 * The transports the node offers, from ATHENA_INTEROP_TRANSPORTS: UDP, TCP,
 * TLS and WS by default, and WSS when it has a port. A deployed node may
 * offer only TLS and WSS.
 */
export const TRANSPORTS = (
  env.ATHENA_INTEROP_TRANSPORTS ||
  ['udp', 'tcp', 'tls', 'ws', ...(PORTS.wss ? ['wss'] : [])].join(',')
)
  .split(/[\s,]+/)
  .filter(Boolean) as SipTransport[];

export function offers(transport: SipTransport): boolean {
  return TRANSPORTS.includes(transport);
}

/** The stream transport for tests that need one: TCP, or TLS when only that is offered. */
export const STREAM: SipTransport = offers('tcp') ? 'tcp' : 'tls';

/**
 * What the node's TLS certificate chains to, from ATHENA_INTEROP_CA: a PEM
 * file, or `system` for the platform's roots (a node with a public
 * certificate). AthenaSIP's test CA by default.
 */
const CA_SETTING =
  env.ATHENA_INTEROP_CA ||
  path.resolve(
    __dirname,
    '..',
    '..',
    '..',
    'athenasip',
    'tls',
    'ca',
    'snakeca.crt',
  );

export const USES_SYSTEM_ROOTS = CA_SETTING === 'system';

/**
 * The node's API, which serves the subscriber's configuration: the fixture's
 * plain HTTP port, or ATHENA_INTEROP_API_URL for a deployed node's HTTPS.
 */
export const API_URL =
  env.ATHENA_INTEROP_API_URL ||
  `http://${NODE_HOST}:${Number(env.ATHENA_INTEROP_API_PORT || 8080)}`;

/** Subscribers the fixture provisioned, in order; 1001..1004 by default. */
export const SUBSCRIBERS = (
  env.ATHENA_INTEROP_SUBSCRIBERS || '1001,1002,1003,1004'
)
  .split(/[\s,]+/)
  .filter(Boolean);

/** Whether the person-and-phone tests may run. */
export const DEVICE = env.ATHENA_SUITE_DEVICE === '1';

/** The CA the node's certificate chains to, or undefined for the system roots. */
export function nodeCaPem(): string | undefined {
  if (USES_SYSTEM_ROOTS) {
    return undefined;
  }
  return fs.existsSync(CA_SETTING)
    ? fs.readFileSync(CA_SETTING, 'utf8')
    : undefined;
}

/**
 * The subscribers this suite registers as. The console's browser spec uses
 * the first two, so the phone takes the third and fourth to avoid replacing
 * its registrations. ATHENA_INTEROP_OWN_SUBSCRIBERS names them outright, for a
 * deployed node with its own test accounts.
 */
const OWN = (env.ATHENA_INTEROP_OWN_SUBSCRIBERS || '')
  .split(/[\s,]+/)
  .filter(Boolean);

export const OWN_SUBSCRIBERS = [
  OWN[0] ?? SUBSCRIBERS[2] ?? '1003',
  OWN[1] ?? SUBSCRIBERS[3] ?? '1004',
];

/** An account for `username` on the node over `transport`. */
export function nodeAccount(
  transport: SipTransport,
  username = OWN_SUBSCRIBERS[0],
): SipAccount {
  const port = transport === 'wss' ? PORTS.wss ?? 0 : PORTS[transport as 'udp'];
  return {
    ...accountDefaults,
    id: `athenasip-${transport}-${username}`,
    name: `AthenaSIP ${transport.toUpperCase()}`,
    username,
    domain: REALM,
    server: NODE_HOST,
    transport,
    port,
    wsUri:
      transport === 'ws' || transport === 'wss'
        ? `${transport}://${NODE_HOST}:${port}/ws`
        : undefined,
    tlsCaPem: transport === 'tls' ? nodeCaPem() : undefined,
    // No STUN: the node is on this machine or the LAN, and the default
    // public server only adds candidates and bytes.
    iceServers: [],
    registerExpires: 60,
    createdAt: Date.now(),
  };
}

/** Resolve when `check` is true, or reject with `label` on timeout. */
export function waitFor(
  check: () => boolean,
  label: string,
  timeoutMs = 10_000,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const poll = setInterval(() => {
      if (check()) {
        clearInterval(poll);
        resolve();
      } else if (Date.now() - started > timeoutMs) {
        clearInterval(poll);
        reject(
          new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`),
        );
      }
    }, 50);
  });
}
