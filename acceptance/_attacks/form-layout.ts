// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import type { BrowserPage } from '../../tests/src/browser.ts';
import type { Harness } from '../../tests/src/boot.ts';
import { appPage, shows, until, words } from '../sites/editor-browser.spec.ts';
import { USER, form, publishForm, rest, type Form } from '../sites/helpers.ts';

const DESKTOP = { width: 1280, height: 900 };
const PHONE = { width: 375, height: 812 };

const NAME = 'Full name';
const EMAIL = 'Email';
const MESSAGE = 'What would you like to work on?';
const VISIT = 'When suits you best?';

const trialForm = (h: Harness, expect: Expect) =>
  form(h, expect, 'Harbour Pilates trial class', [
    { key: 'name', label: NAME, type: 'text', mapTo: 'contact.name', required: true },
    { key: 'email', label: EMAIL, type: 'email', mapTo: 'contact.email', required: true },
    { key: 'message', label: MESSAGE, type: 'text', multiline: true },
    { key: 'visit', label: VISIT, type: 'choice', options: ['Weekday mornings', 'Weekday evenings', 'Saturdays'] },
  ]);

async function designOf(h: Harness, expect: Expect, f: Form): Promise<BrowserPage> {
  const { page, at } = await appPage(h, USER);
  await page.goto(`${at(`sites/${f.projectId}`)}?view=design`);
  expect.ok(await shows(page.locator(`[data-testid="form-builder"][data-form-id="${f.id}"]`), 30_000), `the form's builder opens (the page shows: ${await words(page)})`);
  expect.ok(await shows(page.locator('[data-testid="form-design"]'), 30_000), `its Design part shows (the page shows: ${await words(page)})`);
  return page;
}

async function choose(page: BrowserPage, testId: string, option: string): Promise<void> {
  await page.locator(`[data-testid="${testId}"]`).click();
  await page.getByRole('option', { name: option, exact: true }).click();
}

interface Saved {
  columns?: unknown;
  inputStyle?: unknown;
  labels?: unknown;
  spacing?: unknown;
}

async function save(h: Harness, expect: Expect, page: BrowserPage, f: Form, want: Saved): Promise<void> {
  await page.locator('[data-testid="design-save"]').click();
  let design: Saved = {};
  const read = async () => {
    const got = await rest(h, USER).call('sites.forms.get', { id: f.id });
    design = got.ok ? ((got.data as { design?: Saved | null }).design ?? {}) : {};
    return Object.entries(want).every(([k, v]) => (design as Record<string, unknown>)[k] === v);
  };
  expect.ok(await until(read, 15_000), `the Design saves ${JSON.stringify(want)} (the draft's design: ${JSON.stringify(design)}; the page shows: ${(await words(page, 600)).slice(-300)})`);
}

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

async function boxOf(l: ReturnType<BrowserPage['locator']>, what: string): Promise<Box> {
  const b = await l.first().boundingBox();
  if (b === null) throw new Error(`${what} has no box on the page`);
  return b;
}

const rnd = (b: Box) => `${Math.round(b.x)},${Math.round(b.y)} ${Math.round(b.width)}x${Math.round(b.height)}`;

async function hosted(h: Harness, expect: Expect, page: BrowserPage, f: Form, size: { width: number; height: number }): Promise<BrowserPage> {
  const live = await publishForm(h, expect, f, USER);
  const visitor = await page.context().newPage();
  await visitor.setViewportSize(size);
  if (live.url === null) throw new Error(`the published form has no hosted link: ${JSON.stringify(live).slice(0, 300)}`);
  await visitor.goto(live.url, { waitUntil: 'load' });
  expect.ok(await shows(visitor.locator(`.ps-field[data-key="name"]`), 15_000), `the hosted form shows (it shows: ${await words(visitor)})`);
  return visitor;
}

const field = (p: BrowserPage, key: string) => p.locator(`.ps-field[data-key="${key}"]`);
const answer = (p: BrowserPage, key: string) => p.locator(`.ps-field[data-key="${key}"] .ps-input`);
const label = (p: BrowserPage, key: string) => p.locator(`.ps-field[data-key="${key}"] > .ps-label`);

