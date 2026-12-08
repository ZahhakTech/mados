// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createPublicKey, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { BrandInfo, DriverSurface, HarnessGrant, Outcome, UserInfo } from '../../src/index.ts';
import {
  BAY,
  NOT_FOUND,
  SURFACES,
  UNAUTHENTICATED,
  attackerKey,
  bootWithBay,
  driverFor,
  forge,
  grantFor,
  noteId,
  onEverySurface,
  publishedKey,
  setDeactivated,
  setHostRemoved,
  staffClaims,
  staffToken,
  tokenFor,
  type AccessHarness,
} from './support.ts';

let h: AccessHarness;
let hd: BrandInfo;
let bay: BrandInfo;
let juniper: BrandInfo;
let lee: UserInfo;
let sam: UserInfo;

const PROXY_PEER = '10.1.2.3';

beforeAll(async () => {
  h = await bootWithBay({
    trust: { trustedProxies: ['10.0.0.0/8', '2001:db8::/32'], peerAddress: (request) => request.headers.get('x-test-peer') ?? undefined },
  });
  hd = h.world.brand('Harbor Digital');
  bay = h.world.brand(BAY.name);
  juniper = h.world.brand('Juniper');
  lee = h.world.user('Lee');
  sam = h.world.user('Sam');
});

afterAll(async () => {
  await h.drop();
});

function leeGrant(brand: BrandInfo, sub: string): HarnessGrant {
  return grantFor(h, lee, brand, h.world.subAccount(sub).id);
}

function expectRefusedEverywhere(outcomes: Record<DriverSurface, Outcome>, reasons?: readonly [string, string, string]): void {
  for (const surface of SURFACES) expect(outcomes[surface], surface).toMatchObject(UNAUTHENTICATED);
  if (reasons) expect(h.refusals.slice(-3)).toEqual(reasons);
}

const each = (reason: string): [string, string, string] => [reason, reason, reason];

function expectAcceptedEverywhere(outcomes: Record<DriverSurface, Outcome>): void {
  for (const surface of SURFACES) expect(outcomes[surface], surface).toMatchObject({ ok: true });
}

interface RawResult {
  status: number;
  body: { data?: { id?: string }; error?: { code: string } };
}

async function rawAdd(urlHost: string, token: string, headers: Record<string, string>, sub = 'Cedar'): Promise<RawResult> {
  const response = await h.api.fetch(
    new Request(`https://${urlHost}/notes/add`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
        'sub-account-id': h.world.subAccount(sub).id,
        ...headers,
      },
      body: JSON.stringify({ body: 'raw' }),
    }),
  );
  return { status: response.status, body: (await response.json()) as RawResult['body'] };
}

describe('the baseline the attacks start from', () => {
  it("Lee's real tokens work on each Brand's own host, on every surface", async () => {
    const cedarGrant = leeGrant(hd, 'Cedar');
    expectAcceptedEverywhere(
      await onEverySurface(h, async (s) => ({ host: hd.host, token: await tokenFor(h, s, lee, hd, cedarGrant), subAccountId: h.world.subAccount('Cedar').id })),
    );
    const birchGrant = leeGrant(bay, 'Birch');
    expectAcceptedEverywhere(
      await onEverySurface(h, async (s) => ({ host: bay.host, token: await tokenFor(h, s, lee, bay, birchGrant), subAccountId: h.world.subAccount('Birch').id })),
    );
  });
});

