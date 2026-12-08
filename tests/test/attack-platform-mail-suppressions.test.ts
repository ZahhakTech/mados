// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { platformMailSuppressed } from '@mados/email';
import type { TenantContext } from '@mados/shared';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness, Outcome } from '../src/index.ts';
import { sesEvent, type SnsMessage } from '../src/fakes-aws.ts';
import { address, fund, must, ok, rest, sent, suppressionsOf } from './attack-email.ts';
import { bootRecords } from './attack-records.ts';

let h: Harness;

beforeAll(async () => {
  h = await bootRecords({ ses: true, relay: {} });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

interface Row {
  address: string;
  reason: string;
  bounce_kind: string | null;
  at: Date;
  event_id: string | null;
}

interface Mine {
  address: string | null;
  stopped: boolean;
  reason: 'bounce' | 'complaint' | null;
  since: string | null;
}

interface Item {
  id: string;
  kind: string;
  title: string;
  detail: string;
  subAccountId: string | null;
  createdAt: string;
}

const emailOf = (user: string): string => h.world.user(user).email;

const placeOf = (user: string): string | null => {
  const found = h.world.user(user);
  return found.reach === 'all' ? null : (found.reaches[0] ?? null);
};

async function rowsOf(addresses: readonly string[]): Promise<Row[]> {
  const { rows } = await h.pools.admin.query<Row>(
    'SELECT address, reason, bounce_kind, at, event_id FROM public.email_platform_mail_suppressions WHERE address = ANY ($1::text[]) ORDER BY address',
    [addresses.map((a) => a.toLowerCase())],
  );
  return rows;
}

async function allRows(): Promise<Row[]> {
  const { rows } = await h.pools.admin.query<Row>('SELECT address, reason, bounce_kind, at, event_id FROM public.email_platform_mail_suppressions ORDER BY address');
  return rows;
}

async function mine(user: string, subAccount: string | null = placeOf(user)): Promise<Mine> {
  return ok<Mine>(await rest(h, user, subAccount).call('email.platform-mail.mine', {}), `${user} asks whether our mail reaches them`);
}

async function bouncedItems(user: string, subAccount: string | null = placeOf(user)): Promise<Item[]> {
  const out = ok<{ items: Item[] }>(await rest(h, user, subAccount).call('needs-attention.list', {}), `${user} lists what needs attention`);
  return out.items.filter((i) => i.kind === 'own-email-bounced');
}

const platformRef = () => `platform-${randomUUID()}`;

function bounceOf(recipients: readonly string[], options: { bounceType?: string; bounceSubType?: string; ref?: string; subAccountId?: string } = {}): string {
  return sesEvent(
    'Bounce',
    { messageId: `ses-${randomUUID()}`, ref: options.ref ?? platformRef(), to: recipients, ...(options.subAccountId === undefined ? {} : { subAccountId: options.subAccountId }) },
    {
      bounceType: options.bounceType ?? 'Permanent',
      bounceSubType: options.bounceSubType ?? 'General',
      bouncedRecipients: recipients.map((emailAddress) => ({ emailAddress, action: 'failed', status: '5.1.1' })),
      feedbackId: `fb-${randomUUID()}`,
    },
  );
}

function complaintOf(recipients: readonly string[], ref = platformRef()): string {
  return sesEvent('Complaint', { messageId: `ses-${randomUUID()}`, ref, to: recipients }, { complainedRecipients: recipients.map((emailAddress) => ({ emailAddress })), feedbackId: `fb-${randomUUID()}`, complaintFeedbackType: 'abuse' });
}

async function published(event: string): Promise<{ status: number; message: SnsMessage }> {
  const answer = await h.fakes.aws.sns.publish(event);
  must(answer.status === 200, `SNS should be answered 200 for ${event.slice(0, 200)}: ${answer.status} ${answer.body}`);
  return { status: answer.status, message: answer.message };
}

const say = (outcome: Outcome) => (outcome.ok ? 'ok' : outcome.error.code);

describe("the platform's own mail's suppressions", () => {
  it('holds: a Transient bounce about our mail changes nothing: no row, mine says not stopped, and no item', async () => {
    const kim = emailOf('Kim');
    await published(bounceOf([kim.toUpperCase()], { bounceType: 'Transient', bounceSubType: 'MailboxFull' }));
    await published(bounceOf([kim], { bounceType: 'Transient', bounceSubType: 'General' }));
    expect(await rowsOf([kim])).toEqual([]);
    expect(await mine('Kim')).toEqual({ address: kim, stopped: false, reason: null, since: null });
    expect(await bouncedItems('Kim')).toEqual([]);
  });

  it("holds: a Permanent bounce naming Sam's address in upper case, with no Sub-account tag, puts it on the list lower-cased; Sam's mine answers stopped with its reason and since, and Sam alone gets an own-email-bounced item", async () => {
    const sam = emailOf('Sam');
    must(sam !== sam.toUpperCase(), `Sam's address should have lower-case letters: ${sam}`);
    await published(bounceOf([sam.toUpperCase()]));
    const rows = await rowsOf([sam]);
    expect(rows.map((r) => ({ address: r.address, reason: r.reason }))).toEqual([{ address: sam.toLowerCase(), reason: 'bounce' }]);
    const since = rows[0]?.at.toISOString() ?? '';
    expect(await mine('Sam')).toEqual({ address: sam, stopped: true, reason: 'bounce', since });
    const items = await bouncedItems('Sam');
    expect(items.map((i) => ({ kind: i.kind, subAccountId: i.subAccountId, createdAt: i.createdAt, names: i.detail.includes(sam) }))).toEqual([{ kind: 'own-email-bounced', subAccountId: null, createdAt: since, names: true }]);
    const others: Record<string, Item[]> = {
      Kim: await bouncedItems('Kim'),
      'Acme Admin': await bouncedItems('Acme Admin', 'Acme'),
      'Owner of Harbor (Account)': await bouncedItems('Owner of Harbor', null),
      'Owner of Harbor (Acme)': await bouncedItems('Owner of Harbor', 'Acme'),
    };
    expect(others).toEqual({ Kim: [], 'Acme Admin': [], 'Owner of Harbor (Account)': [], 'Owner of Harbor (Acme)': [] });
    for (const user of ['Kim', 'Acme Admin', 'Owner of Harbor']) expect(await mine(user), `${user}'s own answer`).toEqual({ address: emailOf(user), stopped: false, reason: null, since: null });
  });

  it("holds: a complaint about our mail puts the address on the list too, and mine says so, but gives no item", async () => {
    const user = 'Acme User';
    const own = emailOf(user);
    await published(complaintOf([own]));
    const rows = await rowsOf([own]);
    expect(rows.map((r) => ({ address: r.address, reason: r.reason, bounce_kind: r.bounce_kind }))).toEqual([{ address: own.toLowerCase(), reason: 'complaint', bounce_kind: null }]);
    expect(await mine(user)).toEqual({ address: own, stopped: true, reason: 'complaint', since: rows[0]?.at.toISOString() ?? '' });
    expect(await bouncedItems(user)).toEqual([]);
  });

  it("holds: the check platformMail makes before each send finds a bounced and a complained address in any case or spacing, and nobody else's", async () => {
    const bounced = emailOf('Birch User');
    const complained = address('complains');
    await published(bounceOf([bounced]));
    await published(complaintOf([complained.toUpperCase()]));
    const asked = [` ${bounced.toUpperCase()} `, bounced, complained, `${complained.toUpperCase()}\t`, emailOf('Lee'), address('nobody')];
    const found = await platformMailSuppressed(h.pools.migrator, asked);
    expect(Object.fromEntries([...found].map(([a, s]) => [a, s.reason]))).toEqual({ [bounced.toLowerCase()]: 'bounce', [complained.toLowerCase()]: 'complaint' });
    expect(asked.map((a) => found.has(a.trim().toLowerCase()))).toEqual([true, true, true, true, false, false]);
  });

  describe('adversarial', () => {
    it("holds: a bounce about a Sub-account's own email (its ref the email's id) suppresses it in that Sub-account and never on the platform list", async () => {
      await fund(h, 'Acme');
      const to = emailOf('Cedar User');
      const email = await sent(h, { to, purpose: 'informational:notice' });
      must(email.status === 'queued', `Acme's email to ${to} should be queued: ${email.status}`);
      const providerId = `ses-${randomUUID()}`;
      const about = { messageId: providerId, subAccountId: h.world.subAccount('Acme').id, ref: email.id, to: [to] };
      await published(sesEvent('Send', about));
      const bounce = await h.fakes.aws.sns.publish(
        sesEvent('Bounce', about, { bounceType: 'Permanent', bounceSubType: 'General', bouncedRecipients: [{ emailAddress: to }], feedbackId: `fb-${randomUUID()}` }),
      );
      expect(bounce.status).toBe(200);
      expect((await suppressionsOf(h, to)).map((s) => s.reason), "Acme's own list has it").toEqual(['bounce']);
      expect(await rowsOf([to]), 'the platform list does not').toEqual([]);
      for (const ref of [`platform${randomUUID()}`, `Platform-${randomUUID()}`, `x-platform-${randomUUID()}`]) {
        await published(bounceOf([to], { ref }));
        await published(bounceOf([to], { ref, subAccountId: h.world.subAccount('Acme').id }));
      }
      expect(await rowsOf([to])).toEqual([]);
      expect(await mine('Cedar User')).toEqual({ address: to, stopped: false, reason: null, since: null });
    });

    it("holds: a bounce about our mail that also carries a Sub-account's tag (a Notification of Acme's) goes on the platform list alone, never Acme's, and is passed on to no Sub-account", async () => {
      const user = 'Acme Owner';
      const own = emailOf(user);
      const mark = h.fakes.aws.notices.length;
      await published(bounceOf([own], { subAccountId: h.world.subAccount('Acme').id }));
      expect((await rowsOf([own])).map((r) => r.reason)).toEqual(['bounce']);
      expect(await suppressionsOf(h, own), "Acme's own list is untouched").toEqual([]);
      expect(h.fakes.aws.notices.slice(mark), 'nothing went on to email.events.receive').toEqual([]);
      expect((await mine(user)).stopped).toBe(true);
    });

    it('holds: a forged, unsigned, altered or foreign-topic SNS message naming an address changes nothing', async () => {
      const lee = emailOf('Lee');
      const before = await allRows();
      const event = bounceOf([lee]);
      const answers: Record<string, number> = {};
      answers['signed with a key that is not SNS\'s'] = (await h.fakes.aws.sns.publish(event, { signedBy: 'forger' })).status;
      answers['for a topic that is not ours'] = (await h.fakes.aws.sns.publish(event, { topic: 'arn:aws:sns:us-east-1:999999999999:someone-elses' })).status;
      const signed = await h.fakes.aws.sns.sign(bounceOf([address('decoy')]));
      const unsigned: SnsMessage = { ...signed };
      delete unsigned['Signature'];
      answers['with no signature'] = (await h.fakes.aws.sns.post(unsigned)).status;
      answers['with its message changed after signing'] = (await h.fakes.aws.sns.post({ ...signed, Message: event })).status;
      answers['with no SNS message type header'] = (await h.fakes.aws.sns.post(await h.fakes.aws.sns.sign(event), { type: '' })).status;
      expect(Object.entries(answers).filter(([, status]) => status === 200 || status === 204)).toEqual([]);
      expect(await allRows(), 'the list is as it was').toEqual(before);
      expect(await mine('Lee')).toEqual({ address: lee, stopped: false, reason: null, since: null });
      expect(await bouncedItems('Lee')).toEqual([]);
    });

    it("holds: a bounce naming an address that is no User's puts it on the list, and no User hears of it", async () => {
      const stranger = address('stranger');
      await published(bounceOf([stranger]));
      expect((await rowsOf([stranger])).map((r) => r.reason)).toEqual(['bounce']);
      for (const user of ['Kim', 'Owner of Harbor', 'Owner of Juniper']) {
        const own = await mine(user);
        expect(own.address, `${user}'s mine answers their own address`).toBe(emailOf(user));
        expect(own.stopped).toBe(false);
        expect(await bouncedItems(user)).toEqual([]);
      }
    });

    it('holds: the same bounce delivered twice leaves one row, still a bounce, still the same event', async () => {
      const user = 'Cedar Owner';
      const own = emailOf(user);
      const first = await published(bounceOf([own]));
      const again = await h.fakes.aws.sns.post(first.message);
      expect(again.status).toBe(200);
      expect((await rowsOf([own])).map((r) => [r.address, r.reason, r.event_id])).toEqual([[own.toLowerCase(), 'bounce', first.message['MessageId']]]);
      expect((await bouncedItems(user)).length).toBe(1);
    });

    it('regression: the same bounce delivered again by SNS keeps since (the row\'s at, the item\'s createdAt) at the first delivery\'s time', async () => {
      const user = 'Cedar Admin';
      const own = emailOf(user);
      const first = await published(bounceOf([own]));
      const once = await rowsOf([own]);
      const sinceOnce = (await mine(user)).since;
      const again = await h.fakes.aws.sns.post(first.message);
      expect(again.status).toBe(200);
      const twice = await rowsOf([own]);
      expect(twice.length).toBe(1);
      expect({ at: twice[0]?.at.toISOString(), event: twice[0]?.event_id, since: (await mine(user)).since }).toEqual({ at: once[0]?.at.toISOString(), event: once[0]?.event_id, since: sinceOnce });
    });

    it('regression: a complaint about earlier mail, arriving after a permanent bounce, keeps the bounce: mine says bounce and the own-email-bounced item stays', async () => {
      const user = 'Birch Owner';
      const own = emailOf(user);
      await published(bounceOf([own]));
      expect((await bouncedItems(user)).length, 'the bounce shows').toBe(1);
      await published(complaintOf([own]));
      expect({ reason: (await mine(user)).reason, items: (await bouncedItems(user)).length }).toEqual({ reason: 'bounce', items: 1 });
    });

    it('holds: a bounce naming several addresses, across Accounts and in mixed case, puts each on the list once', async () => {
      const users = ['Juniper Admin', 'Kestrel Admin', 'Birch Admin'];
      const stranger = address('several');
      const named = [...users.map(emailOf), stranger];
      await published(bounceOf([...named.map((a, i) => (i % 2 === 0 ? a.toUpperCase() : a)), named[0] ?? '', ` ${stranger} `]));
      expect((await rowsOf(named)).map((r) => [r.address, r.reason])).toEqual(named.map((a) => [a.toLowerCase(), 'bounce']).sort(([a = ''], [b = '']) => (a < b ? -1 : a > b ? 1 : 0)));
      for (const user of users) {
        expect((await mine(user)).stopped, `${user} is told`).toBe(true);
        expect((await bouncedItems(user)).length, `${user} gets one item`).toBe(1);
      }
    });

    it("holds: mine, asked by any other User, in any place, answers only that User's own address", async () => {
      const sam = emailOf('Sam');
      must((await rowsOf([sam])).length === 1, "Sam's address should be on the list (from the Permanent bounce test)");
      const asked: Record<string, Mine> = {
        Kim: await mine('Kim', 'Acme'),
        'Kim (Account scope)': await mine('Kim', null),
        'Acme Admin': await mine('Acme Admin', 'Acme'),
        'Owner of Harbor (Account)': await mine('Owner of Harbor', null),
        'Owner of Harbor (Acme)': await mine('Owner of Harbor', 'Acme'),
        'Owner of Juniper': await mine('Owner of Juniper', null),
      };
      for (const [who, answer] of Object.entries(asked)) {
        const user = who.replace(/ \(.*\)$/, '');
        expect(answer.address, `${who} hears of their own address`).toBe(emailOf(user));
        expect(answer.address?.toLowerCase(), `${who} never hears of Sam's`).not.toBe(sam.toLowerCase());
      }
      const named = await rest(h, 'Kim', 'Acme').call('email.platform-mail.mine', { address: sam, userId: h.world.user('Sam').id });
      if (named.ok) expect((named.data as Mine).address).toBe(emailOf('Kim'));
      else expect(say(named)).toBe('invalid_input');
    });

    it('holds: no tenant transaction, as the app role, reads or writes the platform list, and the app role holds no privilege on it', async () => {
      const before = await allRows();
      must(before.length > 0, 'the list should hold rows by now');
      const victim = before[0]?.address ?? '';
      const tries: Record<string, number | string> = {};
      const inTenant = async (tenant: TenantContext, text: string, values: unknown[] = []): Promise<number | string> => {
        try {
          return (await h.db.withTenantClient(tenant, (c: pg.PoolClient) => c.query(text, values))).rowCount ?? 0;
        } catch (error) {
          return `refused: ${error instanceof Error ? error.message.slice(0, 80) : String(error)}`;
        }
      };
      for (const [who, place] of [['Owner of Harbor', null], ['Sam', 'Acme'], ['Owner of Juniper', null]] as const) {
        const tenant = await h.tenant(who, place);
        tries[`${who} reads`] = await inTenant(tenant, 'SELECT address FROM public.email_platform_mail_suppressions');
        tries[`${who} adds`] = await inTenant(tenant, "INSERT INTO public.email_platform_mail_suppressions (address, reason) VALUES ($1, 'complaint')", [address('planted')]);
        tries[`${who} changes`] = await inTenant(tenant, "UPDATE public.email_platform_mail_suppressions SET reason = 'complaint' WHERE address = $1", [victim]);
        tries[`${who} clears`] = await inTenant(tenant, 'DELETE FROM public.email_platform_mail_suppressions WHERE address = $1', [victim]);
      }
      expect(Object.entries(tries).filter(([, outcome]) => typeof outcome === 'number' && outcome !== 0), JSON.stringify(tries)).toEqual([]);
      expect(await allRows(), 'the list is as it was').toEqual(before);
      const { rows } = await h.pools.app.query<{ who: string }>('SELECT current_user AS who');
      const appRole = rows[0]?.who ?? '';
      const privileges = await h.pools.admin.query<{ privilege: string; granted: boolean }>(
        `SELECT p AS privilege, has_table_privilege($1, 'public.email_platform_mail_suppressions', p) AS granted
         FROM unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) AS p`,
        [appRole],
      );
      expect(privileges.rows.filter((r) => r.granted).map((r) => r.privilege), `${appRole}'s privileges on the table`).toEqual([]);
    });
  });
});
