// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHmac } from 'node:crypto';
import { RELAY_EVENT_PATH, signRelay } from '@mados/relay';
import { newId } from '@mados/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Harness } from '../src/index.ts';
import { MINUTE, OWNER, later, ok, poll, rest } from './attack-bulk-send.ts';
import { address, readyToSend, refOf, report, send, statusOf, type EmailOut } from './attack-email.ts';

const CHARGED = ['settled', 'charged', 'charged_late'];

let h: Harness;
let from: string;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true, relay: { email: true } });
  from = await readyToSend(h);
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const mail = async (to: string, subject: string) => ok<EmailOut>(await send(h, { from, to, subject, text: 'Hello there.', purpose: 'informational:appointment' }), `sending ${subject}`);
const taken = (mark: number, to: string) => h.fakes.email.sent.slice(mark).filter((m) => m.to.includes(to));
async function charged(): Promise<number> {
  const page = ok<{ usage: { item: string; outcome: string }[] }>(await rest(h, OWNER, null).call('wallet.usage.list', { subAccountId: h.world.subAccount('Acme').id, limit: 200 }), "reading Acme's usage");
  return page.usage.filter((u) => /^email\.out$/.test(u.item) && CHARGED.includes(u.outcome)).length;
}
const relayed = (at: number) => h.fakes.relay.calls.slice(at).filter((c) => c.seam === 'send.email').map((c) => `${c.method ?? '?'}:${c.status ?? 'none'}${c.ran ? '+' : ''}`);
const settle = async () => {
  await h.engine?.settle();
  await new Promise((resolve) => setTimeout(resolve, 300));
  await h.engine?.settle();
};
const recovered = (done: () => Promise<boolean>, what: string) =>
  poll(async () => {
    await later(h, 6 * MINUTE);
    return (await done()) ? true : null;
  }, what);
const WENT = ['sent', 'delivered', 'opened', 'clicked'];