describe("a token from another Brand's or Account's host", () => {
  it("is refused at the other Brand's host of the same Account, though the same keys signed it", async () => {
    const grant = leeGrant(bay, 'Birch');
    expectRefusedEverywhere(
      await onEverySurface(h, async (s) => ({ host: hd.host, token: await tokenFor(h, s, lee, bay, grant), subAccountId: h.world.subAccount('Cedar').id })),
      each('issuer'),
    );
  });

  it("is refused at another Account's host, both ways", async () => {
    const owner = h.world.user('Owner of Juniper');
    const jGrant = grantFor(h, owner, juniper, h.world.subAccount('Juniper').id);
    expectRefusedEverywhere(
      await onEverySurface(h, async (s) => ({ host: hd.host, token: await tokenFor(h, s, owner, juniper, jGrant), subAccountId: h.world.subAccount('Acme').id })),
    );
    const harborOwner = h.world.user('Owner of Harbor');
    const hGrant = grantFor(h, harborOwner, hd, h.world.subAccount('Acme').id);
    expectRefusedEverywhere(
      await onEverySurface(h, async (s) => ({ host: juniper.host, token: await tokenFor(h, s, harborOwner, hd, hGrant), subAccountId: h.world.subAccount('Juniper').id })),
    );
  });

  it("is refused when another Account's subject is put in a token for this host", async () => {
    const owner = h.world.user('Owner of Juniper');
    const grant = grantFor(h, owner, hd, null);
    expectRefusedEverywhere(
      await onEverySurface(h, async (s) => ({
        host: hd.host,
        token: await tokenFor(h, s, owner, hd, grant),
        subAccountId: h.world.subAccount('Acme').id,
      })),
      each('subject'),
    );
  });

  it('is refused on a host we do not serve, and on a port we do not serve', async () => {
    const grant = leeGrant(hd, 'Cedar');
    for (const host of ['app.unknown.example', `${hd.host}:8443`, `evil.${hd.host}`]) {
      expectRefusedEverywhere(await onEverySurface(h, async (s) => ({ host, token: await tokenFor(h, s, lee, hd, grant) })));
    }
  });
});

describe('a token from another issuer', () => {
  it('signed with a key no instance holds is refused, even with the instance key id', async () => {
    const { privateKey } = attackerKey();
    const { kid } = publishedKey(h, hd.host);
    for (const signer of [{ alg: 'RS256', key: privateKey, kid } as const, { alg: 'RS256', key: privateKey } as const]) {
      const outcomes = await onEverySurface(h, (s) => {
        const claims = staffClaims(lee, hd, s === 'cli' ? 'cli' : 'rest');
        if (s === 'mcp') {
          const grant = leeGrant(hd, 'Cedar');
          Object.assign(claims, { azp: grant.clientId, client_id: grant.clientId, aud: ['shared-dcr-project'] });
        }
        return Promise.resolve({ host: hd.host, token: forge(claims, signer), subAccountId: h.world.subAccount('Cedar').id });
      });
      expectRefusedEverywhere(outcomes, each('signature'));
    }
  });

  it('whose iss names another host is refused even when its signature is good', async () => {
    const grant = leeGrant(hd, 'Cedar');
    expectRefusedEverywhere(
      await onEverySurface(h, async (s) => ({
        host: hd.host,
        token: await tokenFor(h, s, lee, hd, grant, { host: bay.host }),
        subAccountId: h.world.subAccount('Cedar').id,
      })),
      each('issuer'),
    );
  });
});

describe('expiry and clock skew', () => {
  it('a token expired past the 30 second skew is refused; one expired within it is accepted', async () => {
    const grant = leeGrant(hd, 'Cedar');
    const cedar = h.world.subAccount('Cedar').id;
    expectRefusedEverywhere(
      await onEverySurface(h, async (s) => ({ host: hd.host, token: await tokenFor(h, s, lee, hd, grant, { lifetimeSeconds: -45 }), subAccountId: cedar })),
      each('expired'),
    );
    expectAcceptedEverywhere(
      await onEverySurface(h, async (s) => ({ host: hd.host, token: await tokenFor(h, s, lee, hd, grant, { lifetimeSeconds: -10 }), subAccountId: cedar })),
    );
  });
});

