// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { S, USER, done, poll, rest } from './helpers.ts';

type Page = Awaited<ReturnType<Awaited<ReturnType<Harness['browser']>>['page']>>;

async function header(page: Page): Promise<{ draftLabel: string | null; button: string; disabled: boolean }> {
  const builder = page.locator('[data-testid="form-builder"]');
  const label = builder.getByText(/Draft v\d+/).first();
  const button = page.locator('[data-testid="form-publish"]');
  return {
    draftLabel: (await label.count()) > 0 ? ((await label.textContent()) ?? '').trim() : null,
    button: ((await button.textContent()) ?? '').replace(/\s+/g, ' ').trim(),
    disabled: await button.isDisabled(),
  };
}

const read = (h: Harness, expect: Expect, id: string, what: string) => done(expect, rest(h, USER), S.FormGet, { id }, what);

async function readsPublished(h: Harness, expect: Expect, page: Page, id: string, when: string): Promise<void> {
  const says = await header(page);
  const now = await read(h, expect, id, `reading it ${when}`);
  expect.ok(says.draftLabel === null && !/publish changes/i.test(says.button), `${when}, the header shows no draft-version label and no "Publish changes" (it says ${JSON.stringify(says)}; the read says changed ${String(now.changed)})`);
  expect.ok(says.disabled && /published/i.test(says.button), `${when}, the publish button is disabled and reads "Published" (it says ${JSON.stringify(says)})`);
  expect.equal((await read(h, expect, id, `reading it ${when}`)).changed, false, `${when}, the read says nothing changed since it was published`);
}

async function relabel(page: Page, label: string): Promise<void> {
  const input = page.locator('[data-testid="field-label"]').first();
  if ((await input.count()) === 0) await page.locator('[data-testid="field-toggle"]').first().click();
  await input.fill(label);
}

export async function headerAfterPublish(h: Harness, expect: Expect, page: Page, id: string, kind: 'form' | 'quiz'): Promise<void> {
  const draft = await read(h, expect, id, `reading the draft ${kind}`);
  expect.equal(draft.status, 'draft', `given a draft ${kind}`);
  const button = page.locator('[data-testid="form-publish"]');
  const opened = page.locator('[data-testid="form-open"]');
  await button.click();
  const live = await opened.waitFor({ state: 'visible', timeout: 20_000 }).then(() => true, () => false);
  expect.ok(live && (await read(h, expect, id, `reading the ${kind}`)).status === 'published', `pressing Publish puts the ${kind} live`);
  await poll(async () => ((await button.isDisabled()) ? true : null), 'the header taking the publish in', 8_000).catch(() => null);
  await readsPublished(h, expect, page, id, 'right after Publish');
  expect.equal(draft.changed, false, `and the never-published draft ${kind} read as not changed`);

  await page.reload();
  await opened.waitFor({ state: 'visible', timeout: 30_000 });
  await readsPublished(h, expect, page, id, 'after a reload');

  const first = draft.fields[0]?.label ?? '';
  await relabel(page, `${first} (new)`);
  await page.locator('[data-testid="fields-save"]').click();
  await poll(async () => ((await read(h, expect, id, 'reading the saved change')).fields[0]?.label === `${first} (new)` ? true : null), 'the changed field being saved', 20_000);
  await poll(async () => (/publish changes/i.test((await header(page)).button) ? true : null), 'the header taking the saved change in', 15_000).catch(() => null);
  const changed = await header(page);
  expect.ok(/publish changes/i.test(changed.button) && !changed.disabled && changed.draftLabel !== null, `after a field is changed and saved, the button reads "Publish changes", enabled, with the draft label back (it says ${JSON.stringify(changed)})`);
  expect.equal((await read(h, expect, id, 'reading it after the saved change')).changed, true, 'and the read says it changed since it was published');

  await button.click();
  await poll(async () => ((await button.isDisabled()) ? true : null), 'the header settling after publishing the change', 20_000);
  await readsPublished(h, expect, page, id, 'after publishing the change');
  await relabel(page, `${first} (unsaved)`);
  const pending = await header(page);
  expect.ok(!pending.disabled, `with an unsaved edit in the builder, the publish button is enabled (it says ${JSON.stringify(pending)})`);
}
