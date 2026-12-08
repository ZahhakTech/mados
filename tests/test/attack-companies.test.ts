// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness, Outcome } from '../src/index.ts';
import {
  OWNER,
  asAssigned,
  asRole,
  assignedOnlyHolds,
  autoLinkLinksByDomain,
  b64,
  code,
  company,
  contact,
  customObject,
  domain,
  entryAbout,
  fresh,
  linkedTo,
  liveWithDomain,
  objectRecord,
  objectRights,
  ok,
  oneCompanyPerDomainAtOnce,
  otherTenantsSeeNothing,
  rest,
  rightsModuleGuardsWrites,
  said,
  undo,
  uniqueValuesHold,
  userId,
  withAutoLink,
  type CompanyOut,
  type ObjectRecordOut,
} from './attack-companies.ts';
import { pipeline, opportunity } from './attack-opportunities.ts';
import { bootRecords, drain } from './attack-records.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootRecords();
});
afterAll(async () => {
  await h.close();
});

const owner = () => rest(h);
const sam = () => rest(h, 'Sam');
const whole = (outcome: Outcome) => JSON.stringify(outcome);

interface PairsOut {
  pairs: { id: string; companyIds: string[]; reasons: { field: string; value: string }[] }[];
}

const pairOf = async (a: string, b: string) => {
  const listed = ok<PairsOut>(await owner().call('companies.duplicates.list', {}), 'listing duplicates');
  return listed.pairs.find((p) => p.companyIds.includes(a) && p.companyIds.includes(b));
};

describe('Companies and custom objects of another Sub-account or Account', () => {
  it('are missing to every tool, on every surface, and nothing is written', async () => {
    await otherTenantsSeeNothing(h);
  });

  it("a Contact on a domain Birch's Company holds makes Acme its own Company and never links Birch's", async () => {
    const d = domain('birch');
    const birch = await company(h, { domain: d }, rest(h, OWNER, 'Birch'));
    await withAutoLink(h, async () => {
      const ada = await contact(h, { email: `ada@${d}` });
      const linked = await linkedTo(h, ada.id);
      expect(linked).not.toContain(birch.id);
      expect(await liveWithDomain(h, d)).toEqual(linked);
    });
  });

  it('companies.contacts.link refuses a Contact of another Sub-account', async () => {
    const birchContact = await contact(h, { email: `z@${domain()}` }, rest(h, OWNER, 'Birch'));
    expect(code(await owner().call('companies.contacts.link', { contactIds: [birchContact.id] }))).toBe('not_found');
    expect(await linkedTo(h, birchContact.id)).toEqual([]);
  });

  it('pairs no Company of Acme with one of Birch or Juniper', async () => {
    const name = fresh('Twin');
    const mine = await company(h, { name, phone: '+12025550133' });
    const birch = await company(h, { name, phone: '+12025550133' }, rest(h, OWNER, 'Birch'));
    await company(h, { name, phone: '+12025550133' }, rest(h, 'Owner of Juniper', 'Juniper'));
    expect(await pairOf(mine.id, birch.id)).toBeUndefined();
    const listed = ok<PairsOut>(await owner().call('companies.duplicates.list', {}), 'listing');
    expect(listed.pairs.filter((p) => p.companyIds.includes(mine.id))).toEqual([]);
  });

  it('a custom object Record cannot be made of, or imported with links into, an object of Birch', async () => {
    const birchObject = await customObject(h, {}, 'Birch');
    expect(code(await owner().call('custom-objects.records.create', { objectId: birchObject.id, fields: { title: 'X' } }))).toBe('not_found');
    const o = await customObject(h);
    const birchLabel = ok<{ id: string }>(await rest(h, OWNER, 'Birch').call('records.link-labels.create', { name: fresh('owner'), fromKind: 'contact', toKind: birchObject.kind }), 'a Birch label');
    const imported = await owner().call('custom-objects.import.start', {
      objectId: o.id,
      fileName: 'x.csv',
      contentBase64: b64('title,who\nOne,ada@example.com\n'),
      mapping: { title: 'title', who: { link: { labelId: birchLabel.id, matchBy: 'email' } } },
    });
    expect(code(imported)).toBe('invalid_input');
  });
});

