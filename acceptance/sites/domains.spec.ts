// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { restDriver } from '../../tests/src/drivers.ts';
import { signIn } from '../../tests/src/sign-in.ts';
import * as M from '../contracts/memberships.ts';
import { member, portalOf } from '../_support/memberships.ts';
import {
  ADMIN, BIRCH_ADMIN, S, acmeHome, call, connectDomain, done, forbiddenEach, loggedBy, mentions, needsAttention, open, ownHost, publish, refused, rest, siteFake,
  springSale, withRole, without, lastEntry,
} from './helpers.ts';

const BASE = ['sites.projects.create', 'sites.projects.get', 'sites.projects.publish'];

export const uses: BindingFile['uses'] = {
  'sites.domain.connect.ac1': BASE,
  'sites.domain.connect.ac2': BASE,
  'sites.domain.connect.ac3': BASE,
  'sites.domain.connect.ac4': BASE,
  'sites.domain.connect.ac5': BASE,
  'sites.domain.connect.ac6': [
    ...BASE, 'memberships.portal.update', 'memberships.portal.publish', 'memberships.portal.get', 'memberships.portal.home', 'memberships.members.invite', 'memberships.auth.sign-in', 'auth.sign-in.get',
  ],
  'sites.domain.connect.ac7': [...BASE, 'sites.domains.suspend', 'needs-attention.list'],
};

const bound = (h: Parameters<typeof rest>[0], host: string) => siteFake(h, 'edge').hostnames().find((x) => x.host === host);

