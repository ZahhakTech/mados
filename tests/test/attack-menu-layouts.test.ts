// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Driver, type Harness, type Outcome } from '../src/index.ts';

const OWNER = 'Owner of Harbor';
const KESTREL = 'Owner of Kestrel';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate() });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const rest = (who: string, subAccount: string | null): Driver => h.as(who, { subAccount }).driver('rest');
const harbor = (): Driver => rest(OWNER, null);
const kestrel = (): Driver => rest(KESTREL, null);
const sub = (name: string): string => h.world.subAccount(name).id;
const tag = (): string => randomUUID().slice(0, 8);

function ok<T = Record<string, unknown>>(outcome: Outcome, what: string): T {
  if (!outcome.ok) throw new Error(`${what}: ${JSON.stringify(outcome.error)}`);
  return outcome.data as T;
}
const code = (outcome: Outcome): string => (outcome.ok ? 'ok' : outcome.error.code);

interface Layout {
  id: string;
  name: string;
  entries: unknown[];
  subAccountIds: string[];
  version: number;
}

const ENTRIES = [
  { type: 'item', key: 'home' },
  { type: 'group', id: 'crm', label: 'Patients', items: [{ key: 'contacts', hidden: true }, { key: 'calendars' }] },
];

async function layout(who: Driver = harbor(), entries: unknown[] = ENTRIES): Promise<Layout> {
  return ok<Layout>(await who.call('menu.layouts.create', { name: `Clinics ${tag()}`, entries }), 'adding a layout');
}

async function listed(who: Driver = harbor()): Promise<Layout[]> {
  return ok<{ layouts: Layout[] }>(await who.call('menu.layouts.list', {}), 'listing layouts').layouts;
}

async function onLayout(subAccountId: string, who: Driver = harbor()): Promise<string[]> {
  return (await listed(who)).filter((l) => l.subAccountIds.includes(subAccountId)).map((l) => l.id);
}

async function layoutIn(who: string, subAccount: string): Promise<{ id: string } | null> {
  return ok<{ layout: { id: string } | null }>(await rest(who, subAccount).call('menu.layout.get', {}), `${who} reads ${subAccount}'s layout`).layout;
}

async function assign(layoutId: string | null, subAccountIds: string[], who: Driver = harbor()): Promise<Outcome> {
  return who.call('menu.layouts.assign', { layoutId, subAccountIds });
}

async function entryOf(action: string, objectId: string): Promise<string> {
  const { rows } = await h.pools.admin.query<{ id: string }>(
    `SELECT e.id FROM activity_log e WHERE e.action = $1
       AND EXISTS (SELECT 1 FROM activity_log_lines l WHERE l.account_id = e.account_id AND l.entry_id = e.id AND l.record_id = $2)
     ORDER BY e.at DESC, e.id DESC LIMIT 1`,
    [action, objectId],
  );
  const id = rows[0]?.id;
  if (!id) throw new Error(`no ${action} entry about ${objectId}`);
  return id;
}