describe('"assigned to me only"', () => {
  it('Kim sees only her own Companies on every Companies read', async () => {
    await assignedOnlyHolds(h);
  });

  it('regression: a Company Sam adds under "assigned to me only" has no owner, so he cannot read it back', async () => {
    await asAssigned(h, 'Sam', async () => {
      const made = await company(h, {}, sam());
      expect(made.ownerId).toBe(userId(h, 'Sam'));
      expect(code(await sam().call('companies.get', { id: made.id }))).toBe('ok');
    });
  });

  it('regression: Companies Sam imports under "assigned to me only" have no owner, so he cannot see them', async () => {
    await asAssigned(h, 'Sam', async () => {
      const name = fresh('Imported');
      const job = ok<{ id: string; added: number }>(
        await sam().call('companies.import.start', { fileName: 'c.csv', contentBase64: b64(`name\n${name}\n`), mapping: { name: 'name' } }),
        'importing',
      );
      expect(job.added).toBe(1);
      const listed = ok<{ companies: CompanyOut[] }>(await sam().call('companies.list', { filter: { field: 'name', op: 'is', value: name } }), 'listing');
      expect(listed.companies.map((c) => c.name)).toEqual([name]);
    });
  });

  it('regression: a Company the setting makes for a Contact Sam adds under "assigned to me only" is hidden from Sam', async () => {
    const d = domain('mine');
    await withAutoLink(h, async () => {
      await asAssigned(h, 'Sam', async () => {
        const ada = await contact(h, { email: `ada@${d}` }, sam());
        const [made] = await liveWithDomain(h, d);
        expect(made).toBeDefined();
        expect(await linkedTo(h, ada.id)).toEqual([made]);
        expect(code(await sam().call('companies.get', { id: made ?? '' }))).toBe('ok');
      });
    });
  });

  it('regression: companies.contacts.link with a domain links Sam\'s Contact to a Company he may not see, and answers its id', async () => {
    const d = domain('hidden');
    const hidden = await company(h, { domain: d });
    await asAssigned(h, 'Sam', async () => {
      const mine = await contact(h, { email: `sam@${domain()}` }, sam());
      const outcome = await sam().call('companies.contacts.link', { contactIds: [mine.id], domain: d });
      expect(whole(outcome)).not.toContain(hidden.id);
      expect(await linkedTo(h, mine.id)).not.toContain(hidden.id);
    });
  });

  it("a Contact Sam may not see is not linked by his companies.contacts.link, even into a Company he sees", async () => {
    const d = domain('his');
    await asAssigned(h, 'Sam', async () => {
      const his = await company(h, { domain: d, ownerId: userId(h, 'Sam') });
      const notHis = await contact(h, { email: `kim@${d}` });
      const outcome = await sam().call('companies.contacts.link', { contactIds: [notHis.id] });
      expect(code(outcome)).toBe('not_found');
      expect(await linkedTo(h, his.id)).toEqual([]);
    });
  });

  it("Sam's bulk tag and export under \"assigned to me only\" reach only his own Companies", async () => {
    const tag = fresh('sams').replace(/\W/g, '-').toLowerCase();
    const name = fresh('Shared');
    const his = await company(h, { name, ownerId: userId(h, 'Sam') });
    const theirs = await company(h, { name });
    await asAssigned(h, 'Sam', async () => {
      const started = await sam().call('records.bulk.start', { kind: 'company', selection: { filter: { field: 'name', op: 'is', value: name } }, action: { type: 'tags.add', tags: [tag] } });
      expect(code(started), whole(started)).toBe('ok');
      await drain(h);
      const exported = ok<{ count: number }>(await sam().call('companies.export.start', { selection: { ids: [his.id, theirs.id] }, columns: ['name'] }), 'exporting');
      expect(exported.count).toBe(1);
    });
    const tagged = ok<{ companies: CompanyOut[] }>(await owner().call('companies.list', { filter: { field: 'tags', op: 'is', value: tag } }), 'listing the tagged');
    expect(tagged.companies.map((c) => c.id)).toEqual([his.id]);
  });

  it('regression: a custom object Record Sam adds under "assigned to me only" has no owner, so he cannot read it back', async () => {
    const o = await customObject(h);
    await asRole(h, 'Sam', { rights: objectRights(o), onlyAssigned: true }, async () => {
      const made = await objectRecord(h, o, {}, sam());
      expect(made.ownerId).toBe(userId(h, 'Sam'));
      expect(code(await sam().call('custom-objects.records.get', { id: made.id }))).toBe('ok');
    });
  });
});