describe('an email when the relay misbehaves', () => {
  it('sent while the relay does not answer is neither failed nor lost: it goes once the relay is back, once, and the Wallet charges it once', async () => {
    const to = address('down');
    const mark = h.fakes.email.sent.length;
    const before = await charged();
    const at = h.fakes.relay.calls.length;
    h.fakes.relay.down();
    let sent: EmailOut;
    try {
      sent = await mail(to, 'Sent while the relay is down');
      await settle();
      expect(WENT.concat(['failed', 'bounced', 'blocked']), `not known is neither sent nor failed (${await statusOf(h, sent.id)})`).not.toContain(await statusOf(h, sent.id));
      await later(h, 6 * MINUTE);
      expect(WENT.concat(['failed', 'bounced', 'blocked'])).not.toContain(await statusOf(h, sent.id));
      expect(taken(mark, to)).toEqual([]);
    } finally {
      h.fakes.relay.down(false);
    }
    await recovered(() => Promise.resolve(taken(mark, to).length > 0), 'the email going once the relay answers');
    await settle();
    expect(taken(mark, to)).toHaveLength(1);
    expect(WENT).toContain(await statusOf(h, sent.id));
    const calls = h.fakes.relay.calls.slice(at).filter((c) => c.seam === 'send.email');
    const sends = calls.filter((c) => c.method === 'send');
    expect(new Set(sends.map((c) => c.id)).size).toBe(1);
    expect(sends[0]?.id).toMatch(/^send\.email:[0-9a-f-]{36}$/);
    expect(sends.filter((c) => c.ran)).toHaveLength(1);
    expect(calls.filter((c) => c.method === 'lookup' && c.ran).length, 'the install asked the relay whether it went before it sent again').toBeGreaterThan(0);
    await poll(async () => ((await charged()) > before ? true : null), 'the email being charged');
    await later(h, 10 * MINUTE);
    expect(await charged()).toBe(before + 1);
    expect(taken(mark, to)).toHaveLength(1);
  }, 300_000);

  it("answered by something that is not the relay (a proxy's 502 page) is not known either: it is not failed, and goes once, after the lookup", async () => {
    const to = address('garbled');
    const mark = h.fakes.email.sent.length;
    const at = h.fakes.relay.calls.length;
    h.fakes.relay.garbleNext(1);
    let sent: EmailOut;
    try {
      sent = await mail(to, 'Answered by a proxy');
      await settle();
    } finally {
      h.fakes.relay.garbleNext(0);
    }
    expect(relayed(at)).toEqual(['send:502']);
    expect(WENT.concat(['failed', 'bounced', 'blocked'])).not.toContain(await statusOf(h, sent.id));
    expect(taken(mark, to)).toEqual([]);
    await recovered(() => Promise.resolve(taken(mark, to).length > 0), 'the email going after the lookup');
    await later(h, 10 * MINUTE);
    expect(taken(mark, to)).toHaveLength(1);
    expect(WENT).toContain(await statusOf(h, sent.id));
    expect(relayed(at).filter((c) => c.endsWith('+') && c.startsWith('send:'))).toEqual(['send:200+']);
  }, 300_000);

  it("whose answer is lost on the way back is not sent twice: the install asks the relay's lookup, our sending has it once, and the Wallet charges it once", async () => {
    const to = address('lost');
    const mark = h.fakes.email.sent.length;
    const before = await charged();
    const at = h.fakes.relay.calls.length;
    const captured = h.fakes.email.sent;
    const capture = captured.push.bind(captured);
    captured.push = (...items) => {
      if (items.some((m) => m.to.includes(to))) {
        captured.push = capture;
        h.fakes.relay.loseNext(1);
      }
      return capture(...items);
    };
    let sent: EmailOut;
    try {
      sent = await mail(to, 'Its answer is lost');
      await settle();
    } finally {
      captured.push = capture;
      h.fakes.relay.loseNext(0);
    }
    expect(taken(mark, to)).toHaveLength(1);
    expect(relayed(at)).toEqual(['send:none+']);
    expect(WENT.concat(['failed', 'bounced', 'blocked'])).not.toContain(await statusOf(h, sent.id));
    await recovered(async () => WENT.includes(await statusOf(h, sent.id)), 'the lost email being found');
    await later(h, 10 * MINUTE);
    expect(taken(mark, to)).toHaveLength(1);
    const calls = relayed(at);
    expect(calls.filter((c) => c === 'lookup:200+').length, `the relay ran the install's lookup (${calls.join(', ')})`).toBeGreaterThan(0);
    expect(calls.filter((c) => c.startsWith('send:') && c.endsWith('+')), 'sends that reached the provider').toEqual(['send:none+']);
    await poll(async () => ((await charged()) > before ? true : null), 'the email being charged');
    expect(await charged()).toBe(before + 1);
  }, 300_000);

  it("the relay refuses for good (404: it does not serve the seam; 403 `level`: the seam needs an Approved install; 403 with no code: a rule of the relay's own; 422: the id was used for another call) fails with the relay's reason, and is never tried again", async () => {
    const forGood: readonly (readonly [403 | 404 | 422, string | undefined, string])[] = [
      [404, undefined, 'The relay does not serve send.email.send.'],
      [403, 'level', "send.email needs an Approved install, and this one is Instant. The install's Owner applies for Approved at https://relay.harness.example/account."],
      [403, undefined, 'This address bounced for good: the relay sends it no more email.'],
      [422, undefined, 'This id was used for a different call.'],
    ];
    for (const [status, code, reason] of forGood) {
      const to = address(`for-good-${status}`);
      const mark = h.fakes.email.sent.length;
      const before = await charged();
      const at = h.fakes.relay.calls.length;
      h.fakes.relay.refuseNext(status as 403, reason, 5, code);
      let sent: EmailOut;
      try {
        sent = await mail(to, `Refused for good with ${status}`);
        await settle();
      } finally {
        h.fakes.relay.refuseNext(402, '', 0);
      }
      expect([status, code, await statusOf(h, sent.id)]).toEqual([status, code, 'failed']);
      const { rows } = await h.pools.admin.query<{ row: Record<string, unknown> }>('SELECT to_jsonb(m) AS row FROM email_messages m WHERE id = $1', [sent.id]);
      expect(JSON.stringify(rows[0]?.row ?? {}), `${status}: the email keeps why`).toContain(reason);
      await later(h, 30 * MINUTE);
      expect([status, await statusOf(h, sent.id)]).toEqual([status, 'failed']);
      expect(relayed(at).filter((c) => c === `send:${status}`)).toHaveLength(1);
      expect(taken(mark, to)).toEqual([]);
      expect(await charged()).toBe(before);
    }
  }, 300_000);

  const WAITS: readonly (readonly [string, 401 | 402 | 403 | 429, string | undefined, string])[] = [
    ["402 `balance`: the install's balance cannot cover it", 402, 'balance', "This install's relay balance cannot cover an email: add funds at the relay."],
    ['401 `key`: the relay does not take the key now', 401, 'key', 'The relay key or the signature is not one the relay knows.'],
    ['403 `limit`: a limit of the relay refuses it for now', 403, 'limit', 'This install has reached its limit of 500 emails in 24 hours.'],
    ['403 `suspended`: the relay suspended the install', 403, 'suspended', 'This install is suspended: its account is under review.'],
    ["429: the relay's rate limit", 429, undefined, 'Too many calls: try again shortly.'],
  ];
  for (const [what, status, code, reason] of WAITS) {
    it(`regression: an email the relay refuses with ${what} failed for good: it waits, is asked of the relay again, and goes once the relay stops refusing, once, under the same reference`, async () => {
      const to = address('waits');
      const mark = h.fakes.email.sent.length;
      const before = await charged();
      const at = h.fakes.relay.calls.length;
      h.fakes.relay.refuseNext(status as 402, reason, 100_000, code);
      let sent: EmailOut;
      try {
        sent = await mail(to, `Refused with ${status}`);
        await settle();
        expect(WENT.concat(['failed', 'bounced', 'blocked'])).not.toContain(await statusOf(h, sent.id));
        await later(h, 90_000);
        expect(WENT.concat(['failed', 'bounced', 'blocked'])).not.toContain(await statusOf(h, sent.id));
        expect(taken(mark, to)).toEqual([]);
        expect(relayed(at).filter((c) => c === `send:${status}`).length, 'asks of the relay while it refuses').toBeGreaterThan(1);
      } finally {
        h.fakes.relay.refuseNext(402, '', 0);
      }
      await poll(async () => {
        await later(h, MINUTE);
        return taken(mark, to).length > 0 ? true : null;
      }, 'the email going once the relay lets it');
      await later(h, 10 * MINUTE);
      expect(taken(mark, to)).toHaveLength(1);
      expect(WENT).toContain(await statusOf(h, sent.id));
      const ids = h.fakes.relay.calls.slice(at).filter((c) => c.seam === 'send.email' && c.method === 'send').map((c) => c.id);
      expect(new Set(ids).size, 'the reference it was sent under, however often').toBe(1);
      await poll(async () => ((await charged()) > before ? true : null), 'the email being charged');
      expect(await charged()).toBe(before + 1);
    }, 300_000);
  }
});

