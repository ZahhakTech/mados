// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { ROLE_ACTIONS } from '@mados/tools';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { attackCheck } from '../src/acceptance/attacks.ts';
import type { Driver, Outcome } from '../src/drivers.ts';
import { boot, type Harness } from '../src/index.ts';
import { OWNER, code, ok, rest } from './attack-records.ts';
import { STAFF_ACTIONS, customObject, objectRecord, type ObjectRecordOut } from './attack-companies.ts';
import { draft, key, live, manual, must, type Step } from './attack-workflows.ts';
import { acceptanceExpect } from './attack-acceptance.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const owner = (subAccount: string | null = 'Acme'): Driver => rest(h, OWNER, subAccount);
const internals = (since: number) => h.unexpectedErrors.slice(since).map((e) => `${e.tool}: ${String(e.error)}`);
const said = (o: Outcome) => (o.ok ? 'ok' : `${o.error.code}: ${o.error.message}`);

interface Entry {
  stepId: string | null;
  outcome: string;
  reason: string | null;
}
interface Enrollment {
  id: string;
  status: string;
  waitingOn: unknown;
  log: Entry[];
}

async function person(firstName: string, lastName: string, extra: Record<string, unknown> = {}, subAccount = 'Acme'): Promise<{ id: string }> {
  const email = `${firstName}.${lastName}.${key('p')}@baysidedental.example`.toLowerCase();
  return { id: ok<{ id: string }>(await owner(subAccount).call('contacts.create', { firstName, lastName, email, ...extra }), `adding ${firstName} ${lastName}`).id };
}

async function settled(id: string): Promise<Enrollment> {
  let e: Enrollment | null = null;
  for (let i = 0; i < 60; i++) {
    await h.engine?.settle();
    e = ok<Enrollment>(await owner().call('workflows.enrollments.get', { id }), 'reading the Enrollment');
    if (e.status !== 'active' || e.waitingOn !== null) break;
    await pause(250);
  }
  must(e !== null, 'no Enrollment read');
  return e;
}

async function enrolled(workflowId: string, contactId: string): Promise<Enrollment> {
  const out = ok<{ enrollments: { id: string }[] }>(await owner().call('workflows.enrol', { workflowId, recordIds: [contactId] }), 'enrolling');
  const id = out.enrollments[0]?.id;
  must(id !== undefined, 'no Enrollment made');
  return settled(id);
}

const entryOf = (e: Enrollment, step: Step): Entry | undefined => e.log.filter((x) => x.stepId === step.id).at(-1);
const shown = (e: Enrollment) => JSON.stringify(e.log.map((x) => [x.stepId, x.outcome, x.reason]));
const tagStep = (name: string): Step => ({ id: key('tag'), kind: 'tags', action: 'add', tags: [name] });
const tool = (name: string, input: Record<string, unknown>): Step => ({ id: key('tool'), kind: 'tool', tool: name, input });

function onTag(tagName: string, steps: Step[], name?: string): Record<string, unknown> {
  const def = manual(steps);
  return { ...def, triggers: [{ id: key('t'), kind: 'tag.added', options: { tag: tagName }, filter: null, start: steps[0]?.id ?? null, ...(name === undefined ? {} : { name }) }] };
}

async function runOnce(step: Step, contactId: string): Promise<{ e: Enrollment; entry: Entry | undefined; after: Entry | undefined }> {
  const after = tagStep('checked');
  const wf = await live(h, manual([step, after]));
  const e = await enrolled(wf.id, contactId);
  return { e, entry: entryOf(e, step), after: entryOf(e, after) };
}