describe("a custom object's rights module", () => {
  it('guards adding, editing and deleting its Records', async () => {
    await rightsModuleGuardsWrites(h);
  });

  it("regression: a User with no right in the object's rights module reads its Records through custom-objects.records.get and .list", async () => {
    const o = await customObject(h);
    const r = await objectRecord(h, o, { title: fresh('Secret') });
    await asRole(h, 'Kim', { rights: objectRights(o, []) }, async () => {
      expect(code(await rest(h, 'Kim').call('custom-objects.records.get', { id: r.id }))).not.toBe('ok');
      const listed = await rest(h, 'Kim').call('custom-objects.records.list', { objectId: o.id });
      expect(whole(listed)).not.toContain(r.name);
    });
  });

  it("regression: a User with no right in the object's rights module reads its Records' names in a Contact's links", async () => {
    const o = await customObject(h);
    const label = ok<{ id: string }>(await owner().call('records.link-labels.create', { name: fresh('tenant'), fromKind: 'contact', toKind: o.kind }), 'a label');
    const person = await contact(h);
    const r = await objectRecord(h, o, { title: fresh('Secret') });
    ok(await owner().call('records.links.add', { fromId: person.id, toId: r.id, labelId: label.id }), 'linking');
    expect(whole(await owner().call('records.links.list', { recordId: person.id }))).toContain(r.name);
    await asRole(h, 'Kim', { rights: objectRights(o, []) }, async () => {
      const links = await rest(h, 'Kim').call('records.links.list', { recordId: person.id });
      expect(whole(links)).not.toContain(r.name);
    });
  });

  it("regression: a User with no right in the object's rights module reads its Records' values in the Activity log", async () => {
    const o = await customObject(h);
    const r = await objectRecord(h, o, { title: fresh('Secret') });
    ok(await owner().call('custom-objects.records.update', { id: r.id, fields: { title: `${r.name} edited` } }), 'editing it');
    expect(whole(await owner().call('activity-log.list', { recordId: r.id }))).toContain(`${r.name} edited`);
    await asRole(h, 'Kim', { rights: objectRights(o, []) }, async () => {
      const log = await rest(h, 'Kim').call('activity-log.list', { recordId: r.id });
      const all = await rest(h, 'Kim').call('activity-log.list', { limit: 200 });
      expect(whole(log)).not.toContain(r.name);
      expect(whole(all)).not.toContain(r.name);
    });
  });

  it("regression: records.bulk.start deletes Records of a custom object for a User whose Role has delete in custom-objects but no right in the object's module", async () => {
    const o = await customObject(h);
    const r = await objectRecord(h, o);
    await asRole(h, 'Kim', { rights: objectRights(o, []) }, async () => {
      const started = await rest(h, 'Kim').call('records.bulk.start', { kind: o.kind, selection: { ids: [r.id] }, action: { type: 'delete' } });
      await drain(h);
      expect(code(started)).toBe('forbidden');
    });
    expect(code(await owner().call('custom-objects.records.get', { id: r.id }))).toBe('ok');
  });
});