export default {
  'sites.domain.connect.ac6': async ({ h, expect }) => {
    const site = await publish(h, expect, await acmeHome(h, expect, { who: ADMIN }), ADMIN);
    const www = ownHost(h, 'www.acmehome.example');
    await connectDomain(h, expect, site, www);
    const ada = await member(h, expect, 'Ada Lovelace');
    const zygmunt = await member(h, expect, 'Zygmunt');
    const members = ownHost(h, 'members.acmehome.example');
    const added = await done(expect, rest(h, ADMIN), S.DomainAdd, { purpose: 'portal', host: members }, `connecting ${members} as the Client portal's domain`);
    expect.equal([added.purpose, added.projectId], ['portal', null], "the portal's own domain serves no project");
    h.fakes.dns.publish(added.records);
    expect.equal((await done(expect, rest(h, ADMIN), S.DomainVerify, { id: added.id }, `verifying ${members}`)).status, 'verified', `${members} is verified`);
    await h.engine?.settle();
    const moved = await done(expect, rest(h, ADMIN), M.PortalUpdate, { domain: members }, `moving Acme's portal to ${members}`);
    expect.equal(moved.url === null ? null : new URL(moved.url).host, members, `the portal's address is on ${members} (${moved.url})`);

    const signInOn = signIn(h).page(members);
    const info = expect.done<{ clients: { web: string | null; cli: string | null; portal: string | null } }>(await signInOn.call('auth.sign-in.get', {}), `reading the sign-in on ${members}`);
    const clientId = info.clients.portal ?? '';
    expect.ok(clientId !== '' && info.clients.web === null && info.clients.cli === null, `${members} answers the portal's sign-in alone (${JSON.stringify(info.clients)})`);
    const audience = (await h.pools.migrator.query<{ audience: string }>('SELECT audience FROM identity.host_client($1, $2)', [members, clientId])).rows[0]?.audience ?? '';
    const tokenFor = async (subject: string) => (await h.provider.issue({ host: members, clientId, subject, audience: [clientId, audience] })).accessToken;
    const on = (token: string) => restDriver({ registry: h.registry, client: h.client, fetch: h.fetch, host: members, subAccountId: null, token: () => Promise.resolve(token) });
    const adaThere = on(await tokenFor(ada.subject));
    await done(expect, adaThere, M.PortalHome, {}, `Ada opening her portal home on ${members}`);
    expect.ok(!(await call(on(await tokenFor(zygmunt.subject)), M.PortalHome, {})).ok, `a Member of Birch's portal opens nothing on ${members}: it is Acme's`);

    await done(expect, rest(h, ADMIN), S.DomainRemove, { id: added.id }, `removing ${members}`);
    const after = await call(adaThere, M.PortalHome, {});
    expect.ok(!after.ok, `Ada's sign-in there stops at once (${JSON.stringify(after.ok ? after.data : after.error).slice(0, 200)})`);
    expect.ok(!(await call(on(await tokenFor(ada.subject)), M.PortalHome, {})).ok, `a new token on ${members} opens nothing either`);
    const asked = await signInOn.call('auth.sign-in.get', {});
    expect.ok(!asked.ok || (asked.data as { clients?: { portal?: string | null } }).clients?.portal == null, `${members} no longer names the portal's sign-in`);
    const shown = await open(h, `https://${www}/`);
    expect.ok(shown.status === 200 && shown.body.includes('Acme home'), `${www} keeps serving 'Acme home' (${shown.status})`);
    const back = (await portalOf(h, expect)).url;
    expect.ok(back !== null && new URL(back).host !== members, `the portal's links go back to the Brand's host (${back})`);

    const again = await done(expect, rest(h, BIRCH_ADMIN, 'Birch'), S.DomainAdd, { purpose: 'portal', host: members }, `Birch's Admin connecting ${members}`);
    h.fakes.dns.publish(again.records);
    expect.equal((await done(expect, rest(h, BIRCH_ADMIN, 'Birch'), S.DomainVerify, { id: again.id }, `Birch verifying ${members}`)).status, 'verified', 'the domain can be connected again elsewhere');
  },
  'sites.domain.connect.ac7': async ({ h, expect }) => {
    const site = await publish(h, expect, await acmeHome(h, expect, { who: ADMIN }), ADMIN);
    const shop = await publish(h, expect, await springSale(h, expect, { who: ADMIN }), ADMIN);
    const www = ownHost(h, 'www.acmehome.example');
    const other = ownHost(h, 'shop.acmehome.example');
    await connectDomain(h, expect, site, www);
    await connectDomain(h, expect, shop, other);
    const operator = h.operator('Harbor', { subAccount: 'Acme', mode: 'change' });
    const suspended = await done(expect, operator.driver('internal'), S.DomainSuspend, { host: www, reason: 'Phishing report: a fake bank sign-in page' }, 'the Operator suspending the hostname');
    expect.equal(suspended.status, 'suspended', 'the hostname is suspended');
    expect.ok((await open(h, `https://${www}/`)).status >= 400, 'it stops serving');
    expect.equal((await open(h, `https://${other}/`)).status, 200, 'the other keeps working');
    const last = await lastEntry(h, suspended.id);
    expect.equal(last.principalKind, 'operator', 'the Activity log names the Operator');
    mentions(expect, await needsAttention(h), [www, 'phishing'], 'Needs attention tells Acme why');
  },
  'sites.domain.connect.ac1': async ({ h, expect }) => {
    const site = await publish(h, expect, await acmeHome(h, expect, { who: ADMIN }), ADMIN);
    const host = ownHost(h, 'www.acmehome.example');
    const added = await done(expect, rest(h, ADMIN), S.DomainAdd, { projectId: site.id, host }, `connecting ${host}`);
    expect.ok(added.records.some((r) => r.type === 'TXT') && added.records.some((r) => r.type === 'CNAME' && r.host === host), 'the TXT and CNAME records are shown');
    h.fakes.dns.publish(added.records);
    const verified = await done(expect, rest(h, ADMIN), S.DomainVerify, { id: added.id }, 'verifying');
    expect.equal([verified.status, verified.certificate], ['verified', 'issued'], 'verified with a certificate');
    expect.equal(bound(h, host)?.certificate, 'issued', 'the edge serves it with a valid certificate');
    const shown = await open(h, `https://${host}/`);
    expect.ok(shown.status === 200 && shown.body.includes('Acme home'), `the site serves on https://${host}`);
    await loggedBy(h, expect, verified.id, ADMIN, 'the connection');
  },
  'sites.domain.connect.ac2': async ({ h, expect }) => {
    const site = await publish(h, expect, await acmeHome(h, expect));
    const host = ownHost(h, 'www.acmehome.example');
    await withRole(h, 'Kim', without('manage-settings'), async () => {
      for (const d of h.as('Kim', { subAccount: 'Acme' }).drivers) forbiddenEach(expect, await call(d, S.DomainAdd, { projectId: site.id, host }), `connecting over ${d.surface}`);
    });
    expect.equal(bound(h, host), undefined, 'nothing is bound');
  },
  'sites.domain.connect.ac3': async ({ h, expect }) => {
    const site = await publish(h, expect, await acmeHome(h, expect, { who: ADMIN }), ADMIN);
    const host = ownHost(h, 'www.acmehome.example');
    const added = await done(expect, rest(h, ADMIN), S.DomainAdd, { projectId: site.id, host }, `adding ${host}`);
    h.fakes.dns.publish(added.records.filter((r) => r.type !== 'TXT'));
    const message = refused(expect, await call(rest(h, ADMIN), S.DomainVerify, { id: added.id }), 'invalid_input', 'verifying without the TXT record', 'id');
    mentions(expect, message, ['TXT'], 'verification names the missing record');
    expect.equal(bound(h, host), undefined, 'nothing is bound');
    expect.ok((await open(h, `https://${host}/`)).status >= 400, 'the host serves nothing');
  },
  'sites.domain.connect.ac4': async ({ h, expect }) => {
    const site = await publish(h, expect, await acmeHome(h, expect, { who: ADMIN }), ADMIN);
    const host = ownHost(h, 'www.acmehome.example');
    await connectDomain(h, expect, site, host);
    const birchSite = await acmeHome(h, expect, { who: BIRCH_ADMIN, subAccount: 'Birch' });
    const message = refused(expect, await call(rest(h, BIRCH_ADMIN, 'Birch'), S.DomainAdd, { projectId: birchSite.id, host }), 'invalid_input', `the Admin of Birch adding ${host}`, 'host');
    mentions(expect, message, ['in use'], 'the domain is in use elsewhere');
    expect.ok(!/acme/i.test(message.replace(host, '')) && !message.includes(site.id) && !message.includes(site.name), `the refusal names nowhere: ${message}`);
  },
  'sites.domain.connect.ac5': async ({ h, expect }) => {
    const site = await publish(h, expect, await acmeHome(h, expect, { who: ADMIN }), ADMIN);
    const root = ownHost(h, 'acmehome.example');
    const added = await done(expect, rest(h, ADMIN), S.DomainAdd, { projectId: site.id, host: root, flatten: false }, `connecting the root ${root}`);
    expect.equal(added.rootMode, 'redirect-to-www', 'the root redirects to www');
    mentions(expect, added.notice ?? '', ['www', 'redirect'], 'the screen says visitors will be redirected to www');
    expect.ok(added.records.some((r) => r.type === 'A' && r.host === root && r.value === S.REDIRECT_SERVICE_ADDRESS), "the root's address record points at the redirect service");
    h.fakes.dns.publish(added.records);
    await done(expect, rest(h, ADMIN), S.DomainVerify, { id: added.id }, 'verifying the root');
    const shown = await open(h, `https://${root}/`);
    expect.ok(shown.status === 301 || shown.status === 308, `the root answers with a permanent redirect (${shown.status})`);
    expect.equal(shown.response.headers.get('location'), `https://www.${root}/`, `visitors reach https://www.${root}`);
    expect.ok((await open(h, `https://www.${root}/`)).body.includes('Acme home'), 'which serves the site');
  },
} satisfies Bindings;

