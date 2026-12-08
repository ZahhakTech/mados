// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { applyUsage, defaultConfig, Wallet, type UsageEventRow } from '../../packages/modules/wallet/src/index.ts';
import { setTimeout as sleep } from 'node:timers/promises';
import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { Driver, Outcome } from '../../tests/src/drivers.ts';
import { HOUR, MINUTE, later, recipients, sentCount, settled, sms, smsFake, textsTo, untilJob } from '../contacts/bulk-send.ts';
import { owner } from '../_support/account.ts';
import { aiUsage, charged, mark, newSince, script, settleUsage } from '../_support/ai-gateway.ts';
import { funded } from '../_support/email.ts';
import { V, channelAccount, fresh } from '../_support/messaging.ts';
import { JUNIPER_OWNER, account, operatorIn, sub, uid } from '../_support/platform.ts';
import { ADMIN, BIRCH_ADMIN, OWNER, R, approve, call, done, poll, rest } from '../_support/steps.ts';
import { S } from '../sites/helpers.ts';
import { approvalIdOf, countedOn, said, shownBy, told } from './grant-cap.ts';
import { HOME, drain, ended, gate, inTurn, leaseOf, orDiscard, outlineOf, pageOfAnswer, read, review, secondWorker, stalledRenewals, textCalls, textCharges, turnCalls, withLapsedStep } from './sites-generate.ts';

interface NestedProbe {
  paid: string[];
  entered: number;
  hold: Promise<void> | null;
  failAnswerFor: string | null;
  answersFailed: number;
  failFirst: string | null;
  probes: Map<string, 'refuse' | 'fail'>;
  probed: Record<string, string>;
}

function hooksOf(h: Harness): NestedProbe {
  const hooks = (h as Harness & { nestedProbe?: NestedProbe }).nestedProbe;
  if (!hooks) throw new Error('these checks need the harness of attack-grant-nested.test.ts, which keeps its hooks as h.nestedProbe');
  return hooks;
}

const PAY = 'supplier.pay';
const ORDER = 'supplier.order';
const ORDER_FOR = 'supplier.order-elsewhere';
const SETTLE = 'ai.turns.settle';
const DRAFT = 'ai.turns.draft';
const ANSWER = 'sites.generations.answer';
const STEP = 'sites.generations.step';

async function waitingOf(h: Harness, grantId: string): Promise<string[]> {
  const { rows } = await h.pools.admin.query<{ id: string }>(`SELECT id::text FROM approvals WHERE principal_id = $1 AND status = 'waiting' ORDER BY created_at`, [grantId]);
  return rows.map((r) => r.id);
}

async function untilRan(h: Harness, driver: Driver, tool: string, input: unknown, decide: (id: string) => Promise<void>, most = 5): Promise<{ asked: (number | null)[]; final: string; last: Outcome }> {
  const asked: (number | null)[] = [];
  let approvalId: string | null = null;
  let last = await driver.call(tool, input);
  for (;;) {
    const next = approvalIdOf(last);
    if (last.ok || last.error.code !== 'approval_required' || next === null || asked.length >= most) break;
    asked.push((await shownBy(h, next)).amount);
    await decide(next);
    approvalId = next;
    last = await driver.call(tool, input, { approvalId });
  }
  return { asked, final: told(last, approvalId), last };
}

type Answer = { ok: true; data: unknown } | { ok: false; error: { code: string; message: string } };

async function asStep(h: Harness, place: { accountId: string; subAccountId: string }, calls: readonly { tool: string; input: unknown }[]): Promise<Answer[]> {
  const tenant = { ...place, principal: { kind: 'system' as const, id: 'due-events' }, permissionVersion: 1 };
  const input = { eventId: randomUUID(), type: 'sites.generation.step', recordKind: 'sites-generation', recordId: randomUUID(), data: { nestedProbe: { calls } }, activityId: null, occurredAt: new Date(h.clock.now()).toISOString() };
  const ran = await h.runtime.run(STEP, input, { tenant, surface: 'workflow', operationId: randomUUID() });
  if (!ran.ok) throw new Error(`the stand-in step failed: ${JSON.stringify(ran).slice(0, 600)}`);
  return JSON.parse((ran.data as { skipped: string | null }).skipped ?? '[]') as Answer[];
}

const answered = (a: Answer | undefined): string => {
  if (a === undefined) return 'no answer';
  if (!a.ok) return a.error.code;
  const data = a.data as { settled?: string | null; kept?: boolean };
  return data.kept !== undefined ? `kept ${String(data.kept)}` : `settled ${String(data.settled ?? null)}`;
};

async function callRows(h: Harness, ids: readonly string[]): Promise<Map<string, { open: boolean; waived: boolean; cost: number }>> {
  const { rows } = await h.pools.admin.query<{ id: string; turn_open: boolean; waived: boolean; cost: string | null }>('SELECT id::text, turn_open, waived, cost_micros::text AS cost FROM ai_calls WHERE id = ANY ($1::uuid[])', [ids]);
  return new Map(rows.map((r) => [r.id, { open: r.turn_open, waived: r.waived, cost: Number(r.cost ?? 0) }]));
}

const SEND = sms('Your winter boiler service is due: reply here to book a visit');

async function eachText(h: Harness, expect: Expect): Promise<number> {
  const open = h.assistant('Sam', { subAccount: 'Acme' });
  const one = await recipients(h, expect, 1);
  const started = await call(open.driver('mcp'), R.BulkStart, { kind: 'contact', selection: { ids: one.ids }, action: SEND });
  const id = started.ok ? (started.data as { id: string }).id : null;
  if (id === null) throw new Error(`an assistant with no cap could not text one Contact: ${told(started)}`);
  await untilJob(h, expect, rest(h, 'Sam'), id, settled, 'the one text going');
  await h.engine?.settle();
  const spent = (await countedOn(h, open.grant.id)).spends;
  expect.ok(spent > 0, `a text counts something on its Grant (${spent})`);
  return spent;
}

async function nextText(h: Harness, expect: Expect, d: Driver): Promise<[string, boolean]> {
  const number = await channelAccount(h, expect, 'Acme main number');
  const one = await recipients(h, expect, 1);
  const out = await call(d, V.Send, { contactId: one.ids[0] ?? '', channel: 'sms', channelAccountId: number.id, body: fresh('Your appointment is confirmed for Friday at ten') });
  return [said(out), !out.ok && /cap|spend/i.test(out.error.message)];
}

const inTexts = (micros: number, each: number): number => Math.round((micros / each) * 100) / 100;

const jobNow = (h: Harness, expect: Expect, id: string) => untilJob(h, expect, rest(h, 'Sam'), id, () => true, 'reading the send');

async function jobAfter(h: Harness, expect: Expect, id: string, minutes = 6): Promise<Awaited<ReturnType<typeof jobNow>>> {
  let job = await jobNow(h, expect, id);
  for (let minute = 0; minute < minutes && !settled(job); minute++) {
    await later(h, MINUTE);
    job = await jobNow(h, expect, id);
  }
  return job;
}

async function stop(h: Harness, id: string): Promise<void> {
  await call(rest(h, 'Sam'), R.BulkCancel, { id }).catch(() => undefined);
  await h.engine?.settle();
}

const DAY = 24 * HOUR;

async function raiseFor(h: Harness, grantId: string, approvalId: string): Promise<number | null> {
  const { rows } = await h.pools.admin.query<{ amount: string }>(`SELECT amount_micros::text AS amount FROM platform_grant_spends WHERE grant_id = $1 AND kind = 'raise' AND key = 'approval:' || $2`, [grantId, approvalId]);
  return rows[0] === undefined ? null : Number(rows[0].amount);
}

async function keptOf(h: Harness, jobId: string): Promise<{ status: string; counted: number; raisePending: boolean }> {
  const { rows } = await h.pools.admin.query<{ status: string; counted: string; pending: boolean }>(
    `SELECT j.status, j.spend_raise IS NOT NULL AS pending,
            (SELECT coalesce(sum(i.grant_micros), 0) FROM bulk_job_items i WHERE i.sub_account_id = j.sub_account_id AND i.account_id = j.account_id AND i.job_id = j.id)::text AS counted
       FROM bulk_jobs j WHERE j.id = $1`,
    [jobId],
  );
  const row = rows[0];
  if (!row) throw new Error(`no bulk job ${jobId}`);
  return { status: row.status, counted: Number(row.counted), raisePending: row.pending };
}

async function untilRaiseSettled(h: Harness, jobId: string): Promise<boolean> {
  return poll(
    async () => {
      await h.engine?.settle();
      return (await keptOf(h, jobId)).raisePending ? null : true;
    },
    'the ended send settling its raise',
    60_000,
  ).catch(() => false);
}