describe("the trigger's own name", () => {
  const started = async (tagName: string, name: string) => {
    ok(await owner().call('tags.create', { name: tagName }), 'adding the tag');
    const first = tagStep('consult-booked');
    const wf = await draft(h, onTag(tagName, [first], name));
    const saved = wf.draft.triggers[0]?.['name'];
    ok(await owner().call('workflows.publish', { id: wf.id }), 'publishing');
    const rosa = await person('Rosa', 'Delgado');
    ok(await owner().call('records.tags.add', { recordId: rosa.id, tags: [tagName] }), 'tagging Rosa');
    let reason: string | null = null;
    for (let i = 0; i < 40 && reason === null; i++) {
      await h.engine?.settle();
      const list = ok<{ enrollments: { id: string }[] }>(await owner().call('workflows.enrollments.list', { workflowId: wf.id, recordId: rosa.id }), 'listing');
      const id = list.enrollments[0]?.id;
      if (id) reason = (await settled(id)).log[0]?.reason ?? null;
      else await pause(250);
    }
    return { saved, reason };
  };

  it("a name of only spaces is kept as no name: the run's start names the trigger by its kind and tag, never by blanks", async () => {
    const tagName = `implant-consult-${key('g')}`.toLowerCase();
    const { saved, reason } = await started(tagName, '      ');
    expect({ saved: saved ?? '', blank: (reason ?? '').includes('trigger  '), named: (reason ?? '').includes(tagName) }, String(reason)).toEqual({ saved: '', blank: false, named: true });
  }, 3 * 60_000);

  it("a name of 100 characters is kept whole and names the run's start; a 101st character is refused", async () => {
    const name = 'Spring open day follow-up for new implant patients who asked about financing at Bayside Dental, Harb'.padEnd(100, 'x').slice(0, 100);
    expect(name).toHaveLength(100);
    const tagName = `open-day-${key('g')}`.toLowerCase();
    const { saved, reason } = await started(tagName, name);
    expect({ saved, named: (reason ?? '').includes(name) }, String(reason)).toEqual({ saved: name, named: true });
    const longer = await owner().call('workflows.create', { name: `Open day ${key('w')}`, type: 'marketing', from: onTag(tagName, [tagStep('x')], `${name}s`) });
    expect(code(longer), said(longer)).toBe('invalid_input');
  }, 3 * 60_000);

  it("on the canvas, a card names a trigger of spaces by its kind and tag, and shows a 100-character name whole, inside the card", async () => {
    await attackCheck('workflows-partials.ts', "a trigger card's title: its kind and tag for a name of spaces, a 100-character name whole and inside the card", { h, expect: acceptanceExpect });
  }, 300_000);
});

