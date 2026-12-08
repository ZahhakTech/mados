// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { readFileSync } from 'node:fs';
import type { Harness } from '../../tests/src/boot.ts';
import type { BrowserPage } from '../../tests/src/browser.ts';
import type { Driver, Outcome } from '../../tests/src/drivers.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { displayPhone } from '../../packages/shared/src/phone.ts';
import * as C from '../contracts/contacts.ts';
import type { In } from '../contracts/shared.ts';
import { pipeline } from '../_support/crm.ts';
import { usd } from '../_support/money.ts';
import { CARD_TOOLS, P as PAY, savedCard } from '../_support/payments.ts';
import { ADMIN, BIRCH_ADMIN, OWNER, P, USER, as, attention, connect, memo, uid, waits } from '../_support/platform.ts';
import { ada, bob, call, done, many, poll } from '../_support/steps.ts';
import { W, enrol, key, manual, settle, type Step } from '../_support/workflows.ts';

const WAIT = 20_000;
const ERASE = 'contacts.erase';
const EXPORT = 'contacts.export.start';
const CHARGE = 'payments.cards.charge';
const SENSITIVE = 'This is a sensitive action, so a person must approve it.';
const PAST_CAP = 'This costs more than this agent has left under its spending cap';
const SEND = 'conversations.send';
const UPDATE = 'contacts.update';
const IN_PUBLISHED = 'This is a sensitive action in a workflow an agent published, so a person must approve it.';
const PUBLISHED_PAST_CAP = 'This costs more than the agent that published this workflow has left under its spending cap, so a person must approve it.';
const OTHER_RECORD =
  'The Send limit is on, so a workflow an agent published reads and changes only the Record its run started on; this action on any other Record waits for a person to approve it.';
const COPIED = Array.from({ length: 10 }, (_, i) => `partner${i + 1}@harbor-partners.example`);
const PHONE = '+442079460123';

type Box = { x: number; y: number; width: number; height: number };
type Located = ReturnType<BrowserPage['locator']>;

function titleOf(h: Harness, tool: string): string {
  const title = h.registry.get(tool)?.title;
  if (!title) throw new Error(`the registry has no title for ${tool}`);
  return title;
}

const askLine = (h: Harness, tool: string) => `an agent asks to ${titleOf(h, tool).toLowerCase()}`;

const firstLine = (row: string) => (row.split('\n').find((line) => line.trim() !== '') ?? '').trim();

async function words(page: BrowserPage, max = 600): Promise<string> {
  const said = await page.locator('body').innerText({ timeout: 3_000 }).catch(() => '');
  return said.replace(/\s+/g, ' ').trim().slice(0, max);
}

async function opened(h: Harness, who: string, subAccount: string | null, path: string, viewport?: { width: number; height: number }): Promise<BrowserPage> {
  const browser = await h.browser();
  const page = await browser.page({ as: who, subAccount });
  if (viewport) await page.setViewportSize(viewport);
  await page.goto(subAccount === null ? path : browser.path(subAccount, path));
  return page;
}

async function attentionRows(page: BrowserPage, what: string): Promise<string[]> {
  const list = page.getByRole('dialog').getByTestId('needs-attention-list');
  let shown = false;
  for (let tries = 0; tries < 3 && !shown; tries += 1) {
    if (!(await page.getByRole('dialog').count())) await page.getByTestId('needs-attention').click({ timeout: WAIT });
    shown = await list.waitFor({ state: 'visible', timeout: WAIT / 2 }).then(() => true, () => false);
  }
  if (!shown) throw new Error(`${what}: Needs attention shows no list in the top bar; the page says: ${await words(page)}`);
  return list.locator(':scope > li').evaluateAll((items) => items.map((item) => (item as unknown as { innerText: string }).innerText));
}

async function attentionRowsOrNone(page: BrowserPage): Promise<string[]> {
  const button = page.getByTestId('needs-attention');
  if (!(await button.waitFor({ state: 'visible', timeout: WAIT }).then(() => true, () => false))) return [];
  await button.click({ timeout: WAIT });
  const list = page.getByRole('dialog').getByTestId('needs-attention-list');
  if (!(await list.waitFor({ state: 'visible', timeout: 5_000 }).then(() => true, () => false))) return [];
  return list.locator(':scope > li').evaluateAll((items) => items.map((item) => (item as unknown as { innerText: string }).innerText));
}

async function reload(page: BrowserPage): Promise<void> {
  await page.keyboard.press('Escape');
  await page.reload();
}

interface Asked {
  approvalId: string;
  grantId: string;
  reject: () => Promise<void>;
}

async function assistantAsks(h: Harness, expect: Expect, who: string, subAccount: string, ask: (d: Driver) => Promise<Outcome>, what: string): Promise<Asked> {
  const assistant = h.assistant(who, { subAccount });
  const approvalId = waits(expect, await ask(assistant.driver('mcp')), what);
  return {
    approvalId,
    grantId: assistant.grant.id,
    reject: async () => {
      await done(expect, as(h, who, subAccount), P.ApprovalDecide, { id: approvalId, decision: 'reject', reason: 'Not now' }, `${who} declining the request again`);
    },
  };
}

