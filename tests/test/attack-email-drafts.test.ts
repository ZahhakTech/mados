// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { asRole } from './attack-records.ts';
import {
  ADMIN,
  HOUR,
  MINUTE,
  OWNER,
  SAM,
  allSettled,
  bootMarketing,
  campaign,
  code,
  delivered,
  later,
  mailsTo,
  ok,
  readers,
  rest,
  results,
  sendNow,
  sender,
  sentMails,
  word,
  type Audience,
  type OutboundEmail,
  type Sent,
} from './attack-email-marketing.ts';

type Block = { type: string; props?: Record<string, unknown>; children?: Block[] };
interface Template {
  id: string;
  name: string;
  subject: string;
  version: number;
  document: Block[];
  draft: { name: string; subject: string; document: Block[]; version: number } | null;
}

let h: Harness;
const LONG = 10 * 60_000;

const PUBLISHED = 'The harvest supper is on Friday at seven, with cider from the press.';
const DRAFTED = 'The harvest supper moves to Saturday at eight, and the band starts at nine.';
const REPUBLISHED = 'The harvest supper is on Friday at seven, now with a fiddler on the terrace.';
const BOOK = { type: 'button', props: { text: 'Book a table', href: 'https://oldmill.example/book' } };
const letter = (words: string): Block[] => [{ type: 'text', props: { text: `Hi {{contact.first_name|there}}, ${words}` } }, BOOK];

function says(mail: { html?: string | null; text?: string | null } | undefined): string[] {
  const all = `${mail?.html ?? ''}\n${mail?.text ?? ''}`;
  return [
    ['published', PUBLISHED],
    ['draft', DRAFTED],
    ['republished', REPUBLISHED],
  ]
    .filter(([, words]) => all.includes(words ?? ''))
    .map(([name]) => name ?? '');
}

const asSam = () => rest(h, SAM);
const textOf = (b: Block | undefined): string => (typeof b?.props?.['text'] === 'string' ? b.props['text'] : '');
async function newTemplate(name: string, words = PUBLISHED, subject = 'Harvest supper on Friday'): Promise<Template> {
  return ok<Template>(await asSam().call('email-templates.create', { name: `${name} ${word()}`, subject, document: letter(words) }), `the template ${name}`);
}
const read = async (id: string, by = asSam()) => ok<Template>(await by.call('email-templates.get', { id }), 'reading the template');
const draft = async (t: Template, words = DRAFTED, extra: Record<string, unknown> = {}, by = asSam()) =>
  ok<Template>(await by.call('email-templates.drafts.save', { id: t.id, subject: 'Harvest supper moves to Saturday', document: letter(words), version: t.version, ...extra }), 'saving a draft');