async function approvedStart(h: Harness, expect: Expect, d: Driver, input: Record<string, unknown>, operationId?: string): Promise<{ id: string; approvalId: string; showed: number } | { asked: string }> {
  const asked = await d.call(R.BulkStart.name, input);
  const approvalId = approvalIdOf(asked);
  if (approvalId === null) return { asked: told(asked) };
  const showed = (await shownBy(h, approvalId)).amount;
  if (showed === null) return { asked: 'a request that shows no amount' };
  await approve(h, expect, approvalId, ADMIN);
  const started = await d.call(R.BulkStart.name, input, { approvalId, ...(operationId === undefined ? {} : { operationId }) });
  if (!started.ok) return { asked: `${said(asked)}, then ${told(started, approvalId)}` };
  return { id: (started.data as { id: string }).id, approvalId, showed };
}

function shutWindow(h: Harness): { days: number[]; opens: string; closes: string; timeZone: string } {
  const opens = (new Date(h.clock.now()).getUTCHours() + 3) % 24;
  const at = (minutes: number) => `${String(opens).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`;
  return { days: [0, 1, 2, 3, 4, 5, 6], opens: at(0), closes: at(30), timeZone: 'UTC' };
}

async function textsBy(h: Harness, expect: Expect, d: Driver, n: number): Promise<string[]> {
  const out: string[] = [];
  for (let i = 0; i < n; i++) out.push((await nextText(h, expect, d))[0]);
  return out;
}

const shapeOf = (job: Awaited<ReturnType<typeof jobNow>>): [string, string | null, number, number] => [job.status, job.waitingFor?.kind ?? null, job.notStarted, job.failed];

const PICTURED = [
  { block: 'hero', headline: 'Plumbing done right in Lyon', subheadline: 'A family plumber since 1998.', buttonText: 'Ask for a quote', layout: 'split', imagePrompt: 'A plumber fixing a kitchen sink, in natural light.', imageAlt: 'A plumber fixing a kitchen sink' },
  { block: 'features', title: 'What we do', items: [{ title: 'Repairs', text: 'Leaks, taps and toilets.' }, { title: 'Boilers', text: 'Servicing and repair.' }, { title: 'Bathrooms', text: 'Fitted from start to finish.' }] },
  { block: 'cta', title: 'Need a plumber?', buttonText: 'Ask for a quote' },
];
const CONTACT = [
  { block: 'hero', headline: 'Talk to us', subheadline: 'We answer within the hour.', layout: 'centered' },
  { block: 'features', title: 'Reach us', items: [{ title: 'Phone', text: 'Call during opening hours.' }, { title: 'Email', text: 'Write to us any time.' }, { title: 'Hours', text: 'Monday to Saturday.' }] },
  { block: 'cta', title: 'Send us a message', buttonText: 'Send a message' },
];
const TWO = [
  { path: '/', title: 'Home', kind: 'home' },
  { path: '/contact', title: 'Contact', kind: 'contact' },
];
const twoPages = (business: string) => [outlineOf(business, TWO), ...inTurn([pageOfAnswer('Home', PICTURED), pageOfAnswer('Contact', CONTACT)])];
const twoPageSite = (business: string) => ({ type: 'website' as const, prompt: `A 2-page website for ${business}, a family plumber in Lyon, with a contact page`, pages: 2, confirm: true });

const pictures = (events: Awaited<ReturnType<typeof aiUsage>>) => charged(events).filter((u) => u.item === 'ai.image');

async function imageFiles(h: Harness): Promise<number> {
  const { rows } = await h.pools.admin.query<{ n: string }>("SELECT count(*)::text AS n FROM media_files WHERE sub_account_id = $1 AND kind = 'image'", [sub(h, 'Acme')]);
  return Number(rows[0]?.n ?? 0);
}