describe('linked filters and columns', () => {
  it("regression: companies.list's linked.opportunity column names an Opportunity of a pipeline limited to Kim to Sam", async () => {
    const p = await pipeline(h);
    const c = await company(h);
    const secret = fresh('Secret deal');
    const deal = await opportunity(h, p, { name: secret });
    const label = ok<{ id: string }>(await owner().call('records.link-labels.create', { name: fresh('deal'), fromKind: 'company', toKind: 'opportunity' }), 'a label');
    ok(await owner().call('records.links.add', { fromId: c.id, toId: deal.id, labelId: label.id }), 'linking');
    ok(await owner().call('pipelines.visibility.set', { id: p.id, userIds: [userId(h, 'Kim')] }), 'limiting the pipeline to Kim');
    const listed = await sam().call('companies.list', { filter: { field: 'linked.opportunity.name', op: 'is', value: secret }, columns: ['linked.opportunity.name'] });
    expect(whole(listed)).not.toContain(secret);
    expect(whole(listed)).not.toContain(c.id);
  });
});

describe('linking Contacts to Companies by email domain', () => {
  it('links a business domain to its Company and leaves webmail alone', async () => {
    await autoLinkLinksByDomain(h);
  });

  it('regression: Contacts on big public webmail domains (yahoo.co.uk, hotmail.co.uk, outlook.fr, mac.com, ymail.com, pm.me, fastmail.com, mail.ru, yandex.ru, qq.com) each make a Company', async () => {
    const webmail = ['yahoo.co.uk', 'hotmail.co.uk', 'outlook.fr', 'mac.com', 'ymail.com', 'pm.me', 'fastmail.com', 'mail.ru', 'yandex.ru', 'qq.com'];
    const made: string[] = [];
    await withAutoLink(h, async () => {
      for (const w of webmail) {
        await contact(h, { email: `${fresh('x').replace(/\W/g, '')}@${w}` });
        if ((await liveWithDomain(h, w)).length > 0) made.push(w);
      }
    });
    expect(made).toEqual([]);
  });

  it('lookalike and Unicode domains: a trailing dot, upper case and "www." match; a Cyrillic lookalike of gmail.com makes nothing', async () => {
    const d = domain('look');
    const c = await company(h, { domain: `https://WWW.${d}/about` });
    expect(c.domain).toBe(d);
    await withAutoLink(h, async () => {
      const a = await contact(h, { email: `a@www.${d}` });
      expect(await linkedTo(h, a.id)).toEqual([c.id]);
      const homograph = await owner().call('contacts.create', { firstName: 'Homo', email: `h-${fresh('h').replace(/\W/g, '')}@gmаil.com` });
      if (homograph.ok) expect(await linkedTo(h, (homograph.data as { id: string }).id)).toEqual([]);
      expect(await liveWithDomain(h, 'gmаil.com')).toEqual([]);
      expect(await liveWithDomain(h, 'gmail.com')).toEqual([]);
    });
    const unicode = await owner().call('companies.create', { name: fresh('Bücher'), domain: 'bücher.example' });
    expect(code(unicode)).toBe('invalid_input');
  });

  it('an import of 1,200 Contacts on 3 domains, with the setting on, makes 3 Companies across its two link batches, and its replay makes none', async () => {
    const domains = [domain('batch'), domain('batch'), domain('batch')];
    const csv = ['first,email', ...Array.from({ length: 1200 }, (_, i) => `P${i},p${i}@${domains[i % 3] ?? ''}`)].join('\n');
    const input = { fileName: 'people.csv', contentBase64: b64(csv), mapping: { first: 'firstName', email: 'email' }, mode: 'add', tags: [] };
    await withAutoLink(h, async () => {
      const operationId = crypto.randomUUID();
      const first = ok<{ id: string; added: number }>(await owner().call('contacts.import.start', input, { operationId }), 'importing');
      expect(first.added).toBe(1200);
      for (const d of domains) expect((await liveWithDomain(h, d)).length).toBe(1);
      const replay = ok<{ id: string }>(await owner().call('contacts.import.start', input, { operationId }), 'replaying');
      expect(replay.id).toBe(first.id);
      for (const d of domains) expect((await liveWithDomain(h, d)).length).toBe(1);
      const [c] = await liveWithDomain(h, domains[0] ?? '');
      const { rows } = await h.pools.admin.query<{ n: string }>('SELECT count(*) AS n FROM record_links WHERE (from_id = $1 OR to_id = $1) AND deleted_at IS NULL', [c]);
      expect(Number(rows[0]?.n)).toBe(400);
      ok(await undo(owner(), await entryAbout(h, 'contacts.import.start', c ?? '')), 'undoing the import');
      for (const d of domains) expect(await liveWithDomain(h, d)).toEqual([]);
    });
  });

  it('two Contacts of one new domain added at once make one Company', async () => {
    await oneCompanyPerDomainAtOnce(h);
  });

  it('companies.create and a link for one new domain at once leave one live Company', async () => {
    const d = domain('both');
    const people = [await contact(h, { email: `a@${d}` }), await contact(h, { email: `b@${d}` })];
    const outcomes = await Promise.all([
      owner().call('companies.contacts.link', { contactIds: [people[0]?.id] }),
      owner().call('companies.create', { name: fresh('Both'), domain: d }),
      rest(h, 'Kim').call('companies.contacts.link', { contactIds: [people[1]?.id] }),
    ]);
    expect(outcomes.filter((o) => o.ok).length).toBeGreaterThanOrEqual(2);
    expect((await liveWithDomain(h, d)).length).toBe(1);
  });
});

