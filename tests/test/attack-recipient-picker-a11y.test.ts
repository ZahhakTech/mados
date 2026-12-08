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
  h.currentStep = 'attack-recipient-picker-a11y';
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const check = <T>(name: string) => attackCheck<T>('recipient-picker-a11y.ts', name, { h, expect: acceptanceExpect });

interface Read {
  focus: string | null;
  role: string | null;
  name: string | null;
  haspopup: string | null;
  expanded: string | null;
}

describe('New message starts on To, a combobox a screen reader names', () => {
  it('from the inbox: focus on To, a combobox named "To" whose popup is a dialog; ArrowDown opens its list with the focus in it; one Escape closes only the list, focus back on To; the next closes the dialog', async () => {
    const seen = await check<{
      start: Read;
      byRole: number;
      opened: Read & { popup: { shown: boolean; holdsFocus: boolean } };
      firstEscape: Read & { dialogOpen: boolean };
      secondEscape: { dialogClosed: boolean };
    }>('New message from the inbox');
    console.log(`RECIPIENT-PICKER new message ${JSON.stringify(seen)}`);
    expect({ ...seen, opened: { ...seen.opened, focus: null } }).toEqual({
      start: { focus: 'new-message-to', role: 'combobox', name: 'To', haspopup: 'dialog', expanded: 'false' },
      byRole: 1,
      opened: { focus: null, role: 'combobox', name: 'To', haspopup: 'dialog', expanded: 'true', popup: { shown: true, holdsFocus: true } },
      firstEscape: { focus: 'new-message-to', role: 'combobox', name: 'To', haspopup: 'dialog', expanded: 'false', dialogOpen: true },
      secondEscape: { dialogClosed: true },
    });
  }, 300_000);

  it('for a Contact (?to=): focus on To, a combobox named "To: <her name>"', async () => {
    const seen = await check<{ full: string; read: Read; byRole: number }>('New message for a Contact');
    console.log(`RECIPIENT-PICKER new message for ${JSON.stringify(seen)}`);
    expect({ read: seen.read, byRole: seen.byRole }).toEqual({
      read: { focus: 'new-message-to', role: 'combobox', name: `To: ${seen.full}`, haspopup: 'dialog', expanded: 'false' },
      byRole: 1,
    });
  }, 300_000);
});

describe('other pickers of the shared Combobox name their field the same way', () => {
  it('the inbox Tag filter (the tag picker) is a combobox named "Tag"; ArrowDown opens it; a tag picked, it is "Tag: <tag>"', async () => {
    const seen = await check<{ tag: string; before: { read: Read; byRole: number }; opens: boolean; after: { name: string | null; byRole: number } }>('the inbox Tag filter');
    console.log(`RECIPIENT-PICKER tag filter ${JSON.stringify(seen)}`);
    expect({ before: { ...seen.before, read: { ...seen.before.read, focus: null } }, opens: seen.opens, after: seen.after }).toEqual({
      before: { read: { focus: null, role: 'combobox', name: 'Tag', haspopup: 'dialog', expanded: 'false' }, byRole: 1 },
      opens: true,
      after: { name: `Tag: ${seen.tag}`, byRole: 1 },
    });
  }, 300_000);

  it('the workflow Test panel Contact picker is a combobox named "Contacts to test with"; ArrowDown opens it', async () => {
    const seen = await check<{ before: { read: Read; byRole: number }; opens: boolean; popup: { shown: boolean; holdsFocus: boolean } }>('the workflow Test panel Contact picker');
    console.log(`RECIPIENT-PICKER test panel ${JSON.stringify(seen)}`);
    expect({ before: { ...seen.before, read: { ...seen.before.read, focus: null } }, opens: seen.opens, shown: seen.popup.shown }).toEqual({
      before: { read: { focus: null, role: 'combobox', name: 'Contacts to test with', haspopup: 'dialog', expanded: 'false' }, byRole: 1 },
      opens: true,
      shown: true,
    });
  }, 300_000);
});