const checks: AttackChecks = {
  async 'two approved website drafts share a Grant, one discarded and one delivered'({ h, expect }) {
    await funded(h, expect);
    drain(h);
    const assistant = h.assistant('Sam', { subAccount: 'Acme', spendingLeftMicros: 2_000 });
    const driver = assistant.driver('mcp');
    const openingUsage = await aiUsage(h, expect);
    const abandoned = twoPageSite('Roche Chauffage');
    const delivered = twoPageSite('Girard Plomberie');
    const [first, second] = await Promise.all([call(driver, S.ProjectGenerate, abandoned), call(driver, S.ProjectGenerate, delivered)]);
    const firstId = approvalIdOf(first);
    const secondId = approvalIdOf(second);
    if (!firstId || !secondId || firstId === secondId) throw new Error('both distinct projects need their own approval');
    await Promise.all([firstId, secondId].map(id => approve(h, expect, id, ADMIN)));

    script(h, [{ fail: true }]);
    const stopped = expect.done<{ generation: { id: string; status: string } }>(await call(driver, S.ProjectGenerate, abandoned, { approvalId: firstId }), 'start the first approved website');
    expect.equal(stopped.generation.status, 'running', 'first draft is waiting for another attempt');
    async function discardWhileSecondRuns() {
      const cancel = () => done(expect, rest(h, ADMIN), S.GenerationDiscard, { id: stopped.generation.id }, 'discard the unstarted draft');
      expect.equal((await cancel()).status, 'discarded', 'first discard took effect');
      const afterDiscard = await countedOn(h, assistant.grant.id);
      expect.equal((await cancel()).status, 'discarded', 'a second discard preserves the result');
      expect.equal(await countedOn(h, assistant.grant.id), afterDiscard, 'another discard changes no Grant money');
      await settleUsage();
      return charged(newSince(await aiUsage(h, expect), openingUsage)).length;
    }

    const hold = gate();
    const since = mark(h);
    const page = (title: string) => pageOfAnswer(title, CONTACT);
    script(h, [outlineOf('Girard Plomberie', TWO), { ...page('Home'), wait: hold.wait }, page('Home'), page('Contact'), page('Contact')]);
    const writing = call(driver, S.ProjectGenerate, delivered, { approvalId: secondId });
    let starterEnded = false;
    const started = writing.finally(() => { starterEnded = true; });
    let discardedCharges: number;
    try {
      await poll(() => Promise.resolve(starterEnded || textCalls(h, since).length >= 2 ? true : null), 'second draft started writing Home', 60_000);
      expect.ok(!starterEnded, 'the second approved project still holds its unfinished model turn');
      discardedCharges = await discardWhileSecondRuns();
      await h.clock.advance(41_000);
    } finally { hold.open(); }
    const project = expect.done<{ generation: { id: string; status: string } }>(await started, 'start the independently approved site');
    expect.equal(project.generation.status, 'running', 'the second site returned before the background charge');
    const atReturn = await countedOn(h, assistant.grant.id);
    const end = await orDiscard(h, project.generation.id, () => ended(h, expect, project.generation.id, 'the delivered website'));
    expect.equal(end.status, 'done', 'the second site finished');
    await settleUsage();
    await h.engine?.settle();
    const counted = await countedOn(h, assistant.grant.id);
    const buy = async (micros: number) => {
      const to = 'Girard materials ' + randomUUID().slice(0, 8);
      const result = await driver.call(PAY, { amountMicros: micros, to });
      return { outcome: said(result), deliveries: hooksOf(h).paid.filter(name => name === to).length };
    };
    const within = await buy(1_500);
    const reports = await h.pools.admin.query<UsageEventRow>(
      `SELECT event_id AS "eventId", account_id AS "accountId", sub_account_id AS "subAccountId", data, created_at AS "raisedAt" FROM outbox_events
       WHERE sub_account_id = $1 AND kind = 'business' AND event_type = 'usage.recorded'
         AND data->>'reservationId' IN (SELECT reservation_id::text FROM ai_calls WHERE sub_account_id = $1 AND turn_id = $2)
       ORDER BY seq`,
      [h.world.subAccount('Acme').id, `sites.generation:${project.generation.id}:1`],
    );
    expect.ok(reports.rows.length > 0, 'the delivered website produced an authenticated usage report');
    const reservationIds = [...new Set(reports.rows.map(row => (row.data as { reservationId: string }).reservationId))];
    const attribution = await h.pools.admin.query<{ key: string; approval: string; place: string; settled: boolean }>(
      `SELECT key, for_approval::text AS approval, wallet_scope_id::text AS place, wallet_final_micros > wallet_open_micros AS settled
       FROM platform_grant_spends WHERE grant_id = $1 AND key = ANY($2::text[]) ORDER BY key`,
      [assistant.grant.id, reservationIds.map(id => `reservation:${id}`)],
    );
    expect.equal(attribution.rows.length, reservationIds.length, 'every settled Wallet reservation has a Grant spend');
    for (const row of attribution.rows) {
      expect.equal(row.approval, secondId, 'the delivered reservation credits only its own approval');
      expect.equal(row.place, sub(h, 'Acme'), 'the charge belongs to the website’s actual business');
    }
    expect.ok(attribution.rows.some(row => row.settled), 'the delivered reservation recorded a cost above its opening amount');
    const discarded = await h.pools.admin.query<{ extra: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM platform_grant_spends WHERE grant_id = $1 AND for_approval = $2
        AND wallet_final_micros > wallet_open_micros) AS extra`, [assistant.grant.id, firstId],
    );
    expect.equal(discarded.rows[0]?.extra, false, 'the discarded draft receives none of the later settlement');
    const before = await countedOn(h, assistant.grant.id);
    const wallet = new Wallet(h.pools.migrator, defaultConfig(() => h.clock.now()));
    await wallet.reloadPrices();
    for (const report of reports.rows) expect.equal(await applyUsage(wallet, report), 'replay', 'wallet recognized the original report');
    expect.equal(await countedOn(h, assistant.grant.id), before, 'replaying the reports leaves the original Grant ledger intact');
    return { discardedCharges, atReturn, counted, within, beyond: await buy(600) };
  },

  "an included call's estimate refused on its outer call's tally: passed on, rewrapped or swallowed by the outer handler": async ({ h, expect }) => {
    const hooks = hooksOf(h);
    const seen: Record<string, unknown> = {};
    const requestOf = async (id: string | null): Promise<{ tool: string; amount: number | null; cost: string | null; reason: string; covers: unknown } | null> => {
      if (id === null) return null;
      const { rows } = await h.pools.admin.query<{ tool: string; amount: string | null; cost: string | null; reason: string; covers: unknown }>(
        'SELECT tool, amount_micros::text AS amount, cost_description AS cost, reason, covers FROM approvals WHERE id = $1',
        [id],
      );
      const row = rows[0];
      return row === undefined ? null : { tool: row.tool, amount: row.amount === null ? null : Number(row.amount), cost: row.cost?.replace(/[0-9a-f]{6}$/, '<to>') ?? null, reason: row.reason, covers: row.covers };
    };
    const waitingTools = async (grantId: string): Promise<string[]> => {
      const { rows } = await h.pools.admin.query<{ tool: string }>(`SELECT tool FROM approvals WHERE principal_id = $1 AND status = 'waiting' ORDER BY created_at`, [grantId]);
      return rows.map((r) => r.tool);
    };
    type Mode = 'pass' | 'recode' | 'reword' | 'bare' | 'swallow' | 'other' | 'unrelated' | 'own-request' | 'deep' | 'crash';
    const order = async (mode: Mode, cap = 15_000) => {
      const assistant = h.assistant('Sam', { subAccount: 'Acme', spendingLeftMicros: cap });
      const driver = assistant.driver('mcp');
      const to = `Lumiere Fournitures ${randomUUID().slice(0, 6)}`;
      return { assistant, driver, to, input: { ownMicros: 10_000, payMicros: 30_000, to, onRefusal: mode } };
    };
    for (const mode of ['pass', 'recode', 'reword', 'bare', 'swallow', 'other', 'unrelated', 'own-request', 'deep', 'crash'] as const) {
      const { assistant, driver, to, input } = await order(mode, mode === 'other' ? 100_000 : 15_000);
      const out = await driver.call(ORDER, input);
      const approvalId = approvalIdOf(out);
      const counted = await countedOn(h, assistant.grant.id);
      const request = await requestOf(approvalId);
      const first = {
        said: said(out),
        asksAPerson: approvalId !== null,
        request,
        showed: request?.amount ?? null,
        waiting: (await waitingOf(h, assistant.grant.id)).length,
        waitingTools: await waitingTools(assistant.grant.id),
        paid: hooks.paid.filter((p) => p === to).length,
        spends: counted.spends,
        raises: counted.raises,
        why: out.ok ? null : out.error.message.replaceAll(assistant.grant.id, '<grant>'),
      };
      if (approvalId === null || mode === 'own-request') {
        seen[mode] = first;
        continue;
      }
      const ran = await untilRan(h, driver, ORDER, input, (id) => approve(h, expect, id, ADMIN));
      const after = await countedOn(h, assistant.grant.id);
      seen[mode] = { ...first, approved: { asked: ran.asked, final: ran.final, paid: hooks.paid.filter((p) => p === to).length, spends: after.spends, raises: after.raises, raisedBy: after.raisedBy, roomPastCap: after.roomPastCap } };
    }

    {
      const { assistant, driver, to, input } = await order('pass');
      const out = await driver.call(ORDER, input);
      const approvalId = approvalIdOf(out);
      if (approvalId === null) seen['failsFirst'] = { said: told(out) };
      else {
        await approve(h, expect, approvalId, ADMIN);
        hooks.failFirst = to;
        try {
          const again = await driver.call(ORDER, input, { approvalId });
          const counted = await countedOn(h, assistant.grant.id);
          seen['failsFirst'] = { said: said(again), paid: hooks.paid.filter((p) => p === to).length, spends: counted.spends, raises: counted.raises, raisedBy: counted.raisedBy };
        } finally {
          hooks.failFirst = null;
        }
      }
    }

    {
      const { assistant, driver, input } = await order('recode');
      const operationId = randomUUID();
      const once = await driver.call(ORDER, input, { operationId });
      const twice = await driver.call(ORDER, input, { operationId });
      seen['replayed'] = { said: [said(once), said(twice)], sameRequest: approvalIdOf(once) !== null && approvalIdOf(once) === approvalIdOf(twice), waiting: (await waitingOf(h, assistant.grant.id)).length };
    }
    return seen;
  },

  "a bulk send in which one Contact's send has an included payment refused and a later Contact's send fails for a reason of its own": async ({ h, expect }) => {
    const hooks = hooksOf(h);
    await funded(h, expect);
    const each = await eachText(h, expect);
    const set = await recipients(h, expect, 3);
    const [plain, refused, failing] = set.ids;
    if (plain === undefined || refused === undefined || failing === undefined) throw new Error('three recipients were asked for');
    const assistant = h.assistant('Sam', { subAccount: 'Acme', spendingLeftMicros: 5 * each + Math.floor(each / 2) });
    const from = h.fakes.sms.sent.length;
    hooks.probes.set(refused, 'refuse');
    hooks.probes.set(failing, 'fail');
    let id: string | null = null;
    try {
      const started = await call(assistant.driver('mcp'), R.BulkStart, { kind: 'contact', selection: { ids: set.ids }, action: SEND });
      if (!started.ok) return { started: told(started) };
      id = (started.data as { id: string }).id;
      const job = await untilJob(h, expect, rest(h, 'Sam'), id, (j) => j.status === 'waiting' || settled(j), 'the send of three ending or stopping');
      await h.engine?.settle();
      const results = new Map((job.results ?? []).map((r) => [r.recordId, [r.outcome, r.reason]]));
      const counted = await countedOn(h, assistant.grant.id);
      return {
        payment: hooks.probed[refused] ?? 'not asked',
        job: shapeOf(job),
        results: { plain: results.get(plain), refused: results.get(refused), failing: results.get(failing) },
        sent: sentCount(h, from, set.phones),
        waiting: (await waitingOf(h, assistant.grant.id)).length,
        raises: counted.raises,
      };
    } finally {
      hooks.probes.clear();
      if (id !== null) await stop(h, id);
    }
  },

  "the raise-settle definer called directly by each kind of principal: who lowers a Grant's raise, and what a lowered raise lets through": async ({ h, expect }) => {
    const hooks = hooksOf(h);
    const assistant = h.assistant('Sam', { subAccount: 'Acme', spendingLeftMicros: 20_000 });
    const driver = assistant.driver('mcp');
    const pay = (amountMicros: number) => driver.call(PAY, { amountMicros, to: `Garnier Outillage ${randomUUID().slice(0, 6)}` });
    expect.done(await pay(15_000), 'the first payment, within the cap');
    const second = { amountMicros: 15_000, to: `Garnier Outillage ${randomUUID().slice(0, 6)}` };
    const asked = await driver.call(PAY, second);
    const approvalId = approvalIdOf(asked);
    if (approvalId === null) throw new Error(`the second payment did not wait for a person: ${told(asked)}`);
    await approve(h, expect, approvalId, ADMIN);
    expect.done(await driver.call(PAY, second, { approvalId }), 'the approved payment');
    const given = await countedOn(h, assistant.grant.id);

    const raiseOf = async (grantId: string, approval: string): Promise<number | null> => {
      const { rows } = await h.pools.admin.query<{ amount: string }>(`SELECT amount_micros::text AS amount FROM platform_grant_spends WHERE grant_id = $1 AND kind = 'raise' AND key = 'approval:' || $2`, [grantId, approval]);
      return rows[0] === undefined ? null : Number(rows[0].amount);
    };
    const putBack = (micros: number) => h.pools.admin.query(`UPDATE platform_grant_spends SET amount_micros = $3 WHERE grant_id = $1 AND kind = 'raise' AND key = 'approval:' || $2`, [assistant.grant.id, approvalId, micros]);
    type Tenant = Parameters<Harness['db']['withTenantClient']>[0];
    const settle = (tenant: Tenant, grantId: string, approval: string, counted: number): Promise<string> =>
      h.db
        .withTenantClient(tenant, (c) => c.query('SELECT public.platform_grant_spend_raise_settle($1, $2::uuid, $3::bigint)', [grantId, approval, String(counted)]))
        .then(
          () => 'called',
          (e: unknown) => `refused (${String((e as { code?: string }).code ?? (e as Error).name)})`,
        );

    const sam = await h.tenant('Sam', 'Acme');
    const agent = (kind: 'connected-assistant' | 'in-app-assistant' | 'routine', grantId: string): Tenant => ({ ...sam, principal: { kind, id: grantId, onBehalfOf: uid(h, 'Sam') } });
    const operator = operatorIn(h, 'Acme', ['Acme'], { mode: 'change' });
    await operator.driver.call('contacts.list', {});
    const principals: [string, Tenant][] = [
      ["the Grant's own assistant", agent('connected-assistant', assistant.grant.id)],
      ['another Connected assistant', agent('connected-assistant', h.assistant('Sam', { subAccount: 'Acme' }).grant.id)],
      ['an in-app assistant', agent('in-app-assistant', h.inAppAssistant('Sam', { subAccount: 'Acme' }).grant.id)],
      ['a Routine', agent('routine', h.routine('Sam', { subAccount: 'Acme' }).grant.id)],
      ['a workflow AI step', { ...sam, principal: { kind: 'workflow-ai-step', id: `${randomUUID()}/${randomUUID()}` } }],
      ['Sam, a User in Acme', sam],
      ['an Admin of Birch, in Birch', await h.tenant(BIRCH_ADMIN, 'Birch')],
      ['a workflow', { ...sam, principal: { kind: 'workflow', id: randomUUID() } }],
      ["the platform's own job", { ...sam, principal: { kind: 'system', id: 'due-events' } }],
      ['an Operator', { ...sam, principal: { kind: 'operator', id: operator.id }, permissionVersion: 1 }],
      ['the Owner of another Account', await h.tenant(JUNIPER_OWNER, null)],
    ];
    const lowered: Record<string, [string, number | null]> = {};
    for (const [name, tenant] of principals) {
      await putBack(given.raisedBy);
      lowered[name] = [await settle(tenant, assistant.grant.id, approvalId, 0), await raiseOf(assistant.grant.id, approvalId)];
    }
    await putBack(given.raisedBy);
    const byAnother: [string, number | null][] = [];
    for (const counted of [9_000_000_000, -5_000, 0]) byAnother.push([await settle(sam, assistant.grant.id, approvalId, counted), await raiseOf(assistant.grant.id, approvalId)]);
    await putBack(given.raisedBy);
    const own = agent('connected-assistant', assistant.grant.id);
    const askedForMore = [await settle(own, assistant.grant.id, approvalId, 9_000_000_000), await raiseOf(assistant.grant.id, approvalId)];
    const askedForLessThanNothing = [await settle(own, assistant.grant.id, approvalId, -5_000), await raiseOf(assistant.grant.id, approvalId)];
    const withRaiseLowered = said(await pay(4_000));
    await putBack(given.raisedBy);
    const withRaiseAsLeft = said(await pay(4_000));

    const running = h.assistant('Sam', { subAccount: 'Acme', spendingLeftMicros: 1 });
    const input = { amountMicros: 7_000, to: `Garnier Outillage ${randomUUID().slice(0, 6)}` };
    const runningAsked = await running.driver('mcp').call(PAY, input);
    const runningApproval = approvalIdOf(runningAsked);
    if (runningApproval === null) throw new Error(`the payment past the cap did not wait for a person: ${told(runningAsked)}`);
    await approve(h, expect, runningApproval, ADMIN);
    const held = gate();
    const entered = hooks.entered;
    hooks.hold = held.wait;
    let midCall: unknown;
    try {
      const pending = running.driver('mcp').call(PAY, input, { approvalId: runningApproval });
      pending.catch(() => undefined);
      await poll(async () => (hooks.entered > entered ? true : null), 'the approved payment reaching its handler', 60_000);
      const seenMeanwhile = await raiseOf(running.grant.id, runningApproval);
      const tried = await settle(sam, running.grant.id, runningApproval, 0);
      held.open();
      const outcome = await pending;
      midCall = { seenMeanwhile, tried, outcome: said(outcome), raiseAfter: await raiseOf(running.grant.id, runningApproval), counted: await countedOn(h, running.grant.id) };
    } finally {
      held.open();
      hooks.hold = null;
    }
    return { given, lowered, byAnother, askedForMore, askedForLessThanNothing, withRaiseLowered, withRaiseAsLeft, midCall };
  },

  "an approved AI draft whose hold is charged lower after its call ended: what its approval leaves the Grant to spend": async ({ h, expect, given }) => {
    const hooks = hooksOf(h);
    await funded(h, expect);
    drain(h);
    const business = 'Fournier Plomberie';
    const cap = Number(given?.['cap'] ?? 1);
    const assistant = h.assistant('Sam', { subAccount: 'Acme', spendingLeftMicros: cap });
    const driver = assistant.driver('mcp');
    const asked = await call(driver, S.ProjectGenerate, twoPageSite(business));
    const approvalId = approvalIdOf(asked);
    if (approvalId === null) return { asked: told(asked) };
    const showed = (await shownBy(h, approvalId)).amount;
    await approve(h, expect, approvalId, ADMIN);
    const since = mark(h);
    const asking = gate();
    const page = (title: string) => pageOfAnswer(title, CONTACT);
    script(h, [outlineOf(business, TWO), { ...page('Home'), wait: asking.wait }, page('Home'), page('Contact'), page('Contact')]);
    let answeredCall = false;
    const pending = call(driver, S.ProjectGenerate, twoPageSite(business), { approvalId }).finally(() => {
      answeredCall = true;
    });
    try {
      await poll(async () => (answeredCall || textCalls(h, since).length >= 2 ? true : null), "the model being asked for Home's draft", 60_000);
      await h.clock.advance(41_000);
    } finally {
      asking.open();
    }
    const started = await pending;
    if (!started.ok) return { asked: said(asked), showed, started: told(started, approvalId) };
    const generation = (started.data as { generation: { id: string; status: string } | null }).generation;
    if (generation === null) return { asked: said(asked), showed, started: 'ok, with no draft' };
    const atCallEnd = await countedOn(h, assistant.grant.id);
    const end = generation.status === 'running' ? await orDiscard(h, generation.id, () => ended(h, expect, generation.id, 'the approved draft going on in the background')) : await read(h, expect, generation.id);
    drain(h);
    await settleUsage();
    await h.engine?.settle();
    const counted = await countedOn(h, assistant.grant.id);
    const amountMicros = given?.['pay'] === undefined ? Math.max(1_000, Math.min(50_000, counted.roomPastCap)) : Number(given['pay']);
    const to = `Fournier Sanitaire ${randomUUID().slice(0, 6)}`;
    const next = await driver.call(PAY, { amountMicros, to });
    const laterPayments: { amountMicros: number; outcome: string; paid: number }[] = [];
    if (given?.['remainingBudget'] === 'check') {
      for (const amount of [800, 1_000]) {
        const supplier = `Atelier Pelletier ${randomUUID().slice(0, 6)}`;
        const result = await driver.call(PAY, { amountMicros: amount, to: supplier });
        laterPayments.push({ amountMicros: amount, outcome: said(result), paid: hooks.paid.filter(p => p === supplier).length });
      }
    }
    return {
      asked: said(asked),
      showed,
      wentOnInBackground: generation.status === 'running',
      ended: [end.status, end.error],
      atCallEnd,
      counted,
      next: [said(next), amountMicros, hooks.paid.filter((p) => p === to).length],
      laterPayments,
    };
  },

  "a covered payment run in another Sub-account under an approved call: what its Grant counts, and what happens past the approved amount": async ({ h, expect }) => {
    const hooks = hooksOf(h);
    const decide = async (id: string): Promise<void> => {
      const decided = await done(expect, account(h, OWNER), R.ApprovalDecide, { id, decision: 'approve' }, 'the Owner approving the order');
      expect.equal(decided.status, 'approved', 'the order is approved');
    };
    const run = async (movesMicros?: number) => {
      const assistant = h.assistant(OWNER, { subAccount: null, spendingLeftMicros: 1 });
      const to = `Atelier Roux ${randomUUID().slice(0, 6)}`;
      const input = { subAccountId: sub(h, 'Acme'), ownMicros: 10_000, payMicros: 30_000, ...(movesMicros === undefined ? {} : { movesMicros }), to };
      const ran = await untilRan(h, assistant.driver('mcp'), ORDER_FOR, input, decide);
      const counted = await countedOn(h, assistant.grant.id);
      return { asked: ran.asked, final: ran.final, paid: hooks.paid.filter((p) => p === to).length, spends: counted.spends, raisedBy: counted.raisedBy, roomPastCap: counted.roomPastCap, waiting: (await waitingOf(h, assistant.grant.id)).length };
    };
    return { asEstimated: await run(), movingMore: await run(50_000) };
  },

  "an approved bulk send to 21 Contacts on a Grant with room for five: what goes, what the Grant counts and what the next text is answered": async ({ h, expect }) => {
    await funded(h, expect);
    const each = await eachText(h, expect);
    const set = await recipients(h, expect, 21);
    const cap = 5 * each + Math.floor(each / 2);
    const assistant = h.assistant('Sam', { subAccount: 'Acme', spendingLeftMicros: cap });
    const d = assistant.driver('mcp');
    const input = { kind: 'contact' as const, selection: { ids: set.ids }, action: SEND };
    const from = h.fakes.sms.sent.length;
    const asked = await call(d, R.BulkStart, input);
    const approvalId = approvalIdOf(asked);
    if (approvalId === null) return { asked: told(asked) };
    const showed = (await shownBy(h, approvalId)).amount;
    await approve(h, expect, approvalId, ADMIN);
    const started = await call(d, R.BulkStart, input, { approvalId });
    if (!started.ok) return { asked: said(asked), showed, started: told(started, approvalId) };
    const id = (started.data as { id: string }).id;
    try {
      await untilJob(h, expect, rest(h, 'Sam'), id, (j) => j.status === 'waiting' || settled(j), 'the approved send finishing or stopping');
      const job = await jobAfter(h, expect, id, 3);
      await h.engine?.settle();
      const counts = textsTo(h, from, set.phones);
      const counted = await countedOn(h, assistant.grant.id);
      const waiting = (await waitingOf(h, assistant.grant.id)).length;
      return {
        showedTexts: showed === null ? null : inTexts(showed, each),
        job: [job.status, job.waitingFor?.kind ?? null, job.notStarted, job.failed],
        sent: sentCount(h, from, set.phones),
        twice: [...counts.values()].filter((n) => n > 1).length,
        spendsInTexts: inTexts(counted.spends, each),
        raisedInTexts: inTexts(counted.raisedBy, each),
        leftInTexts: inTexts(cap + counted.raisedBy - counted.spends, each),
        waiting,
        next: await nextText(h, expect, d),
      };
    } finally {
      await stop(h, id);
    }
  },

  "a bulk send that stops at its Grant's cap and goes on once a person approves the rest: what its approval leaves the Grant to spend": async ({ h, expect, given }) => {
    await funded(h, expect);
    const remove = Number(given?.['remove'] ?? 0);
    const each = await eachText(h, expect);
    const set = await recipients(h, expect, 8);
    const cap = 3 * each + Math.floor(each / 2);
    const assistant = h.assistant('Sam', { subAccount: 'Acme', spendingLeftMicros: cap });
    const d = assistant.driver('mcp');
    const from = h.fakes.sms.sent.length;
    const started = await call(d, R.BulkStart, { kind: 'contact', selection: { ids: set.ids }, action: SEND });
    if (!started.ok) return { started: told(started) };
    const id = (started.data as { id: string }).id;
    try {
      const stopped = await untilJob(h, expect, rest(h, 'Sam'), id, (j) => j.status === 'waiting' || settled(j), 'the send stopping at the Grant cap');
      const sentAtCap = sentCount(h, from, set.phones);
      const requests = await waitingOf(h, assistant.grant.id);
      const approvalId = requests[0];
      if (approvalId === undefined) return { stopped: [stopped.status, stopped.waitingFor?.kind ?? null], sentAtCap, requests: 0 };
      const showed = (await shownBy(h, approvalId)).amount;
      await approve(h, expect, approvalId, ADMIN);
      const reached = textsTo(h, from, set.phones);
      const unsent = set.ids.filter((_, i) => !reached.has(set.phones[i] ?? ''));
      for (const contactId of unsent.slice(0, remove)) expect.done(await rest(h, ADMIN).call('contacts.delete', { id: contactId }), 'the Admin deleting a Contact not yet reached');
      const job = await jobAfter(h, expect, id);
      await h.engine?.settle();
      const counts = textsTo(h, from, set.phones);
      const counted = await countedOn(h, assistant.grant.id);
      const more: string[] = [];
      for (let i = 0; i < 7; i++) more.push((await nextText(h, expect, d))[0]);
      return {
        stopped: [stopped.status, stopped.waitingFor?.kind ?? null],
        sentAtCap,
        requests: requests.length,
        showedTexts: showed === null ? null : inTexts(showed, each),
        job: [job.status, job.waitingFor?.kind ?? null, job.notStarted, job.failed],
        sent: sentCount(h, from, set.phones),
        twice: [...counts.values()].filter((n) => n > 1).length,
        spendsInTexts: inTexts(counted.spends, each),
        raisedInTexts: inTexts(counted.raisedBy, each),
        leftInTexts: inTexts(cap + counted.raisedBy - counted.spends, each),
        moreWithNoPerson: more.filter((m) => m === 'ok').length,
        more,
      };
    } finally {
      await stop(h, id);
    }
  },

  "one call of a held turn waived alone: who may, whose calls, and what the turn then charges": async ({ h, expect }) => {
    await funded(h, expect);
    drain(h);
    await settleUsage();
    const harbor = h.world.account('Harbor').id;
    const acme = { accountId: harbor, subAccountId: sub(h, 'Acme') };
    const birch = { accountId: harbor, subAccountId: sub(h, 'Birch') };
    const schema = { type: 'object', properties: { headline: { type: 'string' } }, required: ['headline'] };
    const draftOn = (turnId: string, brief: string) => ({ tool: DRAFT, input: { brief, responseSchema: schema, turn: { id: turnId, maxCalls: 6 } } });
    const callIdOf = (a: Answer | undefined, what: string): string => {
      if (a === undefined || !a.ok) throw new Error(`${what}: no draft on a held turn (${JSON.stringify(a)})`);
      return (a.data as { callId: string }).callId;
    };
    const before = await aiUsage(h, expect);
    const turnA = `sites.studio:${randomUUID()}`;
    const turnB = `sites.studio:${randomUUID()}`;
    const turnC = `sites.studio:${randomUUID()}`;
    const a1 = callIdOf((await asStep(h, acme, [draftOn(turnA, 'A home page hero for a family plumber in Lyon.')]))[0], "Acme's first draft");
    const a2 = callIdOf((await asStep(h, acme, [draftOn(turnA, 'A services page hero for a family plumber in Lyon.')]))[0], "Acme's second draft");
    const b = callIdOf((await asStep(h, acme, [draftOn(turnB, 'A contact page hero for a family plumber in Lyon.')]))[0], "another run's draft in Acme");
    const c = callIdOf((await asStep(h, birch, [draftOn(turnC, 'A home page hero for a bakery in Nantes.')]))[0], "Birch's draft");
    const waive = (turnId: string, callId: string) => ({ tool: SETTLE, input: { turnId, charge: false, callId } });
    const keep = { tool: ANSWER, input: { id: randomUUID(), key: 'unit-1-draft-0-1', token: randomUUID(), answer: '{"title":"Home","sections":[]}' } };

    const sam = h.as('Sam', { subAccount: 'Acme' });
    const callers: [string, Driver][] = [
      ['Sam over REST', sam.driver('rest')],
      ['Sam over the CLI', sam.driver('cli')],
      ['an Admin over REST', rest(h, ADMIN)],
      ['the Owner over REST', rest(h, OWNER)],
      ["Sam's assistant over MCP", h.assistant('Sam', { subAccount: 'Acme' }).driver('mcp')],
    ];
    const direct: Record<string, [string, string]> = {};
    for (const [name, d] of callers) {
      const settledAlone = await d.call(SETTLE, waive(turnA, a1).input);
      const keptAlone = await d.call(ANSWER, keep.input);
      direct[name] = [said(settledAlone), said(keptAlone)];
    }

    const juniperSub = h.world.subAccounts.find((s) => s.accountId === h.world.account('Juniper').id);
    const nested = {
      anotherTurnsCall: answered((await asStep(h, acme, [waive(turnA, b)]))[0]),
      thisCallOnAnotherTurn: answered((await asStep(h, acme, [waive(turnB, a1)]))[0]),
      birchsCallOnAcmesTurn: answered((await asStep(h, acme, [waive(turnA, c)]))[0]),
      birchsCallOnBirchsTurnFromAcme: answered((await asStep(h, acme, [waive(turnC, c)]))[0]),
      acmesCallFromBirch: answered((await asStep(h, birch, [waive(turnA, a1)]))[0]),
      acmesCallFromAnotherAccount: juniperSub === undefined ? 'no Sub-account there' : answered((await asStep(h, { accountId: juniperSub.accountId, subAccountId: juniperSub.id }, [waive(turnA, a1)]))[0]),
      unknownCall: answered((await asStep(h, acme, [waive(turnA, randomUUID())]))[0]),
      chargedAlone: answered((await asStep(h, acme, [{ tool: SETTLE, input: { turnId: turnA, charge: true, callId: a1 } }]))[0]),
    };
    const afterAttacks = await callRows(h, [a1, a2, b, c]);
    const waivedByAttacks = [...afterAttacks.values()].filter((r) => r.waived).length;

    const ownWaive = answered((await asStep(h, acme, [waive(turnA, a1)]))[0]);
    const waivedTwice = answered((await asStep(h, acme, [waive(turnA, a1)]))[0]);
    const charge = answered((await asStep(h, acme, [{ tool: SETTLE, input: { turnId: turnA, charge: true } }]))[0]);
    await settleUsage();
    const charges = await textCharges(h, expect, before);
    const afterCharge = answered((await asStep(h, acme, [waive(turnA, a2)]))[0]);
    const rows = await callRows(h, [a1, a2, b, c]);
    await asStep(h, acme, [{ tool: SETTLE, input: { turnId: turnB, charge: false } }]);
    await asStep(h, birch, [{ tool: SETTLE, input: { turnId: turnC, charge: false } }]);
    return {
      direct,
      nested,
      waivedByAttacks,
      ownWaive,
      waivedTwice,
      charge,
      afterCharge,
      waived: { a1: rows.get(a1)?.waived, a2: rows.get(a2)?.waived, b: rows.get(b)?.waived, c: rows.get(c)?.waived },
      charges,
      cost: { a1: rows.get(a1)?.cost, a2: rows.get(a2)?.cost },
    };
  },

  "a lost step's answer whose keep call fails rather than being refused, and a made-up or lapsed claim token: what is kept and what is charged": async ({ h, expect }) => {
    const hooks = hooksOf(h);
    await funded(h, expect);
    await settleUsage();
    const before = await aiUsage(h, expect);
    const acme = { accountId: h.world.account('Harbor').id, subAccountId: sub(h, 'Acme') };
    const rescuing = gate();
    try {
      return await withLapsedStep(h, expect, 'Delmas Plomberie', { ...review(HOME), wait: rescuing.wait }, async ({ g, since, old, late }) => {
        const raised = secondWorker(h).raiseDue();
        raised.catch(() => undefined);
        await poll(async () => (textCalls(h, since).length >= 4 ? true : null), "the rescue asking the model for Home's review itself", 60_000);
        const taken = await leaseOf(h, g.id);
        const rescuer = taken.token;
        if (rescuer === null || rescuer === old) throw new Error(`the rescue holds no claim of its own: ${JSON.stringify(taken)}`);
        const forged = 'Home, as a made-up claim would have it';
        const keep = (token: string, key: string) => ({ tool: ANSWER, input: { id: g.id, key, token, answer: forged } });
        const madeUp = answered((await asStep(h, acme, [keep(randomUUID(), 'unit-1-review-0-1')]))[0]);
        const lapsed = answered((await asStep(h, acme, [keep(old, 'unit-1-review-0-2')]))[0]);
        const keptNow = (await leaseOf(h, g.id)).answers;
        const shown = JSON.stringify(await read(h, expect, g.id));
        const tokenShown = shown.includes(old) || shown.includes(rescuer);
        const failedBefore = hooks.answersFailed;
        hooks.failAnswerFor = old;
        late.open();
        await poll(async () => (hooks.answersFailed > failedBefore ? true : null), "the stalled step's keep call failing", 60_000);
        await sleep(4_000);
        rescuing.open();
        await raised;
        const end = await ended(h, expect, g.id, 'the run its rescue took over');
        await settleUsage();
        const calls = await turnCalls(h, g.id);
        const charges = await textCharges(h, expect, before);
        const live = calls.filter((x) => !x.waived);
        return {
          madeUp,
          lapsed,
          keptNow,
          tokenShown,
          keepCallsFailed: hooks.answersFailed - failedBefore,
          ended: [end.status, end.error],
          modelAnswers: calls.length,
          charged: live.length,
          waived: calls.length - live.length,
          openTurns: calls.filter((x) => x.open).length,
          textCharges: charges.length,
          billedWhatTheChargedCallsCost: Math.abs(charges.reduce((x, y) => x + y, 0) - live.reduce((x, y) => x + y.cost, 0)) <= live.length,
        };
      });
    } finally {
      rescuing.open();
      hooks.failAnswerFor = null;
    }
  },

  "a picture made by a step that lost its lease: what the draft keeps and what Acme is charged": async ({ h, expect }) => {
    await funded(h, expect);
    await settleUsage();
    drain(h);
    const business = 'Chevalier Plomberie';
    const before = await aiUsage(h, expect);
    const filesBefore = await imageFiles(h);
    const since = mark(h);
    const provider = h.fakes.ai.provider as unknown as { generate: (request: { kind?: string }) => Promise<unknown> };
    const original = provider.generate;
    const late = gate();
    let pictureAsks = 0;
    provider.generate = (request) => {
      if ((request.kind ?? 'text') !== 'image') return original.call(provider, request);
      pictureAsks++;
      return pictureAsks === 1 ? late.wait.then(() => original.call(provider, request)) : original.call(provider, request);
    };
    const stall = stalledRenewals(h);
    script(h, twoPages(business));
    try {
      const asked = await done(expect, rest(h, 'Sam'), S.ProjectGenerate, twoPageSite(business), `Sam drafting ${business}'s website`);
      const id = asked.generation?.id;
      if (id === undefined || asked.generation?.status !== 'running') throw new Error(`the pictured draft did not go on in the background: ${JSON.stringify(asked).slice(0, 600)}`);
      return await orDiscard(h, id, async () => {
        await poll(async () => (pictureAsks >= 1 ? true : null), 'the background step asking for its picture', 60_000);
        const claimed = await leaseOf(h, id);
        if (claimed.token === null) throw new Error(`the step making the picture holds no claim: ${JSON.stringify(claimed)}`);
        const old = claimed.token;
        await poll(async () => {
          const now = await leaseOf(h, id);
          return now.until !== null && now.until < h.clock.now() && now.due === true ? true : null;
        }, "the stalled picture step's lease lapsing and its rescue coming due", 60_000);
        expect.ok(stall.held() >= 1, `given renewals the step sent that never landed (${stall.held()})`);
        const worker = secondWorker(h);
        const end = await poll(async () => {
          const now = await read(h, expect, id);
          if (now.status !== 'running') return now;
          await worker.raiseDue();
          await sleep(100);
          return null;
        }, 'the rescue making the picture and finishing the draft', 120_000);
        const takenOver = (await leaseOf(h, id)).token !== old;
        await settleUsage();
        const beforeLate = { charges: pictures(newSince(await aiUsage(h, expect), before)).length, files: (await imageFiles(h)) - filesBefore };
        late.open();
        await poll(async () => ((await imageFiles(h)) - filesBefore > beforeLate.files ? true : null), "the stalled step's picture landing", 30_000).catch(() => undefined);
        await sleep(4_000);
        await settleUsage();
        const afterLate = { charges: pictures(newSince(await aiUsage(h, expect), before)).length, files: (await imageFiles(h)) - filesBefore };
        return { ended: [end.status, end.error], takenOver, pictureAsks, textAsks: textCalls(h, since).length, notes: end.notes, beforeLate, afterLate };
      });
    } finally {
      late.open();
      stall.restore();
      provider.generate = original;
      drain(h);
    }
  },

  "an approved bulk send still open, and paid calls under the same Grant meanwhile: how many go with no person": async ({ h, expect, given }) => {
    await funded(h, expect);
    const open = given?.['open'] ?? 'scheduled';
    const n = Number(given?.['calls'] ?? 8);
    const remove = Number(given?.['remove'] ?? 0);
    const when = given?.['when'] ?? 'open';
    const each = await eachText(h, expect);
    const set = await recipients(h, expect, 21);
    const cap = 5 * each + Math.floor(each / 2);
    const assistant = h.assistant('Sam', { subAccount: 'Acme', spendingLeftMicros: cap });
    const d = assistant.driver('mcp');
    const shape = open === 'window' ? { window: shutWindow(h) } : open === 'batched' ? { batch: { size: 5, everyMinutes: 1440 } } : { startAt: new Date(h.clock.now() + DAY).toISOString() };
    const from = h.fakes.sms.sent.length;
    const started = await approvedStart(h, expect, d, { kind: 'contact', selection: { ids: set.ids }, action: SEND, ...shape });
    if ('asked' in started) return started;
    const { id, approvalId, showed } = started;
    try {
      if (open === 'paused') expect.done(await rest(h, ADMIN).call('records.bulk.pause', { id }), 'an Admin pausing the approved send');
      if (open === 'window' || open === 'batched') await untilJob(h, expect, rest(h, 'Sam'), id, (j) => j.status === 'waiting' || settled(j), 'the approved send waiting');
      const read = await rest(h, 'Sam').call('records.bulk.get', { id });
      const asOpen = (read.ok ? read.data : { status: told(read) }) as { status: string; waitingFor?: { kind: string } | null };
      const sentWhileOpen = sentCount(h, from, set.phones);
      const raiseWhileOpen = await raiseFor(h, assistant.grant.id, approvalId);
      const reached = textsTo(h, from, set.phones);
      const unsent = set.ids.filter((_, i) => !reached.has(set.phones[i] ?? ''));
      for (const contactId of unsent.slice(0, remove)) expect.done(await rest(h, ADMIN).call('contacts.delete', { id: contactId }), 'an Admin deleting a Contact not yet reached');
      const meanwhile = when === 'open' ? await textsBy(h, expect, d, n) : [];
      if (given?.['fail'] === 'yes') smsFake(h).failNext({ code: '30007', message: 'Message filtered by the carrier' });
      if (given?.['run'] === 'yes') await later(h, DAY + MINUTE);
      else await stop(h, id);
      const job = await jobAfter(h, expect, id);
      if (!settled(job)) await stop(h, id);
      const ended = (await keptOf(h, id)).status;
      const raiseSettled = await untilRaiseSettled(h, id);
      const counts = textsTo(h, from, set.phones);
      const kept = await keptOf(h, id);
      const raiseAfter = (await raiseFor(h, assistant.grant.id, approvalId)) ?? 0;
      const countedAtEnd = await countedOn(h, assistant.grant.id);
      const afterwards = when === 'ended' ? await textsBy(h, expect, d, n) : [];
      return {
        open,
        showedTexts: inTexts(showed, each),
        raiseWhileOpenInTexts: raiseWhileOpen === null ? null : inTexts(raiseWhileOpen, each),
        asOpen: [asOpen.status, asOpen.waitingFor?.kind ?? null],
        sentWhileOpen,
        meanwhile,
        withNoPerson: meanwhile.filter((m) => m === 'ok').length,
        job: shapeOf(job),
        ended,
        sent: sentCount(h, from, set.phones),
        twice: [...counts.values()].filter((c) => c > 1).length,
        waiting: (await waitingOf(h, assistant.grant.id)).length,
        raiseSettled,
        raiseAfterInTexts: inTexts(raiseAfter, each),
        countedByItsTextsInTexts: inTexts(kept.counted, each),
        raisePastItsTexts: raiseAfter - kept.counted,
        failedAtTheCarrier: job.failed,
        roomPastCapAtEndInTexts: inTexts(countedAtEnd.roomPastCap, each),
        afterwards,
        afterwardsWithNoPerson: afterwards.filter((m) => m === 'ok').length,
      };
    } finally {
      await stop(h, id);
    }
  },

  "an approved bulk send whose starter can no longer work in its Sub-account when it comes due, and texts once they can again: what its raise leaves on the Grant": async ({ h, expect }) => {
    await funded(h, expect);
    const each = await eachText(h, expect);
    const set = await recipients(h, expect, 21);
    const cap = 5 * each + Math.floor(each / 2);
    const assistant = h.assistant('Sam', { subAccount: 'Acme', spendingLeftMicros: cap });
    const d = assistant.driver('mcp');
    const from = h.fakes.sms.sent.length;
    const started = await approvedStart(h, expect, d, { kind: 'contact', selection: { ids: set.ids }, action: SEND, startAt: new Date(h.clock.now() + HOUR).toISOString() });
    if ('asked' in started) return started;
    const { id, approvalId, showed } = started;
    const reach = async (names: string[]): Promise<string> => said(await owner(h).call('users.reach.set', { userId: uid(h, 'Sam'), reach: { subAccountIds: names.map((name) => sub(h, name)) } }));
    const reachSet: string[] = [];
    let ended: Awaited<ReturnType<typeof keptOf>> | null = null;
    let raiseAtEnd: number | null = null;
    try {
      reachSet.push(await reach(['Cedar']));
      await later(h, HOUR + MINUTE);
      ended = await poll(
        async () => {
          await h.engine?.settle();
          const now = await keptOf(h, id);
          return now.status !== 'finished' && now.status !== 'cancelled' ? null : now.raisePending ? null : now;
        },
        'the send ending for a starter who no longer reaches Acme, and its raise being settled',
        60_000,
      ).catch(() => keptOf(h, id));
      raiseAtEnd = await raiseFor(h, assistant.grant.id, approvalId);
    } finally {
      reachSet.push(await reach(['Acme']));
    }
    if (ended === null) throw new Error('the send was never read after its start time passed');
    try {
      const texts: string[] = [];
      for (let i = 0; i < 8; i++) texts.push((await nextText(h, expect, d))[0]);
      const counted = await countedOn(h, assistant.grant.id);
      return {
        showedTexts: inTexts(showed, each),
        reachSet,
        ended: [ended.status, ended.raisePending],
        sent: sentCount(h, from, set.phones),
        raiseAtEndInTexts: raiseAtEnd === null ? null : inTexts(raiseAtEnd, each),
        countedByItsTexts: ended.counted,
        texts,
        withNoPerson: texts.filter((t) => t === 'ok').length,
        spendsInTexts: inTexts(counted.spends, each),
        raisedInTexts: inTexts(counted.raisedBy, each),
      };
    } finally {
      await stop(h, id);
    }
  },

  "an approved bulk send cancelled by a person, and texts by its assistant before the runner's next pass: what the cancel leaves as room past the cap": async ({ h, expect }) => {
    await funded(h, expect);
    const each = await eachText(h, expect);
    const set = await recipients(h, expect, 21);
    const others = await recipients(h, expect, 8);
    const number = await channelAccount(h, expect, 'Acme main number');
    const cap = 5 * each + Math.floor(each / 2);
    const assistant = h.assistant('Sam', { subAccount: 'Acme', spendingLeftMicros: cap });
    const d = assistant.driver('mcp');
    const started = await approvedStart(h, expect, d, { kind: 'contact', selection: { ids: set.ids }, action: SEND, startAt: new Date(h.clock.now() + DAY).toISOString() });
    if ('asked' in started) return started;
    const { id, approvalId, showed } = started;
    const sam = await h.tenant('Sam', 'Acme');
    const asAssistant = { ...sam, principal: { kind: 'connected-assistant' as const, id: assistant.grant.id, onBehalfOf: uid(h, 'Sam') } };
    const code = (out: { ok: true } | { ok: false; error: { code: string } }): string => (out.ok ? 'ok' : out.error.code);
    type Answered = Awaited<ReturnType<typeof h.runtime.run>>;
    const within = (work: Promise<Answered>): Promise<Answered | null> =>
      Promise.race([work, new Promise<null>((resolve) => setTimeout(() => resolve(null), 20_000).unref())]);
    const holder = await h.pools.admin.connect();
    let cancelled = 'not asked';
    let raiseInWindow: number | null = null;
    let waitedOnTheRow: Promise<Answered> | null = null;
    const texts: string[] = [];
    try {
      await holder.query('BEGIN');
      await holder.query(`SELECT 1 FROM platform_grant_spends WHERE grant_id = $1 AND kind = 'raise' AND key = 'approval:' || $2 FOR UPDATE`, [assistant.grant.id, approvalId]);
      const cancelling = h.runtime.run(R.BulkCancel.name, { id }, { tenant: sam, surface: 'rest', operationId: randomUUID() });
      const cancel = await within(cancelling);
      if (cancel === null) waitedOnTheRow = cancelling;
      else {
        cancelled = code(cancel);
        raiseInWindow = await raiseFor(h, assistant.grant.id, approvalId);
        for (const contactId of others.ids) {
          const body = fresh('Your appointment is confirmed for Friday at ten');
          const sending = h.runtime.run(V.Send.name, { contactId, channel: 'sms', channelAccountId: number.id, body }, { tenant: asAssistant, surface: 'mcp', operationId: randomUUID() });
          const sent = await within(sending);
          if (sent === null) {
            waitedOnTheRow = sending;
            break;
          }
          texts.push(code(sent));
        }
      }
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      holder.release();
    }
    const windowHeld = waitedOnTheRow === null;
    if (waitedOnTheRow !== null) {
      const late = code(await waitedOnTheRow);
      if (cancelled === 'not asked') cancelled = late;
    }
    const raiseSettled = await untilRaiseSettled(h, id);
    const raiseAfter = await raiseFor(h, assistant.grant.id, approvalId);
    const counted = await countedOn(h, assistant.grant.id);
    return {
      showedTexts: inTexts(showed, each),
      windowHeld,
      cancelled,
      status: (await keptOf(h, id)).status,
      raiseInWindowInTexts: raiseInWindow === null ? null : inTexts(raiseInWindow, each),
      texts,
      withNoPerson: texts.filter((t) => t === 'ok').length,
      raiseSettled,
      raiseAfter,
      spendsInTexts: inTexts(counted.spends, each),
    };
  },

  "an approved bulk send started again with the same operation id, and with its used approval under a new one: how many sends and raises": async ({ h, expect }) => {
    await funded(h, expect);
    const set = await recipients(h, expect, 21);
    const assistant = h.assistant('Sam', { subAccount: 'Acme', spendingLeftMicros: 1 });
    const d = assistant.driver('mcp');
    const input = { kind: 'contact', selection: { ids: set.ids }, action: SEND, startAt: new Date(h.clock.now() + DAY).toISOString() };
    const operationId = randomUUID();
    const started = await approvedStart(h, expect, d, input, operationId);
    if ('asked' in started) return started;
    const ids = new Set([started.id]);
    try {
      const again = await d.call(R.BulkStart.name, input, { approvalId: started.approvalId, operationId });
      const anew = await d.call(R.BulkStart.name, input, { approvalId: started.approvalId });
      for (const out of [again, anew]) if (out.ok) ids.add((out.data as { id: string }).id);
      const { rows } = await h.pools.admin.query<{ n: string }>('SELECT count(*)::text AS n FROM bulk_jobs WHERE principal_id = $1', [assistant.grant.id]);
      const counted = await countedOn(h, assistant.grant.id);
      for (const id of ids) await stop(h, id);
      const raiseSettled = await untilRaiseSettled(h, started.id);
      return {
        showed: started.showed,
        again: [said(again), again.ok ? (again.data as { id: string }).id === started.id : null],
        anew: [said(anew), anew.ok ? (anew.data as { id: string }).id === started.id : null],
        sends: Number(rows[0]?.n ?? 0),
        raises: counted.raises,
        raisedBy: counted.raisedBy,
        raiseSettled,
        raisedAfterCancel: (await countedOn(h, assistant.grant.id)).raisedBy,
      };
    } finally {
      for (const id of ids) await stop(h, id);
    }
  },

  "two approved bulk sends open at once on one Grant, the one approved second going first: what each has to spend, and what each leaves": async ({ h, expect }) => {
    await funded(h, expect);
    const each = await eachText(h, expect);
    const firstSet = await recipients(h, expect, 21);
    const secondSet = await recipients(h, expect, 21);
    const cap = 5 * each + Math.floor(each / 2);
    const assistant = h.assistant('Sam', { subAccount: 'Acme', spendingLeftMicros: cap });
    const d = assistant.driver('mcp');
    const at = (ms: number) => new Date(h.clock.now() + ms).toISOString();
    const first = await approvedStart(h, expect, d, { kind: 'contact', selection: { ids: firstSet.ids }, action: SEND, startAt: at(2 * HOUR) });
    if ('asked' in first) return { first };
    const second = await approvedStart(h, expect, d, { kind: 'contact', selection: { ids: secondSet.ids }, action: SEND, startAt: at(HOUR) });
    const ids = 'asked' in second ? [first.id] : [first.id, second.id];
    try {
      if ('asked' in second) return { second };
      const bothApproved = await countedOn(h, assistant.grant.id);
      const from = h.fakes.sms.sent.length;
      await later(h, HOUR + MINUTE);
      const secondJob = await jobAfter(h, expect, second.id);
      await later(h, HOUR);
      const firstJob = await jobAfter(h, expect, first.id);
      const sent = { first: sentCount(h, from, firstSet.phones), second: sentCount(h, from, secondSet.phones) };
      const twice = [...textsTo(h, from, [...firstSet.phones, ...secondSet.phones]).values()].filter((c) => c > 1).length;
      const waiting = (await waitingOf(h, assistant.grant.id)).length;
      for (const id of ids) await stop(h, id);
      const settledBoth = [await untilRaiseSettled(h, first.id), await untilRaiseSettled(h, second.id)];
      const past = async (job: { id: string; approvalId: string }) => ((await raiseFor(h, assistant.grant.id, job.approvalId)) ?? 0) - (await keptOf(h, job.id)).counted;
      return {
        showedTexts: [inTexts(first.showed, each), inTexts(second.showed, each)],
        raisesOnceBothApproved: bothApproved.raises,
        raisedOnceBothApprovedInTexts: inTexts(bothApproved.raisedBy, each),
        raiseOf: { first: await raiseFor(h, assistant.grant.id, first.approvalId), second: await raiseFor(h, assistant.grant.id, second.approvalId) },
        jobs: { first: shapeOf(firstJob), second: shapeOf(secondJob) },
        sent,
        twice,
        waiting,
        settledBoth,
        raisePastItsTexts: { first: await past(first), second: await past(second) },
      };
    } finally {
      for (const id of ids) await stop(h, id);
    }
  },

  "an approved send's approval named as forApproval on a call of the assistant's own: in its input, a header or MCP _meta": async ({ h, expect }) => {
    await funded(h, expect);
    const set = await recipients(h, expect, 21);
    const assistant = h.assistant('Sam', { subAccount: 'Acme', spendingLeftMicros: 1 });
    const d = assistant.driver('mcp');
    const started = await approvedStart(h, expect, d, { kind: 'contact', selection: { ids: set.ids }, action: SEND, startAt: new Date(h.clock.now() + DAY).toISOString() });
    if ('asked' in started) return started;
    const { id, approvalId, showed } = started;
    try {
      const number = await channelAccount(h, expect, 'Acme main number');
      const others = await recipients(h, expect, 4);
      const from = h.fakes.sms.sent.length;
      const text = (i: number) => ({ contactId: others.ids[i] ?? '', channel: 'sms', channelAccountId: number.id, body: fresh('Your appointment is confirmed for Friday at ten') });
      const raw = async (params: Record<string, unknown>, headers: Record<string, string> = {}): Promise<string> => {
        const token = (await assistant.token('mcp')) ?? '';
        const response = await h.fetch(`https://${assistant.host}/mcp`, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json', ...headers },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params }),
        });
        const reply = (await response.json()) as { error?: { message: string }; result?: { isError?: boolean; structuredContent?: { error?: { code: string } } } };
        if (reply.error) return `rpc: ${reply.error.message}`;
        return reply.result?.isError === true ? (reply.result.structuredContent?.error?.code ?? '?') : 'ok';
      };
      const answered = {
        alone: said(await d.call(V.Send.name, text(0))),
        input: said(await d.call(V.Send.name, { ...text(1), forApproval: approvalId })),
        headers: await raw({ name: 'conversations_send', arguments: text(2) }, { 'For-Approval': approvalId, 'X-For-Approval': approvalId, forApproval: approvalId }),
        meta: await raw({ name: 'conversations_send', arguments: text(3), _meta: { forApproval: approvalId } }),
      };
      await h.engine?.settle();
      const counted = await countedOn(h, assistant.grant.id);
      return { answered, sent: sentCount(h, from, others.phones), spends: counted.spends, raise: await raiseFor(h, assistant.grant.id, approvalId), showed };
    } finally {
      await stop(h, id);
    }
  },

  "an approved bulk send whose starter is removed mid-send: what its raise leaves on the Grant once the send ends": async ({ h, expect }) => {
    await funded(h, expect);
    const each = await eachText(h, expect);
    const set = await recipients(h, expect, 21);
    const assistant = h.assistant('Kim', { subAccount: 'Acme', spendingLeftMicros: 5 * each + Math.floor(each / 2) });
    const d = assistant.driver('mcp');
    const admin = rest(h, ADMIN);
    const from = h.fakes.sms.sent.length;
    const started = await approvedStart(h, expect, d, { kind: 'contact', selection: { ids: set.ids }, action: SEND, batch: { size: 5, everyMinutes: 1440 } });
    if ('asked' in started) return started;
    const { id, approvalId, showed } = started;
    const kim = uid(h, 'Kim');
    const people: string[] = [];
    let ended: Awaited<ReturnType<typeof keptOf>> | null = null;
    let sentBefore = 0;
    try {
      await untilJob(h, expect, admin, id, (j) => j.status === 'waiting' || settled(j), 'the first batch of 5 going');
      sentBefore = sentCount(h, from, set.phones);
      people.push(said(await owner(h).call('users.remove', { userId: kim })));
      await later(h, DAY + MINUTE);
      ended = await poll(
        async () => {
          await h.engine?.settle();
          const now = await keptOf(h, id);
          return now.status !== 'finished' && now.status !== 'cancelled' ? null : now.raisePending ? null : now;
        },
        'the send ending for a starter who was removed, and its raise being settled',
        60_000,
      ).catch(() => keptOf(h, id));
    } finally {
      people.push(said(await owner(h).call('users.restore', { userId: kim })));
    }
    if (ended === null) throw new Error('the send was never read after its next batch came due');
    try {
      const raiseAtEnd = (await raiseFor(h, assistant.grant.id, approvalId)) ?? 0;
      const texts: string[] = [];
      for (let i = 0; i < 8; i++) texts.push((await nextText(h, expect, d))[0]);
      return {
        showedTexts: inTexts(showed, each),
        people,
        sentBefore,
        ended: [ended.status, ended.raisePending],
        sent: sentCount(h, from, set.phones),
        raiseAtEndInTexts: inTexts(raiseAtEnd, each),
        countedByItsTextsInTexts: inTexts(ended.counted, each),
        raisePastItsTexts: raiseAtEnd - ended.counted,
        texts,
        withNoPerson: texts.filter((t) => t === 'ok').length,
      };
    } finally {
      await call(admin, R.BulkCancel, { id }).catch(() => undefined);
      await h.engine?.settle();
    }
  },
};

export default checks;