describe('no two live Companies of a Sub-account share a domain', () => {
  it('create, edit, import and restore refuse a taken domain', async () => {
    const d = domain('taken');
    const first = await company(h, { domain: d });
    expect(code(await owner().call('companies.create', { name: 'Again', domain: `WWW.${d}` }))).toBe('invalid_input');
    const second = await company(h);
    expect(code(await owner().call('companies.update', { id: second.id, domain: d }))).toBe('invalid_input');
    const imported = ok<{ added: number; rejected: number }>(
      await owner().call('companies.import.start', { fileName: 'c.csv', contentBase64: b64(`name,domain\nX,${d}\nY,${domain()}\n`), mapping: { name: 'name', domain: 'domain' } }),
      'importing',
    );
    expect(imported).toMatchObject({ added: 1, rejected: 1 });
    ok(await owner().call('companies.delete', { id: first.id }), 'deleting the first');
    ok(await owner().call('companies.update', { id: second.id, domain: d }), 'taking its domain');
    expect(code(await owner().call('companies.restore', { id: first.id }))).toBe('invalid_input');
    expect((await liveWithDomain(h, d)).length).toBe(1);
  });

  it('regression: undoing a Company\'s domain change gives it back a domain another Company took since, so two live Companies share it', async () => {
    const d = domain('undo');
    const first = await company(h, { domain: d });
    ok(await owner().call('companies.update', { id: first.id, domain: domain() }), 'moving it off the domain');
    await company(h, { domain: d });
    const undone = await undo(owner(), await entryAbout(h, 'companies.update', first.id));
    expect((await liveWithDomain(h, d)).length, said(undone)).toBe(1);
  });

  it('regression: undoing a Company\'s delete brings it back beside the Company the setting made since for its domain', async () => {
    const d = domain('undel');
    const first = await company(h, { domain: d });
    ok(await owner().call('companies.delete', { id: first.id }), 'deleting it');
    await withAutoLink(h, async () => {
      await contact(h, { email: `ada@${d}` });
    });
    const undone = await undo(owner(), await entryAbout(h, 'companies.delete', first.id));
    expect((await liveWithDomain(h, d)).length, said(undone)).toBe(1);
  });

  it('regression: an import row whose name is over 300 characters fails the whole import with an internal error instead of being rejected', async () => {
    const outcome = await owner().call('companies.import.start', {
      fileName: 'long.csv',
      contentBase64: b64(`name\n${'N'.repeat(301)}\n${fresh('Fine')}\n`),
      mapping: { name: 'name' },
    });
    expect(whole(outcome)).not.toContain('internal');
    expect(outcome.ok && (outcome.data as { added: number; rejected: number })).toMatchObject({ added: 1, rejected: 1 });
  });

  it('regression: companies.import.start adds a Company without a value for a required custom field', async () => {
    const f = ok<{ key: string; id: string }>(await owner().call('custom-fields.create', { kind: 'company', name: fresh('Sector').replace(/\W/g, ' '), type: 'text', required: true }), 'a required field');
    try {
      expect(code(await owner().call('companies.create', { name: fresh('NoSector') }))).toBe('invalid_input');
      const imported = await owner().call('companies.import.start', { fileName: 'c.csv', contentBase64: b64(`name\n${fresh('NoSector')}\n`), mapping: { name: 'name' } });
      expect(imported.ok && (imported.data as { added: number }).added, said(imported)).not.toBe(1);
    } finally {
      ok(await owner().call('custom-fields.delete', { ids: [f.id] }), 'deleting the field');
    }
  });
});