describe('the client (azp) and audience checks', () => {
  it("refuses another host's client, signed for this host, as a provider that refreshes across hosts would issue", async () => {
    const cedar = h.world.subAccount('Cedar').id;
    for (const surface of ['rest', 'cli'] as const) {
      const clientId = surface === 'rest' ? bay.clients.web : bay.clients.cli;
      const token = await staffToken(h, lee, hd, surface, { clientId, audience: [clientId, hd.audience] });
      expect(await driverFor(h, surface, { host: hd.host, token, subAccountId: cedar }).call('notes.add', { body: 'x' })).toMatchObject(UNAUTHENTICATED);
    }
  });

  it('refuses a client nobody registered, and an assistant client on the staff surfaces', async () => {
    const cedar = h.world.subAccount('Cedar').id;
    const grant = leeGrant(hd, 'Cedar');
    for (const surface of ['rest', 'cli'] as const) {
      for (const clientId of ['made-up-client', grant.clientId]) {
        const token = await staffToken(h, lee, hd, surface, { clientId, audience: [clientId, hd.audience] });
        expect(await driverFor(h, surface, { host: hd.host, token, subAccountId: cedar }).call('notes.add', { body: 'x' })).toMatchObject(UNAUTHENTICATED);
      }
    }
  });

  it("refuses the app's own web and CLI clients on the MCP address: it takes Grants only", async () => {
    for (const surface of ['rest', 'cli'] as const) {
      const token = await staffToken(h, lee, hd, surface);
      expect(await driverFor(h, 'mcp', { host: hd.host, token }).call('notes.add', { body: 'x' })).toMatchObject(UNAUTHENTICATED);
    }
  });

  it("refuses an audience without this host's project, or with another Brand's or Account's project", async () => {
    const cedar = h.world.subAccount('Cedar').id;
    for (const surface of ['rest', 'cli'] as const) {
      const clientId = surface === 'rest' ? hd.clients.web : hd.clients.cli;
      for (const audience of [[clientId], [clientId, bay.audience], [clientId, juniper.audience], []]) {
        const token = await staffToken(h, lee, hd, surface, { audience });
        expect(
          await driverFor(h, surface, { host: hd.host, token, subAccountId: cedar }).call('notes.add', { body: 'x' }),
          `${surface} ${audience.join(',')}`,
        ).toMatchObject(UNAUTHENTICATED);
      }
    }
  });

  it("refuses an assistant's token whose Grant is on another Brand of the same instance", async () => {
    const birchGrant = leeGrant(bay, 'Birch');
    const token = await tokenFor(h, 'mcp', lee, hd, birchGrant);
    expect(await driverFor(h, 'mcp', { host: hd.host, token }).call('notes.add', { body: 'x' })).toMatchObject(UNAUTHENTICATED);
  });

  it("refuses another User's assistant client: a Grant belongs to its sponsor", async () => {
    const samGrant = grantFor(h, sam, hd, h.world.subAccount('Acme').id);
    const kim = h.world.user('Kim');
    const token = await tokenFor(h, 'mcp', kim, hd, samGrant);
    expect(await driverFor(h, 'mcp', { host: hd.host, token }).call('notes.add', { body: 'x' })).toMatchObject(UNAUTHENTICATED);
  });
});

describe('algorithm confusion', () => {
  it("refuses alg none, and HS256 keyed with the instance's public key, on every surface", async () => {
    const { kid, jwk } = publishedKey(h, hd.host);
    const pem = createPublicKey({ key: jwk, format: 'jwk' }).export({ type: 'spki', format: 'pem' });
    const grant = leeGrant(hd, 'Cedar');
    const signers = [
      { alg: 'none' } as const,
      { alg: 'HS256', secret: pem, kid } as const,
      { alg: 'HS256', secret: JSON.stringify(jwk), kid } as const,
      { alg: 'HS256', secret: String(jwk['n']), kid } as const,
    ];
    for (const signer of signers) {
      const outcomes = await onEverySurface(h, (s) => {
        const claims = staffClaims(lee, hd, s === 'cli' ? 'cli' : 'rest');
        if (s === 'mcp') Object.assign(claims, { azp: grant.clientId, client_id: grant.clientId, aud: ['shared-dcr-project'] });
        return Promise.resolve({ host: hd.host, token: forge(claims, signer), subAccountId: h.world.subAccount('Cedar').id });
      });
      expectRefusedEverywhere(outcomes, each('signature'));
    }
  });
});

