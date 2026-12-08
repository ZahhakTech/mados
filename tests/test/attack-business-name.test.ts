// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { attackCheck } from '../src/acceptance/attacks.ts';
import { boot, type Harness } from '../src/index.ts';
import { acceptanceExpect } from './attack-acceptance.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const check = <T>(name: string) => attackCheck<T>('business-name.ts', name, { h, expect: acceptanceExpect });

type Refusal = { code: string; message: string; paths: string[] } | null;
type Setting = { value: unknown; source: string; locked: boolean };
type Answer = { key: string; value: unknown; source: string; locked: boolean } | null;

describe('every reader of the business name uses the name the Business profile page saved', () => {
  it("a suggested review reply is written in the business's name", async () => {
    const out = await check<{ name: string; prompt: string; draft: string | null }>('the suggested reply after a rename');
    expect(out.prompt, 'the brief the model was given').toContain(`from ${out.name}`);
    expect(out.prompt).not.toContain('from the business');
    expect(out.draft ?? '').not.toBe('');
  }, 300_000);

  it("the reviews' AI summary is asked for by the business's name", async () => {
    const out = await check<{ name: string; prompt: string; summary: string | null }>("the reviews' AI summary after a rename");
    expect(out.prompt, 'the brief the model was given').toContain(`reviews of ${out.name}`);
    expect(out.prompt).not.toContain('reviews of the business');
    expect(out.summary ?? '').not.toBe('');
  }, 300_000);

  it("a Video collector's statement and consent wording name the business, for its maker and for a visitor", async () => {
    const out = await check<{ name: string; statement: string; consentWording: string; page: { businessName: string; statement: string; consentWording: string } }>('a Video collector made after a rename');
    expect(out.statement).toContain(`I allow ${out.name} to publish`);
    expect(out.consentWording).toContain(`${out.name} may email me`);
    expect(out.page).toEqual({ businessName: out.name, statement: out.statement, consentWording: out.consentWording });
    expect(`${out.statement} ${out.consentWording}`).not.toContain('this business');
  }, 300_000);

  it("a video testimonial's statement names the business, on the testimonial and on the Contact's page", async () => {
    const out = await check<{ name: string; statement: string; page: { businessName: string; statement: string } }>('a video testimonial asked for after a rename');
    expect(out.statement).toContain(`I allow ${out.name} to publish`);
    expect(out.statement).not.toContain('this business');
    expect(out.page).toEqual({ businessName: out.name, statement: out.statement });
  }, 300_000);

  it("an ad's draft is written for the business by name", async () => {
    const out = await check<{ name: string; prompt: string; adId: string }>('an ad drafted after a rename');
    expect(out.prompt, 'the brief the model was given').toContain(`Write ad copy for ${out.name}`);
    expect(out.prompt).not.toContain('a local business');
  }, 300_000);
});

describe("the Setting in a Sub-account is the client's name", () => {
  it("settings.get answers the client's name, as the Sub-account's own", async () => {
    const out = await check<{ client: string; setting: Setting }>('the Setting read in a Sub-account');
    expect(out.client).not.toBe('');
    expect(out.setting).toEqual({ value: out.client, source: 'sub-account', locked: false });
  });

  it('settings.general.set renames the client, and the same name again is kept with no Activity log entry', async () => {
    const out = await check<{
      name: string;
      before: { client: string; entries: number };
      set: { refusal: Refusal; answer: Answer; client: string; setting: Setting; entries: number };
      again: { refusal: Refusal; answer: Answer; client: string; entries: number };
    }>('the Setting set in a Sub-account, then set to the same name');
    expect(out.before.client).not.toBe(out.name);
    expect(out.set.refusal).toBeNull();
    expect(out.set.answer).toMatchObject({ key: 'general.business-name', value: out.name, source: 'sub-account', locked: false });
    expect(out.set.client, 'clients.get after the set').toBe(out.name);
    expect(out.set.setting).toEqual({ value: out.name, source: 'sub-account', locked: false });
    expect(out.set.entries, 'the rename is in the Activity log').toBe(out.before.entries + 1);
    expect(out.again.refusal).toBeNull();
    expect(out.again.answer).toMatchObject({ key: 'general.business-name', value: out.name, source: 'sub-account', locked: false });
    expect(out.again.client).toBe(out.name);
    expect(out.again.entries, 'the same name again logs nothing').toBe(out.set.entries);
  });

  it('an empty name is refused at value, and one of spaces alone too, the name as it was', async () => {
    const out = await check<{ before: string; empty: Refusal; spaces: Refusal; after: string; setting: Setting }>('the Setting set to an empty name');
    expect(out.empty).toMatchObject({ code: 'invalid_input', paths: ['value'] });
    expect(`${out.empty?.message ?? ''}`).toContain('A business needs a name.');
    expect(out.spaces).toMatchObject({ code: 'invalid_input', paths: ['value'] });
    expect(out.after).toBe(out.before);
    expect(out.setting.value).toBe(out.before);
  });

  it("a name the Account locked refuses the set in clients.update's own words, and settings.get says the Account's, locked", async () => {
    const out = await check<{ before: string; throughSetting: Refusal; throughClient: Refusal; setting: Setting; after: string }>('the Setting set while the Account locked the name');
    expect(out.throughClient?.code, "clients.update refuses the locked name for the Sub-account's Admin").toBe('forbidden');
    expect(out.throughSetting).toMatchObject({ code: 'forbidden', message: out.throughClient?.message });
    expect(out.setting).toEqual({ value: out.before, source: 'account', locked: true });
    expect(out.after).toBe(out.before);
  });
});