describe('Opportunities go with their Company', () => {
  it('deleting a Company takes to the trash its Opportunities in a pipeline the deleter may not see', async () => {
    const p = await pipeline(h);
    const c = await company(h, { ownerId: userId(h, 'Sam') });
    const deal = await opportunity(h, p, { companyId: c.id });
    ok(await owner().call('pipelines.visibility.set', { id: p.id, userIds: [userId(h, 'Kim')] }), 'limiting the pipeline to Kim');
    ok(await sam().call('companies.delete', { id: c.id }), 'Sam deleting the Company');
    const { rows } = await h.pools.admin.query<{ deleted: boolean }>('SELECT deleted_at IS NOT NULL AS deleted FROM records WHERE id = $1', [deal.id]);
    expect(rows[0]?.deleted).toBe(true);
  });
});

describe('likely duplicate Companies', () => {
  it('pairs names that differ only by case, spaces, signs and a legal suffix', async () => {
    const base = fresh('Northwind').replace(/[^A-Za-z0-9 ]/g, ' ');
    const a = await company(h, { name: base });
    const b = await company(h, { name: `  ${base.toUpperCase()},  Ltd ` });
    expect(await pairOf(a.id, b.id)).toBeDefined();
  });

  it('regression: names that share only their a-z letters ("Ünicorn X" and "Ánicorn X") are paired as the same name', async () => {
    const tail = fresh('').replace(/\W/g, '');
    const a = await company(h, { name: `Ünicorn ${tail}` });
    const b = await company(h, { name: `Ánicorn ${tail}` });
    expect(await pairOf(a.id, b.id)).toBeUndefined();
  });

  it('pairs the same Greek name in upper and lower case ("ΑΘΗΝΑ" and "αθηνα")', async () => {
    const tail = String(Date.now()).slice(-6).replace(/\d/g, (n) => 'αβγδεζηθικ'[Number(n)] ?? '');
    const a = await company(h, { name: `ΑΘΗΝΑ ${tail.toUpperCase()}` });
    const b = await company(h, { name: `αθηνα ${tail}` });
    expect(await pairOf(a.id, b.id)).toBeDefined();
  });

  it('regression: the same name written in two Unicode forms (é as one sign, and e with a combining accent) is not paired', async () => {
    const base = fresh('Caf').replace(/\W/g, '');
    const a = await company(h, { name: `${base}é` });
    const b = await company(h, { name: `${base}é` });
    expect(await pairOf(a.id, b.id)).toBeDefined();
  });

  it('pairs names with no a-z or 0-9 that are written the same, and not ones written differently', async () => {
    const tail = String(Date.now()).slice(-6).replace(/\d/g, (n) => '東京大阪名古屋札幌福岡'[Number(n)] ?? '');
    const a = await company(h, { name: `株式会社${tail}` });
    const b = await company(h, { name: ` 株式会社${tail} ` });
    const c = await company(h, { name: `有限会社${tail}` });
    expect(await pairOf(a.id, b.id)).toBeDefined();
    expect(await pairOf(a.id, c.id)).toBeUndefined();
  });
});