describe('opaque tokens', () => {
  it('are refused everywhere, the MCP address included, even with a live Grant for the User', async () => {
    leeGrant(hd, 'Cedar');
    const opaque = h.provider.issueOpaque({ host: hd.host, clientId: hd.clients.web, subject: lee.subject });
    expectRefusedEverywhere(await onEverySurface(h, () => Promise.resolve({ host: hd.host, token: opaque, subAccountId: h.world.subAccount('Cedar').id })), [
      'malformed',
      'malformed',
      'opaque',
    ]);
    const bayOpaque = h.provider.issueOpaque({ host: bay.host, clientId: bay.clients.web, subject: lee.subject });
    expect(await driverFor(h, 'mcp', { host: hd.host, token: bayOpaque }).call('notes.add', { body: 'x' })).toMatchObject(UNAUTHENTICATED);
  });
});

describe('forwarding headers', () => {
  it('are ignored from a peer that is not our proxy, and from a request with no known peer', async () => {
    const owner = h.world.user('Owner of Juniper');
    const token = await staffToken(h, owner, juniper, 'rest');
    for (const peer of [undefined, '203.0.113.9', '::ffff:203.0.113.9']) {
      const headers: Record<string, string> = { 'x-forwarded-host': juniper.host, forwarded: `host=${juniper.host}`, 'x-forwarded-for': PROXY_PEER };
      if (peer !== undefined) headers['x-test-peer'] = peer;
      const result = await rawAdd(hd.host, token, headers, 'Acme');
      expect(result, `peer ${String(peer)}`).toMatchObject({ status: 401, body: { error: { code: 'unauthenticated' } } });
    }
  });

  it("from our proxy, the host it wrote last counts, not one the caller put before it", async () => {
    const owner = h.world.user('Owner of Juniper');
    const juniperToken = await staffToken(h, owner, juniper, 'rest');
    const spoofed = await rawAdd(juniper.host, juniperToken, { 'x-test-peer': PROXY_PEER, 'x-forwarded-host': `${juniper.host}, ${hd.host}` }, 'Juniper');
    expect(spoofed).toMatchObject({ status: 401 });
    const leeToken = await staffToken(h, lee, hd, 'rest');
    const forwarded = await rawAdd('api.internal', leeToken, { 'x-test-peer': PROXY_PEER, 'x-forwarded-host': hd.host });
    expect(forwarded).toMatchObject({ status: 200 });
    const outside = await rawAdd('api.internal', leeToken, { 'x-test-peer': '203.0.113.9', 'x-forwarded-host': hd.host });
    expect(outside).toMatchObject({ status: 401 });
  });

  it('a forged X-Forwarded-For naming our proxy does not make the caller our proxy', async () => {
    const leeToken = await staffToken(h, lee, hd, 'rest');
    const result = await rawAdd('api.internal', leeToken, {
      'x-test-peer': '203.0.113.9',
      'x-forwarded-for': `${PROXY_PEER}, ${PROXY_PEER}`,
      'x-forwarded-host': hd.host,
    });
    expect(result).toMatchObject({ status: 401 });
  });

  it('are believed from every form of our proxy address: IPv6 range and IPv4-mapped IPv6', async () => {
    const token = await staffToken(h, lee, hd, 'rest');
    for (const peer of ['2001:db8::5', `::ffff:${PROXY_PEER}`, PROXY_PEER]) {
      expect(await rawAdd('api.internal', token, { 'x-test-peer': peer, 'x-forwarded-host': hd.host }), peer).toMatchObject({ status: 200 });
    }
    expect(await rawAdd('api.internal', token, { 'x-test-peer': '2001:db9::5', 'x-forwarded-host': hd.host })).toMatchObject({ status: 401 });
  });

  it('from our proxy, a malformed forwarded host is refused rather than guessed, and a missing one leaves the URL host', async () => {
    const token = await staffToken(h, lee, hd, 'rest');
    for (const forwarded of [`${hd.host}/x`, 'a b', `${hd.host}@evil.example`, `user:pw@${hd.host}`]) {
      expect(await rawAdd('api.internal', token, { 'x-test-peer': PROXY_PEER, 'x-forwarded-host': forwarded }), forwarded).toMatchObject({ status: 401 });
    }
    expect(await rawAdd(hd.host, token, { 'x-test-peer': PROXY_PEER })).toMatchObject({ status: 200 });
  });

  it('a host in another case or with a trailing dot is the same host, never another Brand', async () => {
    const token = await staffToken(h, lee, hd, 'rest');
    expect(await rawAdd(hd.host.toUpperCase(), token, {})).toMatchObject({ status: 200 });
    const bayToken = await staffToken(h, lee, bay, 'rest');
    expect(await rawAdd(`${hd.host.toUpperCase()}.`, bayToken, {})).toMatchObject({ status: 401 });
  });
});