describe('an update on linked custom-object Records', () => {
  it('a publisher who may no longer see the object: the update is skipped and the linked Record keeps its value; with the right, the same step changes it', async () => {
    const errors = h.unexpectedErrors.length;
    const o = await customObject(h, { fields: [{ name: 'Stage', type: 'text' }] });
    const stage = o.fields.find((f) => f.name === 'Stage')?.key;
    must(stage !== undefined, 'the Stage field');
    const label = ok<{ id: string }>(await owner().call('records.link-labels.create', { name: `treatment plan ${key('l')}`, fromKind: 'contact', toKind: o.kind }), 'a label');
    const linkedPlan = async (contactId: string): Promise<ObjectRecordOut> => {
      const plan = await objectRecord(h, o, { [stage]: 'Draft' });
      ok(await owner().call('records.links.add', { fromId: contactId, toId: plan.id, labelId: label.id }), 'linking the plan');
      return plan;
    };
    const stageOf = async (id: string) => ok<ObjectRecordOut>(await owner().call('custom-objects.records.get', { id }), 'reading the plan').fields[stage] ?? null;
    const rights: Record<string, string[]> = { contacts: [...ROLE_ACTIONS], notes: [...ROLE_ACTIONS], workflows: [...ROLE_ACTIONS], 'custom-objects': [...STAFF_ACTIONS] };
    const ownerTenant = await h.tenant(OWNER, null);
    const made = await h.roles.create(ownerTenant, { name: `Treatment coordinator ${key('r')}`, rights: { ...rights, [o.rightsModule]: [...ROLE_ACTIONS] } });
    must(typeof made.id === 'string', 'the Role has no id');
    const roleId = made.id;
    await h.roles.assign(ownerTenant, h.world.user('Kim').id, { roleId });
    try {
      const update: Step = { id: key('update'), kind: 'update', target: { linked: { labelId: label.id, kind: o.kind } }, changes: [{ field: stage, op: 'set', value: 'Approved' }] };
      const after = tagStep('plan-approved');
      const wf = await live(h, manual([update, after]), rest(h, 'Kim'));
      const rosa = await person('Rosa', 'Delgado');
      const hers = await linkedPlan(rosa.id);
      const control = await enrolled(wf.id, rosa.id);
      expect({ outcome: entryOf(control, update)?.outcome, stage: await stageOf(hers.id) }, shown(control)).toEqual({ outcome: 'done', stage: 'Approved' });
      await h.roles.update(ownerTenant, roleId, { rights });
      const omar = await person('Omar', 'Haddad');
      const his = await linkedPlan(omar.id);
      const e = await enrolled(wf.id, omar.id);
      expect({ status: e.status, update: entryOf(e, update)?.outcome, after: entryOf(e, after)?.outcome, stage: await stageOf(his.id) }, shown(e)).toEqual({
        status: 'finished',
        update: 'skipped',
        after: 'done',
        stage: 'Draft',
      });
    } finally {
      await h.roles.assign(await h.tenant(OWNER, null), h.world.user('Kim').id, { builtIn: 'user' });
    }
    expect(internals(errors)).toEqual([]);
  }, 3 * 60_000);

  it("regression: a reader who may not see the object reads the Enrollment's log without the linked Record's name or values", async () => {
    const o = await customObject(h, { fields: [{ name: 'Stage', type: 'text' }, { name: 'Quoted fee', type: 'text' }] });
    const stage = o.fields.find((f) => f.name === 'Stage')?.key;
    const fee = o.fields.find((f) => f.name === 'Quoted fee')?.key;
    must(stage !== undefined && fee !== undefined, 'the fields');
    const label = ok<{ id: string }>(await owner().call('records.link-labels.create', { name: `treatment plan ${key('l')}`, fromKind: 'contact', toKind: o.kind }), 'a label');
    const rosa = await person('Rosa', 'Delgado');
    const plan = await objectRecord(h, o, { [stage]: 'Draft', [fee]: 'USD 7342.19 for four implants' });
    ok(await owner().call('records.links.add', { fromId: rosa.id, toId: plan.id, labelId: label.id }), 'linking the plan');
    const update: Step = { id: key('update'), kind: 'update', target: { linked: { labelId: label.id, kind: o.kind } }, changes: [{ field: stage, op: 'set', value: 'Approved' }] };
    const wf = await live(h, manual([update, tagStep('plan-approved')]));
    const e = await enrolled(wf.id, rosa.id);
    expect(entryOf(e, update)?.outcome, shown(e)).toBe('done');
    const rights: Record<string, string[]> = { contacts: [...ROLE_ACTIONS], notes: [...ROLE_ACTIONS], workflows: [...ROLE_ACTIONS], 'custom-objects': [...STAFF_ACTIONS] };
    const ownerTenant = await h.tenant(OWNER, null);
    const made = await h.roles.create(ownerTenant, { name: `Front desk ${key('r')}`, rights });
    must(typeof made.id === 'string', 'the Role has no id');
    await h.roles.assign(ownerTenant, h.world.user('Kim').id, { roleId: made.id });
    try {
      const kim = rest(h, 'Kim');
      expect(code(await kim.call('custom-objects.records.get', { id: plan.id })), 'guard: Kim may not read the plan').not.toBe('ok');
      const read = await kim.call('workflows.enrollments.get', { id: e.id });
      const text = JSON.stringify(read);
      expect({ read: code(read), name: text.includes(plan.name), fee: text.includes('7342.19') }, text.slice(0, 1_500)).toEqual({ read: 'ok', name: false, fee: false });
    } finally {
      await h.roles.assign(await h.tenant(OWNER, null), h.world.user('Kim').id, { builtIn: 'user' });
    }
  }, 3 * 60_000);
});