describe('custom object schemas while Records exist', () => {
  it('unique fields refuse taken values on create, edit and restore', async () => {
    await uniqueValuesHold(h);
  });

  it('regression: custom-fields.delete takes away the naming field, and Records are then added with no name', async () => {
    const o = await customObject(h);
    const nameField = o.fields.find((f) => f.key === o.nameFieldKey);
    const outcome = await owner().call('custom-fields.delete', { ids: [nameField?.id] });
    expect(code(outcome), said(outcome)).toBe('invalid_input');
    const nameless = await owner().call('custom-objects.records.create', { objectId: o.id, fields: {} });
    expect(code(nameless)).toBe('invalid_input');
  });

  it('regression: custom-fields.update makes the naming field optional, and a Record is then added with no name', async () => {
    const o = await customObject(h);
    const nameField = o.fields.find((f) => f.key === o.nameFieldKey);
    await owner().call('custom-fields.update', { id: nameField?.id, required: false });
    const nameless = await owner().call('custom-objects.records.create', { objectId: o.id, fields: {} });
    expect(code(nameless), said(nameless)).toBe('invalid_input');
  });

  it('a field holding values cannot change type', async () => {
    const o = await customObject(h, { fields: [{ name: 'Rooms', type: 'number' }] });
    await objectRecord(h, o, { rooms: 3 });
    const rooms = o.fields.find((f) => f.key === 'rooms');
    expect(code(await owner().call('custom-fields.update', { id: rooms?.id, type: 'text' }))).toBe('invalid_input');
  });

  it('a field renamed while Records hold it keeps its key and values; a deleted one is gone from reads and back with its undo', async () => {
    const o = await customObject(h, { fields: [{ name: 'Floor', type: 'number' }] });
    const r = await objectRecord(h, o, { floor: 4 });
    const floor = o.fields.find((f) => f.key === 'floor');
    ok(await owner().call('custom-fields.update', { id: floor?.id, name: 'Storey' }), 'renaming');
    expect(ok<ObjectRecordOut>(await owner().call('custom-objects.records.get', { id: r.id }), 'reading').fields['floor']).toBe(4);
    ok(await owner().call('custom-fields.delete', { ids: [floor?.id] }), 'deleting the field');
    expect(ok<ObjectRecordOut>(await owner().call('custom-objects.records.get', { id: r.id }), 'reading').fields).not.toHaveProperty('floor');
    ok(await undo(owner(), await entryAbout(h, 'custom-fields.delete', floor?.id ?? '')), 'undoing the delete');
    expect(ok<ObjectRecordOut>(await owner().call('custom-objects.records.get', { id: r.id }), 'reading').fields['floor']).toBe(4);
  });

  it('regression: undoing "not unique" after two Records share the value makes the field unique again over the duplicates', async () => {
    const o = await customObject(h, { fields: [{ name: 'Serial', type: 'text', unique: true }] });
    ok(await owner().call('custom-objects.update', { id: o.id, unique: { serial: false } }), 'making it not unique');
    await objectRecord(h, o, { serial: 'S-1' });
    await objectRecord(h, o, { serial: 'S-1' });
    const undone = await undo(owner(), await entryAbout(h, 'custom-objects.update', o.id));
    const now = ok<{ fields: { key: string; unique: boolean }[] }>(await owner().call('custom-objects.get', { id: o.id }), 'reading');
    expect(now.fields.find((f) => f.key === 'serial')?.unique, said(undone)).toBe(false);
  });

  it('regression: undoing an object\'s create puts it in the trash but leaves its Records live and editable', async () => {
    const o = await customObject(h);
    const r = await objectRecord(h, o);
    const undone = await undo(owner(), await entryAbout(h, 'custom-objects.create', o.id));
    if (!undone.ok) return;
    const edited = await owner().call('custom-objects.records.update', { id: r.id, fields: { title: 'After' } });
    expect(code(edited)).toBe('not_found');
    const { rows } = await h.pools.admin.query<{ deleted: boolean }>('SELECT deleted_at IS NOT NULL AS deleted FROM records WHERE id = $1', [r.id]);
    expect(rows[0]?.deleted).toBe(true);
  });

  it("deleting an object takes its Records to the trash, they cannot be restored alone, and the object's restore brings them back", async () => {
    const o = await customObject(h);
    const r = await objectRecord(h, o);
    ok(await owner().call('custom-objects.delete', { id: o.id }), 'deleting the object');
    expect(code(await owner().call('custom-objects.records.get', { id: r.id }))).toBe('not_found');
    expect(code(await owner().call('custom-objects.records.restore', { id: r.id }))).toBe('not_found');
    expect(code(await owner().call('custom-objects.records.create', { objectId: o.id, fields: { title: 'Late' } }))).toBe('not_found');
    expect(code(await owner().call('records.tags.add', { recordId: r.id, tags: ['late'] }))).toBe('not_found');
    ok(await owner().call('custom-objects.restore', { id: o.id }), 'restoring the object');
    expect(code(await owner().call('custom-objects.records.get', { id: r.id }))).toBe('ok');
  });
});