describe('refresh tokens across hosts', () => {
  it("a token refreshed on another Brand's host is refused there, even when the provider redeems it", async () => {
    const cedar = h.world.subAccount('Cedar').id;
    const birch = h.world.subAccount('Birch').id;
    const strict = await h.provider.issue({ host: hd.host, clientId: hd.clients.web, subject: lee.subject, audience: [hd.clients.web, hd.audience] });
    expect(await h.provider.refresh({ host: bay.host, clientId: hd.clients.web, refreshToken: strict.refreshToken })).toBeNull();
    h.provider.setRefreshOnAnyHost(true);
    try {
      for (const surface of ['rest', 'cli'] as const) {
        const clientId = surface === 'rest' ? hd.clients.web : hd.clients.cli;
        const first = await h.provider.issue({ host: hd.host, clientId, subject: lee.subject, audience: [clientId, hd.audience] });
        const moved = await h.provider.refresh({ host: bay.host, clientId, refreshToken: first.refreshToken });
        expect(moved, 'the provider redeemed it on Bay').not.toBeNull();
        const outcome = await driverFor(h, surface, { host: bay.host, token: moved?.accessToken ?? null, subAccountId: birch }).call('notes.add', { body: 'x' });
        expect(outcome, surface).toMatchObject(UNAUTHENTICATED);
        const back = await driverFor(h, surface, { host: hd.host, token: moved?.accessToken ?? null, subAccountId: cedar }).call('notes.add', { body: 'x' });
        expect(back, surface).toMatchObject(UNAUTHENTICATED);
      }
      const grant = leeGrant(hd, 'Cedar');
      const first = await h.provider.issue({ host: hd.host, clientId: grant.clientId, subject: lee.subject, audience: ['shared-dcr-project'] });
      const moved = await h.provider.refresh({ host: bay.host, clientId: grant.clientId, refreshToken: first.refreshToken });
      expect(await driverFor(h, 'mcp', { host: bay.host, token: moved?.accessToken ?? null }).call('notes.add', { body: 'x' })).toMatchObject(UNAUTHENTICATED);
    } finally {
      h.provider.setRefreshOnAnyHost(false);
    }
  });
});

describe('a removed host', () => {
  it('refuses its tokens at once on every surface, issued before or after, and leaves the other Brand working', async () => {
    const birchGrant = leeGrant(bay, 'Birch');
    const cedarGrant = leeGrant(hd, 'Cedar');
    const birch = h.world.subAccount('Birch').id;
    const issued = Object.fromEntries(await Promise.all(SURFACES.map(async (s) => [s, await tokenFor(h, s, lee, bay, birchGrant)] as const)));
    await setHostRemoved(h, bay.host, true);
    try {
      expectRefusedEverywhere(await onEverySurface(h, (s) => Promise.resolve({ host: bay.host, token: issued[s] ?? null, subAccountId: birch })), each('host'));
      expectRefusedEverywhere(await onEverySurface(h, async (s) => ({ host: bay.host, token: await tokenFor(h, s, lee, bay, birchGrant), subAccountId: birch })));
      expectAcceptedEverywhere(
        await onEverySurface(h, async (s) => ({ host: hd.host, token: await tokenFor(h, s, lee, hd, cedarGrant), subAccountId: h.world.subAccount('Cedar').id })),
      );
    } finally {
      await setHostRemoved(h, bay.host, false);
    }
  });
});

