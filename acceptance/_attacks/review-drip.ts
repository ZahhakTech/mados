// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { BrowserPage } from '../../tests/src/browser.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import * as C from '../contracts/contacts.ts';
import { texted } from '../_support/messaging.ts';
import { DAY, HOUR, pass } from '../_support/marketing.ts';
import { ADMIN, OWNER, done, ident, poll, rest } from '../_support/steps.ts';
import { ask, readyToAsk, smsTo } from '../reputation/helpers.ts';

const WAIT = 20_000;

interface Person {
  id: string;
  name: string;
  phone: string;
}

interface Result {
  recordId: string;
  outcome: string;
  reason: string | null;
}

interface Job {
  id: string;
  status: string;
  total: number;
  done: number;
  skipped: number;
  failed: number;
  startAt?: string | null;
  batch?: { size: number; everyMinutes: number } | null;
  results?: Result[];
}

async function people(h: Harness, expect: Expect, n: number, first: string): Promise<{ last: string; list: Person[] }> {
  const last = `Drip${randomUUID().slice(0, 6)}`;
  const list: Person[] = [];
  const block = String(first.charCodeAt(0) % 100).padStart(2, '0');
  for (let i = 0; i < n; i++) {
    const phone = ident(h, `+12025${block}81${String(i).padStart(2, '0')}`);
    const made = await done(expect, rest(h, OWNER), C.ContactCreate, { firstName: `${first}${i + 1}`, lastName: last, phone }, `adding ${first}${i + 1} ${last}`);
    list.push({ id: made.id, name: `${first}${i + 1} ${last}`, phone });
  }
  return { last, list };
}

async function picked(h: Harness, last: string, list: readonly Person[]): Promise<BrowserPage> {
  const browser = await h.browser();
  const page = await browser.page({ as: ADMIN, subAccount: 'Acme' });
  await page.goto(browser.path('Acme', 'contacts'));
  await page.getByTestId('list-search').waitFor({ state: 'visible', timeout: WAIT });
  await page.getByTestId('list-search').fill(last);
  await poll(async () => {
    const rows = await page.getByTestId('record-row').allInnerTexts();
    return rows.length === list.length && rows.every((r) => r.includes(last)) ? true : null;
  }, `the list showing only the ${list.length} Contacts named ${last}`, WAIT);
  for (const p of list) await page.getByRole('checkbox', { name: `Select ${p.name}` }).check({ timeout: WAIT });
  return page;
}

async function reviewDialog(page: BrowserPage, n: number) {
  await page.getByTestId('bulk-more').click();
  await page.getByTestId('bulk-request-review').click();
  const dialog = page.getByTestId('bulk-dialog');
  const preview = dialog.getByTestId('bulk-preview');
  await preview.waitFor({ state: 'visible', timeout: WAIT });
  const said = ((await preview.innerText()) ?? '').replace(/\s+/g, ' ');
  if (!new RegExp(`\\b${n}\\b`).test(said)) throw new Error(`the dialog asks about other than the ${n} Contacts ticked: ${said}`);
  return dialog;
}

async function jobOf(h: Harness, id: string): Promise<Job> {
  const got = await rest(h, ADMIN).call('records.bulk.get', { id, results: true });
  if (!got.ok) throw new Error(`reading bulk job ${id}: ${got.error.code} ${got.error.message}`);
  return got.data as Job;
}

async function reached(h: Harness, id: string, n: number, what: string): Promise<Job> {
  try {
    return await poll(async () => {
      const j = await jobOf(h, id);
      return j.done + j.skipped + j.failed >= n ? j : null;
    }, what, 60_000);
  } catch (error) {
    const j = await jobOf(h, id);
    const listed = await rest(h, ADMIN).call('records.bulk.list', {});
    const others = listed.ok ? (listed.data as { jobs: { id: string; status: string; total: number; done: number; waitingFor?: unknown }[] }).jobs.map((o) => `${o.id.slice(-6)} ${o.status} ${o.done}/${o.total} ${JSON.stringify(o.waitingFor ?? null)}`) : [];
    throw new Error(`${(error as Error).message}: the job ${JSON.stringify({ status: j.status, total: j.total, done: j.done, skipped: j.skipped, failed: j.failed, waitingFor: (j as { waitingFor?: unknown }).waitingFor ?? null })}; Acme's bulk jobs: ${others.join(' | ')}`);
  }
}

const dealt = (j: Job) => j.done + j.skipped + j.failed;