describe('custom object field values', () => {
  it('regression: a date field given 2026-02-31 fails with an internal error instead of invalid_input', async () => {
    const o = await customObject(h, { fields: [{ name: 'Viewing', type: 'date' }] });
    const outcome = await owner().call('custom-objects.records.create', { objectId: o.id, fields: { title: fresh('Flat'), viewing: '2026-02-31' } });
    expect(code(outcome), said(outcome)).toBe('invalid_input');
  });

  it('numbers past 2^53, text past 2,048 characters and non-finite numbers are refused or kept exactly', async () => {
    const o = await customObject(h, { fields: [{ name: 'Price', type: 'money' }, { name: 'Note', type: 'text' }] });
    expect(code(await owner().call('custom-objects.records.create', { objectId: o.id, fields: { title: 'Long', note: 'x'.repeat(2049) } }))).toBe('invalid_input');
    expect(code(await owner().call('custom-objects.records.create', { objectId: o.id, fields: { title: 'Inf', price: 'Infinity' } }))).toBe('invalid_input');
    const big = await owner().call('custom-objects.records.create', { objectId: o.id, fields: { title: 'Big', price: 2 ** 60 } });
    if (big.ok) expect((big.data as ObjectRecordOut).fields['price']).toBe(2 ** 60);
    else expect(code(big)).toBe('invalid_input');
  });

  it('unique values differing only by case or spaces clash; two Records with one unique value added at once leave one', async () => {
    const o = await customObject(h, { fields: [{ name: 'Plate', type: 'text', unique: true }] });
    const plate = fresh('AB').replace(/\W/g, '');
    const outcomes = await Promise.all([0, 1, 2, 3].map((i) => owner().call('custom-objects.records.create', { objectId: o.id, fields: { title: `Car ${i}`, plate: i % 2 ? plate.toLowerCase() : ` ${plate} ` } })));
    expect(outcomes.filter((x) => x.ok).length).toBe(1);
  });

  it('a unique value in upper and lower case of a non-ASCII script ("ÄRZTE" then "ärzte") clashes', async () => {
    const o = await customObject(h, { fields: [{ name: 'Plate', type: 'text', unique: true }] });
    const tail = fresh('').replace(/\W/g, '');
    await objectRecord(h, o, { plate: `ÄRZTE${tail.toUpperCase()}` });
    const second = await owner().call('custom-objects.records.create', { objectId: o.id, fields: { title: 'Two', plate: `ärzte${tail.toLowerCase()}` } });
    expect(code(second), said(second)).toBe('invalid_input');
  });
});