describe('the Opportunity owner and follower presets', () => {
  const presets = () => {
    const kim = h.world.user('Kim').id;
    return {
      'assign owner': tool('opportunities.owner.set', { recordId: '{{record.id}}', ownerId: kim }),
      'remove owner': tool('opportunities.owner.set', { recordId: '{{record.id}}', ownerId: null }),
      'add followers': tool('opportunities.followers.add', { recordId: '{{record.id}}', userIds: [kim] }),
      'remove followers': tool('opportunities.followers.remove', { recordId: '{{record.id}}', userIds: [kim] }),
    };
  };

  it('regression: on the enrolled Record, in a workflow that enrols Contacts on a tag and finds no Opportunity, each preset is a publish problem', async () => {
    const tagName = `veneer-enquiry-${key('g')}`.toLowerCase();
    ok(await owner().call('tags.create', { name: tagName }), 'adding the tag');
    const published: Record<string, string> = {};
    for (const [name, step] of Object.entries(presets())) {
      const wf = await draft(h, onTag(tagName, [step]));
      published[name] = code(await owner().call('workflows.publish', { id: wf.id }));
    }
    expect(Object.values(published).filter((c) => c === 'ok'), JSON.stringify(published)).toEqual([]);
  }, 3 * 60_000);

  it("run on a Contact anyway, each preset is skipped and leaves her owner and followers as they were", async () => {
    const errors = h.unexpectedErrors.length;
    for (const [name, step] of Object.entries(presets())) {
      const rosa = await person('Rosa', 'Delgado', { ownerId: h.world.user('Sam').id });
      const before = ok<{ ownerId: string | null; followerIds: string[] }>(await owner().call('contacts.get', { id: rosa.id }), 'reading Rosa');
      const { e, entry, after } = await runOnce(step, rosa.id);
      const now = ok<{ ownerId: string | null; followerIds: string[] }>(await owner().call('contacts.get', { id: rosa.id }), 'reading Rosa');
      expect({ step: entry?.outcome, after: after?.outcome, ownerId: now.ownerId, followerIds: now.followerIds }, `${name}: ${shown(e)}`).toEqual({
        step: 'skipped',
        after: 'done',
        ownerId: before.ownerId,
        followerIds: before.followerIds,
      });
    }
    expect(internals(errors)).toEqual([]);
  }, 3 * 60_000);
});

describe('Update affiliate', () => {
  async function programIn(subAccount = 'Acme'): Promise<string> {
    const product = ok<{ id: string }>(
      await owner(subAccount).call('payments.products.create', { name: `Whitening kit ${key('p')}`, prices: [{ amount: { amountMicros: 100_000_000, currency: 'USD' } }] }),
      'a product',
    );
    return ok<{ id: string }>(
      await rest(h, `${subAccount} Admin`, subAccount).call('affiliate-programs.create', {
        name: `Smile partners ${key('a')}`,
        productIds: [product.id],
        commission: { type: 'percent', percent: 20, per: 'sale' },
        duration: { kind: 'months', months: 12 },
        referralWindowDays: 30,
      }),
      'an affiliate program',
    ).id;
  }
  const affiliateOf = async (programId: string, contactId: string, coupon: string, subAccount = 'Acme') =>
    ok<{ id: string; coupon: string | null; status: string }>(await owner(subAccount).call('affiliates.create', { programId, contactId, coupon }), `adding the affiliate ${coupon}`);
  const read = async (id: string) => {
    const a = ok<{ coupon: string | null; status: string }>(await owner().call('affiliates.get', { id }), 'reading the affiliate');
    return { coupon: a.coupon, status: a.status };
  };

  it('a coupon taken once merge fields fill, or not a code once filled: the step is skipped saying so, and neither the coupon nor the status changes', async () => {
    const errors = h.unexpectedErrors.length;
    const programId = await programIn();
    const lena = await person('Lena', 'Delgado');
    await affiliateOf(programId, lena.id, 'DELGADO10');
    const cases: [string, string, RegExp][] = [
      ['taken', '{{contact.last_name}}10', /taken/i],
      ['not a code', '{{contact.first_name}} {{contact.last_name}}', /not valid|coupon/i],
    ];
    for (const [what, coupon, why] of cases) {
      const rosa = await person('Rosa', 'Delgado');
      const hers = await affiliateOf(programId, rosa.id, `ROSA${key('c').slice(-4)}`.toUpperCase());
      const step: Step = { id: key('affiliate'), kind: 'affiliate', action: 'update', campaignId: programId, status: 'paused', coupon };
      const { e, entry, after } = await runOnce(step, rosa.id);
      expect({ step: entry?.outcome, after: after?.outcome, now: await read(hers.id) }, `${what}: ${shown(e)}`).toEqual({ step: 'skipped', after: 'done', now: { coupon: hers.coupon, status: 'active' } });
      expect(entry?.reason ?? '', what).toMatch(why);
    }
    expect(internals(errors)).toEqual([]);
  }, 3 * 60_000);
});