async function eraseInAcme(h: Harness, expect: Expect): Promise<Asked> {
  const a = await ada(h, expect);
  return assistantAsks(h, expect, ADMIN, 'Acme', (d) => call(d, C.ContactErase, { id: a.id }), "the Admin's assistant asking to erase Ada for good");
}

async function exportInBirch(h: Harness, expect: Expect): Promise<Asked> {
  const ids = await many(h, expect, 1, () => ({}), 'Birch');
  return assistantAsks(h, expect, BIRCH_ADMIN, 'Birch', (d) => call(d, C.ExportStart, { selection: { ids }, columns: ['firstName', 'email'] }), "Birch's Admin's assistant asking to export a Contact");
}

async function rejectAll(asked: readonly (Asked | null)[]): Promise<void> {
  for (const a of asked) if (a) await a.reject();
}

const toolNames = (h: Harness): string[] => h.registry.tools.flatMap((t) => [t.name, t.name.replace(/[.-]/g, '_')]);

function namesNoTool(h: Harness, expect: Expect, text: string, grantId: string, what: string): void {
  const named = toolNames(h).filter((name) => text.includes(name));
  expect.ok(named.length === 0, `${what} names no tool, got ${JSON.stringify(named)} in ${JSON.stringify(text)}`);
  expect.ok(!text.includes(grantId), `${what} does not name the Grant id ${grantId}: ${JSON.stringify(text)}`);
}

async function agentPublished(h: Harness, expect: Expect, name: string, steps: Step[], grant: Partial<In<typeof P.GrantCreate>> = {}, who: string = USER): Promise<{ workflowId: string; grantId: string }> {
  const { grant: made, driver } = await connect(h, expect, who, { access: 'full', ...grant });
  const draft = await done(expect, driver, W.WorkflowCreate, { name, type: 'marketing', from: manual(steps) }, `the assistant drafting '${name}'`);
  const first = await call(driver, W.WorkflowPublish, { id: draft.id });
  if (!first.ok) {
    const approvalId = waits(expect, first, `the assistant publishing '${name}', which waits for a person`);
    await done(expect, as(h, ADMIN), P.ApprovalDecide, { id: approvalId, decision: 'approve' }, `Acme's Admin approving the publish of '${name}'`);
    expect.done(await call(driver, W.WorkflowPublish, { id: draft.id }, { approvalId }), `the approved publish of '${name}'`);
  }
  return { workflowId: draft.id, grantId: made.id };
}

interface Held {
  enrollmentId: string | null;
  approvalId: string | null;
}

async function adaRuns(h: Harness, expect: Expect, workflowId: string, held: Held, what: string): Promise<string> {
  const a = await ada(h, expect);
  const started = await enrol(h, expect, workflowId, a.id);
  held.enrollmentId = started.id;
  const e = await settle(h, expect, started.id, (x) => x.status !== 'active' || x.waitingOn?.kind === 'approval', `${what} to wait for a person`);
  held.approvalId = e.waitingOn?.kind === 'approval' ? e.waitingOn.requestId : null;
  expect.ok(held.approvalId !== null, `${what} waits for a person's approval, got ${JSON.stringify({ status: e.status, waitingOn: e.waitingOn, last: e.log.at(-1) })}`);
  return held.approvalId ?? '';
}

async function leave(h: Harness, held: Held): Promise<void> {
  if (held.enrollmentId !== null) await call(as(h, ADMIN), W.EnrollmentRemove, { ids: [held.enrollmentId] });
  if (held.approvalId !== null) await call(as(h, ADMIN), P.ApprovalDecide, { id: held.approvalId, decision: 'reject', reason: 'Not now' });
}

async function readsInAttention(h: Harness, expect: Expect, approvalId: string, tool: string, reason: string, grantId: string): Promise<void> {
  const item = (await attention(h, expect, ADMIN)).find((i) => i.about?.id === approvalId);
  expect.ok(item !== undefined, "the request is among Acme's Admin's items");
  expect.equal(item?.detail, reason, 'its reason');
  namesNoTool(h, expect, item?.detail ?? '', grantId, 'its reason');
  const page = await opened(h, ADMIN, 'Acme', 'contacts');
  const rows = await attentionRows(page, 'the Admin of Acme');
  const row = rows.find((r) => r.includes(reason));
  expect.ok(row !== undefined, `a row in the top bar gives the reason '${reason}', got ${JSON.stringify(rows)}`);
  const line = askLine(h, tool);
  expect.equal(firstLine(row ?? '').toLowerCase(), line, `the row reads '${line}' (its tool's title)`);
  namesNoTool(h, expect, row ?? '', grantId, 'its row');
}

