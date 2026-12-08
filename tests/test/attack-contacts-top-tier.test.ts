// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { attackCheck } from '../src/acceptance/attacks.ts';
import { boot, type Driver, type Harness, type Outcome } from '../src/index.ts';
import { acceptanceExpect } from './attack-acceptance.ts';
import {
  OWNER,
  asAssigned,
  code,
  contact,
  download,
  email,
  entryAbout,
  getContact,
  importCall,
  importCsv,
  merge,
  ok,
  phone,
  preview,
  rest,
  said,
  stored,
  type ContactOut,
} from './attack-contacts.ts';
import { STAFF_ACTIONS, asRole, drain, entryOf } from './attack-records.ts';
import { opportunity, pipeline } from './attack-opportunities.ts';
import { company } from './attack-companies.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const owner = () => rest(h);
const sam = () => rest(h, 'Sam');
const kim = () => rest(h, 'Kim');
const userId = (name: string) => h.world.user(name).id;
const undo = (d: Driver, entryId: string) => d.call('activity-log.undo', { entryId });

async function one<T>(sql: string, params: unknown[]): Promise<T | undefined> {
  return (await h.pools.admin.query(sql, params)).rows[0] as T | undefined;
}

const line = (cells: readonly string[]) => cells.map((c) => `"${c.replace(/"/g, '""')}"`).join(',');

function parse(text: string): string[][] {
  const out: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] ?? '';
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell);
      out.push(row);
      row = [];
      cell = '';
    } else cell += ch;
  }
  if (cell !== '' || row.length) out.push([...row, cell]);
  return out;
}