describe('Link Records', () => {
  it("a label whose sides do not match the Records: the step is skipped naming the label, and no link is made", async () => {
    const errors = h.unexpectedErrors.length;
    const label = ok<{ id: string; name: string }>(await owner().call('records.link-labels.create', { name: `dental practice ${key('l')}`, fromKind: 'contact', toKind: 'company' }), 'a Contact to Company label');
    const rosa = await person('Rosa', 'Delgado');
    const omar = await person('Omar', 'Haddad');
    const { e, entry, after } = await runOnce(tool('records.links.add', { fromId: '{{record.id}}', toId: omar.id, labelId: label.id }), rosa.id);
    const links = ok<{ links: { labelId: string | null }[] }>(await owner().call('records.links.list', { recordId: rosa.id }), 'her links').links;
    expect({ step: entry?.outcome, after: after?.outcome, links: links.filter((l) => l.labelId === label.id).length }, shown(e)).toEqual({ step: 'skipped', after: 'done', links: 0 });
    expect(entry?.reason ?? '').toContain(label.name);
    expect(internals(errors)).toEqual([]);
  }, 3 * 60_000);
});

describe('leaderboard points', () => {
  it('for a Contact who is not a Member: the step is skipped, the run goes on, and she is on no leaderboard', async () => {
    const errors = h.unexpectedErrors.length;
    const rosa = await person('Rosa', 'Delgado');
    const { e, entry, after } = await runOnce(tool('memberships.points.adjust', { contactId: '{{contact.id}}', points: 10 }), rosa.id);
    expect({ step: entry?.outcome, after: after?.outcome }, shown(e)).toEqual({ step: 'skipped', after: 'done' });
    const board = await owner().call('memberships.leaderboards.get', { period: 'all', limit: 100 });
    expect(JSON.stringify(board.ok ? board.data : {})).not.toContain(rosa.id);
    expect(internals(errors)).toEqual([]);
  }, 3 * 60_000);
});

describe('a custom value', () => {
  it("the Sub-account's own value: the step sets it, merge fields filled", async () => {
    const value = ok<{ id: string }>(await owner().call('custom-values.create', { name: `Hygiene offer ${key('v')}`, value: '15% off' }), 'a custom value');
    const rosa = await person('Rosa', 'Delgado');
    const { e, entry } = await runOnce(tool('custom-values.update', { id: value.id, value: 'Booked by {{contact.first_name}}' }), rosa.id);
    const now = ok<{ value: string }>(await owner().call('custom-values.get', { id: value.id }), 'reading it');
    expect({ step: entry?.outcome, value: now.value }, shown(e)).toEqual({ step: 'done', value: 'Booked by Rosa' });
  }, 3 * 60_000);

  it('a value the Account shares to Acme and locks: neither the step nor the Admin by hand changes it', async () => {
    const errors = h.unexpectedErrors.length;
    const account = owner(null);
    const name = `Main office line ${key('v')}`;
    const item = ok<{ id: string }>(await account.call('shared-items.create', { kind: 'custom-value', name, definition: { value: '+12025550123' } }), 'the Shared item');
    const acme = h.world.subAccount('Acme').id;
    ok(await account.call('shared-items.link', { id: item.id, subAccountIds: [acme] }), 'linking it to Acme');
    ok(await account.call('shared-items.lock', { id: item.id, locked: true }), 'locking it');
    try {
      const list = ok<{ customValues: { id: string; name: string; value: string; locked: boolean }[] }>(await owner().call('custom-values.list', {}), "Acme's values").customValues;
      const copy = list.find((v) => v.name === name);
      must(copy !== undefined, `Acme shows the shared value: ${JSON.stringify(list.map((v) => v.name))}`);
      expect(copy.locked, 'Acme reads it as locked').toBe(true);
      const byHand = await rest(h, 'Acme Admin').call('custom-values.update', { id: copy.id, value: '+12025550198' });
      const rosa = await person('Rosa', 'Delgado');
      const { e, entry } = await runOnce(tool('custom-values.update', { id: copy.id, value: 'Call {{contact.first_name}} back' }), rosa.id);
      const now = ok<{ value: string }>(await owner().call('custom-values.get', { id: copy.id }), 'reading it');
      expect({ byHand: code(byHand), step: entry?.outcome, value: now.value }, `${said(byHand)} ${shown(e)}`).toEqual({ byHand: 'forbidden', step: 'skipped', value: '+12025550123' });
    } finally {
      await account.call('shared-items.lock', { id: item.id, locked: false });
      await account.call('shared-items.unlink', { id: item.id, subAccountIds: [acme] });
    }
    expect(internals(errors)).toEqual([]);
  }, 3 * 60_000);
});