async function styleOf(l: ReturnType<BrowserPage['locator']>): Promise<Record<string, string>> {
  return l.first().evaluate((el) => {
    const s = (globalThis as unknown as { getComputedStyle(e: unknown): Record<string, string> }).getComputedStyle(el);
    return { left: s['borderLeftWidth'] ?? '', right: s['borderRightWidth'] ?? '', top: s['borderTopWidth'] ?? '', bottom: s['borderBottomWidth'] ?? '', bottomStyle: s['borderBottomStyle'] ?? '' };
  });
}

const checks: AttackChecks = {
  async "two columns, underlined answers and the space between questions, set in the builder's Design, draw on the hosted form at desktop width, and fall back to one column on a phone"({ h, expect }) {
    const f = await trialForm(h, expect);
    const page = await designOf(h, expect, f);
    try {
      await choose(page, 'design-columns', 'Two columns');
      await choose(page, 'design-input-style', 'Underline');
      await page.locator('#design-spacing').fill('40');
      await save(h, expect, page, f, { columns: 2, inputStyle: 'line', spacing: 40 });
      const desk = await hosted(h, expect, page, f, DESKTOP);
      const name = await boxOf(field(desk, 'name'), 'the name question');
      const email = await boxOf(field(desk, 'email'), 'the email question');
      const message = await boxOf(field(desk, 'message'), 'the long answer');
      const visit = await boxOf(field(desk, 'visit'), 'the choice');
      const seen = `name ${rnd(name)}, email ${rnd(email)}, long answer ${rnd(message)}, choice ${rnd(visit)}`;
      expect.ok(Math.abs(name.y - email.y) <= 2 && email.x >= name.x + name.width, `at desktop width the two text questions sit side by side (${seen})`);
      const row = email.x + email.width - name.x;
      expect.ok(message.y >= name.y + name.height && Math.abs(message.x - name.x) <= 2 && message.width >= row - 2, `the long answer takes the whole row below them (${seen})`);
      expect.ok(visit.y >= message.y + message.height && Math.abs(visit.x - name.x) <= 2 && visit.width >= row - 2, `the choice takes the whole row too (${seen})`);
      expect.ok(Math.abs(visit.y - (message.y + message.height) - 40) <= 1, `the space between questions is 40px (${seen})`);
      const line = await styleOf(answer(desk, 'name'));
      expect.ok(line['left'] === '0px' && line['right'] === '0px' && line['top'] === '0px' && line['bottom'] !== '0px' && line['bottomStyle'] !== 'none', `an underlined answer has no side or top border, only its line (${JSON.stringify(line)})`);
      const textarea = await styleOf(answer(desk, 'message'));
      expect.ok(textarea['left'] === '0px' && textarea['bottom'] !== '0px', `the long answer is underlined too (${JSON.stringify(textarea)})`);
      await desk.setViewportSize(PHONE);
      await desk.reload({ waitUntil: 'load' });
      expect.ok(await shows(field(desk, 'name'), 15_000), 'the hosted form shows at phone width');
      const pName = await boxOf(field(desk, 'name'), 'the name question');
      const pEmail = await boxOf(field(desk, 'email'), 'the email question');
      expect.ok(pEmail.y >= pName.y + pName.height && Math.abs(pEmail.x - pName.x) <= 2 && Math.abs(pEmail.width - pName.width) <= 2, `at 375px the two columns fall back to one: email under name, as wide (name ${rnd(pName)}, email ${rnd(pEmail)})`);
      const pMessage = await boxOf(field(desk, 'message'), 'the long answer');
      expect.ok(Math.abs(pMessage.y - (pEmail.y + pEmail.height) - 40) <= 1, `the space between questions is still 40px (email ${rnd(pEmail)}, long answer ${rnd(pMessage)})`);
    } finally {
      await page.context().close();
    }
  },

  async "labels beside the answer, set in the builder's Design, sit left of the box at desktop width and above it on a phone"({ h, expect }) {
    const f = await trialForm(h, expect);
    const page = await designOf(h, expect, f);
    try {
      await choose(page, 'design-labels', 'Beside the answer');
      await save(h, expect, page, f, { labels: 'left' });
      const desk = await hosted(h, expect, page, f, DESKTOP);
      for (const key of ['name', 'email', 'message']) {
        const l = await boxOf(label(desk, key), `the ${key} label`);
        const a = await boxOf(answer(desk, key), `the ${key} answer`);
        const mid = l.y + l.height / 2;
        expect.ok(l.x + l.width <= a.x + 1 && mid >= a.y && mid <= a.y + a.height, `at desktop width the ${key} label sits left of its box, on its row (label ${rnd(l)}, box ${rnd(a)})`);
      }
      await desk.setViewportSize(PHONE);
      await desk.reload({ waitUntil: 'load' });
      expect.ok(await shows(field(desk, 'name'), 15_000), 'the hosted form shows at phone width');
      for (const key of ['name', 'email']) {
        const l = await boxOf(label(desk, key), `the ${key} label`);
        const a = await boxOf(answer(desk, key), `the ${key} answer`);
        expect.ok(l.y + l.height <= a.y + 1 && Math.abs(l.x - a.x) <= 4, `at 375px the ${key} label falls back to above its box (label ${rnd(l)}, box ${rnd(a)})`);
      }
    } finally {
      await page.context().close();
    }
  },

  async "hidden labels, set in the builder's Design, are not seen on the hosted form but stay in the accessibility tree, each answer's placeholder its label"({ h, expect }) {
    const f = await trialForm(h, expect);
    const page = await designOf(h, expect, f);
    try {
      await choose(page, 'design-labels', 'Hidden (shown inside the box)');
      await save(h, expect, page, f, { labels: 'hidden' });
      const desk = await hosted(h, expect, page, f, DESKTOP);
      for (const [key, words_] of [['name', NAME], ['email', EMAIL], ['message', MESSAGE]] as const) {
        const l = await boxOf(label(desk, key), `the ${key} label`);
        expect.ok(l.width <= 1 && l.height <= 1, `the ${key} label is not seen: its box is ${rnd(l)}`);
        expect.equal(await answer(desk, key).first().getAttribute('placeholder'), words_, `the ${key} answer's placeholder is its label`);
        const named = desk.getByRole('textbox', { name: words_, exact: true });
        expect.equal(await named.count(), 1, `the ${key} answer is still named "${words_}" in the accessibility tree`);
      }
      const tree = await desk.locator('form').first().ariaSnapshot();
      expect.ok(tree.includes(`textbox "${NAME}"`) && tree.includes(`textbox "${EMAIL}"`), `the accessibility tree names the answers by their labels (${tree.slice(0, 500)})`);
      expect.ok(await shows(desk.locator('.ps-field[data-key="visit"] legend'), 5_000), "the choice's question still shows");
    } finally {
      await page.context().close();
    }
  },

  async 'sites.forms.update refuses columns 3, spacing 200 and labels inside, naming the field'({ h, expect }) {
    const f = await trialForm(h, expect);
    const designNow = async () => {
      const read = await rest(h, USER).call('sites.forms.get', { id: f.id });
      return JSON.stringify(read.ok ? ((read.data as { design?: unknown }).design ?? null) : 'unread');
    };
    const before = await designNow();
    const cases: [string, Record<string, unknown>, string][] = [
      ['columns 3', { columns: 3 }, 'design.columns'],
      ['spacing 200', { spacing: 200 }, 'design.spacing'],
      ['spacing 3', { spacing: 3 }, 'design.spacing'],
      ["labels 'inside'", { labels: 'inside' }, 'design.labels'],
      ["inputStyle 'pill'", { inputStyle: 'pill' }, 'design.inputStyle'],
    ];
    for (const [what, design, path] of cases) {
      const outcome = await rest(h, USER).call('sites.forms.update', { id: f.id, design });
      const paths = outcome.ok ? [] : (outcome.error.fields ?? []).map((x) => String(x.path));
      expect.ok(!outcome.ok && outcome.error.code === 'invalid_input' && paths.some((p) => p === path || p.startsWith(`${path}.`)), `${what} is refused at ${path} (${JSON.stringify(outcome).slice(0, 400)})`);
    }
    expect.equal(await designNow(), before, 'nothing was saved');
  },
};

export default checks;