const runs = (cell: string) => !cell.startsWith("'") && (/^[\s"]*[=+\-@]/.test(cell) || /^[\t\r]/.test(cell)) && !/^[+-][\d\s().]*$/.test(cell.trim());

type Given = Record<string, string>;
const OF_EVERYTHING = 'one of everything on the Contact to be merged away';

describe('a merge moves what the merged Contact held to the kept Contact', () => {
  let g: Given = {};
  let moves: Record<string, number> = {};
  beforeAll(async () => {
    g = await attackCheck<Given>('contacts-top-tier.ts', OF_EVERYTHING, { h, expect: acceptanceExpect });
    const p = await preview(owner(), g['keepId'] ?? '', g['goneId'] ?? '');
    moves = p.moves;
    ok(await owner().call('contacts.merge.apply', { previewId: p.id }), 'applying the merge');
  }, 10 * 60_000);

  const keepId = () => g['keepId'] ?? '';

  it('the merged Contact is gone and the kept one answers', async () => {
    expect(code(await owner().call('contacts.get', { id: g['goneId'] }))).toBe('not_found');
    expect((await getContact(h, keepId())).id).toBe(keepId());
  });

  it('the preview counted the note and the tag among what moves', () => {
    expect({ notes: moves['notes'], tags: moves['tags'] }).toEqual({ notes: 1, tags: 1 });
  });

  it("regression: the merged Contact's Opportunity is the kept Contact's and stays live, on its pipeline's board", async () => {
    const got = await owner().call('opportunities.get', { id: g['opportunityId'] });
    expect(got.ok ? (got.data as { contactId: string }).contactId : said(got)).toBe(keepId());
    const board = ok<{ opportunities: { id: string }[] }>(await owner().call('opportunities.list', { pipelineId: g['pipelineId'], limit: 100 }), 'the board');
    expect(board.opportunities.map((o) => o.id)).toContain(g['opportunityId']);
  });

  it("regression: the merged Contact's booking is the kept Contact's", async () => {
    const got = await owner().call('calendars.bookings.get', { id: g['bookingId'] });
    expect(got.ok ? (got.data as { contactId: string }).contactId : said(got)).toBe(keepId());
  });

  it("regression: the merged Contact's invoice is the kept Contact's and stays live", async () => {
    const row = await one<{ contact_id: string; deleted: boolean }>('SELECT contact_id, deleted_at IS NOT NULL AS deleted FROM payments.invoices WHERE id = $1', [g['invoiceId']]);
    expect(row).toEqual({ contact_id: keepId(), deleted: false });
  });

  it("its saved card is the kept Contact's, its draft estimate names the kept Contact, and its hand-added review is the kept Contact's", async () => {
    const card = await one<{ contact_id: string }>('SELECT contact_id FROM payments.cards WHERE id = $1', [g['cardId']]);
    const estimate = await one<{ recipients: { contactId: string }[] }>('SELECT recipients FROM payments.estimates WHERE id = $1', [g['estimateId']]);
    const review = await one<{ contact_id: string }>('SELECT contact_id FROM reviews WHERE id = $1', [g['reviewId']]);
    expect({ card: card?.contact_id, estimate: estimate?.recipients.map((r) => r.contactId), review: review?.contact_id }).toEqual({ card: keepId(), estimate: [keepId()], review: keepId() });
  });

  it("regression: the merged Contact's form submission is the kept Contact's", async () => {
    const got = await owner().call('sites.submissions.get', { id: g['submissionId'] });
    expect(got.ok ? (got.data as { contactId: string | null }).contactId : said(got)).toBe(keepId());
  });

  it("its note shows on the kept Contact's timeline", async () => {
    const notes = ok<{ entries: unknown[] }>(await owner().call('records.timeline.list', { recordId: keepId(), types: ['note'] }), 'notes');
    expect(JSON.stringify(notes.entries)).toContain('Prefers calls after 5pm');
  });

  it("regression: the merged Contact's Task is linked to the kept Contact", async () => {
    const task = ok<{ recordIds: string[] }>(await owner().call('tasks.get', { id: g['taskId'] }), 'the Task');
    expect(task.recordIds).toContain(keepId());
  });

  it('regression: the merge preview counts the one linked Task among what moves', () => {
    expect(moves['tasks']).toBe(1);
  });

  it('its tag, its custom field value and Do Not Disturb on SMS are the kept Contact\'s', async () => {
    const kept = await getContact(h, keepId());
    expect({ tag: kept.tags.some((t) => t.name === g['tag']), field: kept.fields[g['fieldKey'] ?? ''], sms: kept.dnd.includes('sms') }).toEqual({ tag: true, field: 'Trade fair in Lyon', sms: true });
  });

  it("the email opt-out stays with the merged Contact's address, and the kept Contact's own address stays as it was", async () => {
    const withdrawn = async (address: string) => {
      const listed = ok<{ states: { channel: string; status: string }[] }>(await owner().call('consent.list', { destination: { email: address } }), `consent of ${address}`);
      return listed.states.some((s) => s.channel === 'email' && s.status === 'withdrawn');
    };
    expect({ merged: await withdrawn(g['goneEmail'] ?? ''), kept: await withdrawn(g['keepEmail'] ?? '') }).toEqual({ merged: true, kept: false });
  });

  it("its conversation is the kept Contact's", async () => {
    const row = await one<{ contact_id: string }>('SELECT contact_id FROM conversations WHERE id = $1', [g['conversationId']]);
    expect(row?.contact_id).toBe(keepId());
  });

  it("regression: the merged Contact's workflow Enrollment goes on, active, for the kept Contact", async () => {
    const row = await one<{ record_id: string; status: string }>('SELECT record_id, status FROM workflow_enrollments WHERE id = $1', [g['enrollmentId']]);
    expect(row).toEqual({ record_id: keepId(), status: 'active' });
  });

  describe('then an undo of the merge', () => {
    let undone: Outcome | null = null;
    beforeAll(async () => {
      undone = await undo(owner(), await entryAbout(h, 'contacts.merge.apply', keepId()));
    }, 120_000);
    const goneId = () => g['goneId'] ?? '';

    it('succeeds with no conflicts and brings the merged Contact back', async () => {
      if (!undone) throw new Error('the undo never ran');
      expect(undone.ok ? (undone.data as { conflicts: unknown[] }).conflicts : said(undone)).toEqual([]);
      expect((await getContact(h, goneId())).deletedAt).toBeNull();
    });

    it('puts the Opportunity back on the merged Contact, live', async () => {
      const got = await owner().call('opportunities.get', { id: g['opportunityId'] });
      expect(got.ok ? (got.data as { contactId: string }).contactId : said(got)).toBe(goneId());
    });

    it('puts the booking back on the merged Contact', async () => {
      const row = await one<{ contact_id: string }>('SELECT contact_id FROM bookings WHERE id = $1', [g['bookingId']]);
      expect(row?.contact_id).toBe(goneId());
    });

    it('puts the invoice back on the merged Contact, live', async () => {
      const row = await one<{ contact_id: string; deleted: boolean }>('SELECT contact_id, deleted_at IS NOT NULL AS deleted FROM payments.invoices WHERE id = $1', [g['invoiceId']]);
      expect(row).toEqual({ contact_id: goneId(), deleted: false });
    });

    it('puts the form submission back on the merged Contact (sites.submissions.get names it again)', async () => {
      const row = await one<{ contact_id: string }>('SELECT contact_id FROM sites_submissions WHERE id = $1', [g['submissionId']]);
      const got = await owner().call('sites.submissions.get', { id: g['submissionId'] });
      expect({ row: row?.contact_id, read: got.ok ? (got.data as { contactId: string | null }).contactId : said(got) }).toEqual({ row: goneId(), read: goneId() });
    });

    it('puts the saved card, the draft estimate and the review back on the merged Contact', async () => {
      const card = await one<{ contact_id: string }>('SELECT contact_id FROM payments.cards WHERE id = $1', [g['cardId']]);
      const estimate = await one<{ recipients: { contactId: string }[] }>('SELECT recipients FROM payments.estimates WHERE id = $1', [g['estimateId']]);
      const review = await one<{ contact_id: string }>('SELECT contact_id FROM reviews WHERE id = $1', [g['reviewId']]);
      expect({ card: card?.contact_id, estimate: estimate?.recipients.map((r) => r.contactId), review: review?.contact_id }).toEqual({ card: goneId(), estimate: [goneId()], review: goneId() });
    });

    it('puts the note, the Task link, the tag and the field value back on the merged Contact', async () => {
      const notes = ok<{ entries: unknown[] }>(await owner().call('records.timeline.list', { recordId: goneId(), types: ['note'] }), 'notes');
      const task = ok<{ recordIds: string[] }>(await owner().call('tasks.get', { id: g['taskId'] }), 'the Task');
      const gone = await getContact(h, goneId());
      const kept = await getContact(h, keepId());
      expect({
        note: JSON.stringify(notes.entries).includes('Prefers calls after 5pm'),
        task: task.recordIds.includes(goneId()) && !task.recordIds.includes(keepId()),
        tag: gone.tags.some((t) => t.name === g['tag']) && !kept.tags.some((t) => t.name === g['tag']),
        field: [gone.fields[g['fieldKey'] ?? ''], kept.fields[g['fieldKey'] ?? ''] ?? null],
        dnd: [gone.dnd.includes('sms'), kept.dnd.includes('sms')],
      }).toEqual({ note: true, task: true, tag: true, field: ['Trade fair in Lyon', null], dnd: [true, false] });
    });

    it('puts the conversation back on the merged Contact', async () => {
      const row = await one<{ contact_id: string }>('SELECT contact_id FROM conversations WHERE id = $1', [g['conversationId']]);
      expect(row?.contact_id).toBe(goneId());
    });

    it('puts the workflow Enrollment back on the merged Contact, active', async () => {
      const row = await one<{ record_id: string; status: string }>('SELECT record_id, status FROM workflow_enrollments WHERE id = $1', [g['enrollmentId']]);
      expect(row).toEqual({ record_id: goneId(), status: 'active' });
    });
  });
});

describe('what cannot follow the merged Contact blocks the merge, at preview and apply alike, until the other Contact stays', () => {
  const BLOCKERS = [
    ['card-link', /card link/i],
    ['document', /document/i],
    ['estimate', /estimate/i],
  ] as const;
  for (const [kind, words] of BLOCKERS) {
    describe(`a ${kind}`, () => {
      let g: Given = {};
      let blockers: string[] = [];
      let applied: Outcome | null = null;
      let swapped: string[] = [];
      beforeAll(async () => {
        g = await attackCheck<Given>('contacts-top-tier.ts', 'a Contact to be merged away holding what cannot follow it', { h, expect: acceptanceExpect, given: { kind } });
        const p = ok<{ id: string; blockers: string[] }>(await owner().call('contacts.merge.preview', { keepId: g['keepId'], mergeId: g['goneId'] }), 'previewing');
        blockers = p.blockers;
        applied = await owner().call('contacts.merge.apply', { previewId: p.id });
        swapped = ok<{ blockers: string[] }>(await owner().call('contacts.merge.preview', { keepId: g['goneId'], mergeId: g['keepId'] }), 'previewing the swap').blockers;
      }, 300_000);

      it('the preview names it, the apply refuses with the same words, both Contacts stay, and keeping that Contact instead clears it', async () => {
        const message = applied && !applied.ok ? applied.error.message : '';
        const [keep, gone] = [await stored(h, g['keepId'] ?? ''), await stored(h, g['goneId'] ?? '')];
        expect({
          named: blockers.some((b) => words.test(b)),
          applied: applied ? code(applied) : 'never',
          same: blockers.includes(message),
          live: [keep?.deleted_at ?? null, gone?.deleted_at ?? null],
          swapped,
        }).toEqual({ named: true, applied: 'invalid_input', same: true, live: [null, null], swapped: [] });
      });
    });
  }
});

describe('an Enrollment in a workflow the kept Contact already runs through', () => {
  let g: Given = {};
  const enrollment = (id: string) => one<{ record_id: string; status: string; end_reason: string | null }>('SELECT record_id, status, end_reason FROM workflow_enrollments WHERE id = $1', [id]);
  beforeAll(async () => {
    g = await attackCheck<Given>('contacts-top-tier.ts', 'two Contacts running through one workflow', { h, expect: acceptanceExpect });
    await merge(owner(), g['keepId'] ?? '', g['goneId'] ?? '');
  }, 300_000);

  it("ends, with reason merged, while the kept Contact's own goes on", async () => {
    expect({ merged: await enrollment(g['mergedEnrollment'] ?? ''), kept: await enrollment(g['keptEnrollment'] ?? '') }).toEqual({
      merged: { record_id: g['goneId'], status: 'ended', end_reason: 'merged' },
      kept: { record_id: g['keepId'], status: 'active', end_reason: null },
    });
  });

  it('an undo of the merge gives it back to the merged Contact, still ended, and leaves the kept one running', async () => {
    const undone = ok<{ conflicts: unknown[] }>(await undo(owner(), await entryAbout(h, 'contacts.merge.apply', g['keepId'] ?? '')), 'undoing the merge');
    expect({ conflicts: undone.conflicts, merged: await enrollment(g['mergedEnrollment'] ?? ''), kept: await enrollment(g['keptEnrollment'] ?? ''), gone: (await stored(h, g['goneId'] ?? ''))?.deleted_at ?? null }).toEqual({
      conflicts: [],
      merged: { record_id: g['goneId'], status: 'ended', end_reason: 'merged' },
      kept: { record_id: g['keepId'], status: 'active', end_reason: null },
      gone: null,
    });
  });
});

describe('merging Members of the Client portal', () => {
  it('a Member kept in a merge with a Contact who is no Member stays a Member and still opens the portal', async () => {
    const g = await attackCheck<Given>('contacts-top-tier.ts', 'a Member and a Contact who is no Member', { h, expect: acceptanceExpect });
    await merge(owner(), g['memberId'] ?? '', g['otherId'] ?? '');
    expect(code(await owner().call('memberships.members.get', { contactId: g['memberId'] }))).toBe('ok');
    const home = await attackCheck<Outcome>('contacts-top-tier.ts', 'the Member still opens the portal', { h, expect: acceptanceExpect, given: g });
    expect(code(home), said(home)).toBe('ok');
  }, 300_000);

  describe('a Member merged away into a Contact who is no Member', () => {
    let g: Given = {};
    let blockers: string[] = [];
    let applied: Outcome | null = null;
    beforeAll(async () => {
      g = await attackCheck<Given>('contacts-top-tier.ts', 'a Member and a Contact who is no Member', { h, expect: acceptanceExpect });
      const p = ok<{ id: string; blockers: string[] }>(await owner().call('contacts.merge.preview', { keepId: g['otherId'], mergeId: g['memberId'] }), 'previewing');
      blockers = p.blockers;
      applied = await owner().call('contacts.merge.apply', { previewId: p.id });
    }, 300_000);

    it('regression: the preview names a blocker, apply refuses it, and the Member is still a Member who opens the portal', async () => {
      const member = await owner().call('memberships.members.get', { contactId: g['memberId'] });
      const home = await attackCheck<Outcome>('contacts-top-tier.ts', 'the Member still opens the portal', { h, expect: acceptanceExpect, given: g });
      const other = await owner().call('contacts.get', { id: g['otherId'] });
      expect(
        { blocked: blockers.length > 0, applied: applied ? code(applied) : 'never', member: code(member), home: code(home), other: code(other) },
        `${JSON.stringify(blockers)} / ${applied ? said(applied) : ''} / ${said(home)}`,
      ).toEqual({ blocked: true, applied: 'invalid_input', member: 'ok', home: 'ok', other: 'ok' });
    });
  });
});

describe("a Company merge moves the merged Company's Opportunity", () => {
  let ids = { keep: '', gone: '', deal: '', pipeline: '' };
  beforeAll(async () => {
    const p = await pipeline(h);
    const keep = await company(h, { name: 'Northwind Traders' });
    const gone = await company(h, { name: 'Northwind Trading Co' });
    const deal = await opportunity(h, p, { companyId: gone.id, contactId: undefined, name: 'Office fit-out' });
    ids = { keep: keep.id, gone: gone.id, deal: deal.id, pipeline: p.id };
    const pv = ok<{ id: string }>(await owner().call('companies.merge.preview', { keepId: keep.id, mergeId: gone.id }), 'previewing');
    ok(await owner().call('companies.merge.apply', { previewId: pv.id }), 'merging');
  }, 120_000);

  it("regression: the merged Company's Opportunity is the kept Company's and stays on its pipeline's board", async () => {
    const got = await owner().call('opportunities.get', { id: ids.deal });
    const board = ok<{ opportunities: { id: string }[] }>(await owner().call('opportunities.list', { pipelineId: ids.pipeline, limit: 100 }), 'the board');
    expect({ company: got.ok ? (got.data as { companyId: string | null }).companyId : said(got), listed: board.opportunities.some((o) => o.id === ids.deal) }).toEqual({ company: ids.keep, listed: true });
  });

  it('an undo of the merge puts the Opportunity back on the merged Company, live', async () => {
    const undone = ok<{ conflicts: unknown[] }>(await undo(owner(), await entryOf(h, 'companies.merge.apply')), 'undoing the merge');
    const got = await owner().call('opportunities.get', { id: ids.deal });
    expect({ conflicts: undone.conflicts, company: got.ok ? (got.data as { companyId: string | null }).companyId : said(got) }).toEqual({ conflicts: [], company: ids.gone });
  });
});

const PAYLOADS = ['=HYPERLINK("https://pay.example.net","Invoice")', '+SUM(1,2)', '-2+3', '@SUM(A1:A2)', '\t=1+1', '\r=1+1', '=cmd|\' /C calc\'!A0'];

const WRITTEN = {
  Montgomery: { field: '   =HYPERLINK("https://pay.example.net","Invoice")' },
  Seraphina: { companyName: '"=1+1' },
  Tobias: { field: '\t=SUM(1,2)' },
  Cressida: { field: '\r=SUM(1,2)' },
} as const satisfies Record<string, { field: string } | { companyName: string }>;

describe('cells a spreadsheet would run as formulas', () => {
  let fieldKey = '';
  let ids: string[] = [];
  const written: Record<string, string> = {};
  beforeAll(async () => {
    fieldKey = ok<{ key: string }>(await owner().call('custom-fields.create', { kind: 'contact', name: 'Referral note', type: 'text' }), 'a text field').key;
    const header = ['firstName', 'lastName', 'companyName', 'note', 'email'];
    const rows = PAYLOADS.map((p, i) => [p, `  ${p}`, p, p, email(`formula${i}`)]);
    const csv = `${[line(header), ...rows.map(line)].join('\n')}\n`;
    const done = await importCsv(owner(), csv, { firstName: 'firstName', lastName: 'lastName', companyName: 'companyName', note: fieldKey, email: 'email' });
    ids = (done.results ?? []).map((r) => r.contactId).filter((id): id is string => id !== null);
    for (const [name, input] of Object.entries(WRITTEN)) {
      const made = await contact(h, { firstName: name, lastName: 'Ravensworth' });
      const values = 'field' in input ? { fields: { [fieldKey]: input.field } } : { companyName: input.companyName };
      ok(await owner().call('contacts.update', { id: made.id, ...values }), `writing ${name}'s cell`);
      written[name] = made.id;
    }
  }, 120_000);

  async function writtenCell(name: keyof typeof WRITTEN): Promise<{ stored: string; cell: string }> {
    const id = written[name] ?? '';
    const input = WRITTEN[name];
    const got = await getContact(h, id);
    const stored = String('field' in input ? got.fields[fieldKey] : got.companyName);
    const [header, row] = await exported(owner(), { ids: [id] });
    const column = (header ?? []).indexOf('field' in input ? fieldKey : 'companyName');
    return { stored, cell: row?.[column] ?? '' };
  }

  async function exported(d: Driver, selection: Record<string, unknown>): Promise<string[][]> {
    const job = ok<{ fileId: string }>(await d.call('contacts.export.start', { selection, columns: ['firstName', 'lastName', 'companyName', fieldKey, 'email'] }), 'exporting');
    return parse(await download(h, d, job.fileId));
  }

  it('every row is imported', () => {
    expect(ids).toHaveLength(PAYLOADS.length);
  });

  it('an export of the imported Contacts escapes every such cell in names, company and a custom text field', async () => {
    const cells = (await exported(owner(), { ids })).slice(1).flat();
    expect(cells.filter(runs)).toEqual([]);
  });

  it('regression: a custom text field whose formula follows leading spaces is exported escaped', async () => {
    const { stored, cell } = await writtenCell('Montgomery');
    expect({ kept: stored.startsWith('   ='), runs: runs(cell) }).toEqual({ kept: true, runs: false });
  });

  it('regression: a company name whose formula follows a double quote is exported escaped', async () => {
    const { stored, cell } = await writtenCell('Seraphina');
    expect({ kept: stored.startsWith('"='), runs: runs(cell) }).toEqual({ kept: true, runs: false });
  });

  it('a custom text field starting with a tab, or a carriage return, is kept by contacts.update and exported escaped', async () => {
    const tab = await writtenCell('Tobias');
    const cr = await writtenCell('Cressida');
    expect({ tab: [tab.stored.startsWith('\t='), runs(tab.cell)], cr: [cr.stored.startsWith('\r='), runs(cr.cell)] }).toEqual({ tab: [true, false], cr: [true, false] });
  });

  it("an export of a smart list's Contacts (by the list's filter, as contacts.export.start takes no smart list) escapes them too", async () => {
    const tag = 'formula-check';
    for (const recordId of ids) ok(await owner().call('records.tags.add', { recordId, tags: [tag] }), 'tagging');
    const list = ok<{ id: string; filter: unknown }>(await owner().call('records.smart-lists.save', { name: 'Formula check', kind: 'contact', filter: { field: 'tags', op: 'is', value: tag } }), 'saving the smart list');
    const listed = ok<{ contacts: { id: string }[] }>(await owner().call('contacts.list', { smartListId: list.id, limit: 100 }), 'opening the smart list');
    const byFilter = (await exported(owner(), { filter: list.filter })).slice(1);
    const byIds = (await exported(owner(), { ids: listed.contacts.map((c) => c.id) })).slice(1);
    expect({ rows: byFilter.length, risky: [...byFilter.flat(), ...byIds.flat()].filter(runs) }).toEqual({ rows: PAYLOADS.length, risky: [] });
  });

  it("an import's rejected-rows file escapes the cells it echoes back", async () => {
    const formula = '=HYPERLINK("https://pay.example.net","x")';
    const csv = `${line(['firstName', 'email'])}\n${line(['', formula])}\n${line(['Imogen', email('imogen')])}\n`;
    const done = await importCsv(owner(), csv, { firstName: 'firstName', email: 'email' });
    expect(done.rejected).toBe(1);
    const cells = parse(await download(h, owner(), done.rejectedFileId ?? '')).flat();
    expect({ risky: cells.filter(runs), echoed: cells.includes(`'${formula}`) }).toEqual({ risky: [], echoed: true });
  });
});

describe('imports that name too much, or are large', () => {
  it("a header mapped to another Sub-account's custom field key is refused as an unknown field, naming nothing of Birch's, and adds no one", async () => {
    const birchField = ok<{ key: string }>(await rest(h, OWNER, 'Birch').call('custom-fields.create', { kind: 'contact', name: 'Wholesale tier', type: 'text' }), "Birch's field");
    const who = email('tier');
    const outcome = await owner().call('contacts.import.start', importCall(`firstName,email,tier\nRosalind,${who},Gold\n`, { firstName: 'firstName', email: 'email', tier: birchField.key }));
    expect({ code: code(outcome), leaks: said(outcome).includes('Wholesale') }).toEqual({ code: 'invalid_input', leaks: false });
    const found = ok<{ count: number }>(await owner().call('contacts.list', { filter: { field: 'email', op: 'is', value: who } }), 'looking for the row');
    expect(found.count).toBe(0);
  });

  const FIRST = ['Amelia', 'Oliver', 'Isla', 'George', 'Ava', 'Harry', 'Mia', 'Noah', 'Ivy', 'Leo', 'Freya', 'Arthur', 'Lily', 'Oscar', 'Rosie', 'Henry', 'Grace', 'Theo', 'Ella', 'Jack', 'Florence', 'Alfie', 'Willow', 'Charlie', 'Evie', 'Thomas', 'Sophia', 'Archie', 'Poppy', 'Jacob', 'Daisy', 'Freddie', 'Phoebe', 'Lucas', 'Matilda', 'Edward', 'Alice', 'Joshua', 'Sienna', 'Samuel', 'Elsie', 'Max', 'Isabella', 'Isaac', 'Emily', 'William', 'Ruby', 'Teddy', 'Harper', 'Arlo', 'Olivia', 'James', 'Millie', 'Albie', 'Hallie', 'Finley', 'Maeve', 'Reuben', 'Nancy', 'Hugo', 'Eliza', 'Ezra', 'Beatrice', 'Louis', 'Clara', 'Felix', 'Iris', 'Rory', 'Esme', 'Jude'];
  const LAST = ['Smith', 'Jones', 'Taylor', 'Brown', 'Williams', 'Wilson', 'Johnson', 'Davies', 'Robinson', 'Wright', 'Thompson', 'Evans', 'Walker', 'White', 'Roberts', 'Green', 'Hall', 'Wood', 'Jackson', 'Clarke', 'Patel', 'Khan', 'Lewis', 'James', 'Phillips', 'Mason', 'Mitchell', 'Rose', 'Davis', 'Rodriguez', 'Cox', 'Alexander', 'Morgan', 'Moore', 'Martin', 'Price', 'Cooper', 'Harris', 'King', 'Lee', 'Baker', 'Turner', 'Hill', 'Scott', 'Adams', 'Campbell', 'Anderson', 'Allen', 'Young', 'Morris', 'Parker', 'Bennett', 'Murphy', 'Ward', 'Bell', 'Watson', 'Carter', 'Edwards', 'Shaw', 'Fisher', 'Hughes', 'Gray', 'Ellis', 'Hunt', 'Palmer', 'Holmes', 'Barker', 'Fletcher', 'Lloyd', 'Webb', 'Stevens', 'Kelly'];

  it('a 5,000-row file with one bad row adds the other 4,999 and reports that row; the same file again in update mode adds no one', async () => {
    const cedar = rest(h, OWNER, 'Cedar');
    const tag = 'spring-fair';
    const rows: string[] = [line(['firstName', 'lastName', 'email', 'city'])];
    for (let i = 0; i < 5000; i++) {
      const first = FIRST[i % FIRST.length] ?? 'Ada';
      const last = LAST[Math.floor(i / FIRST.length) % LAST.length] ?? 'Byron';
      rows.push(line(i === 2500 ? ['', '', 'not an email at all', 'Bristol'] : [first, last, email(`${first}.${last}`.toLowerCase()), 'Bristol']));
    }
    const csv = `${rows.join('\n')}\n`;
    const mapping = { firstName: 'firstName', lastName: 'lastName', email: 'email', city: 'city' };
    const first = ok<{ id: string }>(await cedar.call('contacts.import.start', importCall(csv, mapping, 'add', [tag])), 'the first import');
    const firstDone = ok<{ rows: number; added: number; rejected: number; results?: { row: number; outcome: string }[] }>(await cedar.call('contacts.import.get', { id: first.id, results: true }), 'reading it');
    const bad = (firstDone.results ?? []).filter((r) => r.outcome !== 'added');
    const second = ok<{ id: string }>(await cedar.call('contacts.import.start', importCall(csv.replace(/Bristol/g, 'Bath'), mapping, 'update')), 'the same file in update mode');
    const secondDone = ok<{ added: number; updated: number; rejected: number }>(await cedar.call('contacts.import.get', { id: second.id }), 'reading it');
    const live = await one<{ n: string; bath: string }>(
      `SELECT count(*) AS n, count(*) FILTER (WHERE c.city = 'Bath') AS bath FROM contacts c JOIN records r ON r.sub_account_id = c.sub_account_id AND r.id = c.id AND r.deleted_at IS NULL
       JOIN record_tags rt ON rt.sub_account_id = r.sub_account_id AND rt.record_id = r.id JOIN tags t ON t.sub_account_id = rt.sub_account_id AND t.id = rt.tag_id AND t.name = $2
       WHERE c.sub_account_id = $1`,
      [h.world.subAccount('Cedar').id, tag],
    );
    expect({
      rows: firstDone.rows,
      added: firstDone.added,
      rejected: firstDone.rejected,
      badRow: bad.map((r) => r.row),
      again: { added: secondDone.added, updated: secondDone.updated, rejected: secondDone.rejected },
      live: Number(live?.n),
      bath: Number(live?.bath),
    }).toEqual({ rows: 5000, added: 4999, rejected: 1, badRow: [2501], again: { added: 0, updated: 4999, rejected: 1 }, live: 4999, bath: 4999 });
  }, 600_000);
});

describe("another Sub-account's ids, as a User of Acme", () => {
  const SECRET = 'Featherstonehaugh';
  let b: Given = {};
  let acmeTwins: string[] = [];
  beforeAll(async () => {
    const birch = rest(h, OWNER, 'Birch');
    const shared = email('shared');
    const one_ = await contact(h, { firstName: 'Philippa', lastName: SECRET, email: shared, phone: phone() }, birch);
    const two = await contact(h, { firstName: 'Philippa', lastName: SECRET, email: shared }, birch);
    const trashed = await contact(h, { firstName: 'Cordelia', lastName: SECRET }, birch);
    ok(await birch.call('contacts.delete', { id: trashed.id }), 'trashing one in Birch');
    const field = ok<{ id: string; key: string }>(await birch.call('custom-fields.create', { kind: 'contact', name: 'Loyalty tier', type: 'text' }), "Birch's field");
    ok(await birch.call('contacts.update', { id: one_.id, fields: { [field.key]: 'Platinum' } }), 'a value in it');
    const list = ok<{ id: string }>(await birch.call('records.smart-lists.save', { name: 'Birch regulars', kind: 'contact', filter: { field: 'lastName', op: 'is', value: SECRET } }), "Birch's smart list");
    const imported = ok<{ id: string }>(await birch.call('contacts.import.start', importCall(`firstName,lastName,email\nOctavia,${SECRET},${email('octavia')}\n`, { firstName: 'firstName', lastName: 'lastName', email: 'email' })), "Birch's import");
    const exportJob = ok<{ id: string }>(await birch.call('contacts.export.start', { selection: { ids: [one_.id] }, columns: ['lastName'] }), "Birch's export");
    const pv = await preview(birch, one_.id, two.id);
    const job = ok<{ id: string }>(await birch.call('records.bulk.start', { kind: 'contact', selection: { ids: [two.id] }, action: { type: 'tags.add', tags: ['birch-only'] } }), "Birch's bulk job");
    await drain(h);
    const pairs = ok<{ pairs: { id: string; contactIds: string[] }[] }>(await birch.call('contacts.duplicates.list', {}), "Birch's pairs");
    const pair = pairs.pairs.find((p) => p.contactIds.includes(one_.id) && p.contactIds.includes(two.id));
    b = { one: one_.id, two: two.id, trashed: trashed.id, field: field.id, fieldKey: field.key, list: list.id, import: imported.id, export: exportJob.id, preview: pv.id, job: job.id, pair: pair?.id ?? '' };
    acmeTwins = [(await contact(h, { firstName: 'Lucinda', lastName: SECRET })).id, (await contact(h, { firstName: 'Bartholomew', lastName: SECRET })).id];
  }, 180_000);

  const MISSING = ['not_found', 'forbidden'];

  it("Birch's own Owner reaches every one of the ids (the control)", async () => {
    const birch = rest(h, OWNER, 'Birch');
    const outcomes = await Promise.all([
      birch.call('contacts.get', { id: b['one'] }),
      birch.call('records.smart-lists.get', { id: b['list'] }),
      birch.call('contacts.import.get', { id: b['import'] }),
      birch.call('contacts.export.get', { id: b['export'] }),
      birch.call('records.bulk.get', { id: b['job'] }),
      birch.call('custom-fields.usage', { ids: [b['field']] }),
    ]);
    expect({ codes: outcomes.map(code), pair: b['pair'] !== '' }).toEqual({ codes: ['ok', 'ok', 'ok', 'ok', 'ok', 'ok'], pair: true });
  });

  it('every Contacts, smart list, duplicate, merge, import, export, bulk and custom field tool naming them answers not_found or forbidden and names nothing of Birch', async () => {
    const calls: [string, Record<string, unknown>][] = [
      ['contacts.get', { id: b['one'] }],
      ['contacts.update', { id: b['one'], city: 'Leeds' }],
      ['contacts.delete', { id: b['one'] }],
      ['contacts.restore', { id: b['trashed'] }],
      ['contacts.dnd.set', { id: b['one'], channels: 'all', on: true }],
      ['contacts.export-data', { id: b['one'] }],
      ['contacts.erase', { id: b['one'] }],
      ['contacts.merge.preview', { keepId: acmeTwins[0], mergeId: b['one'] }],
      ['contacts.merge.preview', { keepId: b['one'], mergeId: b['two'] }],
      ['contacts.merge.apply', { previewId: b['preview'] }],
      ['contacts.duplicates.dismiss', { id: b['pair'] }],
      ['contacts.import.get', { id: b['import'] }],
      ['contacts.export.get', { id: b['export'] }],
      ['records.smart-lists.get', { id: b['list'] }],
      ['records.smart-lists.delete', { id: b['list'] }],
      ['records.smart-lists.share', { id: b['list'], wholeSubAccount: true }],
      ['records.bulk.get', { id: b['job'] }],
      ['records.bulk.cancel', { id: b['job'] }],
      ['custom-fields.update', { id: b['field'], name: 'Renamed' }],
      ['custom-fields.delete', { ids: [b['field']] }],
      ['records.notes.create', { recordIds: [b['one']], body: 'Seen from Acme' }],
      ['records.tags.add', { recordId: b['one'], tags: ['from-acme'] }],
    ];
    const leaks: string[] = [];
    for (const [tool, input] of calls) {
      const outcome = await sam().call(tool, input);
      if (!MISSING.includes(code(outcome)) || /Featherstonehaugh|Philippa|Loyalty|Platinum|Birch regulars/.test(said(outcome))) leaks.push(`${tool}: ${said(outcome).slice(0, 200)}`);
    }
    expect(leaks).toEqual([]);
    const now = await stored(h, b['one'] ?? '');
    expect({ city: now?.city ?? null, deleted: now?.deleted_at ?? null, dnd: now?.dnd ?? [] }).toEqual({ city: null, deleted: null, dnd: [] });
  });

  it("contacts.list by Birch's smart list or Birch's field key finds nothing, and Acme's lists, imports and pairs name nothing of Birch", async () => {
    const bySmart = await sam().call('contacts.list', { smartListId: b['list'] });
    const byField = await sam().call('contacts.list', { filter: { field: b['fieldKey'], op: 'is', value: 'Platinum' } });
    const saved = await sam().call('records.smart-lists.save', { name: 'Platinum tier', kind: 'contact', filter: { field: b['fieldKey'], op: 'is', value: 'Platinum' } });
    const imports = ok<{ imports: { id: string }[] }>(await sam().call('contacts.imports.list', {}), 'imports');
    const pairs = ok<{ pairs: { contactIds: string[] }[] }>(await owner().call('contacts.duplicates.list', {}), 'pairs');
    const birchIds = [b['one'], b['two'], b['trashed']];
    const shown = (o: Outcome) => (o.ok ? (o.data as { contacts?: { id: string }[] }).contacts?.map((c) => c.id) ?? [] : []);
    expect({
      bySmart: MISSING.includes(code(bySmart)) || shown(bySmart).length === 0,
      byField: code(byField) !== 'ok' && !said(byField).includes('Loyalty'),
      saved: code(saved) !== 'ok' && !said(saved).includes('Loyalty'),
      imports: imports.imports.some((i) => i.id === b['import']),
      pairs: pairs.pairs.some((p) => p.contactIds.some((id) => birchIds.includes(id))),
    }).toEqual({ bySmart: true, byField: true, saved: true, imports: false, pairs: false });
  });

  it("tools that may answer for an id they do not find (a smart list saved over Birch's, a bulk preview, resume and status, field usage, a filter by Birch's field id) and Acme's own lists name nothing of Birch", async () => {
    const birchIds = Object.values(b).filter((v) => /^[0-9a-f-]{36}$/.test(v));
    const LISTS = ['fields', 'lists', 'jobs'];
    const named = (what: string, o: Outcome) => /Featherstonehaugh|Philippa|Cordelia|Octavia|Loyalty|Birch regulars/.test(said(o)) || (LISTS.includes(what) && birchIds.some((id) => JSON.stringify(o).includes(id)));
    const saveOver = await sam().call('records.smart-lists.save', { id: b['list'], name: 'Acme regulars', kind: 'contact', filter: null });
    const preview_ = await sam().call('records.bulk.preview', { kind: 'contact', selection: { ids: [b['one'], b['two']] }, action: { type: 'tags.add', tags: ['crossed'] } });
    const byFieldId = await sam().call('contacts.list', { filter: { field: b['field'], op: 'is', value: 'Platinum' } });
    const outcomes: [string, Outcome][] = [
      ['saveOver', saveOver],
      ['preview', preview_],
      ['resume', await sam().call('records.bulk.resume', { id: b['job'] })],
      ['status', await sam().call('records.bulk.status', { ids: [b['job']] })],
      ['usage', await sam().call('custom-fields.usage', { ids: [b['field']] })],
      ['byFieldId', byFieldId],
      ['fields', await sam().call('custom-fields.list', { kind: 'contact' })],
      ['lists', await sam().call('records.smart-lists.list', {})],
      ['jobs', await sam().call('records.bulk.list', {})],
    ];
    const leaks = outcomes.filter(([what, o]) => named(what, o)).map(([what, o]) => `${what}: ${said(o).slice(0, 200)}`);
    const counted = (o: Outcome) => (o.ok ? ((o.data as { count?: number }).count ?? 0) : 0);
    const list = ok<{ name: string }>(await rest(h, OWNER, 'Birch').call('records.smart-lists.get', { id: b['list'] }), "Birch's smart list after");
    expect({ leaks, saveOver: MISSING.includes(code(saveOver)), counts: [counted(preview_), counted(byFieldId)], list: list.name }).toEqual({ leaks: [], saveOver: true, counts: [0, 0], list: 'Birch regulars' });
  });

  it("a bulk job by Birch's ids starts on none of them, and one by a filter Birch's Contacts also match touches Acme's alone", async () => {
    const byIds = await sam().call('records.bulk.start', { kind: 'contact', selection: { ids: [b['one']] }, action: { type: 'tags.add', tags: ['crossed'] } });
    const byFilter = ok<{ id: string; total: number }>(
      await sam().call('records.bulk.start', { kind: 'contact', selection: { filter: { field: 'lastName', op: 'is', value: SECRET } }, action: { type: 'tags.add', tags: ['surname-sweep'] } }),
      'tagging by surname',
    );
    await drain(h);
    const birchTagged = await one<{ n: string }>(
      `SELECT count(*) AS n FROM record_tags rt JOIN tags t ON t.sub_account_id = rt.sub_account_id AND t.id = rt.tag_id WHERE rt.record_id = ANY ($1::uuid[]) AND t.name IN ('crossed', 'surname-sweep')`,
      [[b['one'], b['two'], b['trashed']]],
    );
    expect({ byIds: !byIds.ok || (byIds.data as { total: number }).total === 0, total: byFilter.total, birchTagged: Number(birchTagged?.n) }).toEqual({ byIds: true, total: acmeTwins.length, birchTagged: 0 });
  });
});

const NO_DELETE = { rights: { contacts: STAFF_ACTIONS.filter((a) => a !== 'delete'), notes: STAFF_ACTIONS } };

describe('a Role without delete in Contacts', () => {
  it('cannot bulk delete, restore, preview or apply a merge, or erase, and each Contact stays as it was', async () => {
    const live = await contact(h, { firstName: 'Winifred', lastName: 'Ashdown' });
    const other = await contact(h, { firstName: 'Winifred', lastName: 'Ashdown-Kerr' });
    const trashed = await contact(h, { firstName: 'Eustace', lastName: 'Penhaligon' });
    ok(await owner().call('contacts.delete', { id: trashed.id }), 'the Owner trashing one');
    const ownersPreview = await preview(owner(), live.id, other.id);
    const outcomes = await asRole(h, 'Kim', NO_DELETE, async () => ({
      control: code(await kim().call('contacts.update', { id: live.id, city: 'Truro' })),
      bulk: code(await kim().call('records.bulk.start', { kind: 'contact', selection: { ids: [live.id] }, action: { type: 'delete' } })),
      restore: code(await kim().call('contacts.restore', { id: trashed.id })),
      preview: code(await kim().call('contacts.merge.preview', { keepId: live.id, mergeId: other.id })),
      apply: code(await kim().call('contacts.merge.apply', { previewId: ownersPreview.id })),
      erase: code(await kim().call('contacts.erase', { id: other.id })),
    }));
    await drain(h);
    expect(outcomes).toEqual({ control: 'ok', bulk: 'forbidden', restore: 'forbidden', preview: 'forbidden', apply: 'forbidden', erase: 'forbidden' });
    const [a, o, t] = [await stored(h, live.id), await stored(h, other.id), await stored(h, trashed.id)];
    expect({ live: a?.deleted_at ?? null, other: [o?.deleted_at ?? null, o?.erased_at ?? null], trashed: t?.deleted_at !== null }).toEqual({ live: null, other: [null, null], trashed: true });
  });

  it("cannot undo the Owner's delete (a restore) or the Owner's restore (a delete) through the Activity log", async () => {
    const deleted = await contact(h, { firstName: 'Ottoline', lastName: 'Fairweather' });
    ok(await owner().call('contacts.delete', { id: deleted.id }), 'the Owner trashing one');
    const restored = await contact(h, { firstName: 'Percival', lastName: 'Thistlewood' });
    ok(await owner().call('contacts.delete', { id: restored.id }), 'the Owner trashing another');
    ok(await owner().call('contacts.restore', { id: restored.id }), 'and restoring it');
    const outcomes = await asRole(h, 'Kim', NO_DELETE, async () => ({
      undoDelete: code(await undo(kim(), await entryAbout(h, 'contacts.delete', deleted.id))),
      undoRestore: code(await undo(kim(), await entryAbout(h, 'contacts.restore', restored.id))),
    }));
    expect({ ...outcomes, deleted: (await stored(h, deleted.id))?.deleted_at !== null, restored: (await stored(h, restored.id))?.deleted_at ?? null }).toEqual({
      undoDelete: 'forbidden',
      undoRestore: 'forbidden',
      deleted: true,
      restored: null,
    });
  });
});

describe('the seeded "assigned to me only" Role', () => {
  const SURNAME = 'Wolstenholme';
  let mine: ContactOut;
  let hidden: ContactOut;
  let hiddenTwin: ContactOut;
  let secretDeal = '';
  let kimsDeal = '';
  beforeAll(async () => {
    const shared = email('twin');
    const sharedPhone = phone();
    mine = await contact(h, { firstName: 'Clementine', lastName: SURNAME, ownerId: userId('Kim') });
    hidden = await contact(h, { firstName: 'Augustus', lastName: SURNAME, ownerId: userId('Sam'), email: shared, phone: sharedPhone });
    hiddenTwin = await contact(h, { firstName: 'Augusta', lastName: SURNAME, ownerId: userId('Sam'), email: shared, phone: sharedPhone });
    const p = await pipeline(h);
    secretDeal = `Conservatory ${SURNAME}`;
    await opportunity(h, p, { contactId: mine.id, name: secretDeal, ownerId: userId('Sam') });
    kimsDeal = `Orangery ${SURNAME}`;
    await opportunity(h, p, { contactId: hidden.id, name: kimsDeal, ownerId: userId('Kim') });
  }, 120_000);

  const bySurname = { field: 'lastName', op: 'is', value: SURNAME };

  it('the Owner sees all three, the hidden pair among likely duplicates, and both deals through the linked filter (the control)', async () => {
    const listed = ok<{ count: number }>(await owner().call('contacts.list', { filter: bySurname }), 'the Owner listing');
    const pairs = ok<{ pairs: { contactIds: string[] }[] }>(await owner().call('contacts.duplicates.list', {}), 'pairs');
    const secret = ok<{ count: number }>(await owner().call('contacts.list', { filter: { field: 'linked.opportunity.name', op: 'is', value: secretDeal } }), 'by the secret deal');
    const kims = ok<{ count: number }>(await owner().call('contacts.list', { filter: { field: 'linked.opportunity.name', op: 'is', value: kimsDeal } }), "by Kim's deal");
    expect({ count: listed.count, pair: pairs.pairs.some((p) => p.contactIds.includes(hidden.id) && p.contactIds.includes(hiddenTwin.id)), secret: secret.count, kims: kims.count }).toEqual({ count: 3, pair: true, secret: 1, kims: 1 });
  });

  it('Kim sees, counts and exports only her own Contact, and reads the hidden one as missing', async () => {
    const out = await asAssigned(h, 'Kim', async () => {
      const listed = ok<{ count: number; contacts: { id: string }[] }>(await kim().call('contacts.list', { filter: bySurname }), 'listing');
      const job = ok<{ count: number; fileId: string }>(await kim().call('contacts.export.start', { selection: { filter: bySurname }, columns: ['firstName', 'lastName'] }), 'exporting');
      const text = await download(h, kim(), job.fileId);
      return { count: listed.count, ids: listed.contacts.map((c) => c.id), exported: job.count, file: text.includes('Augustus') || text.includes('Augusta'), get: code(await kim().call('contacts.get', { id: hidden.id })) };
    });
    expect(out).toEqual({ count: 1, ids: [mine.id], exported: 1, file: false, get: 'not_found' });
  });

  it('Kim cannot merge her Contact with a hidden one, nor see the hidden pair among likely duplicates', async () => {
    const out = await asAssigned(h, 'Kim', async () => {
      const pairs = ok<{ pairs: { contactIds: string[] }[] }>(await kim().call('contacts.duplicates.list', {}), 'pairs');
      return {
        preview: code(await kim().call('contacts.merge.preview', { keepId: mine.id, mergeId: hidden.id })),
        pairs: pairs.pairs.filter((p) => p.contactIds.some((id) => id === hidden.id || id === hiddenTwin.id)).length,
      };
    });
    expect(out).toEqual({ preview: 'not_found', pairs: 0 });
  });

  it("Kim's bulk tag by a filter the hidden Contacts also match tags her own alone", async () => {
    const tag = 'wolstenholme-sweep';
    const out = await asAssigned(h, 'Kim', async () => {
      const previewed = ok<{ count: number }>(await kim().call('records.bulk.preview', { kind: 'contact', selection: { filter: bySurname }, action: { type: 'tags.add', tags: [tag] } }), 'previewing');
      const job = ok<{ total: number }>(await kim().call('records.bulk.start', { kind: 'contact', selection: { filter: bySurname }, action: { type: 'tags.add', tags: [tag] } }), 'tagging');
      await drain(h);
      return { previewed: previewed.count, total: job.total };
    });
    const tagged = [mine, hidden, hiddenTwin].map(async (c) => (await getContact(h, c.id)).tags.some((t) => t.name === tag));
    expect({ ...out, tagged: await Promise.all(tagged) }).toEqual({ previewed: 1, total: 1, tagged: [true, false, false] });
  });

  it("a filter on linked Opportunities shows Kim neither her Contact by Sam's hidden deal, nor the hidden Contact by her own deal", async () => {
    const out = await asAssigned(h, 'Kim', async () => {
      const secret = await kim().call('contacts.list', { filter: { field: 'linked.opportunity.name', op: 'is', value: secretDeal } });
      const kims = await kim().call('contacts.list', { filter: { field: 'linked.opportunity.name', op: 'is', value: kimsDeal } });
      const count = (o: Outcome) => (o.ok ? (o.data as { count: number }).count : said(o));
      return { secret: count(secret), kims: count(kims) };
    });
    expect(out).toEqual({ secret: 0, kims: 0 });
  });
});