async function entries(action: string, objectId: string): Promise<number> {
  const { rows } = await h.pools.admin.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM activity_log e WHERE e.action = $1
       AND EXISTS (SELECT 1 FROM activity_log_lines l WHERE l.account_id = e.account_id AND l.entry_id = e.id AND l.record_id = $2)`,
    [action, objectId],
  );
  return rows[0]?.n ?? 0;
}

async function harborEntries(action: string): Promise<number> {
  const { rows } = await h.pools.admin.query<{ n: number }>('SELECT count(*)::int AS n FROM activity_log WHERE action = $1 AND account_id = $2', [action, h.world.account('Harbor').id]);
  return rows[0]?.n ?? 0;
}

function entryIn(outcome: Outcome, what: string): string {
  const id = outcome.ok ? outcome.operation?.entryId : undefined;
  if (!id) throw new Error(`${what}: no entry named in ${JSON.stringify(outcome)}`);
  return id;
}

async function standing(name: string): Promise<{ listedUnder: string[]; shows: string | null }> {
  return { listedUnder: (await onLayout(sub(name))).sort(), shows: (await layoutIn(`${name} Admin`, name))?.id ?? null };
}

async function stored(id: string): Promise<{ data: unknown; deleted: boolean; version: number } | null> {
  const { rows } = await h.pools.admin.query<{ data: unknown; deleted: boolean; version: number }>(
    'SELECT data, deleted_at IS NOT NULL AS deleted, version FROM platform_objects WHERE id = $1',
    [id],
  );
  return rows[0] ?? null;
}

async function pinsRow(user: string): Promise<{ id: string; places: Record<string, string[]> } | null> {
  const { rows } = await h.pools.admin.query<{ id: string; data: { places: Record<string, string[]> } }>(
    "SELECT id::text, data FROM platform_objects WHERE kind = 'menu-pins' AND user_id = $1 AND account_id = $2",
    [h.world.user(user).id, h.world.account('Harbor').id],
  );
  const row = rows[0];
  return row ? { id: row.id, places: row.data.places } : null;
}

const pins = async (who: string, subAccount: string | null): Promise<string[]> =>
  ok<{ pins: string[] }>(await rest(who, subAccount).call('menu.pins.get', {}), `${who}'s pins in ${subAccount ?? 'the agency view'}`).pins;

async function withRole<T>(who: string, rights: Record<string, string[]>, fn: () => Promise<T>): Promise<T> {
  const role = ok<{ id: string }>(await harbor().call('roles.create', { name: `Menu ${tag()}`, rights }), 'the Owner makes a Role');
  await h.roles.assign(await h.tenant(OWNER, null), h.world.user(who).id, { roleId: role.id });
  try {
    return await fn();
  } finally {
    await h.roles.assign(await h.tenant(OWNER, null), h.world.user(who).id, { builtIn: 'user' });
  }
}

describe('tenancy', () => {
  it("Harbor's Owner cannot put Kestrel's Sub-account on a layout, alone or among Harbor's own, and nothing moves", async () => {
    const mine = await layout();
    const before = await stored(mine.id);
    expect(code(await assign(mine.id, [sub('Kestrel')])), "Kestrel's Sub-account alone").toBe('invalid_input');
    expect(code(await assign(mine.id, [sub('Acme'), sub('Kestrel')])), "Acme with Kestrel's").toBe('invalid_input');
    expect(code(await assign(mine.id, [sub('Kestrel'), sub('Birch')])), "Kestrel's first, then Birch").toBe('invalid_input');
    expect(code(await assign(null, [sub('Kestrel')])), "Kestrel's back to Default").toBe('invalid_input');
    expect(await stored(mine.id), 'the layout is as it was').toEqual(before);
    expect(await layoutIn(KESTREL, 'Kestrel'), "Kestrel's Sub-account is on no layout of Harbor's").toBeNull();
    expect(await onLayout(sub('Acme')), 'Acme did not move').not.toContain(mine.id);
  });

  it("Kestrel never lists, reads, changes, deletes or assigns Harbor's layout, and its Sub-account never shows it", async () => {
    const mine = await layout();
    ok(await assign(mine.id, [sub('Cedar')]), 'Cedar on Harbor’s layout');
    const before = await stored(mine.id);
    expect((await listed(kestrel())).map((l) => l.id), "Kestrel's list").not.toContain(mine.id);
    expect(code(await kestrel().call('menu.layouts.update', { id: mine.id, name: 'Taken' })), 'update').toBe('not_found');
    expect(code(await kestrel().call('menu.layouts.delete', { id: mine.id })), 'delete').toBe('not_found');
    expect(code(await assign(mine.id, [sub('Kestrel')], kestrel())), 'assign its own Sub-account to it').toBe('not_found');
    expect(code(await assign(null, [sub('Cedar')], kestrel())), "take Harbor's Cedar off it").toBe('invalid_input');
    expect(await stored(mine.id), 'the layout is as it was').toEqual(before);
    const theirs = await layout(kestrel());
    ok(await assign(theirs.id, [sub('Kestrel')], kestrel()), 'Kestrel uses its own layout');
    expect((await layoutIn(KESTREL, 'Kestrel'))?.id, "Kestrel's Sub-account shows Kestrel's own").toBe(theirs.id);
    expect((await listed()).map((l) => l.id), "Harbor's list").not.toContain(theirs.id);
    expect(code(await assign(theirs.id, [sub('Acme')])), "Harbor assigns Kestrel's layout").toBe('not_found');
    ok(await assign(null, [sub('Kestrel')], kestrel()), 'Kestrel back to Default');
  });

  it("a Sub-account's read of its layout never carries the other Sub-accounts on it", async () => {
    const mine = await layout();
    ok(await assign(mine.id, [sub('Birch'), sub('Cedar')]), 'Birch and Cedar on it');
    const out = ok<{ layout: Record<string, unknown> | null }>(await rest('Birch Admin', 'Birch').call('menu.layout.get', {}), "Birch's layout");
    expect(out.layout?.['id']).toBe(mine.id);
    expect(JSON.stringify(out), 'no other Sub-account named').not.toContain(sub('Cedar'));
    ok(await assign(null, [sub('Birch'), sub('Cedar')]), 'back to Default');
  });
});

describe('rights', () => {
  it('a User who holds a Role in a Sub-account alone cannot write a layout, from there or at Account scope', async () => {
    const mine = await layout();
    const before = await stored(mine.id);
    for (const [where, place] of [['Acme', 'Acme'], ['Account scope', null]] as const) {
      const admin = rest('Acme Admin', place);
      const tries: Record<string, string> = {
        create: code(await admin.call('menu.layouts.create', { name: `Mine ${tag()}`, entries: ENTRIES })),
        update: code(await admin.call('menu.layouts.update', { id: mine.id, name: `Renamed ${tag()}` })),
        delete: code(await admin.call('menu.layouts.delete', { id: mine.id })),
        assign: code(await assign(mine.id, [sub('Acme')], admin)),
        unassign: code(await assign(null, [sub('Acme')], admin)),
      };
      for (const [what, got] of Object.entries(tries)) expect(got, `Acme Admin, ${what}, ${where}`).not.toBe('ok');
    }
    expect(await stored(mine.id), 'the layout is as it was').toEqual(before);
    expect(await onLayout(sub('Acme')), 'Acme on no layout').toEqual([]);
  });

  it('a custom Role with brands:view but not brands:manage-settings reads the layouts and changes none', async () => {
    const mine = await layout();
    const before = await stored(mine.id);
    await withRole('Sam', { brands: ['view'], settings: ['view'], contacts: ['view'] }, async () => {
      const sam = rest('Sam', null);
      expect((await listed(sam)).map((l) => l.id), 'Sam lists').toContain(mine.id);
      expect(code(await sam.call('menu.layouts.create', { name: `Sam ${tag()}`, entries: ENTRIES })), 'create').toBe('forbidden');
      expect(code(await sam.call('menu.layouts.update', { id: mine.id, name: `Sam ${tag()}` })), 'update').toBe('forbidden');
      expect(code(await sam.call('menu.layouts.delete', { id: mine.id })), 'delete').toBe('forbidden');
      expect(code(await assign(mine.id, [sub('Acme')], sam)), 'assign').toBe('forbidden');
    });
    await withRole('Sam', { settings: ['view'], contacts: ['view'] }, async () => {
      expect(code(await rest('Sam', null).call('menu.layouts.list', {})), 'no brands:view, no list').toBe('forbidden');
    });
    expect(await stored(mine.id), 'the layout is as it was').toEqual(before);
  });
});

describe('hiding and pinning change no right', () => {
  it("a layout that hides contacts in Acme: a Role that may view contacts still lists them, one that may not is still refused, pinned or not", async () => {
    const hides = await layout(harbor(), [{ type: 'item', key: 'contacts', hidden: true }, { type: 'item', key: 'calendars' }]);
    ok(await assign(hides.id, [sub('Acme')]), 'Acme on a layout hiding contacts');
    try {
      await withRole('Kim', { contacts: ['view'], settings: ['view'] }, async () => {
        expect((await layoutIn('Kim', 'Acme'))?.id, "Kim sees Acme's layout").toBe(hides.id);
        expect(code(await rest('Kim', 'Acme').call('contacts.list', {})), 'Kim may view contacts, hidden or not').toBe('ok');
      });
      await withRole('Sam', { settings: ['view'], calendars: ['view'] }, async () => {
        expect(code(await rest('Sam', 'Acme').call('contacts.list', {})), 'Sam may not view contacts').toBe('forbidden');
        ok(await rest('Sam', 'Acme').call('menu.pins.set', { pins: ['contacts'] }), 'Sam pins contacts');
        expect(code(await rest('Sam', 'Acme').call('contacts.list', {})), 'still refused once pinned').toBe('forbidden');
        ok(await harbor().call('menu.layouts.update', { id: hides.id, entries: [{ type: 'item', key: 'contacts' }] }), 'the layout shows contacts');
        expect(code(await rest('Sam', 'Acme').call('contacts.list', {})), 'still refused once shown').toBe('forbidden');
        ok(await rest('Sam', 'Acme').call('menu.pins.set', { pins: [] }), 'Sam unpins');
      });
    } finally {
      ok(await assign(null, [sub('Acme')]), 'Acme back to Default');
    }
  });
});

describe('pins', () => {
  it("one User never reads or changes another's pins: same Sub-account, Account scope, naming them, or undoing their change", async () => {
    ok(await rest('Kim', 'Acme').call('menu.pins.set', { pins: ['calendars', 'contacts'] }), 'Kim pins in Acme');
    const kimBefore = await pinsRow('Kim');
    expect(kimBefore?.places[sub('Acme')]).toEqual(['calendars', 'contacts']);
    expect(await pins('Sam', 'Acme'), "Sam reads his own in Acme, not Kim's").toEqual([]);
    expect(await pins(OWNER, 'Acme'), "Harbor's Owner reads his own in Acme").not.toEqual(['calendars', 'contacts']);
    for (const who of [['Sam', 'Acme'], [OWNER, 'Acme'], [OWNER, null]] as const) {
      const named = await rest(who[0], who[1]).call('menu.pins.get', { userId: h.world.user('Kim').id });
      if (named.ok) expect(named.data, `${who[0]} naming Kim reads no pins of hers`).not.toEqual({ pins: ['calendars', 'contacts'] });
      const set = await rest(who[0], who[1]).call('menu.pins.set', { userId: h.world.user('Kim').id, pins: ['media'] });
      expect(set.ok ? 'ok' : set.error.code, `${who[0]} naming Kim in a set`).not.toBe('internal');
    }
    expect((await pinsRow('Kim'))?.places, "Kim's pins after others named her").toEqual(kimBefore?.places);
    const entry = await entryOf('menu.pins.set', kimBefore?.id ?? '');
    for (const [who, place] of [['Sam', 'Acme'], [OWNER, 'Acme'], [OWNER, null], ['Acme Admin', 'Acme']] as const) {
      expect(code(await rest(who, place).call('activity-log.undo', { entryId: entry })), `${who} undoing Kim's pins in ${place ?? 'the agency view'}`).not.toBe('ok');
      expect((await pinsRow('Kim'))?.places, `Kim's pins after ${who}'s undo`).toEqual(kimBefore?.places);
    }
    expect(await pins('Kim', 'Acme'), 'Kim still reads her own').toEqual(['calendars', 'contacts']);
  });

  it('pins are per place: each Sub-account and the agency view keep their own', async () => {
    ok(await rest(OWNER, 'Acme').call('menu.pins.set', { pins: ['contacts'] }), 'in Acme');
    ok(await rest(OWNER, 'Birch').call('menu.pins.set', { pins: ['calendars', 'media'] }), 'in Birch');
    ok(await rest(OWNER, null).call('menu.pins.set', { pins: ['clients'] }), 'in the agency view');
    expect(await pins(OWNER, 'Acme')).toEqual(['contacts']);
    expect(await pins(OWNER, 'Birch')).toEqual(['calendars', 'media']);
    expect(await pins(OWNER, 'Cedar')).toEqual([]);
    expect(await pins(OWNER, null)).toEqual(['clients']);
    ok(await rest(OWNER, 'Birch').call('menu.pins.set', { pins: [] }), 'unpinning all in Birch');
    expect(await pins(OWNER, 'Birch')).toEqual([]);
    expect(await pins(OWNER, 'Acme'), 'Acme untouched').toEqual(['contacts']);
    expect(await pins(OWNER, null), 'agency untouched').toEqual(['clients']);
  });

  it('more than 20 pins, and keys that look like addresses, are refused and change nothing', async () => {
    ok(await rest('Sam', 'Acme').call('menu.pins.set', { pins: ['contacts'] }), 'Sam pins one');
    const many = Array.from({ length: 21 }, (_, i) => `page-${i}`);
    expect(code(await rest('Sam', 'Acme').call('menu.pins.set', { pins: many })), '21 pins').toBe('invalid_input');
    ok(await rest('Sam', 'Acme').call('menu.pins.set', { pins: many.slice(0, 20) }), '20 pins');
    for (const bad of ['https://evil.example/x', '/s/x', 'javascript:alert(1)', '//evil.example', 'Contacts', 'contacts/../admin', '']) {
      expect(code(await rest('Sam', 'Acme').call('menu.pins.set', { pins: ['contacts', bad] })), JSON.stringify(bad)).toBe('invalid_input');
    }
    expect(await pins('Sam', 'Acme'), 'the 20 stay').toEqual(many.slice(0, 20));
    ok(await rest('Sam', 'Acme').call('menu.pins.set', { pins: [] }), 'Sam unpins');
  });

  it('pinning the same pages twice is kept: one Activity log entry', async () => {
    ok(await rest('Lee', 'Birch').call('menu.pins.set', { pins: ['contacts', 'calendars'] }), 'Lee pins');
    const row = await pinsRow('Lee');
    const n = await entries('menu.pins.set', row?.id ?? '');
    ok(await rest('Lee', 'Birch').call('menu.pins.set', { pins: ['contacts', 'calendars'] }), 'the same again');
    expect(await entries('menu.pins.set', row?.id ?? ''), 'no second entry').toBe(n);
  });
});

describe('lifecycle', () => {
  it('deleting a layout puts its Sub-accounts on Default; undoing the delete puts them back on it', async () => {
    const mine = await layout();
    ok(await assign(mine.id, [sub('Birch'), sub('Cedar')]), 'Birch and Cedar on it');
    expect((await layoutIn('Birch Admin', 'Birch'))?.id).toBe(mine.id);
    ok(await harbor().call('menu.layouts.delete', { id: mine.id }), 'deleting');
    expect(await layoutIn('Birch Admin', 'Birch'), 'Birch on Default').toBeNull();
    expect(await layoutIn('Cedar Admin', 'Cedar'), 'Cedar on Default').toBeNull();
    expect((await listed()).map((l) => l.id), 'not listed').not.toContain(mine.id);
    ok(await harbor().call('activity-log.undo', { entryId: await entryOf('menu.layouts.delete', mine.id) }), 'undoing the delete');
    expect((await layoutIn('Birch Admin', 'Birch'))?.id, 'Birch back on it').toBe(mine.id);
    expect((await layoutIn('Cedar Admin', 'Cedar'))?.id, 'Cedar back on it').toBe(mine.id);
    ok(await assign(null, [sub('Birch'), sub('Cedar')]), 'back to Default');
  });

  it("regression: a Sub-account moved to another layout while its old one was deleted ends on two layouts once the delete is undone", async () => {
    const first = await layout();
    const second = await layout();
    ok(await assign(first.id, [sub('Birch')]), 'Birch on the first');
    ok(await harbor().call('menu.layouts.delete', { id: first.id }), 'deleting the first');
    ok(await assign(second.id, [sub('Birch')]), 'Birch on the second');
    ok(await harbor().call('activity-log.undo', { entryId: await entryOf('menu.layouts.delete', first.id) }), 'undoing the delete');
    try {
      expect((await onLayout(sub('Birch'))).length, 'Birch is on one layout at most').toBeLessThanOrEqual(1);
      expect((await layoutIn('Birch Admin', 'Birch'))?.id, 'and it is the one chosen last').toBe(second.id);
    } finally {
      ok(await assign(null, [sub('Birch')]), 'back to Default');
    }
  });

  it('assign moves a Sub-account off its old layout, and layoutId null returns it to Default', async () => {
    const first = await layout();
    const second = await layout();
    ok(await assign(first.id, [sub('Birch'), sub('Cedar')]), 'both on the first');
    ok(await assign(second.id, [sub('Birch')]), 'Birch to the second');
    expect(await onLayout(sub('Birch')), 'Birch on the second alone').toEqual([second.id]);
    expect(await onLayout(sub('Cedar')), 'Cedar stays').toEqual([first.id]);
    expect((await layoutIn('Birch Admin', 'Birch'))?.id).toBe(second.id);
    ok(await assign(null, [sub('Birch'), sub('Cedar')]), 'both to Default');
    expect(await onLayout(sub('Birch'))).toEqual([]);
    expect(await onLayout(sub('Cedar'))).toEqual([]);
    expect(await layoutIn('Birch Admin', 'Birch')).toBeNull();
  });

  it('a Sub-account in the trash cannot be put on a layout', async () => {
    const mine = await layout();
    const client = ok<{ id: string; name: string }>(await harbor().call('clients.create', { name: `Lakeside ${tag()}`, timeZone: 'Europe/London' }), 'a new Sub-account');
    ok(await harbor().call('clients.delete', { id: client.id, confirmName: client.name }), 'to the trash');
    const before = await stored(mine.id);
    expect(code(await assign(mine.id, [client.id])), 'alone').toBe('invalid_input');
    expect(code(await assign(mine.id, [sub('Acme'), client.id])), 'with Acme').toBe('invalid_input');
    expect(await stored(mine.id), 'the layout is as it was').toEqual(before);
  });

  it('repeated page keys or group ids are refused, on create and on update', async () => {
    const twiceKey = [{ type: 'item', key: 'contacts' }, { type: 'group', id: 'crm', label: 'CRM', items: [{ key: 'contacts' }] }];
    const twiceInGroup = [{ type: 'group', id: 'crm', label: 'CRM', items: [{ key: 'contacts' }, { key: 'contacts' }] }];
    const twiceGroup = [
      { type: 'group', id: 'crm', label: 'CRM', items: [{ key: 'contacts' }] },
      { type: 'group', id: 'crm', label: 'Sales', items: [{ key: 'calendars' }] },
    ];
    for (const [what, entries] of [['a page twice', twiceKey], ['a page twice in a group', twiceInGroup], ['a group twice', twiceGroup]] as const) {
      expect(code(await harbor().call('menu.layouts.create', { name: `Twice ${tag()}`, entries })), `create, ${what}`).toBe('invalid_input');
    }
    const mine = await layout();
    const before = await stored(mine.id);
    for (const entries of [twiceKey, twiceInGroup, twiceGroup]) {
      expect(code(await harbor().call('menu.layouts.update', { id: mine.id, entries })), 'update').toBe('invalid_input');
    }
    expect(await stored(mine.id), 'the layout is as it was').toEqual(before);
  });

  it('the same ask twice is kept: no second Activity log entry for update or assign', async () => {
    const mine = await layout();
    ok(await harbor().call('menu.layouts.update', { id: mine.id, name: `${mine.name} two` }), 'renaming');
    const updates = await entries('menu.layouts.update', mine.id);
    ok(await harbor().call('menu.layouts.update', { id: mine.id, name: `${mine.name} two` }), 'the same name again');
    ok(await harbor().call('menu.layouts.update', { id: mine.id, entries: ENTRIES }), 'the same entries again');
    expect(await entries('menu.layouts.update', mine.id), 'no second update entry').toBe(updates);
    ok(await assign(mine.id, [sub('Cedar')]), 'Cedar on it');
    const assigns = await harborEntries('menu.layouts.assign');
    ok(await assign(mine.id, [sub('Cedar')]), 'the same again');
    expect(await harborEntries('menu.layouts.assign'), 'no second assign entry').toBe(assigns);
    ok(await assign(null, [sub('Cedar')]), 'Cedar to Default');
    const defaults = await harborEntries('menu.layouts.assign');
    expect(defaults, 'Cedar to Default is an entry').toBe(assigns + 1);
    ok(await assign(null, [sub('Cedar')]), 'Default again');
    expect(await harborEntries('menu.layouts.assign'), 'no entry for Default again').toBe(defaults);
  });

  it('two layouts cannot share a name, in any case', async () => {
    const mine = await layout();
    expect(code(await harbor().call('menu.layouts.create', { name: mine.name.toUpperCase(), entries: ENTRIES })), 'create').toBe('invalid_input');
    const other = await layout();
    expect(code(await harbor().call('menu.layouts.update', { id: other.id, name: mine.name })), 'rename').toBe('invalid_input');
  });
});

describe('undoing a move between layouts', () => {
  it('Birch moved from L1 to L2, the assign undone: Birch is on L1 alone, read every way', async () => {
    const l1 = await layout();
    const l2 = await layout();
    ok(await assign(l1.id, [sub('Birch')]), 'Birch on L1');
    const moved = await assign(l2.id, [sub('Birch')]);
    ok(moved, 'Birch to L2');
    expect(await standing('Birch'), 'on L2 after the move').toEqual({ listedUnder: [l2.id], shows: l2.id });
    ok(await harbor().call('activity-log.undo', { entryId: entryIn(moved, 'the move') }), 'undoing the move');
    try {
      expect(await standing('Birch'), 'back on L1 alone').toEqual({ listedUnder: [l1.id], shows: l1.id });
    } finally {
      ok(await assign(null, [sub('Birch')]), 'Birch to Default');
    }
  });

  it('several Sub-accounts moved at once from different layouts (and Default), the assign undone: each is back where it was', async () => {
    const l1 = await layout();
    const l2 = await layout();
    const l3 = await layout();
    ok(await assign(l1.id, [sub('Acme')]), 'Acme on L1');
    ok(await assign(l2.id, [sub('Birch')]), 'Birch on L2');
    ok(await assign(null, [sub('Cedar')]), 'Cedar on Default');
    const moved = await assign(l3.id, [sub('Acme'), sub('Birch'), sub('Cedar')]);
    ok(moved, 'all three to L3');
    for (const name of ['Acme', 'Birch', 'Cedar']) expect(await standing(name), `${name} on L3`).toEqual({ listedUnder: [l3.id], shows: l3.id });
    ok(await harbor().call('activity-log.undo', { entryId: entryIn(moved, 'the move') }), 'undoing the move');
    try {
      expect(
        { Acme: await standing('Acme'), Birch: await standing('Birch'), Cedar: await standing('Cedar') },
        'each back where it was',
      ).toEqual({
        Acme: { listedUnder: [l1.id], shows: l1.id },
        Birch: { listedUnder: [l2.id], shows: l2.id },
        Cedar: { listedUnder: [], shows: null },
      });
      expect((await listed()).find((l) => l.id === l3.id)?.subAccountIds, 'L3 holds none').toEqual([]);
    } finally {
      ok(await assign(null, [sub('Acme'), sub('Birch'), sub('Cedar')]), 'all to Default');
    }
  });

  it('a Sub-account sent to Default, the assign undone: it is back on its layout', async () => {
    const l1 = await layout();
    ok(await assign(l1.id, [sub('Cedar')]), 'Cedar on L1');
    const toDefault = await assign(null, [sub('Cedar')]);
    ok(toDefault, 'Cedar to Default');
    expect(await standing('Cedar'), 'on Default').toEqual({ listedUnder: [], shows: null });
    ok(await harbor().call('activity-log.undo', { entryId: entryIn(toDefault, 'to Default') }), 'undoing it');
    try {
      expect(await standing('Cedar'), 'back on L1').toEqual({ listedUnder: [l1.id], shows: l1.id });
    } finally {
      ok(await assign(null, [sub('Cedar')]), 'Cedar to Default');
    }
  });

  it('undoing the undo of a move puts the Sub-accounts where the move put them, and undoing that again puts them back', async () => {
    const l1 = await layout();
    const l2 = await layout();
    ok(await assign(l1.id, [sub('Birch'), sub('Cedar')]), 'Birch and Cedar on L1');
    const moved = await assign(l2.id, [sub('Birch')]);
    ok(moved, 'Birch to L2');
    const undone = await harbor().call('activity-log.undo', { entryId: entryIn(moved, 'the move') });
    ok(undone, 'undoing the move');
    expect(await standing('Birch'), 'Birch back on L1').toEqual({ listedUnder: [l1.id], shows: l1.id });
    const redone = await harbor().call('activity-log.undo', { entryId: entryIn(undone, 'the undo') });
    try {
      ok(redone, 'undoing the undo');
      expect({ Birch: await standing('Birch'), Cedar: await standing('Cedar') }, 'the move again').toEqual({
        Birch: { listedUnder: [l2.id], shows: l2.id },
        Cedar: { listedUnder: [l1.id], shows: l1.id },
      });
      ok(await harbor().call('activity-log.undo', { entryId: entryIn(redone, 'the redo') }), 'undoing the redo');
      expect({ Birch: await standing('Birch'), Cedar: await standing('Cedar') }, 'back again').toEqual({
        Birch: { listedUnder: [l1.id], shows: l1.id },
        Cedar: { listedUnder: [l1.id], shows: l1.id },
      });
    } finally {
      ok(await assign(null, [sub('Birch'), sub('Cedar')]), 'both to Default');
    }
  });

  it('undoing a move after a later move of the same Sub-account is refused or leaves it on one layout', async () => {
    const l1 = await layout();
    const l2 = await layout();
    const l3 = await layout();
    ok(await assign(l1.id, [sub('Birch')]), 'Birch on L1');
    const first = await assign(l2.id, [sub('Birch')]);
    ok(first, 'Birch to L2');
    ok(await assign(l3.id, [sub('Birch')]), 'then to L3');
    await harbor().call('activity-log.undo', { entryId: entryIn(first, 'the first move') });
    try {
      expect((await onLayout(sub('Birch'))).length, 'Birch is on one layout').toBe(1);
      const s = await standing('Birch');
      expect(s.shows, 'and shows the one it is listed under').toBe(s.listedUnder[0]);
    } finally {
      ok(await assign(null, [sub('Birch')]), 'Birch to Default');
    }
  });
});