async function arrive(mark: number, to: Audience): Promise<OutboundEmail[]> {
  const end = Date.now() + 60_000;
  for (;;) {
    await h.engine?.settle();
    await h.dispatch?.settle();
    const got = mailsTo(h, mark, to);
    if (to.emails.every((e) => got.some((m) => m.to.includes(e)))) return got;
    if (Date.now() > end) throw new Error(`only ${got.length} of ${to.emails.length} emails went`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

async function sendsOf(id: string, n: number): Promise<{ sends: Sent['sends'] }> {
  const end = Date.now() + 90_000;
  for (;;) {
    await h.engine?.settle();
    const got = await results(h, id);
    if (got.sends.length >= n) {
      await allSettled(h, got);
      return got;
    }
    if (Date.now() > end) throw new Error(`the Campaign has ${got.sends.length} of ${n} sends`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

beforeAll(async () => {
  h = await bootMarketing();
  await sender(h);
}, LONG);
afterAll(async () => {
  await h?.close();
});

describe('a template with a draft waiting', () => {
  const seen = {
    template: null as Template | null,
    after: null as Template | null,
    render: { published: [] as string[], draft: [] as string[], draftSubject: '' },
    campaign: [] as string[][],
    resend: [] as string[][],
    direct: { status: '', says: [] as string[] },
    test: { status: '', says: [] as string[], subject: '' },
    workflow: [] as string[],
    ab: { test: [] as string[][], winner: [] as string[][], sends: 0 },
  };
  beforeAll(async () => {
    const from = await sender(h);
    const t = await newTemplate('Harvest supper');
    seen.template = t;
    await draft(t, `${DRAFTED} Doors`);
    await draft(t, `${DRAFTED} Doors open`);
    await draft(t, DRAFTED);
    seen.after = await read(t.id);
    const shown = ok<{ html: string; text: string; subject: string }>(await asSam().call('email-templates.render', { id: t.id }), 'rendering the template');
    const drafted = ok<{ html: string; text: string; subject: string }>(await asSam().call('email-templates.render', { id: t.id, draft: true }), 'rendering its draft');
    seen.render = { published: says(shown), draft: says(drafted), draftSubject: drafted.subject };

    const three = await readers(h, 3);
    const c = await campaign(h, 'Harvest supper invitations', three, { templateId: t.id });
    const first = await sendNow(h, c, three);
    seen.campaign = first.mails.map((m) => says(m));
    await delivered(h, first.mails);
    const opener = first.mails.find((m) => m.to.includes(three.emails[0] ?? ''));
    if (opener) await h.fakes.email.report(opener.id, 'opened');
    await later(h, MINUTE);
    const mark = sentMails(h).length;
    const again = ok<Sent>(await asSam().call('email-campaigns.resend', { id: c.id, subject: 'In case you missed the harvest supper' }), 'resending');
    await allSettled(h, again);
    seen.resend = mailsTo(h, mark, three).map((m) => says(m));

    const one = await readers(h, 1);
    const reader = one.people[0];
    if (!reader) throw new Error('one reader');
    const sent = await asSam().call('email.send', { to: reader.email, contactId: reader.id, from, templateId: t.id, purpose: 'marketing' });
    seen.direct.status = code(sent);
    if (sent.ok) {
      const row = (await h.pools.admin.query<{ html: string | null; text: string | null }>('SELECT html, text FROM email_messages WHERE id = $1', [(sent.data as { id: string }).id])).rows[0];
      seen.direct.says = says(row);
    }
    const testMark = sentMails(h).length;
    const tested = await asSam().call('email-templates.send-test', { id: t.id, to: ['marisol.ortega@oldmill.example.com'] });
    seen.test.status = code(tested);
    await h.dispatch?.settle();
    await h.engine?.settle();
    const testMail = sentMails(h)
      .slice(testMark)
      .find((m) => m.to.includes('marisol.ortega@oldmill.example.com'));
    seen.test.says = says(testMail);
    seen.test.subject = testMail?.subject ?? '';

    const flow = await readers(h, 1);
    const flowMark = sentMails(h).length;
    const step = { id: `mail${word()}`, kind: 'send', channel: 'email', emailTemplateId: t.id, subject: 'Harvest supper on Friday', from, next: null };
    const wf = ok<{ id: string }>(await rest(h, OWNER).call('workflows.create', { name: `Supper club welcome ${word()}`, type: 'marketing', from: { format: 1, triggers: [], steps: [step], settings: {} } }), 'making the workflow');
    ok(await rest(h, OWNER).call('workflows.publish', { id: wf.id }), 'publishing it');
    ok(await rest(h, OWNER).call('workflows.enrol', { workflowId: wf.id, recordIds: flow.ids }), 'enrolling the reader');
    seen.workflow = says((await arrive(flowMark, flow))[0]);

    const b = await newTemplate('Harvest supper, second version');
    await draft(b);
    const four = await readers(h, 4);
    const ab = await campaign(h, 'Harvest supper test', four, { templateId: t.id });
    ok(await asSam().call('email-campaigns.ab-test.set', { id: ab.id, variant: { subject: 'Your seat at the harvest supper', templateId: b.id }, testPercent: 50, waitHours: 1, judgeBy: 'opens' }), 'adding the second version');
    const abMark = sentMails(h).length;
    const testing = ok<Sent>(await asSam().call('email-campaigns.schedule', { id: ab.id }), 'sending the test');
    await allSettled(h, testing);
    const tests = mailsTo(h, abMark, four);
    seen.ab.test = tests.map((m) => says(m));
    await delivered(h, tests);
    const winnerMark = sentMails(h).length;
    await later(h, HOUR + MINUTE);
    seen.ab.sends = (await sendsOf(ab.id, 3)).sends.length;
    seen.ab.winner = mailsTo(h, winnerMark, four).map((m) => says(m));
  }, LONG);

  it('regression: the scene: three autosaves kept the draft, and the Campaign, its resend, email.send, the test, the workflow and the A/B test each sent', () => {
    expect({
      draft: seen.after?.draft?.document.some((b) => textOf(b).includes(DRAFTED)) ?? false,
      campaign: seen.campaign.length,
      resend: seen.resend.length,
      direct: seen.direct.status,
      test: seen.test.status,
      workflow: seen.workflow.length > 0,
      ab: [seen.ab.test.length, seen.ab.sends, seen.ab.winner.length],
    }).toEqual({ draft: true, campaign: 3, resend: 2, direct: 'ok', test: 'ok', workflow: true, ab: [2, 3, 2] });
  });

  it('regression: the autosaves publish nothing: the template keeps its version, subject and words, and its render shows the draft only when asked', () => {
    expect({
      version: seen.after?.version,
      subject: seen.after?.subject,
      words: says({ html: JSON.stringify(seen.after?.document ?? []) }),
      render: seen.render,
    }).toEqual({ version: seen.template?.version, subject: 'Harvest supper on Friday', words: ['published'], render: { published: ['published'], draft: ['draft'], draftSubject: 'Harvest supper moves to Saturday' } });
  });

  it('regression: every send carries the published words, never the draft: the Campaign, its resend, email.send, the test email, the workflow step, and both versions and the winner of an A/B test', () => {
    const published = (n: number) => Array.from({ length: n }, () => ['published']);
    expect({
      campaign: seen.campaign,
      resend: seen.resend,
      direct: seen.direct.says,
      test: [seen.test.says, seen.test.subject],
      workflow: seen.workflow,
      ab: seen.ab.test,
      winner: seen.ab.winner,
    }).toEqual({ campaign: published(3), resend: published(2), direct: ['published'], test: [['published'], '[Test] Harvest supper on Friday'], workflow: ['published'], ab: published(2), winner: published(2) });
  });
});

describe('a version published after a Campaign was scheduled, or during its A/B test', () => {
  const seen = { scheduled: [] as string[][], waiting: 0, winner: [] as string[][], test: [] as string[][], resend: [] as string[][] };
  beforeAll(async () => {
    const t = await newTemplate('Harvest supper, scheduled');
    const two = await readers(h, 2);
    const c = await campaign(h, 'Harvest supper, scheduled', two, { templateId: t.id });
    const mark = sentMails(h).length;
    const scheduled = ok<Sent>(await asSam().call('email-campaigns.schedule', { id: c.id, at: new Date(h.clock.now() + 2 * HOUR).toISOString() }), 'scheduling the Campaign');
    await draft(t);
    ok(await asSam().call('email-templates.update', { id: t.id, document: letter(REPUBLISHED) }), 'publishing a new version');
    seen.waiting = mailsTo(h, mark, two).length;
    await later(h, 2 * HOUR + MINUTE);
    await allSettled(h, scheduled);
    seen.scheduled = mailsTo(h, mark, two).map((m) => says(m));
    await delivered(h, mailsTo(h, mark, two));
    const resendMark = sentMails(h).length;
    const again = ok<Sent>(await asSam().call('email-campaigns.resend', { id: c.id }), 'resending');
    await allSettled(h, again);
    seen.resend = mailsTo(h, resendMark, two).map((m) => says(m));

    const w = await newTemplate('Harvest supper, tested');
    const four = await readers(h, 4);
    const ab = await campaign(h, 'Harvest supper, tested', four, { templateId: w.id });
    ok(await asSam().call('email-campaigns.ab-test.set', { id: ab.id, variant: { subject: 'Your seat at the harvest supper' }, testPercent: 50, waitHours: 1, judgeBy: 'opens' }), 'adding the second version');
    const abMark = sentMails(h).length;
    const testing = ok<Sent>(await asSam().call('email-campaigns.schedule', { id: ab.id }), 'sending the test');
    await allSettled(h, testing);
    const tests = mailsTo(h, abMark, four);
    seen.test = tests.map((m) => says(m));
    await delivered(h, tests);
    ok(await asSam().call('email-templates.update', { id: w.id, document: letter(REPUBLISHED) }), 'publishing a new version during the wait');
    const winnerMark = sentMails(h).length;
    await later(h, HOUR + MINUTE);
    await sendsOf(ab.id, 3);
    seen.winner = mailsTo(h, winnerMark, four).map((m) => says(m));
  }, LONG);

  it('regression: the scene: nothing went before its time, then both readers got it; the A/B test sent two and its winner two', () => {
    expect([seen.waiting, seen.scheduled.length, seen.test.length, seen.winner.length]).toEqual([0, 2, 2, 2]);
  });

  it('regression: a Campaign scheduled before a draft and a new version goes with the version it was scheduled with', () => {
    expect(seen.scheduled).toEqual([['published'], ['published']]);
  });

  it("regression: an A/B test's winner goes to the rest as the version tested, though a new version was published during the wait", () => {
    expect({ test: seen.test, winner: seen.winner }).toEqual({ test: [['published'], ['published']], winner: [['published'], ['published']] });
  });
});

describe('update and versions.restore', () => {
  const seen = { updated: null as Template | null, restored: null as Template | null, discarded: null as Template | null, undone: '', back: null as Template | null };
  beforeAll(async () => {
    const t = await newTemplate('Cider pressing day');
    await draft(t);
    seen.updated = ok<Template>(await asSam().call('email-templates.update', { id: t.id, document: letter(REPUBLISHED) }), 'publishing');
    await draft(seen.updated);
    seen.restored = ok<Template>(await asSam().call('email-templates.versions.restore', { id: t.id, version: 1 }), 'restoring version 1');
    const third = await draft(seen.restored);
    seen.discarded = ok<Template>(await asSam().call('email-templates.drafts.discard', { id: third.id }), 'discarding the draft');
    const entry = (
      await h.pools.admin.query<{ id: string }>(
        `SELECT e.id FROM activity_log e WHERE e.action = 'email-templates.drafts.discard' AND EXISTS (SELECT 1 FROM activity_log_lines l WHERE l.account_id = e.account_id AND l.entry_id = e.id AND l.record_id = $1) ORDER BY e.at DESC LIMIT 1`,
        [t.id],
      )
    ).rows[0]?.id;
    seen.undone = entry === undefined ? 'no entry' : code(await asSam().call('activity-log.undo', { entryId: entry }));
    seen.back = await read(t.id);
  }, LONG);

  it('regression: update publishes a new version and clears the draft; versions.restore does the same; discard throws the draft away and its undo brings it back', () => {
    expect({
      updated: [seen.updated?.version, seen.updated?.draft, says({ html: JSON.stringify(seen.updated?.document) })],
      restored: [seen.restored?.version, seen.restored?.draft, says({ html: JSON.stringify(seen.restored?.document) })],
      discarded: [seen.discarded?.version, seen.discarded?.draft],
      undone: seen.undone,
      back: says({ html: JSON.stringify(seen.back?.draft?.document ?? []) }),
    }).toEqual({ updated: [2, null, ['republished']], restored: [3, null, ['published']], discarded: [3, null], undone: 'ok', back: ['draft'] });
  });
});

describe('two people writing one template', () => {
  const seen = {
    adminSees: [] as string[],
    adminDraft: [] as string[],
    samDiscard: '',
    afterDiscard: null as Template['draft'] | undefined,
    fresh: { status: '', stale: undefined as boolean | undefined },
    stale: { status: '', stale: undefined as boolean | undefined, draftVersion: 0 as number | undefined, published: 0 },
    staleSave: { status: '', version: 0 as number | undefined, says: [] as string[] },
    unknownVersion: { status: '', at: [] as string[] },
    undo: { status: '', version: 0 as number | undefined, says: [] as string[] },
  };
  beforeAll(async () => {
    const t = await newTemplate('Winter opening hours');
    await draft(t, `${DRAFTED} Sam`);
    const adminView = await read(t.id, rest(h, ADMIN));
    seen.adminSees = adminView.draft === null ? [] : [textOf(adminView.draft.document[0])].map((x) => (x.includes(' Sam') ? 'sam' : 'other'));
    await draft(adminView, `${DRAFTED} Admin`, {}, rest(h, ADMIN));
    seen.adminDraft = [textOf((await read(t.id)).draft?.document[0])].map((x) => (x.includes(' Admin') ? 'admin' : x.includes(' Sam') ? 'sam' : 'none'));
    seen.samDiscard = code(await asSam().call('email-templates.drafts.discard', { id: t.id }));
    seen.afterDiscard = (await read(t.id, rest(h, ADMIN))).draft;

    const s = await newTemplate('Spring opening hours');
    const fresh = await asSam().call('email-templates.drafts.save', { id: s.id, subject: 'Harvest supper moves to Saturday', document: letter(DRAFTED), version: s.version });
    seen.fresh = { status: code(fresh), stale: fresh.ok ? (fresh.data as { stale?: boolean }).stale : undefined };
    const published = ok<Template>(await rest(h, ADMIN).call('email-templates.update', { id: s.id, document: letter(REPUBLISHED) }), 'the Admin publishes');
    seen.stale.published = published.version;
    const stale = await asSam().call('email-templates.drafts.save', { id: s.id, subject: 'Harvest supper moves to Saturday', document: letter(DRAFTED), version: 1 });
    seen.stale.status = code(stale);
    seen.stale.stale = stale.ok ? (stale.data as { stale?: boolean }).stale : undefined;
    seen.stale.draftVersion = stale.ok ? (stale.data as Template).draft?.version : undefined;
    const saved = await asSam().call('email-templates.update', { id: s.id, document: letter(DRAFTED) });
    seen.staleSave.status = code(saved);
    const after = await read(s.id);
    seen.staleSave.version = after.version;
    seen.staleSave.says = says({ html: JSON.stringify(after.document) });
    const u = await newTemplate('Summer opening hours');
    const unknown = await asSam().call('email-templates.drafts.save', { id: u.id, document: letter(DRAFTED), version: 99 });
    seen.unknownVersion = { status: code(unknown), at: unknown.ok ? [] : (unknown.error.fields ?? []).map((f) => f.path) };

    const v = await newTemplate('Autumn opening hours');
    await draft(v);
    const entry = (
      await h.pools.admin.query<{ id: string }>(
        `SELECT e.id FROM activity_log e WHERE e.action = 'email-templates.drafts.save' AND EXISTS (SELECT 1 FROM activity_log_lines l WHERE l.account_id = e.account_id AND l.entry_id = e.id AND l.record_id = $1) ORDER BY e.at DESC LIMIT 1`,
        [v.id],
      )
    ).rows[0]?.id;
    ok(await rest(h, ADMIN).call('email-templates.update', { id: v.id, document: letter(REPUBLISHED) }), 'the Admin publishes');
    seen.undo.status = entry === undefined ? 'no entry' : code(await asSam().call('activity-log.undo', { entryId: entry }));
    const back = await read(v.id);
    seen.undo.version = back.version;
    seen.undo.says = says({ html: JSON.stringify(back.document) });
  }, LONG);

  it("regression: undoing an autosave after another person published leaves their version published", () => {
    expect({ version: seen.undo.version, says: seen.undo.says }).toEqual({ version: 2, says: ['republished'] });
  });

  it('regression: a draft on a version the template never had is refused at version; a stale draft still saves and answers stale true', () => {
    expect({ unknownVersion: seen.unknownVersion, fresh: seen.fresh, stale: seen.stale }, JSON.stringify(seen)).toEqual({
      unknownVersion: { status: 'invalid_input', at: ['version'] },
      fresh: { status: 'ok', stale: false },
      stale: { status: 'ok', stale: true, draftVersion: 1, published: 2 },
    });
  });
});

describe('a draft shown to a Role that may only view email', () => {
  const seen = { status: '', words: [] as string[], get: '' as string, edit: '' };
  beforeAll(async () => {
    const t = await newTemplate('Bonfire night supper');
    await draft(t);
    await asRole(h, 'Kim', { rights: { email: ['view'] } }, async () => {
      const shown = await rest(h, 'Kim').call('email-templates.render', { id: t.id, draft: true });
      seen.status = code(shown);
      seen.words = shown.ok ? says(shown.data as { html: string; text: string }) : [];
      const got = await rest(h, 'Kim').call('email-templates.get', { id: t.id });
      seen.get = got.ok ? ((got.data as Template).draft === null ? 'no draft' : 'draft') : code(got);
      seen.edit = code(await rest(h, 'Kim').call('email-templates.drafts.save', { id: t.id, document: letter(DRAFTED), version: 1 }));
    });
  }, LONG);

  it('regression: the scene: Kim may view email but not change a template', () => {
    expect(seen.edit).toBe('forbidden');
  });

  it('regression: a Role that may only view email never sees a template’s unpublished draft through render with draft', () => {
    expect(seen.words).not.toContain('draft');
  });
});

describe('the Activity log of autosaves', () => {
  const seen = { lines: 0, published: [] as boolean[], bytes: 0 };
  beforeAll(async () => {
    const t = await newTemplate('Midwinter feast');
    const v2 = ok<Template>(await asSam().call('email-templates.update', { id: t.id, document: letter(REPUBLISHED) }), 'a second version');
    for (const n of [1, 2, 3, 4, 5]) await draft(v2, `${DRAFTED} ${'Doors open early. '.repeat(n)}`);
    const lines = (
      await h.pools.admin.query<{ after: Record<string, unknown> | null }>(
        `SELECT l.after FROM activity_log_lines l JOIN activity_log e ON e.account_id = l.account_id AND e.id = l.entry_id WHERE l.record_id = $1 AND e.action = 'email-templates.drafts.save' ORDER BY e.at`,
        [t.id],
      )
    ).rows;
    seen.lines = lines.length;
    seen.published = lines.map((l) => l.after !== null && ('versions' in l.after || 'document' in l.after));
    seen.bytes = lines.reduce((sum, l) => sum + JSON.stringify(l.after ?? null).length, 0);
  }, LONG);

  it('regression: the scene: five autosaves each changed the draft', () => {
    expect(seen.lines).toBeGreaterThan(0);
  });

  it("regression: an autosave's line holds the draft alone, never the published template and its versions again", () => {
    expect(seen.published.filter(Boolean).length).toBe(0);
  });
});

describe('a reusable block placed only in a draft, deleted by someone else', () => {
  const seen = { placed: '', deleted: '', save: '', saveMessage: '', draftWords: false, foreign: '', unfinished: '' };
  const NOTE = 'Parking is free after six behind the mill.';
  beforeAll(async () => {
    const block = ok<{ id: string }>(await asSam().call('email-blocks.create', { name: `Parking note ${word()}`, document: [{ type: 'text', props: { text: NOTE } }] }), 'a reusable block');
    const t = await newTemplate('Harvest supper with parking');
    const withBlock = [...letter(DRAFTED), { type: 'block', props: { blockId: block.id } }];
    seen.placed = code(await asSam().call('email-templates.drafts.save', { id: t.id, document: withBlock, version: t.version }));
    seen.deleted = code(await rest(h, ADMIN).call('email-blocks.delete', { id: block.id }));
    const shown = await asSam().call('email-templates.render', { id: t.id, draft: true });
    seen.draftWords = shown.ok && (shown.data as { html: string }).html.includes(NOTE);
    const saved = await asSam().call('email-templates.update', { id: t.id, document: (await read(t.id)).draft?.document ?? withBlock });
    seen.save = code(saved);
    seen.saveMessage = saved.ok ? '' : saved.error.message;

    const theirs = ok<{ id: string }>(await rest(h, 'Owner of Harbor', 'Birch').call('email-blocks.create', { name: `Birch footer ${word()}`, document: [{ type: 'text', props: { text: 'Birch Dental, 4 Elm Row' } }] }), "Birch's reusable block");
    const u = await newTemplate('Harvest supper, borrowed footer');
    seen.foreign = code(await asSam().call('email-templates.drafts.save', { id: u.id, document: [...letter(DRAFTED), { type: 'block', props: { blockId: theirs.id } }], version: u.version }));
    seen.unfinished = code(await asSam().call('email-templates.drafts.save', { id: u.id, document: [...letter(DRAFTED), { type: 'video-link', props: { src: 'https://oldmill.example/images/press.jpg' } }], version: u.version }));
  }, LONG);

  it('regression: the scene: the draft placed the block, the Admin deleted it', () => {
    expect([seen.placed, seen.deleted]).toEqual(['ok', 'ok']);
  });

  it("regression: a draft placing another Sub-account's reusable block is refused, and a block left half written is kept as a draft", () => {
    expect({ foreign: seen.foreign, unfinished: seen.unfinished }).toEqual({ foreign: 'invalid_input', unfinished: 'ok' });
  });

  it('regression: a reusable block deleted while only a draft placed it leaves the draft its own copy, still showing the block, and its Save publishes', () => {
    expect({ draftWords: seen.draftWords, save: seen.save }).toEqual({ draftWords: true, save: 'ok' });
  });
});