describe('a Client portal host', () => {
  it('refuses every staff token until Members exist', async () => {
    const grant = leeGrant(bay, 'Birch');
    await h.pools.migrator.query("UPDATE identity.hosts SET kind = 'portal' WHERE host = $1", [bay.host]);
    try {
      expectRefusedEverywhere(
        await onEverySurface(h, async (s) => ({ host: bay.host, token: await tokenFor(h, s, lee, bay, grant), subAccountId: h.world.subAccount('Birch').id })),
        each('host'),
      );
    } finally {
      await h.pools.migrator.query("UPDATE identity.hosts SET kind = 'app' WHERE host = $1", [bay.host]);
    }
  });
});

describe('tokens that name no one or are not tokens', () => {
  it('refuses a subject that is no User, and garbled tokens, on every surface', async () => {
    const grant = leeGrant(hd, 'Cedar');
    expectRefusedEverywhere(
      await onEverySurface(h, async (s) => ({ host: hd.host, token: await tokenFor(h, s, lee, hd, grant, { subject: '3999999999999999' }) })),
      each('subject'),
    );
    for (const garbled of ['garbage', 'a.b.c', 'x.y', `${(await staffToken(h, lee, hd, 'rest')).slice(0, -4)}AAAA`]) {
      expectRefusedEverywhere(await onEverySurface(h, () => Promise.resolve({ host: hd.host, token: garbled, subAccountId: h.world.subAccount('Cedar').id })));
    }
  });
});

describe('a deactivated User', () => {
  it('is refused on every surface with tokens issued before, and their assistant stops too', async () => {
    const kim = h.world.user('Kim');
    const acme = h.world.subAccount('Acme').id;
    const grant = grantFor(h, kim, hd, acme);
    const issued = Object.fromEntries(await Promise.all(SURFACES.map(async (s) => [s, await tokenFor(h, s, kim, hd, grant)] as const)));
    expectAcceptedEverywhere(await onEverySurface(h, (s) => Promise.resolve({ host: hd.host, token: issued[s] ?? null, subAccountId: acme })));
    await setDeactivated(h, kim, true);
    try {
      expectRefusedEverywhere(await onEverySurface(h, (s) => Promise.resolve({ host: hd.host, token: issued[s] ?? null, subAccountId: acme })), each('user'));
    } finally {
      await setDeactivated(h, kim, false);
    }
  });
});

describe('the Brand check', () => {
  it("refuses a User on a Brand none of whose Sub-accounts they reach, even with that Brand's real token", async () => {
    const samGrant = grantFor(h, sam, bay, null);
    expectRefusedEverywhere(await onEverySurface(h, async (s) => ({ host: bay.host, token: await tokenFor(h, s, sam, bay, samGrant) })), each('brand'));
    const birchAdmin = h.world.user('Birch Admin');
    const baGrant = grantFor(h, birchAdmin, hd, null);
    expectRefusedEverywhere(await onEverySurface(h, async (s) => ({ host: hd.host, token: await tokenFor(h, s, birchAdmin, hd, baGrant) })), each('brand'));
  });

  it('lets a User in on every Brand they reach a Sub-account of', async () => {
    const birchAdmin = h.world.user('Birch Admin');
    const grant = grantFor(h, birchAdmin, bay, h.world.subAccount('Birch').id);
    expectAcceptedEverywhere(
      await onEverySurface(h, async (s) => ({ host: bay.host, token: await tokenFor(h, s, birchAdmin, bay, grant), subAccountId: h.world.subAccount('Birch').id })),
    );
  });
});

