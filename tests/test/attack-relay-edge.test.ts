// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Harness, type Outcome } from '../src/index.ts';
import { fresh } from './attack-conversations.ts';
import { OWNER, ok, rest } from './attack-records.ts';

const ADMIN = 'Acme Admin';
const MINUTE = 60_000;
const TARGET = 'edge.relay.test';

let h: Harness;
let installId = '';
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), relay: { edge: true, settings: true } });
  installId = ok<{ installId: string }>(await rest(h, OWNER, null).call('relay-connection.get', {}), "reading the install's relay connection").installId;
}, 10 * MINUTE);
afterAll(async () => {
  await h?.close();
});

interface DnsRecord {
  type: string;
  host: string;
  value: string;
}
const said = (o: Outcome): string => (o.ok ? 'ok' : `${o.error.code}: ${o.error.message} ${JSON.stringify(o.error.fields ?? [])}`);
const edgeCalls = (at: number) => h.fakes.relay.calls.slice(at).filter((c) => c.seam === 'edge.hostnames').map((c) => `${c.method ?? '?'}:${c.status ?? 'none'}`);
const host = () => `${fresh('relay').replace(/\s+/g, '-').toLowerCase()}.acmehome.example`;
const proofOf = (records: readonly DnsRecord[]) => records.find((r) => r.host.startsWith('_mados-relay.'));
const reread = async () => ok(await rest(h, OWNER, null).call('relay-connection.get', {}), 'reading the standing again');

async function added(name: string): Promise<{ id: string; records: DnsRecord[] }> {
  const project = ok<{ id: string }>(await rest(h, ADMIN).call('sites.projects.create', { type: 'website', name: fresh('Relay site') }), 'creating a project');
  return ok<{ id: string; records: DnsRecord[] }>(await rest(h, ADMIN).call('sites.domains.add', { projectId: project.id, host: name }), `adding ${name}`);
}
const verify = (id: string) => rest(h, ADMIN).call('sites.domains.verify', { id });

describe('custom domains through the relay', () => {
  it("adding a domain shows its CNAME at the relay's edge and the relay's TXT proof naming this install", async () => {
    const name = host();
    const { records } = await added(name);
    expect({ cname: records.find((r) => r.type === 'CNAME' && r.host === name)?.value, proof: proofOf(records) }).toEqual({
      cname: TARGET,
      proof: { type: 'TXT', host: `_mados-relay.${name}`, value: `install=${installId}` },
    });
  }, 5 * MINUTE);

  it("with the proof missing, or naming another install, verify is refused naming the record and the relay is not asked", async () => {
    const name = host();
    const { id, records } = await added(name);
    const proof = proofOf(records);
    h.fakes.dns.publish(records.filter((r) => r !== proof));
    const at = h.fakes.relay.calls.length;
    const missing = await verify(id);
    h.fakes.dns.publish([{ type: 'TXT', host: `_mados-relay.${name}`, value: 'install=another-install' }]);
    const another = await verify(id);
    expect({ missing: said(missing).startsWith('invalid_input') && said(missing).includes('_mados-relay.'), another: said(another).startsWith('invalid_input'), asked: edgeCalls(at), routed: h.fakes.edge.routes(name) }).toEqual({
      missing: true,
      another: true,
      asked: [],
      routed: false,
    });
  }, 5 * MINUTE);

  it('with every record there, verify asks the relay to bind the host once, and it routes here', async () => {
    const name = host();
    const { id, records } = await added(name);
    h.fakes.dns.publish(records);
    const at = h.fakes.relay.calls.length;
    const out = await verify(id);
    expect({ out: said(out).slice(0, 2), asked: edgeCalls(at), routed: h.fakes.edge.routes(name) }).toEqual({ out: 'ok', asked: ['bind:200'], routed: true });
  }, 5 * MINUTE);

  it("a refusing relay is named with its reason and a silent one asks to verify again; neither binds, and the next verify does", async () => {
    const name = host();
    const { id, records } = await added(name);
    h.fakes.dns.publish(records);
    h.fakes.relay.refuseNext(403, 'This hostname is held by another install.', 1);
    const refused = said(await verify(id));
    const afterRefusal = h.fakes.edge.routes(name);
    h.fakes.relay.down();
    const silent = said(await verify(id));
    const afterSilence = h.fakes.edge.routes(name);
    h.fakes.relay.down(false);
    const then = said(await verify(id)).slice(0, 2);
    expect({
      refused: refused.includes('The relay did not bind it: This hostname is held by another install.'),
      afterRefusal,
      silent: silent.includes('verify again'),
      afterSilence,
      then,
      routed: h.fakes.edge.routes(name),
    }).toEqual({ refused: true, afterRefusal: false, silent: true, afterSilence: false, then: 'ok', routed: true });
  }, 5 * MINUTE);

  it("a domain added while the relay names no edge is shown no proof; once the relay serves one it is shown the relay's records, refused on the earlier ones, and bound there once they are published", async () => {
    h.fakes.relay.standing({ edge: null });
    await reread();
    const name = host();
    let first: { id: string; records: DnsRecord[] };
    try {
      first = await added(name);
    } finally {
      h.fakes.relay.standing({ edge: { target: TARGET } });
      await reread();
    }
    h.fakes.dns.publish(first.records);
    const at = h.fakes.relay.calls.length;
    const withoutProof = await verify(first.id);
    const shown = proofOf(ok<{ records: DnsRecord[] }>(await rest(h, ADMIN).call('sites.domains.get', { id: first.id }), 'reading the domain again').records);
    if (shown) h.fakes.dns.publish([shown, { type: 'CNAME', host: name, value: TARGET }]);
    const withProof = await verify(first.id);
    expect({ shownAtFirst: proofOf(first.records) ?? null, withoutProof: said(withoutProof).startsWith('invalid_input'), shownNow: shown?.value, withProof: said(withProof).slice(0, 2), asked: edgeCalls(at) }).toEqual({
      shownAtFirst: null,
      withoutProof: true,
      shownNow: `install=${installId}`,
      withProof: 'ok',
      asked: ['bind:200'],
    });
  }, 5 * MINUTE);

  it('removing a bound domain unbinds it at the relay and it stops routing here', async () => {
    const name = host();
    const { id, records } = await added(name);
    h.fakes.dns.publish(records);
    ok(await verify(id), 'verifying');
    const at = h.fakes.relay.calls.length;
    ok(await rest(h, ADMIN).call('sites.domains.remove', { id }), 'removing');
    expect({ asked: edgeCalls(at), routed: h.fakes.edge.routes(name) }).toEqual({ asked: ['unbind:200'], routed: false });
  }, 5 * MINUTE);
});