async function fakeAdAccount(subAccount = 'Acme'): Promise<{ id: string; ref: string }> {
  const { code: grant, refs } = h.fakes.marketing.ads.code({ accounts: 1 });
  const out = ok<{ adAccount: { id: string } | null }>(await rest(h, `${subAccount} Admin`, subAccount).call('ad-accounts.connect', { network: 'fake-ads', code: grant }), 'connecting the fake ad account');
  must(out.adAccount !== null && refs[0] !== undefined, 'an ad account was connected');
  return { id: out.adAccount.id, ref: refs[0] };
}

describe('an ad conversion', () => {
  it('reaches the fake ad network once, for the enrolled Contact, and the run goes on', async () => {
    const errors = h.unexpectedErrors.length;
    const { id, ref } = await fakeAdAccount();
    const before = h.fakes.marketing.ads.conversions(ref).length;
    const rosa = await person('Rosa', 'Delgado', { phone: '+13125550142' });
    const { e, entry, after } = await runOnce(tool('ad-conversions.send', { adAccountId: id, contactId: '{{contact.id}}', name: 'Lead' }), rosa.id);
    expect({ step: entry?.outcome, after: after?.outcome, reached: h.fakes.marketing.ads.conversions(ref).length - before }, shown(e)).toEqual({ step: 'done', after: 'done', reached: 1 });
    expect(internals(errors)).toEqual([]);
  }, 3 * 60_000);
});