describe('the Setting at Account scope stays a plain setting', () => {
  interface AtAccount {
    value: string;
    set: Refusal;
    answer: Setting | null;
    account: Setting;
    birch: Setting;
    before: Record<string, string>;
    after: Record<string, string>;
    cleared: Refusal;
    accountAfter: Setting;
  }
  let set: Promise<AtAccount> | undefined;
  const atAccount = (): Promise<AtAccount> => (set ??= check<AtAccount>('the Setting set at Account scope'));

  it("the Account's value is kept as its own setting, cleared again as one, and renames no client", async () => {
    const out = await atAccount();
    expect(out.set).toBeNull();
    expect(out.answer).toMatchObject({ value: out.value, locked: false });
    expect(out.account).toMatchObject({ value: out.value, locked: false });
    expect(out.after).toEqual(out.before);
    expect(out.cleared, 'a plain setting takes an empty value').toBeNull();
    expect(out.accountAfter.value).toBe('');
  });

  it("a Sub-account still reads its own name, never the Account's value", async () => {
    const out = await atAccount();
    expect(out.birch).toEqual({ value: out.after['Birch'], source: 'sub-account', locked: false });
    expect(out.birch.value).not.toBe(out.value);
  });
});

describe("a business's name is never copied", () => {
  it('a new Shared item of the business name is refused at definition, saying the name is its own', async () => {
    const out = await check<{ refusal: Refusal; held: number }>('a new Shared item of the business name');
    expect(out.refusal).toMatchObject({ code: 'invalid_input', paths: ['definition'] });
    expect(out.refusal?.message ?? '').toContain("A business's name is its own and cannot be shared: each Sub-account keeps its name.");
    expect(out.held, 'no item of the business name is kept').toBe(0);
  });

  type Held = Record<string, { client: string; setting: Setting; entries: number }>;
  type Pushed = { status: string; results: Record<string, { status: string; reason: string | null } | null> };
  interface Older {
    before: Held;
    link: { refusal: Refusal; results: { ok: boolean; error: unknown }[] | null };
    afterLink: Held;
    push: { refusal: Refusal; result: Pushed | null };
    after: Held;
    others: Record<string, Pushed>;
    held: Record<string, { dateFormat: unknown; language: unknown }>;
  }
  let older: Promise<Older> | undefined;
  const olderItem = (): Promise<Older> => (older ??= check<Older>("an older Shared item of the business name, pushed with the Account's other general settings"));

  it('an older Shared item of it, linked and pushed, is passed over with no error', async () => {
    const out = await olderItem();
    expect(out.link.refusal).toBeNull();
    expect(out.link.results).toEqual([{ ok: true, error: null }, { ok: true, error: null }]);
    expect(out.push.refusal).toBeNull();
    expect(out.push.result?.status).toBe('finished');
    for (const [name, result] of Object.entries(out.push.result?.results ?? {})) {
      expect(result?.status, `${name}'s result of the push`).not.toBe('failed');
      expect(result?.reason ?? null, `${name}'s result of the push`).toBeNull();
    }
  }, 300_000);

  it("and every receiving Sub-account's name stays as it was, with no rename in its Activity log", async () => {
    const out = await olderItem();
    for (const [name, was] of Object.entries(out.before)) {
      for (const [when, now] of [['after the link', out.afterLink[name]], ['after the push', out.after[name]]] as const) {
        expect(now?.client, `${name}'s name ${when}`).toBe(was.client);
        expect(now?.entries, `the entries naming ${name} ${when}`).toBe(was.entries);
      }
    }
  }, 300_000);

  it("and each still reads its own name from the Setting, never the item's value", async () => {
    const out = await olderItem();
    for (const [name, was] of Object.entries(out.before)) {
      expect(out.afterLink[name]?.setting, `${name}'s business name after the link`).toEqual({ value: was.client, source: 'sub-account', locked: false });
      expect(out.after[name]?.setting, `${name}'s business name after the push`).toEqual({ value: was.client, source: 'sub-account', locked: false });
    }
  }, 300_000);

  it("the Account's date format and language, shared with the same Sub-accounts, still arrive", async () => {
    const out = await olderItem();
    for (const [key, pushed] of Object.entries(out.others)) {
      expect(pushed.status, `the push of ${key}`).toBe('finished');
      for (const [name, result] of Object.entries(pushed.results)) expect(result, `${key} in ${name}`).toEqual({ status: 'updated', reason: null });
    }
    expect(out.held).toEqual({ Birch: { dateFormat: 'year-month-day', language: 'fr-CA' }, Cedar: { dateFormat: 'year-month-day', language: 'fr-CA' } });
  }, 300_000);
});
