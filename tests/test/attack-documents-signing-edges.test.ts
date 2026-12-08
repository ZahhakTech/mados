// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import type { Harness } from '../src/index.ts';
import type { HarnessBrowser } from '../src/browser.ts';
import { bootPayments } from './attack-payments.ts';
import { OWNER, PNG, clientTree, field, linkOf, makeDocument, ok, para, person, prose, rest, row, send, template, tokenOf, tree, typed, verdict, visitor, type Doc, type Person } from './attack-documents-fields.ts';
import { PHONE, WAIT, WIDE, agreement, current, focused, marker, onField, open, progressReads, small, step, type Page, type Size } from './attack-documents-signing.ts';

let h: Harness;
let browser: HarnessBrowser;
beforeAll(async () => {
  h = await bootPayments({ engine: true, template: await acceptanceTemplate() });
  browser = await h.browser();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

async function adoptOffered(page: Page): Promise<void> {
  const adopt = page.getByRole('dialog', { name: 'Your signature', exact: true });
  await adopt.getByRole('button', { name: 'Use this', exact: true }).click();
  await adopt.waitFor({ state: 'hidden', timeout: WAIT });
}

async function fillClient(page: Page, company: string, plan: 'Basic' | 'Pro', terms = true): Promise<void> {
  await page.getByRole('textbox', { name: 'Company name (required)', exact: true }).fill(company);
  await page.getByRole('combobox', { name: 'Plan (required)', exact: true }).click();
  await page.getByRole('option', { name: plan, exact: true }).click();
  if (terms) await page.getByRole('checkbox', { name: 'I accept the terms (required)', exact: true }).check();
}

describe('a required field left empty', () => {
  for (const size of [PHONE, WIDE]) {
    it(`regression: at ${size.width}px, with the terms box left unticked and everything else done, there is no Finish and no Agree and sign anywhere; the progress says 4 of 5 and Next field goes to the terms box, ringed, on screen, still with its asterisk`, async () => {
      const { doc, ada } = await agreement(h, { ada: ['Dorothy', 'Vaughan'], bob: ['Katherine', 'Johnson'] });
      const page = await open(browser, linkOf(doc, ada.id), size);
      await fillClient(page, 'Vaughan Computing Ltd', 'Basic', false);
      await page.getByRole('button', { name: 'Signature (required)', exact: true }).click();
      await adoptOffered(page);
      const seen: Record<string, unknown> = {
        progress: (await progressReads(page, '4 of 5 required done')).text,
        finish: await step(page, 'Finish').count(),
        agree: await page.getByRole('button', { name: 'Agree and sign', exact: true }).count(),
        next: await step(page, 'Next field').isVisible(),
      };
      await step(page, 'Next field').click();
      const on = await onField(page, 'terms');
      Object.assign(seen, {
        focus: (await focused(page)).field,
        current: await current(page),
        on: { ringed: on.ringed, onScreen: on.onScreen },
        star: /\*/.test(await page.locator('[data-field-id="terms"]').innerText()),
        marker: size.width >= 1280 ? (await marker(page)).words : '',
      });
      expect(seen, on.why).toEqual({ progress: '4 of 5 required done', finish: 0, agree: 0, next: true, focus: 'terms', current: ['terms'], on: { ringed: true, onScreen: true }, star: true, marker: size.width >= 1280 ? 'Fill in' : '' });
      expect((await row(h, doc.id, ada.id)).signature, 'nothing signed').toBeNull();
    }, 4 * 60_000);
  }

  async function filledInFromReview(names: [string, string], company: string, size: Size): Promise<Page> {
    const { doc, ada } = await agreement(h, { ada: names, bob: ['Paul', 'Baran'] });
    const page = await open(browser, linkOf(doc, ada.id), size);
    await fillClient(page, company, 'Pro');
    await page.getByRole('button', { name: 'Signature (required)', exact: true }).click();
    await adoptOffered(page);
    await step(page, 'Finish').click();
    const finish = page.getByRole('dialog', { name: 'Finish signing', exact: true });
    await finish.waitFor({ timeout: WAIT });
    if ((await finish.getByRole('button', { name: 'Fill in', exact: true }).count()) !== 1) throw new Error('guard: Notes should be the one row left blank');
    await finish.getByRole('button', { name: 'Fill in', exact: true }).click();
    await finish.waitFor({ state: 'hidden', timeout: WAIT });
    return page;
  }

  it('regression: at 375px, Fill in on the row left blank closes the review and marks that field as the one she is on, ringed and on screen', async () => {
    const page = await filledInFromReview(['Radia', 'Perlman'], 'Perlman Networks Ltd', PHONE);
    const on = await onField(page, 'notes');
    expect({ current: await current(page), on: { ringed: on.ringed, onScreen: on.onScreen }, dialogs: await page.getByRole('dialog').count() }, on.why).toEqual({ current: ['notes'], on: { ringed: true, onScreen: true }, dialogs: 0 });
  }, 3 * 60_000);

  it('regression: at 1280px, Fill in on the row left blank closes the review with focus in that field, so what she types next goes there', async () => {
    const page = await filledInFromReview(['Sophie', 'Wilson'], 'Wilson Microprocessors Ltd', WIDE);
    await page.keyboard.type('Invoices to the finance team');
    expect({ focus: (await focused(page)).field, notes: await page.getByRole('textbox', { name: 'Notes', exact: true }).inputValue() }).toEqual({ focus: 'notes', notes: 'Invoices to the finance team' });
  }, 3 * 60_000);

  it("regression: at 1280px, Tab from Company name passes only her own fields in reading order, never the Business's", async () => {
    const { doc, ada } = await agreement(h, { ada: ['Mary', 'Jackson'], bob: ['Annie', 'Easley'] });
    const page = await open(browser, linkOf(doc, ada.id), WIDE);
    await step(page, 'Start').click();
    const order: (string | null)[] = [(await focused(page)).field];
    for (let i = 0; i < 6; i++) {
      await page.keyboard.press('Tab');
      order.push((await focused(page)).field);
    }
    expect(order).toEqual(['company', 'plan', 'terms', 'notes', 'client-sign', 'client-initials', null]);
  }, 3 * 60_000);
});

describe('a tick box then the signature at once', () => {
  it('regression: at 375px, the terms box ticked and the signature opened and adopted straight after, the box stays ticked, through Finish and in what she signed', async () => {
    const { doc, ada } = await agreement(h, { ada: ['Grace', 'Brewster'], bob: ['Jean', 'Bartik'] });
    const page = await open(browser, linkOf(doc, ada.id), PHONE);
    await fillClient(page, 'Brewster Compilers Ltd', 'Pro', false);
    const terms = page.getByRole('checkbox', { name: 'I accept the terms (required)', exact: true });
    await terms.click();
    await page.getByRole('button', { name: 'Signature (required)', exact: true }).click();
    await adoptOffered(page);
    const seen: Record<string, unknown> = { ticked: await terms.isChecked(), progress: (await progressReads(page, 'All done. Finish to sign.')).text };
    await step(page, 'Finish').click();
    await page.getByRole('dialog', { name: 'Finish signing', exact: true }).getByRole('button', { name: 'Agree and sign', exact: true }).click();
    await page.getByTestId('signed-notice').waitFor({ timeout: WAIT }).catch(() => undefined);
    seen['signed'] = ((await row(h, doc.id, ada.id)).fills?.['terms'] as { checked?: boolean } | undefined)?.checked ?? null;
    expect(seen).toEqual({ ticked: true, progress: 'All done. Finish to sign.', signed: true });
  }, 3 * 60_000);
});

describe('a signature and initials adopted apart', () => {
  async function readyToSign(names: [string, string], company: string): Promise<{ page: Page; doc: Doc; ada: Person }> {
    const { doc, ada } = await agreement(h, { ada: names, bob: ['George', 'Antheil'] });
    const page = await open(browser, linkOf(doc, ada.id), WIDE);
    await fillClient(page, company, 'Pro');
    return { page, doc, ada };
  }

  async function uploadSignature(page: Page): Promise<void> {
    await page.getByRole('button', { name: 'Signature (required)', exact: true }).click();
    const adopt = page.getByRole('dialog', { name: 'Your signature', exact: true });
    await adopt.getByRole('tab', { name: 'Upload', exact: true }).click();
    await adopt.getByTestId('adopt-upload').setInputFiles({ name: 'signature.png', mimeType: 'image/png', buffer: Buffer.from(PNG.split(',')[1] ?? '', 'base64') });
    await adopt.getByRole('img', { name: 'Your uploaded signature', exact: true }).waitFor({ timeout: WAIT });
    await adopt.getByRole('button', { name: 'Use this', exact: true }).click();
    await adopt.waitFor({ state: 'hidden', timeout: WAIT });
  }

  it('regression: at 1280px, an uploaded signature picture leaves the initials to do: 4 of 5, and Next field goes to the initials, the margin saying Initial, with a dialog for the initials', async () => {
    const { page } = await readyToSign(['Hedy', 'Lamarr'], 'Lamarr Radio Ltd');
    await uploadSignature(page);
    const seen: Record<string, unknown> = { progress: (await progressReads(page, '4 of 5 required done')).text };
    await step(page, 'Next field').click();
    await page.getByRole('dialog', { name: 'Your initials', exact: true }).waitFor({ timeout: WAIT });
    Object.assign(seen, { current: await current(page), marker: (await marker(page)).words });
    expect(seen).toEqual({ progress: '4 of 5 required done', current: ['client-initials'], marker: 'Initial' });
  }, 3 * 60_000);

  it('regression: at 1280px, after an uploaded signature picture, the initials dialog opens on Type offering her initials, and Use this keeps initials apart from the signature picture', async () => {
    const { page, doc, ada } = await readyToSign(['Ida', 'Rhodes'], 'Rhodes Numerical Ltd');
    await uploadSignature(page);
    await step(page, 'Next field').click();
    const dialog = page.getByRole('dialog', { name: 'Your initials', exact: true });
    await dialog.waitFor({ timeout: WAIT });
    const seen: Record<string, unknown> = {
      tab: (await dialog.getByRole('tab', { selected: true }).innerText()).trim(),
      picture: await dialog.getByRole('img', { name: 'Your uploaded signature', exact: true }).count(),
      offered: await dialog.getByRole('textbox', { name: 'Your initials', exact: true }).getAttribute('placeholder').catch(() => null),
    };
    await dialog.getByRole('button', { name: 'Use this', exact: true }).click();
    await dialog.waitFor({ state: 'hidden', timeout: WAIT });
    await step(page, 'Finish').click();
    await page.getByRole('dialog', { name: 'Finish signing', exact: true }).getByRole('button', { name: 'Agree and sign', exact: true }).click();
    await page.getByTestId('signed-notice').waitFor({ timeout: WAIT });
    const fills = (await row(h, doc.id, ada.id)).fills ?? {};
    const sign = fills['client-sign'] as { image?: string } | undefined;
    const initials = fills['client-initials'] as { image?: string; text?: string } | undefined;
    seen['initialsAreTheSignature'] = sign?.image !== undefined && initials?.image === sign.image;
    expect(seen).toEqual({ tab: 'Type', picture: 0, offered: 'IR', initialsAreTheSignature: false });
  }, 3 * 60_000);

  it('regression: at 1280px, after typing her signature in full, Initial opens its dialog empty, offering her initials, and her initials stay KHVB', async () => {
    const { page, doc, ada } = await readyToSign(['Kathleen', 'Booth'], 'Booth Assembly Ltd');
    await page.getByRole('button', { name: 'Signature (required)', exact: true }).click();
    const adopt = page.getByRole('dialog', { name: 'Your signature', exact: true });
    await adopt.getByRole('textbox', { name: 'Your full name', exact: true }).fill('Kathleen H. V. Booth');
    await adopt.getByRole('button', { name: 'Use this', exact: true }).click();
    await adopt.waitFor({ state: 'hidden', timeout: WAIT });
    expect((await progressReads(page, 'All done. Finish to sign.')).text, 'guard: initials follow from the typed signature').toBe('All done. Finish to sign.');
    expect((await page.locator('[data-field-id="client-initials"]').innerText()).trim(), 'guard: the initials shown').toBe('KHVB');
    await page.getByRole('button', { name: 'Initials (required)', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Your initials', exact: true });
    await dialog.waitFor({ timeout: WAIT });
    const seen: Record<string, unknown> = { value: await dialog.getByRole('textbox', { name: 'Your initials', exact: true }).inputValue() };
    await dialog.getByRole('button', { name: 'Use this', exact: true }).click();
    await dialog.waitFor({ state: 'hidden', timeout: WAIT });
    seen['shown'] = (await page.locator('[data-field-id="client-initials"]').innerText()).trim();
    await step(page, 'Finish').click();
    await page.getByRole('dialog', { name: 'Finish signing', exact: true }).getByRole('button', { name: 'Agree and sign', exact: true }).click();
    await page.getByTestId('signed-notice').waitFor({ timeout: WAIT }).catch(() => undefined);
    seen['kept'] = ((await row(h, doc.id, ada.id)).fills?.['client-initials'] as { text?: string } | undefined)?.text ?? null;
    expect(seen).toEqual({ value: '', shown: 'KHVB', kept: 'KHVB' });
  }, 3 * 60_000);
});

describe('the dialogs at phone width', () => {
  it('regression: at 375px every control of the signature dialog and of Finish is a 44px tap target, their Close buttons and the Type, Draw and Upload tabs included', async () => {
    const t = await template(h, { body: prose(clientTree()) });
    const ada = await person(h, 'Evelyn', 'Berezin');
    const doc = await send(h, (await makeDocument(h, t.id, [{ contactId: ada.id }])).id);
    const page = await open(browser, linkOf(doc, ada.id), PHONE);
    await page.getByRole('button', { name: 'Signature (required)', exact: true }).click();
    const adopt = page.getByRole('dialog', { name: 'Your signature', exact: true });
    await adopt.waitFor({ timeout: WAIT });
    const adoptSmall = await small([
      ['Type', adopt.getByRole('tab', { name: 'Type', exact: true })],
      ['Draw', adopt.getByRole('tab', { name: 'Draw', exact: true })],
      ['Upload', adopt.getByRole('tab', { name: 'Upload', exact: true })],
      ['Your full name', adopt.getByRole('textbox', { name: 'Your full name', exact: true })],
      ['Cancel', adopt.getByRole('button', { name: 'Cancel', exact: true })],
      ['Use this', adopt.getByRole('button', { name: 'Use this', exact: true })],
      ['Close', adopt.getByRole('button', { name: 'Close', exact: true })],
    ]);
    await adoptOffered(page);
    await fillClient(page, 'Berezin Word Processing Ltd', 'Basic');
    await step(page, 'Finish').click();
    const finish = page.getByRole('dialog', { name: 'Finish signing', exact: true });
    await finish.waitFor({ timeout: WAIT });
    const finishSmall = await small([
      ['Fill in', finish.getByRole('button', { name: 'Fill in', exact: true })],
      ['Cancel', finish.getByRole('button', { name: 'Cancel', exact: true })],
      ['Agree and sign', finish.getByRole('button', { name: 'Agree and sign', exact: true })],
      ['Close', finish.getByRole('button', { name: 'Close', exact: true })],
    ]);
    expect({ adopt: adoptSmall, finish: finishSmall }).toEqual({ adopt: [], finish: [] });
  }, 3 * 60_000);

  it("regression: at 375px the Close of a dialog outside documents (Tasks' Add task) is a 44px tap target", async () => {
    const page = await browser.page({ as: OWNER, subAccount: 'Acme' });
    await page.setViewportSize(PHONE);
    await page.goto(browser.path('Acme', 'tasks'));
    await page.getByTestId('add-task-button').click({ timeout: WAIT });
    const dialog = page.getByRole('dialog');
    await dialog.waitFor({ timeout: WAIT });
    expect(await small([['Close', dialog.getByRole('button', { name: 'Close', exact: true })]])).toEqual([]);
  }, 3 * 60_000);
});

describe('typed initials are initials', () => {
  async function initialled(last: string): Promise<{ doc: Doc; ada: Person }> {
    const body = prose(
      tree(
        para(field({ id: 'client-sign', kind: 'signature', role: 'Client' }), field({ id: 'client-initials', kind: 'initials', role: 'Client' })),
        para(field({ id: 'biz-sign', kind: 'signature', role: 'Business' }), field({ id: 'biz-initials', kind: 'initials', role: 'Business' })),
      ),
    );
    const t = await template(h, { body });
    const ada = await person(h, 'Ada', last);
    const made = ok<Doc>(await rest(h).call('payments.documents.create', { templateId: t.id, recipients: [{ contactId: ada.id }], businessRole: 'Business' }), 'making the document');
    return { doc: await send(h, made.id), ada };
  }

  it('regression: sign refuses typed initials of 11 characters naming initials.value, and takes 10', async () => {
    const long = await initialled('Lovelace-Byron');
    const refused = await visitor(h).call('payments.documents.sign', { token: tokenOf(linkOf(long.doc, long.ada.id)), signature: typed('Ada Lovelace'), initials: typed('ABCDEFGHIJK') });
    const ten = await initialled('King-Noel');
    const taken = await visitor(h).call('payments.documents.sign', { token: tokenOf(linkOf(ten.doc, ten.ada.id)), signature: typed('Ada King'), initials: typed('ABCDEFGHIJ') });
    expect({ refused: verdict(refused), taken: verdict(taken), kept: (await row(h, long.doc.id, long.ada.id)).fills }).toEqual({ refused: 'invalid_input initials.value', taken: 'ok', kept: null });
  }, 3 * 60_000);

  it('regression: countersign refuses typed initials of 11 characters naming initials.value', async () => {
    const { doc } = await initialled('Countersigned');
    const refused = await rest(h).call('payments.documents.countersign', { id: doc.id, signature: typed('Jordan Avery Reed'), initials: typed('JORDANAVERY') });
    expect(verdict(refused)).toBe('invalid_input initials.value');
  }, 3 * 60_000);
});