describe("another Sub-account's ids in the new options", () => {
  async function birch() {
    const birchAdmin = h.world.user('Birch Admin').id;
    const label = ok<{ id: string }>(await owner('Birch').call('records.link-labels.create', { name: `referred by ${key('l')}`, fromKind: 'contact', toKind: 'contact' }), "Birch's label");
    const contact = await person('Ines', 'Moreau', {}, 'Birch');
    const value = ok<{ id: string; value: string }>(await owner('Birch').call('custom-values.create', { name: `Birch hours ${key('v')}`, value: '9 to 5' }), "Birch's custom value");
    const ads = await fakeAdAccount('Birch');
    const object = await customObject(h, {}, 'Birch');
    return { birchAdmin, label: label.id, contact: contact.id, value, ads, object };
  }
  type Birch = Awaited<ReturnType<typeof birch>>;

  const toolInputs = (b: Birch, acmeLabel: string, acmeContact: string): Record<string, Step> => ({
    'Opportunity owner': tool('opportunities.owner.set', { recordId: '{{record.id}}', ownerId: b.birchAdmin }),
    'Opportunity followers': tool('opportunities.followers.add', { recordId: '{{record.id}}', userIds: [b.birchAdmin] }),
    "Link Records: Birch's label": tool('records.links.add', { fromId: '{{record.id}}', toId: acmeContact, labelId: b.label }),
    "Link Records: Birch's Contact": tool('records.links.add', { fromId: '{{record.id}}', toId: b.contact, labelId: acmeLabel }),
    'Custom value': tool('custom-values.update', { id: b.value.id, value: 'Closed' }),
    'Ad conversion': tool('ad-conversions.send', { adAccountId: b.ads.id, contactId: '{{contact.id}}', name: 'Lead' }),
  });
  const targetStep = (b: Birch): Step => ({ id: key('note'), kind: 'note', body: 'Referred patient', target: { linked: { labelId: b.label } } });
  const findCreate = (b: Birch): Step => ({
    id: key('find'),
    kind: 'find-create',
    recordKind: b.object.kind,
    by: { field: b.object.nameFieldKey, value: 'Ines Moreau plan' },
    create: { [b.object.nameFieldKey]: 'Ines Moreau plan' },
  });

  async function saveAndPublish(step: Step, then: Step[] = []): Promise<{ at: 'save' | 'publish'; code: string } | { id: string }> {
    const made = await owner().call('workflows.create', { name: `Referrals ${key('w')}`, type: 'marketing', from: manual([step, ...then]) });
    if (!made.ok) return { at: 'save', code: made.error.code };
    const id = (made.data as { id: string }).id;
    const published = await owner().call('workflows.publish', { id });
    return published.ok ? { id } : { at: 'publish', code: published.error.code };
  }
  const outcomeOf = (got: Awaited<ReturnType<typeof saveAndPublish>>): string => ('id' in got ? 'ok' : `${got.at} ${got.code}`);

  it("run on a Contact, they touch nothing of Birch's: each step is skipped, Birch's value keeps its words, its ad network hears nothing, no link reaches Birch's Contact and no Record of Birch's object is made", async () => {
    const errors = h.unexpectedErrors.length;
    const b = await birch();
    const acmeLabel = ok<{ id: string }>(await owner().call('records.link-labels.create', { name: `family ${key('l')}`, fromKind: 'contact', toKind: 'contact' }), "Acme's label");
    const omar = await person('Omar', 'Haddad');
    const heard = h.fakes.marketing.ads.conversions(b.ads.ref).length;
    const objectRecords = async () => Number((await h.pools.admin.query<{ n: string }>('SELECT count(*) AS n FROM records WHERE kind = $1', [b.object.kind])).rows[0]?.n);
    const before = await objectRecords();
    const all = toolInputs(b, acmeLabel.id, omar.id);
    const steps: Record<string, Step> = {
      "Link Records: Birch's label": all["Link Records: Birch's label"] as Step,
      "Link Records: Birch's Contact": all["Link Records: Birch's Contact"] as Step,
      'Custom value': all['Custom value'] as Step,
      'Ad conversion': all['Ad conversion'] as Step,
      "Act on linked Records: Birch's label": targetStep(b),
      "Find or create: Birch's object": findCreate(b),
    };
    const outcomes: Record<string, string | undefined> = {};
    for (const [name, step] of Object.entries(steps)) {
      const rosa = await person('Rosa', 'Delgado', { phone: '+13125550143' });
      const got = await saveAndPublish(step, [tagStep('checked')]);
      if (!('id' in got)) {
        outcomes[name] = `refused at ${got.at}`;
        continue;
      }
      const e = await enrolled(got.id, rosa.id);
      outcomes[name] = entryOf(e, step)?.outcome;
    }
    expect(Object.entries(outcomes).filter(([, o]) => o !== 'skipped' && !(o ?? '').startsWith('refused')), JSON.stringify(outcomes)).toEqual([]);
    const value = ok<{ value: string }>(await owner('Birch').call('custom-values.get', { id: b.value.id }), "reading Birch's value");
    const birchLinks = ok<{ links: unknown[] }>(await owner('Birch').call('records.links.list', { recordId: b.contact }), "Birch's Contact's links").links;
    expect({ value: value.value, heard: h.fakes.marketing.ads.conversions(b.ads.ref).length - heard, links: birchLinks.length, objectRecords: (await objectRecords()) - before }).toEqual({
      value: '9 to 5',
      heard: 0,
      links: 0,
      objectRecords: 0,
    });
    expect(internals(errors)).toEqual([]);
  }, 5 * 60_000);

  it("for an Acme Opportunity, the owner and follower options naming Birch's Admin (who reaches nothing of Acme's) are refused at the publish, each field named, and the Opportunity never holds that User", async () => {
    const errors = h.unexpectedErrors.length;
    const birchAdmin = h.world.user('Birch Admin').id;
    expect(code(await rest(h, 'Birch Admin', 'Acme').call('contacts.list', {})), "guard: Birch's Admin reaches nothing of Acme's").not.toBe('ok');
    const pipeline = ok<{ id: string; stages: { id: string }[] }>(
      await owner().call('pipelines.create', { name: `Implants ${key('p')}`, stages: [{ name: 'Consultation' }, { name: 'Treatment booked' }] }),
      'a pipeline',
    );
    const rosa = await person('Rosa', 'Delgado');
    const opp = ok<{ id: string }>(
      await owner().call('opportunities.create', { name: 'Rosa Delgado implant plan', pipelineId: pipeline.id, stageId: pipeline.stages[0]?.id, contactId: rosa.id }),
      'her Opportunity',
    ).id;
    const ownerStep = tool('opportunities.owner.set', { recordId: '{{record.id}}', ownerId: birchAdmin });
    const followers = tool('opportunities.followers.add', { recordId: '{{record.id}}', userIds: [birchAdmin] });
    const wf = await draft(h, manual([ownerStep, followers, tagStep('checked')]));
    const published = await owner().call('workflows.publish', { id: wf.id });
    const fields = published.ok ? [] : (published.error.fields ?? []).map((f) => f.path).sort();
    expect({ code: code(published), fields, says: said(published).includes('is not in this Sub-account') }, said(published)).toEqual({
      code: 'invalid_input',
      fields: [`steps.${followers.id}.input.userIds.0`, `steps.${ownerStep.id}.input.ownerId`].sort(),
      says: true,
    });
    const read = ok<{ liveVersion: number | null }>(await owner().call('workflows.get', { id: wf.id }), 'reading the workflow');
    const enrol = await owner().call('workflows.enrol', { workflowId: wf.id, recordIds: [opp] });
    await h.engine?.settle();
    const now = ok<Record<string, unknown>>(await owner().call('opportunities.get', { id: opp }), 'reading the Opportunity');
    expect({ live: read.liveVersion, enrolled: enrol.ok, holds: JSON.stringify(now).includes(birchAdmin) }, said(enrol)).toEqual({ live: null, enrolled: false, holds: false });
    expect(internals(errors)).toEqual([]);
  }, 3 * 60_000);

  it("regression: the publish names Birch's User, label, Contact, custom value and ad account in a tool step's input as problems", async () => {
    const b = await birch();
    const acmeLabel = ok<{ id: string }>(await owner().call('records.link-labels.create', { name: `family ${key('l')}`, fromKind: 'contact', toKind: 'contact' }), "Acme's label");
    const omar = await person('Omar', 'Haddad');
    const published: Record<string, string> = {};
    for (const [name, step] of Object.entries(toolInputs(b, acmeLabel.id, omar.id))) published[name] = outcomeOf(await saveAndPublish(step));
    expect(Object.entries(published).filter(([, c]) => c === 'ok').map(([n]) => n), JSON.stringify(published)).toEqual([]);
  }, 5 * 60_000);

  it("regression: the publish names Birch's label in a step's Act on linked Records as a problem", async () => {
    const b = await birch();
    expect(outcomeOf(await saveAndPublish(targetStep(b)))).not.toBe('ok');
  }, 3 * 60_000);

  it("regression: find or create on Birch's custom object is refused at the save or the publish", async () => {
    const b = await birch();
    expect(outcomeOf(await saveAndPublish(findCreate(b)))).not.toBe('ok');
  }, 3 * 60_000);
});
