// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { isDeepStrictEqual } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AccessHarness } from './access/support.ts';
import { STAFF_ACTIONS, asRole } from './attack-records.ts';
import { OWNER, bootConsent, check, email, ok, person, rest, setUp, tuesday, us, withdraw, written, type Decision } from './attack-consent.ts';

let h: AccessHarness;
beforeAll(async () => {
  h = await bootConsent();
  await setUp(h, 'Acme');
});
afterAll(async () => {
  await h.drop();
});

const NY = 'America/New_York';
const CHANNELS = ['sms', 'email', 'call'] as const;
const PURPOSES = ['marketing', 'informational:appointments'] as const;

type Many = { decisions: (Decision & { contactId: string })[] };

async function many(who: string, contactIds: string[], channel: string, purpose: string): Promise<Map<string, Record<string, unknown>>> {
  const out = ok<Many>(await rest(h, who).call('consent.check.many', { contactIds, channel, purpose, at: tuesday(NY) }), `consent.check.many as ${who} on ${channel}/${purpose}`);
  return new Map(out.decisions.map(({ contactId, ...decision }) => [contactId, decision]));
}

describe('consent.check.many answers as consent.check does, Contact by Contact', () => {
  const cases: Record<string, string> = {};
  let trashed = '';
  beforeAll(async () => {
    const plain = await person(h, { phone: us('202'), email: email('plain') });
    cases['plain'] = plain.id;
    const opted = await person(h, { phone: us('202'), email: email('opted') });
    await written(h, opted.id, 'sms');
    await written(h, opted.id, 'email');
    cases['written consent'] = opted.id;
    const dnd = await person(h, { phone: us('202'), email: email('dnd') });
    ok(await rest(h, OWNER).call('contacts.dnd.set', { id: dnd.id, channels: 'all', on: true }), 'Do Not Disturb on');
    cases['Do Not Disturb'] = dnd.id;
    const stop = await person(h, { phone: us('202'), email: email('stop') });
    await written(h, stop.id, 'sms');
    await withdraw(h, { contactId: stop.id, channel: 'sms', method: 'keyword', words: 'STOP' });
    cases['STOP'] = stop.id;
    const unsub = await person(h, { phone: us('202'), email: email('unsub') });
    await withdraw(h, { contactId: unsub.id, channel: 'email', method: 'email-reply', words: 'take me off your list' });
    cases['unsubscribed'] = unsub.id;
    const staff = await person(h, { phone: us('202'), email: email('staff') });
    await withdraw(h, { contactId: staff.id, method: 'staff-request', words: 'no more marketing of any kind' });
    cases['staff-recorded withdrawal'] = staff.id;
    const blocked = await person(h, { phone: us('202'), email: email('carrier') });
    await withdraw(h, { contactId: blocked.id, kind: 'carrier-block', channel: 'sms', method: 'carrier' });
    cases["carrier's block"] = blocked.id;
    cases['no phone'] = (await person(h, { email: email('nophone') })).id;
    cases['no email'] = (await person(h, { phone: us('202') })).id;
    const kims = await person(h, { phone: us('202'), email: email('kims'), ownerId: h.world.user('Kim').id });
    cases["Kim's own"] = kims.id;
    trashed = (await person(h, { phone: us('202'), email: email('trashed') })).id;
    ok(await rest(h, OWNER).call('contacts.delete', { id: trashed }), 'deleting a Contact');
  }, 5 * 60_000);

  it('for Sam, every Contact he sees gets the same decision as its own consent.check, on every Channel and Purpose, and the trashed one is left out', async () => {
    const ids = [...Object.values(cases), trashed];
    const differ: string[] = [];
    for (const channel of CHANNELS) {
      for (const purpose of PURPOSES) {
        const bulk = await many('Sam', ids, channel, purpose);
        if (bulk.has(trashed)) differ.push(`the trashed Contact on ${channel}/${purpose}: answered, not left out`);
        for (const [what, id] of Object.entries(cases)) {
          const alone = { ...(await check(h, { contactId: id, channel, purpose, at: tuesday(NY) })) } as Record<string, unknown>;
          const got = bulk.get(id);
          if (!isDeepStrictEqual(got, alone)) differ.push(`${what} on ${channel}/${purpose}: many ${JSON.stringify(got ?? 'left out')} vs check ${JSON.stringify(alone)}`);
        }
      }
    }
    expect(differ, differ.join('\n')).toEqual([]);
  }, 10 * 60_000);

  it('for Kim, on "assigned to me only", only her own Contact is answered, as her own consent.check answers it', async () => {
    const ids = [...Object.values(cases), trashed];
    const kims = cases["Kim's own"] ?? '';
    await asRole(h, 'Kim', { rights: { contacts: STAFF_ACTIONS }, onlyAssigned: true }, async () => {
      for (const channel of CHANNELS) {
        const bulk = await many('Kim', ids, channel, 'marketing');
        expect([...bulk.keys()], `${channel}: Kim is answered about her own Contact alone`).toEqual([kims]);
        const alone = await check(h, { contactId: kims, channel, purpose: 'marketing', at: tuesday(NY) }, 'Kim');
        expect(bulk.get(kims), `${channel}: the same decision as her consent.check`).toEqual({ ...alone });
      }
    });
  }, 10 * 60_000);
});