async function started(page: BrowserPage, dialog: ReturnType<BrowserPage['getByTestId']>): Promise<{ id: string; said: string; dripStarted: string | null }> {
  const answer = page.waitForResponse((r) => r.request().method() === 'POST' && /\/bulk\/start/.test(new URL(r.url()).pathname), { timeout: WAIT });
  await dialog.getByTestId('bulk-confirm').click();
  const body = (await (await answer).json()) as { data?: { id?: string }; id?: string };
  const id = body.data?.id ?? body.id;
  if (!id) throw new Error(`records.bulk.start answered no job: ${JSON.stringify(body).slice(0, 300)}`);
  const note = dialog.getByTestId('bulk-drip-started');
  const dripStarted = await note.waitFor({ state: 'visible', timeout: WAIT }).then(() => note.innerText(), () => null);
  const said = ((await dialog.innerText().catch(() => '')) ?? '').replace(/\s+/g, ' ').trim();
  return { id, said, dripStarted };
}

const checks: AttackChecks = {
  async 'five Contacts asked gradually, one a day from now'({ h, expect }) {
    await readyToAsk(h, expect);
    const { last, list } = await people(h, expect, 5, 'Dana');
    const page = await picked(h, last, list);
    try {
      const dialog = await reviewDialog(page, 5);
      await dialog.getByTestId('bulk-drip-on').click();
      await dialog.getByTestId('bulk-drip-size').fill('1');
      await dialog.getByTestId('bulk-drip-every').fill('1');
      const summary = ((await dialog.getByTestId('bulk-drip').innerText()) ?? '').replace(/\s+/g, ' ').trim();
      const sent = new Promise<Record<string, unknown>>((resolve) => {
        page.on('request', (r) => {
          if (r.method() === 'POST' && /\/bulk\/start/.test(new URL(r.url()).pathname)) resolve((r.postDataJSON() ?? {}) as Record<string, unknown>);
        });
      });
      const start = await started(page, dialog);
      const asked = await sent;
      const days: number[] = [dealt(await reached(h, start.id, 1, 'the first batch, at once'))];
      const first = (await jobOf(h, start.id)).results ?? [];
      const waiting = list.filter((p) => !first.some((r) => r.recordId === p.id && r.outcome !== 'not-started'));
      const [stopper, askedAlone] = waiting;
      if (!stopper || !askedAlone) throw new Error(`fewer than two Contacts were left after the first batch: ${JSON.stringify(first)}`);
      await texted(h, expect, { id: stopper.id, phone: stopper.phone }, 'STOP');
      const alone = await ask(h, expect, askedAlone.id);
      const stopMark = h.fakes.sms.sent.length;
      for (let day = 2; day <= 5; day++) {
        await pass(h, DAY);
        days.push(dealt(await reached(h, start.id, day, `day ${day}'s batch`)));
      }
      const end = await jobOf(h, start.id);
      return {
        summary,
        said: start.said,
        dripStarted: start.dripStarted,
        asked: { batch: asked['batch'] ?? null, startAt: asked['startAt'] ?? null },
        days,
        job: { status: end.status, total: end.total, batch: end.batch ?? null },
        results: Object.fromEntries((end.results ?? []).map((r) => [r.recordId, { outcome: r.outcome, reason: r.reason }])),
        ids: { stopper: stopper.id, askedAlone: askedAlone.id, all: list.map((p) => p.id) },
        aloneStatus: alone.status,
        toStopperAfter: smsTo(h, stopMark, stopper.phone).length,
        toAskedAloneAfter: smsTo(h, stopMark, askedAlone.phone).length,
      };
    } finally {
      await page.context().close().catch(() => undefined);
    }
  },

  async 'four Contacts asked gradually, two every 12 hours from tomorrow'({ h, expect }) {
    await readyToAsk(h, expect);
    const { last, list } = await people(h, expect, 4, 'Eli');
    const page = await picked(h, last, list);
    try {
      const dialog = await reviewDialog(page, 4);
      await dialog.getByTestId('bulk-drip-on').click();
      await dialog.getByTestId('bulk-drip-size').fill('2');
      await dialog.getByTestId('bulk-drip-every').fill('12');
      await dialog.getByTestId('bulk-drip-unit').click();
      await page.getByRole('option', { name: /hours/i }).click();
      const at = Math.ceil((h.clock.now() + DAY) / HOUR) * HOUR;
      const offset = await page.evaluate((ms) => new Date(ms).getTimezoneOffset(), at);
      const local = new Date(at - offset * 60_000).toISOString().slice(0, 16);
      await dialog.getByTestId('bulk-drip-start').fill(local);
      const summary = ((await dialog.getByTestId('bulk-drip').innerText()) ?? '').replace(/\s+/g, ' ').trim();
      const sent = new Promise<Record<string, unknown>>((resolve) => {
        page.on('request', (r) => {
          if (r.method() === 'POST' && /\/bulk\/start/.test(new URL(r.url()).pathname)) resolve((r.postDataJSON() ?? {}) as Record<string, unknown>);
        });
      });
      const start = await started(page, dialog);
      const asked = await sent;
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      const atOnce = dealt(await jobOf(h, start.id));
      await pass(h, at - h.clock.now() - 10 * 60_000);
      const before = dealt(await jobOf(h, start.id));
      await pass(h, 20 * 60_000);
      const after = dealt(await reached(h, start.id, 2, 'the first batch at the start'));
      await pass(h, 12 * HOUR);
      const later = dealt(await reached(h, start.id, 4, 'the second batch 12 hours on'));
      const end = await jobOf(h, start.id);
      return { summary, wanted: new Date(at).toISOString(), asked: { batch: asked['batch'] ?? null, startAt: asked['startAt'] ?? null }, counts: [atOnce, before, after, later], job: { total: end.total, done: end.done, batch: end.batch ?? null } };
    } finally {
      await page.context().close().catch(() => undefined);
    }
  },

  async "the Contacts list's other bulk actions"({ h, expect }) {
    await readyToAsk(h, expect);
    const tagged = await people(h, expect, 3, 'Fay');
    const tag = `drip-checked-${randomUUID().slice(0, 6)}`;
    let page = await picked(h, tagged.last, tagged.list);
    let tagDialogHadDrip = true;
    let tagPreview = '';
    let tags: string[][] = [];
    try {
      await page.getByTestId('bulk-tag-add').click();
      const dialog = page.getByTestId('bulk-dialog');
      await dialog.waitFor({ state: 'visible', timeout: WAIT });
      const input = dialog.getByRole('textbox', { name: 'Tag name' });
      await input.fill(tag);
      tagDialogHadDrip = (await dialog.getByTestId('bulk-drip').count()) > 0;
      await dialog.getByRole('button', { name: 'Next' }).click();
      await dialog.getByTestId('bulk-preview').waitFor({ state: 'visible', timeout: WAIT });
      tagPreview = ((await dialog.getByTestId('bulk-preview').innerText()) ?? '').replace(/\s+/g, ' ').trim();
      tagDialogHadDrip ||= (await dialog.getByTestId('bulk-drip').count()) > 0;
      await dialog.getByTestId('bulk-confirm').click();
      await dialog.getByRole('button', { name: 'Done' }).waitFor({ state: 'visible', timeout: 30_000 });
      const tagsOf = async (id: string): Promise<string[]> => {
        const got = await rest(h, ADMIN).call('contacts.get', { id });
        return got.ok ? ((got.data as { tags?: { name: string }[] }).tags ?? []).map((t) => t.name) : [];
      };
      await poll(async () => ((await tagsOf(tagged.list[0]?.id ?? '')).includes(tag) ? true : null), 'the tag on the first Contact', 30_000).catch(() => null);
      tags = await Promise.all(tagged.list.map((p) => tagsOf(p.id)));
    } finally {
      await page.context().close().catch(() => undefined);
    }
    const plain = await people(h, expect, 2, 'Gus');
    const mark = h.fakes.sms.sent.length;
    page = await picked(h, plain.last, plain.list);
    try {
      const dialog = await reviewDialog(page, 2);
      const start = await started(page, dialog);
      const closed = await dialog.getByRole('button', { name: 'Done' }).waitFor({ state: 'visible', timeout: 30_000 }).then(() => true, () => false);
      const results = ((await dialog.getByTestId('bulk-results').innerText().catch(() => '')) ?? '').replace(/\s+/g, ' ').trim();
      const job = await reached(h, start.id, 2, 'the two asked at once');
      return {
        tag,
        tagDialogHadDrip,
        tagPreview,
        tags,
        plain: { closed, results, dripStarted: start.dripStarted, batch: job.batch ?? null, startAt: job.startAt ?? null, done: job.done, texts: plain.list.map((p) => smsTo(h, mark, p.phone).length) },
      };
    } finally {
      await page.context().close().catch(() => undefined);
    }
  },
};

export default checks;