async function placeOf(selector: Located): Promise<{ box: Box | null; uncovered: boolean }> {
  const box = await selector.boundingBox();
  if (!box) return { box: null, uncovered: false };
  const uncovered = await selector.evaluate(
    (el, point) => {
      const d = (globalThis as unknown as { document: { elementFromPoint(x: number, y: number): unknown } }).document;
      const hit = d.elementFromPoint(point.x, point.y);
      const e = el as unknown as { contains(other: unknown): boolean };
      return hit !== null && (hit === el || e.contains(hit));
    },
    { x: box.x + box.width / 2, y: box.y + box.height / 2 },
  );
  return { box, uncovered };
}

const sameBox = (a: Box | null, b: Box | null) => a !== null && b !== null && Math.abs(a.x - b.x) <= 1 && Math.abs(a.y - b.y) <= 1 && Math.abs(a.width - b.width) <= 1 && Math.abs(a.height - b.height) <= 1;
const inWindow = (b: Box | null, height: number) => b !== null && b.y >= 0 && b.y + b.height <= height + 0.5;

const scrollOf = (inner: Located) =>
  inner.evaluate((el) => {
    type Node = { scrollTop: number; scrollHeight: number; clientHeight: number; parentElement: Node | null };
    const w = globalThis as unknown as { getComputedStyle(e: unknown): { overflowY: string } };
    let at = el as unknown as Node | null;
    while (at !== null) {
      const overflow = w.getComputedStyle(at).overflowY;
      if ((overflow === 'auto' || overflow === 'scroll') && at.scrollHeight > at.clientHeight) return { top: at.scrollTop, height: at.scrollHeight, client: at.clientHeight };
      at = at.parentElement;
    }
    return null;
  });

async function headerStays(
  page: BrowserPage,
  expect: Expect,
  panel: Located,
  body: Located,
  first: Located,
  last: Located,
  what: string,
): Promise<void> {
  const height = page.viewportSize()?.height ?? 0;
  const title = panel.getByRole('heading').first();
  const close = panel.getByRole('button', { name: 'Close' }).first();
  const before = await scrollOf(body);
  expect.ok(before !== null && before.height > before.client, `${what}: the body is taller than its box, so it scrolls: ${JSON.stringify(before)}`);
  const [titleBefore, closeBefore] = [await placeOf(title), await placeOf(close)];
  expect.ok(titleBefore.uncovered && closeBefore.uncovered, `${what}: the title and close button show before scrolling: ${JSON.stringify({ titleBefore, closeBefore })}`);
  const box = await body.boundingBox();
  if (!box) throw new Error(`${what}: the body has no box`);
  await page.mouse.move(box.x + box.width / 2, (Math.max(box.y, titleBefore.box?.y ?? 0) + Math.min(box.y + box.height, height)) / 2);
  for (let i = 0; i < 6; i++) await page.mouse.wheel(0, 1_500);
  const after = await poll(async () => {
    const now = await scrollOf(body);
    return now !== null && now.top > 0 && now.top >= now.height - now.client - 2 ? now : null;
  }, `${what}: the body scrolled to its end`, 5_000).catch(async () => scrollOf(body));
  expect.ok(after !== null && after.top > 0, `${what}: the body scrolled, from ${JSON.stringify(before)} to ${JSON.stringify(after)}`);
  const [titleAfter, closeAfter] = [await placeOf(title), await placeOf(close)];
  const titleText = await title.innerText().catch(() => '');
  expect.ok(sameBox(titleBefore.box, titleAfter.box) && titleAfter.uncovered && inWindow(titleAfter.box, height), `${what}: the title '${titleText}' stays where it was, in view and uncovered: ${JSON.stringify({ before: titleBefore, after: titleAfter, height })}`);
  expect.ok(sameBox(closeBefore.box, closeAfter.box) && closeAfter.uncovered && inWindow(closeAfter.box, height), `${what}: the close button stays where it was, in view and uncovered: ${JSON.stringify({ before: closeBefore, after: closeAfter, height })}`);
  const [firstBox, lastBox] = [await first.boundingBox(), await last.boundingBox()];
  expect.ok(firstBox !== null && titleAfter.box !== null && firstBox.y < titleAfter.box.y + titleAfter.box.height, `${what}: the body's start moved up under the header: ${JSON.stringify({ first: firstBox, title: titleAfter.box })}`);
  expect.ok(inWindow(lastBox, height), `${what}: its end is in view: ${JSON.stringify({ last: lastBox, height })}`);
  await close.click({ timeout: WAIT });
  const gone = await panel.waitFor({ state: 'hidden', timeout: 10_000 }).then(() => true, () => false);
  expect.ok(gone, `${what}: the close button closes it`);
}

const fontOf = (field: Located) =>
  field.evaluate((el) => {
    const w = globalThis as unknown as { getComputedStyle(e: unknown): { fontFamily: string; fontVariantNumeric: string } };
    const style = w.getComputedStyle(el);
    const input = el as unknown as { type: string; className: string };
    return { type: input.type, classes: input.className, family: style.fontFamily, numeric: style.fontVariantNumeric };
  });