describe('the Sub-account a request names', () => {
  it("outside the User's reach, or in another Account, looks exactly like a missing id on REST and the CLI", async () => {
    for (const sub of ['Birch', 'Cedar', 'Juniper']) {
      for (const surface of ['rest', 'cli'] as const) {
        const token = await staffToken(h, sam, hd, surface);
        const outcome = await driverFor(h, surface, { host: hd.host, token, subAccountId: h.world.subAccount(sub).id }).call('notes.add', { body: 'x' });
        expect(outcome, `${surface} ${sub}`).toEqual(NOT_FOUND);
      }
    }
    const token = await staffToken(h, sam, hd, 'rest');
    const missing = await driverFor(h, 'rest', { host: hd.host, token, subAccountId: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b' }).call('notes.add', { body: 'x' });
    expect(missing).toEqual(NOT_FOUND);
  });

  it('that is not an id is refused like a bad token', async () => {
    const token = await staffToken(h, sam, hd, 'rest');
    expect(await rawAdd(hd.host, token, { 'sub-account-id': "Acme' OR 1=1" })).toMatchObject({ status: 401 });
  });

  it("on the MCP address is the Grant's, whatever the header says", async () => {
    const acme = h.world.subAccount('Acme').id;
    const grant = grantFor(h, sam, hd, acme);
    const token = await tokenFor(h, 'mcp', sam, hd, grant);
    const response = await h.api.fetch(
      new Request(`https://${hd.host}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${token}`, 'sub-account-id': h.world.subAccount('Birch').id },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'notes_add', arguments: { body: 'where am I', operation_id: 'mcp-sub-0001' } } }),
      }),
    );
    const body = (await response.json()) as { result?: { structuredContent?: { id?: string } } };
    const id = body.result?.structuredContent?.id ?? '';
    expect(await h.as('Sam', { subAccount: 'Acme' }).driver('rest').call('notes.get', { id })).toMatchObject({ ok: true, data: { body: 'where am I' } });
    const lees = await h.as('Lee', { subAccount: 'Birch' }).driver('rest').call('notes.get', { id });
    expect(lees).toEqual(NOT_FOUND);
  });
});

describe('the MCP address takes Grants only, however its path is spelled', () => {
  async function mcpAt(path: string, token: string): Promise<{ status: number; body: string }> {
    const response = await h.api.fetch(
      new Request(`https://${hd.host}${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          authorization: `Bearer ${token}`,
          'sub-account-id': h.world.subAccount('Acme').id,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'notes_add', arguments: { body: 'via MCP', operation_id: `path-${randomUUID()}` } } }),
      }),
    );
    return { status: response.status, body: await response.text() };
  }

  it('refuses a staff web token at /mcp and at its dot-segment spellings', async () => {
    const token = await staffToken(h, sam, hd, 'rest');
    for (const path of ['/mcp', '/./mcp', '/notes/../mcp']) expect(await mcpAt(path, token), path).toMatchObject({ status: 401 });
  });

  it('regression: a percent-encoded MCP path (/%6Dcp) reaches the MCP address, but the seam treats it as REST and accepts a staff web token without a Grant', async () => {
    const token = await staffToken(h, sam, hd, 'rest');
    for (const path of ['/%6Dcp', '/mc%70']) expect(await mcpAt(path, token), path).toMatchObject({ status: 401 });
  });
});

describe('a Grant during a session', () => {
  it('revoked or expired between two calls stops the next call, on the same token', async () => {
    const acme = h.world.subAccount('Acme').id;
    for (const patch of [{ revoked: true }, { expiresAt: new Date(Date.now() - 1000) }]) {
      const grant = grantFor(h, sam, hd, acme);
      const token = await tokenFor(h, 'mcp', sam, hd, grant);
      const mcp = driverFor(h, 'mcp', { host: hd.host, token });
      const id = noteId(await mcp.call('notes.add', { body: 'before' }));
      h.grants.update(grant.id, patch);
      expect(await mcp.call('notes.get', { id }), JSON.stringify(patch)).toMatchObject({ ok: false, status: 403, error: { code: 'forbidden' } });
      expect(await mcp.call('notes.add', { body: 'after' })).toMatchObject({ ok: false, status: 403 });
    }
  });
});