describe("the relay's events at email.events.receive", () => {
  async function event(id: string, body: string, key: { id: string; secret: string } = h.fakes.relay.key): Promise<{ status: number; text: string }> {
    const sent = JSON.stringify({ to: 'email.events.receive', body });
    const host = h.world.brands[0]?.host ?? 'localhost';
    const response = await h.fetch(`https://${host}${RELAY_EVENT_PATH}`, { method: 'POST', headers: signRelay(key, id, h.clock.now(), sent), body: sent });
    return { status: response.status, text: await response.text() };
  }
  const notice = (payload: unknown, secret = h.fakes.ses.signingSecret(refOf(h, 'Acme'))): string => {
    const text = JSON.stringify(payload);
    return JSON.stringify({ provider: 'ses', connection: refOf(h, 'Acme'), payload: text, signature: createHmac('sha256', secret).update(text, 'utf8').digest('hex') });
  };

  it("a notice is taken only when the sending provider signed it inside, then as the Sub-account's provider connection, and once however often the relay posts it", async () => {
    const to = address('notice');
    const mark = h.fakes.email.sent.length;
    const sent = await mail(to, 'Reported through the relay');
    await poll(async () => {
      await h.engine?.settle();
      return taken(mark, to).length > 0 ? true : null;
    }, 'the email going');
    const providerId = taken(mark, to)[0]?.id ?? '';
    await poll(async () => ((await statusOf(h, sent.id)) === 'sent' ? true : null), 'the email showing as sent');
    const forged = await event('evt_email_forged', notice(report(providerId, 'bounced', { bounce: 'mailbox-does-not-exist' }), 'not-the-secret'));
    expect(forged.status, forged.text).toBe(401);
    expect(await statusOf(h, sent.id)).toBe('sent');
    const delivered = notice(report(providerId, 'delivered'));
    const first = await event('evt_email_1', delivered);
    expect(first.status, first.text).toBe(200);
    expect((JSON.parse(first.text) as { data: { applied: boolean } }).data.applied).toBe(true);
    expect(await statusOf(h, sent.id)).toBe('delivered');
    const { rows } = await h.pools.admin.query<{ principal_kind: string; sub_account_id: string | null }>(
      "SELECT principal_kind, sub_account_id::text FROM activity_log WHERE action = 'email.events.receive' ORDER BY at DESC, id DESC LIMIT 1",
    );
    expect(rows[0]).toEqual({ principal_kind: 'provider', sub_account_id: h.world.subAccount('Acme').id });
    const again = await event('evt_email_1', delivered);
    const renamed = await event(`evt_email_${newId().slice(-6)}`, delivered);
    expect([again.status, JSON.parse(again.text)]).toEqual([200, JSON.parse(first.text)]);
    expect([renamed.status, (JSON.parse(renamed.text) as { data: { applied: boolean } }).data.applied]).toEqual([200, false]);
    expect((await event('evt_email_2', notice(report(providerId, 'bounced', { bounce: 'mailbox-does-not-exist' })), { id: 'rk_other', secret: h.fakes.relay.key.secret })).status).toBe(401);
    expect(await statusOf(h, sent.id)).toBe('delivered');
  }, 300_000);
});