async function inInter(expect: Expect, field: Located, type: string, what: string): Promise<void> {
  const shown = await field.waitFor({ state: 'visible', timeout: WAIT }).then(() => true, () => false);
  expect.ok(shown, `${what}: the field shows`);
  const font = await fontOf(field);
  expect.ok(font.type === type && font.classes.split(/\s+/).includes('font-mono'), `${what}: a ${type} field that asks for font-mono: ${JSON.stringify(font)}`);
  const primary = (font.family.split(',')[0] ?? '').trim().replace(/^["']|["']$/g, '');
  expect.ok(/^Inter\b/.test(primary) && !/jetbrains|mono/i.test(font.family), `${what}: its figures are set in Inter, got font-family ${font.family}`);
  expect.ok(/\btabular-nums\b/.test(font.numeric), `${what}: with tabular digits, got font-variant-numeric ${font.numeric}`);
}

const BODY_SIZE = (() => {
  const tokens = JSON.parse(readFileSync(new URL('../../design/tokens.json', import.meta.url), 'utf8')) as { type?: { body?: { $value?: { fontSize?: { value: number; unit: string } } } } };
  const size = tokens.type?.body?.$value?.fontSize;
  if (!size) throw new Error('design/tokens.json gives the body text no size');
  return `${size.value}${size.unit}`;
})();

const nameless = (h: Harness, expect: Expect) => memo(h, 'new-look nameless Contact', () => done(expect, as(h, ADMIN), C.ContactCreate, { phone: PHONE }, 'adding a Contact with only a phone'));

const CALENDARS_CODE = /\/automation\/screens\.ts(\?|$)|\/screens-[^/]*\.js(\?|$)/;
const NO_MORE_MS = 6_000;

async function onContacts(h: Harness): Promise<{ page: BrowserPage; reloads: () => number }> {
  const page = await opened(h, OWNER, 'Acme', 'contacts');
  await page.getByRole('navigation', { name: 'Main menu' }).waitFor({ state: 'visible', timeout: WAIT });
  let loads = 0;
  page.on('load', () => {
    loads += 1;
  });
  return { page, reloads: () => loads };
}

const openCalendars = (page: BrowserPage) => page.getByRole('navigation', { name: 'Main menu' }).getByRole('link', { name: 'Calendars', exact: true }).first().click({ timeout: WAIT });

async function brokenPage(page: BrowserPage, ms = WAIT): Promise<string | null> {
  const broken = page.getByTestId('broken-page');
  const shown = await broken.waitFor({ state: 'visible', timeout: ms }).then(() => true, () => false);
  return shown ? (await broken.innerText()).replace(/\s+/g, ' ').trim() : null;
}

async function shellAround(expect: Expect, page: BrowserPage, what: string): Promise<void> {
  const menu = await page.getByRole('navigation', { name: 'Main menu' }).isVisible();
  expect.ok(menu, `${what}: the app's main menu is still drawn beside it (${await words(page)})`);
}

const ASKS = ['contacts.create', ERASE, 'approvals.decide'];
const BOTH = [...ASKS, EXPORT];
const AGENT_RUN = ['grants.create', 'workflows.create', 'workflows.publish', 'approvals.decide', 'contacts.create', 'workflows.enrol', 'workflows.enrollments.get', 'workflows.enrollments.remove'];

export const uses: BindingFile['uses'] = {
  'platform.shell.new-look.ac1': ASKS,
  'platform.shell.new-look.ac2': [...CARD_TOOLS, 'grants.create', CHARGE, 'approvals.decide'],
  'platform.shell.new-look.ac3': BOTH,
  'platform.shell.new-look.ac4': BOTH,
  'platform.shell.new-look.ac5': ['notifications.send'],
  'platform.shell.new-look.ac6': ['pipelines.create'],
  'platform.shell.new-look.ac8': ['contacts.create'],
  'platform.shell.new-look.ac9': ['contacts.create'],
  'platform.shell.new-look.ac10': ['ai.usage.list', 'workflows.send-windows.get'],
  'platform.shell.new-look.ac12': [...AGENT_RUN, SEND],
  'platform.shell.new-look.ac13': [...AGENT_RUN, UPDATE],
  'platform.shell.new-look.ac18': [...AGENT_RUN, ...CARD_TOOLS, CHARGE],
};

export const pending: BindingFile['pending'] = {
  'platform.shell.new-look.ac14':
    "no work an agent sets up takes such an action today: a platform job acts under an agent's Grant only to email a form's answers, the email tool there is no Sensitive action by its own definition, and its one wait, a send outside the Send limit, carries the Send limit's own words, so no request is ever filed with these words",
};

export default {
  'platform.shell.new-look.ac1': async ({ h, expect }) => {
    const asked = await eraseInAcme(h, expect);
    try {
      const listed = await attention(h, expect, ADMIN);
      expect.ok(listed.some((i) => i.about?.id === asked.approvalId), "the request is among Acme's Admin's items");
      const page = await opened(h, ADMIN, 'Acme', 'contacts');
      const rows = await attentionRows(page, 'the Admin of Acme');
      const line = askLine(h, ERASE);
      const row = rows.find((r) => firstLine(r).toLowerCase() === line);
      expect.ok(row !== undefined, `a row reads '${line}' (its tool's title), got ${JSON.stringify(rows.map(firstLine))}`);
      const title = firstLine(row ?? '');
      const action = title.slice('An agent asks to '.length);
      expect.ok(title.startsWith('An agent asks to ') && /^[a-z]/.test(action), `the action is named from a lower-case letter, got '${title}'`);
      expect.ok((row ?? '').includes(SENSITIVE), `its reason says '${SENSITIVE}', got ${JSON.stringify(row)}`);
      const all = rows.join('\n');
      expect.ok(!all.includes(ERASE) && !all.includes(asked.grantId), `no words name ${ERASE} or the Grant id ${asked.grantId}: ${JSON.stringify(rows)}`);
    } finally {
      await rejectAll([asked]);
    }
  },

  'platform.shell.new-look.ac2': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const card = await savedCard(h, expect, a.id);
    const { grant, driver } = await connect(h, expect, ADMIN, { access: 'full', spendingCap: usd(20) });
    const input = { paymentMethodId: card.id, amount: usd(15), description: 'Agreed service' };
    const before = h.fakes.payments.sent.length;
    expect.done(await call(driver, PAY.CardCharge, input), 'the first 15 USD charge, within the cap');
    const approvalId = waits(expect, await call(driver, PAY.CardCharge, input), 'the second 15 USD charge, past the cap');
    try {
      expect.equal(h.fakes.payments.sent.length - before, 1, 'the card was charged once: the second charge was not taken');
      const page = await opened(h, ADMIN, 'Acme', 'contacts');
      const rows = await attentionRows(page, 'the Admin of Acme');
      const line = askLine(h, CHARGE);
      const row = rows.find((r) => firstLine(r).toLowerCase() === line);
      expect.ok(row !== undefined, `a row reads '${line}' (its tool's title), got ${JSON.stringify(rows.map(firstLine))}`);
      expect.ok((row ?? '').includes(PAST_CAP), `its reason says '${PAST_CAP}, ...', got ${JSON.stringify(row)}`);
      const all = rows.join('\n');
      expect.ok(!all.includes(CHARGE) && !all.includes(grant.id), `no words name ${CHARGE} or the Grant id ${grant.id}: ${JSON.stringify(rows)}`);
    } finally {
      await done(expect, as(h, ADMIN), P.ApprovalDecide, { id: approvalId, decision: 'reject', reason: 'Not now' }, 'declining the charge again');
    }
  },

  'platform.shell.new-look.ac3': async ({ h, expect }) => {
    let acme: Asked | null = null;
    let birch: Asked | null = null;
    try {
      acme = await eraseInAcme(h, expect);
      birch = await exportInBirch(h, expect);
      const page = await opened(h, OWNER, null, '/agency/clients');
      const [erase, exported] = [askLine(h, ERASE), askLine(h, EXPORT)];
      let rows: string[] = [];
      let all = await attention(h, expect, OWNER, null, true);
      for (let attempt = 0; attempt < 5; attempt++) {
        rows = await attentionRows(page, 'the Owner of Harbor');
        all = await attention(h, expect, OWNER, null, true);
        if (rows.length === all.length) break;
        await reload(page);
      }
      const ids = new Set(all.map((i) => i.about?.id));
      expect.ok(ids.has(acme.approvalId) && ids.has(birch.approvalId), "both requests are among the whole Account's items");
      expect.equal(rows.length, all.length, `the top bar lists every item of the Account's Sub-accounts: ${JSON.stringify(rows.map(firstLine))}`);
      const inAcme = rows.find((r) => firstLine(r).toLowerCase() === erase);
      const inBirch = rows.find((r) => firstLine(r).toLowerCase() === exported);
      expect.ok(inAcme !== undefined && inBirch !== undefined, `both requests show: ${JSON.stringify(rows)}`);
      expect.ok((inAcme ?? '').includes('Acme') && !(inAcme ?? '').includes('Birch'), `the request in Acme names Acme: ${JSON.stringify(inAcme)}`);
      expect.ok((inBirch ?? '').includes('Birch') && !(inBirch ?? '').includes('Acme'), `the request in Birch names Birch: ${JSON.stringify(inBirch)}`);
    } finally {
      await rejectAll([acme, birch]);
    }
  },

  'platform.shell.new-look.ac4': async ({ h, expect }) => {
    let acme: Asked | null = null;
    let birch: Asked | null = null;
    try {
      acme = await eraseInAcme(h, expect);
      birch = await exportInBirch(h, expect);
      const listed = await attention(h, expect, BIRCH_ADMIN, 'Birch');
      expect.ok(!listed.some((i) => i.about?.id === acme?.approvalId), "Acme's request is not among Birch's Admin's items");
      const page = await opened(h, BIRCH_ADMIN, 'Birch', 'contacts');
      const rows = await attentionRows(page, 'the Admin of Birch');
      const lines = rows.map((r) => firstLine(r).toLowerCase());
      expect.ok(lines.includes(askLine(h, EXPORT)), `Birch's request to export Contacts shows: ${JSON.stringify(rows.map(firstLine))}`);
      expect.ok(!lines.includes(askLine(h, ERASE)), `Acme's request to erase a Contact does not: ${JSON.stringify(rows.map(firstLine))}`);
      expect.equal(rows.length, listed.length, `the top bar lists Birch's items alone: ${JSON.stringify(rows.map(firstLine))}`);
      const acmeId = h.world.subAccount('Acme').id;
      for (const [place, subAccount] of [['from Birch', 'Birch'], ['at Account scope', null]] as const) {
        const outcome = await call(as(h, BIRCH_ADMIN, subAccount), P.NeedsAttentionList, { wholeAccount: true });
        const items = outcome.ok ? ((outcome.data as { items?: { subAccountId: string | null; about?: { id: string } | null }[] }).items ?? []) : [];
        const said = outcome.ok ? `${items.length} items` : `refused: ${outcome.error.code}`;
        expect.ok(!items.some((i) => i.about?.id === acme?.approvalId || i.subAccountId === acmeId), `Birch's Admin asking for the whole Account's items ${place} gets nothing of Acme's (${said})`);
      }
      const agency = await opened(h, BIRCH_ADMIN, 'Birch', '/agency/clients');
      await agency.goto('/agency/clients');
      const there = await attentionRowsOrNone(agency);
      const erase = askLine(h, ERASE);
      expect.ok(!there.some((r) => firstLine(r).toLowerCase() === erase || r.includes('Acme')), `on the Account's pages, Needs attention shows nothing of Acme's: ${JSON.stringify(there)}`);
    } finally {
      await rejectAll([acme, birch]);
    }
  },

  'platform.shell.new-look.ac5': async ({ h, expect }) => {
    for (let i = 1; i <= 30; i++) {
      await done(expect, as(h, ADMIN), P.NotificationSend, { userIds: [uid(h, USER)], kind: 'message.new', title: `Ada sent message ${i}`, body: 'Can we move our call to Thursday?' }, `Notification ${i} for Sam`);
    }
    const page = await opened(h, USER, 'Acme', 'contacts', { width: 1280, height: 700 });
    await page.getByTestId('notifications').click({ timeout: WAIT });
    const sheet = page.locator('[data-slot="sheet"]');
    const items = sheet.getByTestId('notification');
    const count = await poll(async () => {
      const n = await items.count();
      return n >= 30 ? n : null;
    }, 'the 30 Notifications in the drawer', WAIT).catch(() => items.count());
    expect.ok(count >= 30, `the drawer lists the 30 Notifications, got ${count}: ${await words(page)}`);
    await headerStays(page, expect, sheet, sheet, items.first(), items.last(), 'the Notifications sheet');
  },

  'platform.shell.new-look.ac6': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const page = await opened(h, ADMIN, 'Acme', `opportunities?pipeline=${p.id}`, { width: 1280, height: 360 });
    await page.getByTestId('add-opportunity-button').click({ timeout: WAIT });
    const form = page.getByTestId('add-opportunity');
    const shown = await form.waitFor({ state: 'visible', timeout: WAIT }).then(() => true, () => false);
    expect.ok(shown, `the dialog that adds an Opportunity opens: ${await words(page)}`);
    const dialog = page.getByRole('dialog').filter({ has: form });
    await headerStays(page, expect, dialog, form, form.locator('input').first(), page.getByTestId('add-opportunity-save'), 'the dialog that adds an Opportunity');
  },

  'platform.shell.new-look.ac7': async ({ h, expect }) => {
    const page = await opened(h, ADMIN, 'Acme', 'contacts');
    const menu = page.locator('aside[data-menu]');
    const items = menu.locator('[data-slot="nav-item"]');
    await items.first().waitFor({ state: 'visible', timeout: WAIT });
    const labels: { index: number; label: string }[] = [];
    const total = await items.count();
    for (let index = 0; index < total && labels.length < 3; index++) {
      const label = (await items.nth(index).innerText()).trim().split('\n')[0]?.trim() ?? '';
      if (label !== '') labels.push({ index, label });
    }
    expect.ok(labels.length === 3, `the open menu shows items with labels: ${JSON.stringify(labels)}`);
    await page.getByTestId('menu-collapse').click({ timeout: WAIT });
    const collapsed = await page.waitForSelector('aside[data-menu][data-collapsed]', { timeout: 10_000 }).then(() => true, () => false);
    expect.ok(collapsed, 'the menu collapses to icons');
    for (const { index, label } of labels) {
      await page.mouse.move(900, 500);
      await page.getByRole('tooltip').waitFor({ state: 'detached', timeout: 5_000 }).catch(() => undefined);
      const box = await items.nth(index).boundingBox();
      expect.ok(box !== null, `the collapsed item '${label}' shows`);
      if (!box) continue;
      const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
      await page.mouse.move(x + 60, y);
      await page.mouse.move(x, y, { steps: 5 });
      const tooltip = page.getByRole('tooltip');
      const appeared = await tooltip.first().waitFor({ state: 'attached', timeout: 5_000 }).then(() => true, () => false);
      const said = appeared ? ((await tooltip.first().textContent()) ?? '').trim() : '';
      expect.equal(said, label, `pointing at the collapsed item '${label}' shows a tooltip naming it`);
    }
  },

  'platform.shell.new-look.ac8': async ({ h, expect }) => {
    const c = await nameless(h, expect);
    const shown = displayPhone(PHONE);
    const page = await opened(h, ADMIN, 'Acme', 'contacts');
    await page.getByTestId('list-search').fill(PHONE, { timeout: WAIT });
    const link = page.locator(`[data-testid="record-row"] a[href$="/contacts/${c.id}"]`);
    const found = await link.first().waitFor({ state: 'visible', timeout: WAIT }).then(() => true, () => false);
    expect.ok(found, `the search finds the Contact's row: ${await words(page)}`);
    const name = (await link.first().innerText()).trim();
    expect.equal(name, shown, `the row is named by the phone as displayPhone writes it (stored ${PHONE})`);
  },

  'platform.shell.new-look.ac9': async ({ h, expect }) => {
    const c = await nameless(h, expect);
    const shown = displayPhone(PHONE);
    const page = await opened(h, ADMIN, 'Acme', `contacts/${c.id}`);
    const heading = page.getByTestId('record-name');
    const found = await heading.waitFor({ state: 'visible', timeout: WAIT }).then(() => true, () => false);
    expect.ok(found, `the Contact's page opens with its heading: ${await words(page)}`);
    expect.equal((await heading.innerText()).trim(), shown, `the heading is the phone as displayPhone writes it (stored ${PHONE})`);
  },

  'platform.shell.new-look.ac10': async ({ h, expect }) => {
    const usage = await opened(h, ADMIN, 'Acme', 'settings/ai-usage');
    await inInter(expect, usage.locator('#usage-from'), 'date', 'the date field in Settings for AI usage');

    const windows = await opened(h, ADMIN, 'Acme', 'settings/send-windows');
    const cards = windows.getByTestId('send-window');
    await cards.first().waitFor({ state: 'visible', timeout: WAIT });
    let opens = windows.getByTestId('send-window-opens').first();
    if (!(await opens.isVisible())) {
      const on = windows.locator('[data-testid="send-window-on"]:not([disabled])').first();
      await on.click({ timeout: WAIT });
      opens = windows.getByTestId('send-window-opens').first();
    }
    await inInter(expect, opens, 'time', "a send window's opening time in Settings");

    const pools = await opened(h, ADMIN, 'Acme', 'settings/number-pools');
    await pools.getByTestId('pool-new').click({ timeout: WAIT });
    await inInter(expect, pools.getByTestId('pool-size'), 'number', "a new number pool's size");
  },

  'platform.shell.new-look.ac12': async ({ h, expect }) => {
    const held: Held = { enrollmentId: null, approvalId: null };
    try {
      const step: Step = { id: key('tool'), kind: 'tool', tool: SEND, input: { contactId: '{{record.id}}', channel: 'email', subject: 'Your quote', body: 'Here is your quote.', cc: COPIED } };
      const { workflowId, grantId } = await agentPublished(h, expect, `Quote follow-up ${key('w')}`, [step]);
      const approvalId = await adaRuns(h, expect, workflowId, held, "Ada's Enrollment at the step that emails ten people copied");
      await readsInAttention(h, expect, approvalId, SEND, IN_PUBLISHED, grantId);
    } finally {
      await leave(h, held);
    }
  },

  'platform.shell.new-look.ac13': async ({ h, expect }) => {
    const held: Held = { enrollmentId: null, approvalId: null };
    try {
      const b = await bob(h, expect);
      const step: Step = { id: key('tool'), kind: 'tool', tool: UPDATE, input: { id: b.id, lastName: 'Hartley' } };
      const { workflowId, grantId } = await agentPublished(h, expect, `Tidy up ${key('w')}`, [step], { sendLimit: 'on' });
      const approvalId = await adaRuns(h, expect, workflowId, held, "Ada's Enrollment at the step that changes Bob");
      await readsInAttention(h, expect, approvalId, UPDATE, OTHER_RECORD, grantId);
    } finally {
      await leave(h, held);
    }
  },
  'platform.shell.new-look.ac11': async ({ h, expect }) => {
    const page = await opened(h, ADMIN, 'Acme', 'contacts');
    const ready = await page.getByTestId('list-search').waitFor({ state: 'visible', timeout: WAIT }).then(() => true, () => false);
    expect.ok(ready, `the Contacts list opens: ${await words(page)}`);
    const measured = await page.evaluate(() => {
      type El = { className: string; remove(): void };
      const w = globalThis as unknown as {
        document: { documentElement: unknown; body: El & { appendChild(e: El): void }; createElement(tag: string): El };
        getComputedStyle(e: unknown): { fontSize: string; paddingTop: string; paddingRight: string; paddingBottom: string; paddingLeft: string };
      };
      const d = w.document;
      const probe = d.createElement('div');
      probe.className = 'p-4';
      d.body.appendChild(probe);
      const style = w.getComputedStyle(probe);
      const padding = [style.paddingTop, style.paddingRight, style.paddingBottom, style.paddingLeft];
      probe.remove();
      return { root: w.getComputedStyle(d.documentElement).fontSize, padding, body: w.getComputedStyle(d.body).fontSize, bodyClasses: d.body.className };
    });
    expect.equal(measured.root, '16px', `the page's root font size is the browser's 16px: ${JSON.stringify(measured)}`);
    expect.equal(measured.padding, ['16px', '16px', '16px', '16px'], `an element with 'p-4' has 16px of padding on each side: ${JSON.stringify(measured)}`);
    expect.equal(measured.body, BODY_SIZE, `the body text keeps its own size, ${BODY_SIZE} as the type token body gives: ${JSON.stringify(measured)}`);
  },
  'platform.shell.new-look.ac15': async ({ h, expect }) => {
    const { page, reloads } = await onContacts(h);
    let blocked = 0;
    await page.route(CALENDARS_CODE, (route) => (blocked++ === 0 ? route.abort('failed') : route.continue()));
    await openCalendars(page);
    const drawn = await page.getByTestId('calendar-view').waitFor({ state: 'visible', timeout: WAIT }).then(() => true, () => false);
    expect.ok(drawn, `Calendars draws once its file is served again (${await words(page)})`);
    expect.ok(blocked >= 1, "the Calendars screens' file was asked for, and its first request failed");
    expect.ok(new URL(page.url()).pathname.endsWith('/calendars'), `at Calendars' own address (${page.url()})`);
    expect.ok(reloads() <= 1, `the page reloaded at most once (${reloads()})`);
    expect.equal(await page.getByTestId('broken-page').count(), 0, 'and no broken page shows');
    await shellAround(expect, page, 'Calendars');
  },
  'platform.shell.new-look.ac16': async ({ h, expect }) => {
    const { page, reloads } = await onContacts(h);
    await page.route(CALENDARS_CODE, (route) => route.abort('failed'));
    await openCalendars(page);
    const said = await brokenPage(page);
    expect.ok(said !== null && said.includes('This page was updated'), `the page says it was updated (${said ?? await words(page)})`);
    expect.ok(new URL(page.url()).pathname.endsWith('/calendars'), `at Calendars' own address (${page.url()})`);
    expect.equal(reloads(), 1, 'the page reloaded once to the same address before saying so');
    await shellAround(expect, page, 'the updated page');
    await page.waitForTimeout(NO_MORE_MS);
    expect.equal(reloads(), 1, `and reloads no more while the file stays gone (${NO_MORE_MS / 1000} s watched)`);
    expect.ok((await brokenPage(page, 1_000)) !== null, 'the updated page stays');
    await page.unroute(CALENDARS_CODE);
    await page.getByTestId('broken-page-reload').click({ timeout: WAIT });
    const drawn = await page.getByTestId('calendar-view').waitFor({ state: 'visible', timeout: WAIT }).then(() => true, () => false);
    expect.ok(drawn, `Reload draws Calendars once its file is back (${await words(page)})`);
    expect.equal(reloads(), 2, 'Reload loaded the page once');
  },
  'platform.shell.new-look.ac17': async ({ h, expect }) => {
    const { page, reloads } = await onContacts(h);
    await page.route(CALENDARS_CODE, (route) => route.fulfill({ status: 200, contentType: 'text/javascript', body: "throw new Error('The calendar could not start.');" }));
    await openCalendars(page);
    const said = await brokenPage(page);
    expect.ok(said !== null && said.includes('This page stopped working'), `the page says it stopped working (${said ?? await words(page)})`);
    expect.ok(said === null || !said.includes('This page was updated'), 'and never that it was updated');
    expect.equal(await page.getByTestId('broken-page-reload').count(), 1, 'with Reload');
    await shellAround(expect, page, 'the stopped page');
    await page.waitForTimeout(NO_MORE_MS);
    expect.equal(reloads(), 0, `the page never reloads by itself (${NO_MORE_MS / 1000} s watched)`);
  },
  'platform.shell.new-look.ac18': async ({ h, expect }) => {
    const held: Held = { enrollmentId: null, approvalId: null };
    try {
      const a = await ada(h, expect);
      const card = await savedCard(h, expect, a.id);
      const step: Step = { id: key('tool'), kind: 'tool', tool: CHARGE, input: { paymentMethodId: card.id, amount: usd(15), description: 'Agreed service' } };
      const { workflowId, grantId } = await agentPublished(h, expect, `Deposit collection ${key('w')}`, [step], { spendingCap: usd(10) }, ADMIN);
      const approvalId = await adaRuns(h, expect, workflowId, held, "Ada's Enrollment at the step that charges 15 USD past the agent's cap");
      await readsInAttention(h, expect, approvalId, CHARGE, PUBLISHED_PAST_CAP, grantId);
    } finally {
      await leave(h, held);
    }
  },
} satisfies Bindings;
