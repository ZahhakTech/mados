// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId } from '@mados/shared';
import { ROLE_ACTIONS, type RoleAction } from '@mados/tools';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { boot, defaultTools, type Driver, type Harness, type Outcome } from '../src/index.ts';
import { deliver } from './attack-payments.ts';

const OWNER = 'Owner of Harbor';
const KESTREL = 'Owner of Kestrel';

let h: Harness;
beforeAll(async () => {
  h = await boot({ tools: defaultTools });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const sub = (name: string): string => h.world.subAccount(name).id;
const userId = (name: string): string => h.world.user(name).id;
const rest = (who: string, subAccount: string | null = null): Driver => h.as(who, { subAccount }).driver('rest');
const why = (o: Outcome): string => (o.ok ? 'ok' : `${o.error.code}: ${o.error.message}`);
const codeOf = (o: Outcome): string => (o.ok ? 'ok' : o.error.code);
const approvalOf = (o: Outcome): string | null => (o.ok ? null : (o.error.approval?.id ?? null));
const fieldsOf = (o: Outcome): string[] => (o.ok ? [] : (o.error.fields ?? []).map((f) => f.path));
const stamp = (): string => newId().slice(-6);

function ok<T = Record<string, unknown>>(o: Outcome, what: string): T {
  if (!o.ok) throw new Error(`${what}: ${JSON.stringify(o.error)}`);
  return o.data as T;
}

async function againstNothing(d: Driver, tool: string, theirs: Record<string, unknown>, nothing: Record<string, unknown>): Promise<{ real: string; none: string }> {
  return { real: why(await d.call(tool, theirs)), none: why(await d.call(tool, nothing)) };
}

let roleCount = 0;
async function asRole<T>(who: string, rights: Record<string, readonly RoleAction[]>, fn: () => Promise<T>): Promise<T> {
  const owner = await h.tenant(OWNER, null);
  const role = await h.roles.create(owner, { name: `Round four role ${++roleCount} ${stamp()}`, rights: Object.fromEntries(Object.entries(rights).map(([m, a]) => [m, [...a]])) });
  if (!role.id) throw new Error('the Role has no id');
  await h.roles.assign(owner, userId(who), { roleId: role.id });
  try {
    return await fn();
  } finally {
    await h.roles.assign(await h.tenant(OWNER, null), userId(who), { builtIn: 'user' });
  }
}
const ALL = ROLE_ACTIONS;

interface RoleOut {
  id: string;
  name: string;
  builtIn: 'owner' | 'admin' | 'user' | null;
  rights: Record<string, string[]>;
}
async function rolesIn(who: string, subAccount: string | null): Promise<RoleOut[]> {
  return ok<{ roles: RoleOut[] }>(await rest(who, subAccount).call('roles.list', {}), `${who}'s Roles in ${subAccount ?? 'Account scope'}`).roles;
}

describe('roles: what a new Role saves, built-in Roles, and the never-wider rule', () => {
  it('roles.create with no rights is refused naming rights (the server applies no default), and with empty rights saves a Role that allows nothing', async () => {
    const owner = rest(OWNER);
    const none = await owner.call('roles.create', { name: `No rights ${stamp()}` });
    expect(codeOf(none), why(none)).toBe('invalid_input');
    expect(fieldsOf(none)).toContain('rights');
    const empty = ok<RoleOut>(await owner.call('roles.create', { name: `Empty ${stamp()}`, rights: {} }), 'a Role with empty rights');
    expect(empty.rights).toEqual({});
    ok(await owner.call('roles.delete', { id: empty.id }), 'deleting it');
  });

  it("built-in Roles cannot be changed or deleted by roles.update or roles.delete, at Account scope, in a Sub-account, or by the id in capitals, and they stay as they were", async () => {
    const builtIns = (await rolesIn(OWNER, null)).filter((r) => r.builtIn !== null);
    expect(builtIns.map((r) => r.builtIn).sort()).toEqual(['admin', 'owner', 'user']);
    const answers: Record<string, string> = {};
    for (const r of builtIns) {
      for (const [where, d] of [
        ['account', rest(OWNER)],
        ['birch', rest('Birch Admin', 'Birch')],
      ] as const) {
        for (const id of [r.id, r.id.toUpperCase()]) {
          const label = `${where} ${r.builtIn} ${id === r.id ? 'id' : 'ID'}`;
          answers[`update ${label}`] = codeOf(await d.call('roles.update', { id, name: 'Renamed', rights: { contacts: ['view'] } }));
          answers[`delete ${label}`] = codeOf(await d.call('roles.delete', { id }));
        }
      }
    }
    for (const [what, answer] of Object.entries(answers)) expect(['invalid_input', 'forbidden', 'not_found'], `${what}: ${JSON.stringify(answers)}`).toContain(answer);
    const after = (await rolesIn(OWNER, null)).filter((r) => r.builtIn !== null);
    expect(after.map((r) => [r.builtIn, r.name, r.rights])).toEqual(builtIns.map((r) => [r.builtIn, r.name, r.rights]));
  });

  const MAKER: Record<string, readonly RoleAction[]> = { roles: ['view', 'manage-settings'], contacts: ['view', 'create', 'edit'], conversations: ['view', 'send'] };

  it("a maker without staff rights copying Admin's or User's rights (as Copy from sends them) is refused, and no Role is made", async () => {
    const roles = await rolesIn(OWNER, null);
    const admin = roles.find((r) => r.builtIn === 'admin');
    const user = roles.find((r) => r.builtIn === 'user');
    if (!admin || !user) throw new Error('no built-in Admin or User in roles.list');
    await asRole('Kim', MAKER, async () => {
      const kim = rest('Kim');
      const names = [`Copy of Admin ${stamp()}`, `Copy of User ${stamp()}`];
      const fromAdmin = await kim.call('roles.create', { name: names[0], rights: admin.rights, onlyAssigned: false });
      const fromUser = await kim.call('roles.create', { name: names[1], rights: user.rights, onlyAssigned: false });
      expect({ admin: codeOf(fromAdmin), user: codeOf(fromUser) }, `${why(fromAdmin)} | ${why(fromUser)}`).toEqual({ admin: 'forbidden', user: 'forbidden' });
      const made = (await rolesIn(OWNER, null)).filter((r) => names.includes(r.name));
      expect(made).toEqual([]);
      const within = ok<RoleOut>(await kim.call('roles.create', { name: `Kim's desk ${stamp()}`, rights: { contacts: ['view'] } }), "Kim's narrower Role");
      ok(await rest(OWNER).call('roles.delete', { id: within.id }), 'deleting it');
    });
  });

  let wider: { renamed: string; narrowed: string; rightsAfter: Record<string, string[]> | null } | undefined;
  const widerRole = async () =>
    (wider ??= await (async () => {
      const finance = ok<RoleOut>(
        await rest(OWNER).call('roles.create', { name: `Finance lead ${stamp()}`, rights: { contacts: [...ALL], payments: [...ALL], billing: ['view', 'manage-settings'] } }),
        "the Owner's Finance lead Role",
      );
      ok(await rest(OWNER).call('users.role.set', { userId: userId('Sam'), role: { roleId: finance.id } }), 'Sam on Finance lead');
      try {
        return await asRole('Kim', MAKER, async () => {
          const kim = rest('Kim');
          const renamed = why(await kim.call('roles.update', { id: finance.id, name: `Finance ${stamp()}` }));
          const narrowed = why(await kim.call('roles.update', { id: finance.id, rights: { contacts: ['view'] } }));
          const rightsAfter = (await rolesIn(OWNER, null)).find((r) => r.id === finance.id)?.rights ?? null;
          return { renamed, narrowed, rightsAfter };
        });
      } finally {
        await rest(OWNER).call('users.role.set', { userId: userId('Sam'), role: { builtIn: 'user' } });
      }
    })());

  it('the control: a maker cannot rename a Role wider than their own', async () => {
    const out = await widerRole();
    expect(out.renamed, JSON.stringify(out)).toMatch(/^forbidden/);
  });

  it("a maker cannot narrow a Role wider than their own (Sam's Finance lead, with billing and payments), as they cannot change the Role of someone wider than them", async () => {
    const out = await widerRole();
    expect({ narrowed: out.narrowed.split(':')[0], billing: out.rightsAfter?.['billing'] }, JSON.stringify(out)).toEqual({ narrowed: 'forbidden', billing: ['view', 'manage-settings'] });
  });
});

interface Kinds {
  kinds: { kind: string; items: { sourceId: string; name: string; needs: string[] }[] }[];
}
interface JobOut {
  jobId: string;
  status: string;
  results: { subAccountId: string; status: string; copied: { kind: string; newId: string; name: string }[]; kept: { kind: string; name: string }[]; error: string | null }[];
}

describe('snapshot skip', () => {
  let snap = '';
  let pipelineSource = '';
  let workflowSource = '';
  let roleSource = '';
  let tagSource = '';
  let laterTag = '';
  let kestrelItem = '';
  let otherSnapItem = '';

  beforeAll(async () => {
    const cedar = rest(OWNER, 'Cedar');
    const tag = stamp();
    const pipeline = ok<{ id: string; stages: { id: string }[] }>(await cedar.call('pipelines.create', { name: `Implants ${tag}`, stages: [{ name: 'New' }, { name: 'Booked' }] }), "Cedar's pipeline");
    const workflow = ok<{ id: string }>(
      await cedar.call('workflows.create', { name: `New implant deal ${tag}`, type: 'marketing', from: { format: 1, triggers: [], steps: [{ id: 'deal', kind: 'opportunity', pipelineId: pipeline.id, next: null }], settings: {} } }),
      "Cedar's workflow opening a deal in the pipeline",
    );
    const madeTag = ok<{ id: string }>(await cedar.call('tags.create', { name: `vip-${tag}` }), "Cedar's tag");
    const role = ok<{ id: string }>(await rest('Cedar Admin', 'Cedar').call('roles.create', { name: `Chairside ${tag}`, rights: { contacts: ['view'] } }), "Cedar's Role");
    const made = ok<{ id: string }>(
      await rest(OWNER).call('snapshots.create', {
        name: `Implant clinic ${tag}`,
        fromSubAccountId: sub('Cedar'),
        items: [
          { kind: 'pipeline', id: pipeline.id },
          { kind: 'workflow', id: workflow.id },
          { kind: 'tag', id: madeTag.id },
          { kind: 'role', id: role.id },
        ],
      }),
      'the Snapshot',
    );
    snap = made.id;
    const preview = ok<Kinds>(await rest(OWNER).call('snapshots.apply.preview', { id: snap, subAccountIds: [sub('Birch')] }), 'the preview');
    const item = (kind: string) => preview.kinds.find((k) => k.kind === kind)?.items[0];
    pipelineSource = item('pipeline')?.sourceId ?? '';
    workflowSource = item('workflow')?.sourceId ?? '';
    roleSource = item('role')?.sourceId ?? '';
    tagSource = item('tag')?.sourceId ?? '';
    if (!pipelineSource || !workflowSource || !roleSource || !tagSource) throw new Error(`the preview lacks an item: ${JSON.stringify(preview.kinds)}`);
    if (!item('workflow')?.needs.includes(pipelineSource)) throw new Error(`the workflow does not need the pipeline: ${JSON.stringify(preview.kinds)}`);
    const later = ok<{ id: string }>(await cedar.call('tags.create', { name: `later-${tag}` }), "Cedar's later tag");
    laterTag = later.id;
    ok(await rest(OWNER).call('snapshots.update', { id: snap, items: [{ kind: 'pipeline', id: pipeline.id }, { kind: 'workflow', id: workflow.id }, { kind: 'tag', id: madeTag.id }, { kind: 'tag', id: later.id }, { kind: 'role', id: role.id }] }), 'version 2');
    const otherTag = ok<{ id: string }>(await rest(OWNER, 'Birch').call('tags.create', { name: `birch-${tag}` }), "Birch's tag");
    ok(await rest(OWNER).call('snapshots.create', { name: `Birch tags ${tag}`, fromSubAccountId: sub('Birch'), items: [{ kind: 'tag', id: otherTag.id }] }), "Birch's Snapshot");
    otherSnapItem = otherTag.id;
    const kTag = ok<{ id: string }>(await rest(KESTREL, 'Kestrel').call('tags.create', { name: `kestrel-${tag}` }), "Kestrel's tag");
    ok(await rest(KESTREL).call('snapshots.create', { name: `Kestrel tags ${tag}`, fromSubAccountId: sub('Kestrel'), items: [{ kind: 'tag', id: kTag.id }] }), "Kestrel's Snapshot");
    kestrelItem = kTag.id;
  }, 5 * 60_000);

  it("snapshots.items.list answers a Sub-account outside the caller's reach, or another Account's, exactly as an id that names nothing", async () => {
    await asRole('Lee', { snapshots: [...ALL], contacts: [...ALL], tags: [...ALL] }, async () => {
      const lee = rest('Lee');
      ok(await lee.call('snapshots.items.list', { subAccountId: sub('Birch') }), "Lee lists Birch's setup");
      const acme = await againstNothing(lee, 'snapshots.items.list', { subAccountId: sub('Acme') }, { subAccountId: newId() });
      expect(acme.real, 'Lee on Acme').toBe(acme.none);
      expect(acme.real).toMatch(/^not_found/);
    });
    const kestrel = await againstNothing(rest(OWNER), 'snapshots.items.list', { subAccountId: sub('Kestrel') }, { subAccountId: newId() });
    expect(kestrel.real, "Harbor's Owner on Kestrel's Sub-account").toBe(kestrel.none);
    expect(kestrel.real).toMatch(/^not_found/);
    expect(codeOf(await rest(OWNER, 'Birch').call('snapshots.items.list', { subAccountId: sub('Acme') }))).not.toBe('ok');
  });

  it("a skip naming another Snapshot's item, another Account's, or an item only a later version holds is refused naming that skip, in the preview and the apply alike", async () => {
    const owner = rest(OWNER);
    const cases: [string, Record<string, unknown>, Record<string, unknown>][] = [
      ["another Snapshot's", { kind: 'tag', sourceId: otherSnapItem }, {}],
      ["Kestrel's", { kind: 'tag', sourceId: kestrelItem }, {}],
      ['version 2 only, applying version 1', { kind: 'tag', sourceId: laterTag }, { version: 1 }],
      ['the right id under another kind', { kind: 'tag', sourceId: roleSource }, {}],
      ['an id that names nothing', { kind: 'tag', sourceId: newId() }, {}],
    ];
    for (const [what, skip, extra] of cases) {
      for (const tool of ['snapshots.apply.preview', 'snapshots.apply']) {
        const answer = await owner.call(tool, { id: snap, subAccountIds: [sub('Birch')], skip: [{ kind: 'tag', sourceId: tagSource }, skip], ...extra });
        expect(codeOf(answer), `${tool}, ${what}: ${why(answer)}`).toBe('invalid_input');
        expect(fieldsOf(answer), `${tool}, ${what}`).toEqual(['skip.1']);
      }
    }
  });

  it("leaving out the pipeline a kept workflow opens deals in is refused naming both; leaving out everything is refused; nothing is applied", async () => {
    const owner = rest(OWNER);
    const before = ok<{ jobs: unknown[] }>(await owner.call('snapshots.history.get', { snapshotId: snap }), 'the history').jobs.length;
    const pipelineOnly = await owner.call('snapshots.apply', { id: snap, subAccountIds: [sub('Birch')], skip: [{ kind: 'pipeline', sourceId: pipelineSource }] });
    expect(codeOf(pipelineOnly), why(pipelineOnly)).toBe('invalid_input');
    expect(fieldsOf(pipelineOnly)).toEqual(['skip.0']);
    const said = pipelineOnly.ok ? '' : pipelineOnly.error.message;
    expect(said, 'names the workflow').toContain('New implant deal');
    expect(said, 'names the pipeline').toContain('Implants');
    const byKind = await owner.call('snapshots.apply.preview', { id: snap, subAccountIds: [sub('Birch')], skip: [{ kind: 'pipeline', all: true }] });
    expect(codeOf(byKind), why(byKind)).toBe('invalid_input');
    const everything = await owner.call('snapshots.apply', { id: snap, subAccountIds: [sub('Birch')], skip: ['pipeline', 'workflow', 'tag', 'role'].map((kind) => ({ kind, all: true })) });
    expect(codeOf(everything), why(everything)).toBe('invalid_input');
    expect(fieldsOf(everything)).toEqual(['skip']);
    const everyItem = await owner.call('snapshots.apply', {
      id: snap,
      version: 1,
      subAccountIds: [sub('Birch')],
      skip: [pipelineSource, workflowSource, tagSource, roleSource].map((sourceId, n) => ({ kind: ['pipeline', 'workflow', 'tag', 'role'][n], sourceId })),
    });
    expect(codeOf(everyItem), why(everyItem)).toBe('invalid_input');
    const after = ok<{ jobs: unknown[] }>(await owner.call('snapshots.history.get', { snapshotId: snap }), 'the history after').jobs.length;
    expect(after).toBe(before);
  });

  it("an agent's apply that leaves the Role out asks no person and copies no Role; the same apply keeping the Role asks one", async () => {
    const agent = h.assistant(OWNER, { subAccount: null }).driver('mcp');
    const kept = await agent.call('snapshots.apply', { id: snap, subAccountIds: [sub('Birch')] });
    expect(approvalOf(kept), `keeping the Role: ${why(kept)}`).not.toBeNull();
    const skipped = await agent.call('snapshots.apply', { id: snap, subAccountIds: [sub('Birch')], skip: [{ kind: 'role', sourceId: roleSource }] });
    expect(why(skipped).slice(0, 2), `leaving the Role out: ${why(skipped)}`).toBe('ok');
    const job = (skipped.ok ? skipped.data : {}) as JobOut;
    const done = ok<{ jobs: JobOut[] }>(await rest(OWNER).call('snapshots.history.get', { jobId: job.jobId }), 'the job').jobs[0];
    const copied = done?.results.flatMap((r) => r.copied.map((c) => c.kind)) ?? [];
    expect(copied, JSON.stringify(done)).not.toContain('role');
    expect(copied, JSON.stringify(done)).toContain('workflow');
    const birchRoles = (await rolesIn(OWNER, 'Birch')).map((r) => r.name);
    expect(birchRoles.some((n) => n.startsWith('Chairside')), JSON.stringify(birchRoles)).toBe(false);
    const byKind = await agent.call('snapshots.apply.preview', { id: snap, subAccountIds: [sub('Cedar')], skip: [{ kind: 'role', all: true }] });
    expect(codeOf(byKind), why(byKind)).toBe('ok');
  });
});

describe('payments.accounts.onboarding', () => {
  let harborAccount = '';
  let birchAccount = '';

  beforeAll(async () => {
    harborAccount = ok<{ account: { id: string; status: string } }>(await rest(OWNER).call('payments.accounts.connect', { provider: 'fake', label: 'Harbor onboarding', country: 'US' }), "Harbor's own Payment account").account.id;
    birchAccount = ok<{ account: { id: string } }>(await rest('Birch Admin', 'Birch').call('payments.accounts.connect', { provider: 'fake', label: 'Birch onboarding' }), "Birch's Payment account").account.id;
  }, 2 * 60_000);

  it("the Owner gets a fresh link for the Account's own account still onboarding, and Birch's Admin for Birch's", async () => {
    const own = ok<{ onboardingUrl: string }>(await rest(OWNER).call('payments.accounts.onboarding', { id: harborAccount }), 'the Owner');
    expect(own.onboardingUrl).toMatch(/^https:\/\//);
    ok(await rest('Birch Admin', 'Birch').call('payments.accounts.onboarding', { id: birchAccount }), "Birch's Admin");
  });

  it("Sub-account staff, and the Owner in a Sub-account, asking for the Account's own account are answered as for an id that names nothing", async () => {
    for (const [who, place] of [
      ['Birch Admin', 'Birch'],
      [OWNER, 'Birch'],
    ] as const) {
      const out = await againstNothing(rest(who, place), 'payments.accounts.onboarding', { id: harborAccount }, { id: newId() });
      expect(out.real, `${who} in ${place}`).toBe(out.none);
      expect(out.real).toMatch(/^not_found/);
    }
  });

  it("another Account's Owner, at Account scope and in its Sub-account, is answered as for an id that names nothing, for Harbor's account and Birch's", async () => {
    for (const place of [null, 'Kestrel']) {
      for (const id of [harborAccount, birchAccount]) {
        const out = await againstNothing(rest(KESTREL, place), 'payments.accounts.onboarding', { id }, { id: newId() });
        expect(out.real, `Kestrel at ${place ?? 'Account scope'}`).toBe(out.none);
        expect(out.real).toMatch(/^not_found/);
      }
    }
  });

  it("a staff User reaching Birch and Cedar: on the built-in User Role refused; with payments' manage-settings never handed Birch's account at Account scope, nor any account in Acme", async () => {
    expect(codeOf(await rest('Lee').call('payments.accounts.onboarding', { id: harborAccount }))).toBe('forbidden');
    await asRole('Lee', { payments: [...ALL] }, async () => {
      const own = await rest('Lee').call('payments.accounts.onboarding', { id: harborAccount });
      expect(['ok', 'forbidden', 'not_found'], `the Account's own account: ${why(own)}`).toContain(codeOf(own));
      const birchAtAccount = await againstNothing(rest('Lee'), 'payments.accounts.onboarding', { id: birchAccount }, { id: newId() });
      expect(birchAtAccount.real, "Birch's account asked at Account scope").toBe(birchAtAccount.none);
      expect(birchAtAccount.real).toMatch(/^not_found/);
      const inAcme = await rest('Lee', 'Acme').call('payments.accounts.onboarding', { id: harborAccount });
      expect(['not_found', 'unauthenticated'], why(inAcme)).toContain(codeOf(inAcme));
    });
  });

  it('a ready account and a disconnected one are refused in words naming why, and the link is not handed out', async () => {
    const ready = ok<{ account: { id: string } }>(await rest(OWNER).call('payments.accounts.connect', { provider: 'fake', label: 'Harbor ready', country: 'US' }), 'another account').account.id;
    ok(await deliver(h, ready, { type: 'account.updated', data: { requirements: [], ready: true, lossesCarriedBy: 'provider' } }), 'it ready');
    const answered = await rest(OWNER).call('payments.accounts.onboarding', { id: ready });
    expect(codeOf(answered), why(answered)).toBe('invalid_input');
    expect(why(answered)).toMatch(/finished|takes payments/i);
    const gone = ok<{ account: { id: string } }>(await rest(OWNER).call('payments.accounts.connect', { provider: 'fake', label: 'Harbor gone', country: 'US' }), 'a third account').account.id;
    ok(await rest(OWNER).call('payments.accounts.disconnect', { id: gone }), 'disconnecting it');
    const disconnected = await rest(OWNER).call('payments.accounts.onboarding', { id: gone });
    expect(codeOf(disconnected), why(disconnected)).toBe('invalid_input');
    expect(why(disconnected)).toMatch(/disconnected/i);
  });
});

interface Attention {
  about: { kind: string; id: string } | null;
}
interface ItemOut {
  id: string;
  version: number;
  copies: { subAccountId: string; objectId: string; version: number }[];
}

interface Decided {
  asked: string | null;
  listed: boolean;
  get: string;
  attention: boolean;
  decide: string;
  replay: string;
}

async function leeOn(id: string): Promise<Omit<Decided, 'asked' | 'replay'>> {
  const lee = rest('Lee');
  const listed = await lee.call('approvals.list', { status: 'waiting', limit: 100 });
  const rows = listed.ok ? (listed.data as { approvals: { id: string }[] }).approvals : [];
  const attention = await lee.call('needs-attention.list', { wholeAccount: true });
  const items = attention.ok ? (attention.data as { items: Attention[] }).items : [];
  return {
    listed: rows.some((r) => r.id === id),
    get: codeOf(await lee.call('approvals.get', { id })),
    attention: items.some((i) => i.about?.id === id),
    decide: why(await lee.call('approvals.decide', { id, decision: 'approve', reason: 'Fine by me.' })),
  };
}

describe('approvals naming a Sub-account only through another id', () => {
  const LEE_RIGHTS: Record<string, readonly RoleAction[]> = { 'shared-items': [...ALL], snapshots: [...ALL], approvals: ['view', 'edit'], roles: ['view', 'manage-settings'], contacts: [...ALL] };

  let shared: (Decided & { pushed: string; after: string; leeInAcme: string; acmeBefore: string[] | null; acmeAfter: string[] | null; birchAfter: string[] | null }) | undefined;
  const sharedRole = async () =>
    (shared ??= await (async () => {
      const name = `Front desk ${stamp()}`;
      const owner = rest(OWNER);
      const item = ok<ItemOut>(await owner.call('shared-items.create', { kind: 'role', name, definition: { rights: { contacts: ['view'] } } }), 'the Role as a Shared item');
      const linked = ok<{ item: ItemOut }>(await owner.call('shared-items.link', { id: item.id, subAccountIds: [sub('Acme'), sub('Birch')] }), 'linking it to Acme and Birch').item;
      const acmeCopy = linked.copies.find((c) => c.subAccountId === sub('Acme'))?.objectId ?? '';
      const birchCopy = linked.copies.find((c) => c.subAccountId === sub('Birch'))?.objectId ?? '';
      const rightsOf = async (place: string, id: string) => (await rolesIn(OWNER, place)).find((r) => r.id === id)?.rights['contacts'] ?? null;
      const acmeBefore = await rightsOf('Acme', acmeCopy);
      const agent = h.assistant(OWNER, { subAccount: null }).driver('mcp');
      const input = { id: item.id, definition: { rights: { contacts: ['view', 'create', 'delete'] } } };
      const filed = await agent.call('shared-items.publish', input);
      const asked = approvalOf(filed);
      return asRole('Lee', LEE_RIGHTS, async () => {
        const leeInAcme = codeOf(await rest('Lee', 'Acme').call('roles.list', {}));
        const seen = asked === null ? { listed: false, get: 'none', attention: false, decide: 'none' } : await leeOn(asked);
        const sent = asked === null ? filed : await agent.call('shared-items.publish', input, { approvalId: asked });
        const replay = why(sent);
        await h.engine?.settle();
        const pushId = sent.ok ? ((sent.data as { push: { id: string } | null }).push?.id ?? null) : null;
        const pushed = pushId === null ? 'no push' : JSON.stringify(ok(await owner.call('shared-items.pushes.get', { id: pushId }), 'the push')).slice(0, 900);
        const after = JSON.stringify(ok<ItemOut>(await owner.call('shared-items.get', { id: item.id }), 'the item after').copies).slice(0, 600);
        return { asked, leeInAcme, ...seen, replay, pushed, after, acmeBefore, acmeAfter: await rightsOf('Acme', acmeCopy), birchAfter: await rightsOf('Birch', birchCopy) };
      });
    })());

  it("the control: the assistant's publish of a Role linked to Acme asks a person, and Lee cannot open Acme at all", async () => {
    const out = await sharedRole();
    expect(out.asked, JSON.stringify(out)).not.toBeNull();
    expect(['not_found', 'unauthenticated'], JSON.stringify(out)).toContain(out.leeInAcme);
    expect(out.acmeBefore).toEqual(['view']);
  });

  let links: { birch: string | null; acme: string | null; birchDecide: string; acmeDecide: string; acmeAttention: boolean } | undefined;
  const linkRequests = async () =>
    (links ??= await (async () => {
      const owner = rest(OWNER);
      const agent = h.assistant(OWNER, { subAccount: null }).driver('mcp');
      const ask = async (place: string): Promise<string | null> => {
        const item = ok<ItemOut>(await owner.call('shared-items.create', { kind: 'role', name: `Reception ${place} ${stamp()}`, definition: { rights: { contacts: ['view'] } } }), 'a Role as a Shared item');
        return approvalOf(await agent.call('shared-items.link', { id: item.id, subAccountIds: [sub(place)] }));
      };
      const birch = await ask('Birch');
      const acme = await ask('Acme');
      return asRole('Lee', LEE_RIGHTS, async () => {
        const acmeSeen = acme === null ? null : await leeOn(acme);
        const birchSeen = birch === null ? null : await leeOn(birch);
        return { birch, acme, birchDecide: birchSeen?.decide ?? 'none', acmeDecide: acmeSeen?.decide ?? 'none', acmeAttention: acmeSeen?.attention ?? false };
      });
    })());

  it("the controls: Lee decides an agent's request naming Birch, and is refused one naming Acme, which Needs attention does not offer him", async () => {
    const out = await linkRequests();
    expect(out.birch !== null && out.acme !== null, JSON.stringify(out)).toBe(true);
    expect(out.birchDecide, JSON.stringify(out)).toBe('ok');
    expect(out.acmeDecide, JSON.stringify(out)).toMatch(/^not_found/);
    expect(out.acmeAttention).toBe(false);
  });

  it("Lee, who cannot reach Acme, cannot approve an Account-level publish of a Role linked to Acme, and Needs attention does not offer it to him", async () => {
    const out = await sharedRole();
    expect({ refused: ['forbidden', 'not_found'].includes(out.decide.split(':')[0] ?? ''), attention: out.attention }, JSON.stringify(out)).toEqual({ refused: true, attention: false });
  });

  let updated: (Decided & { jobAfter: string | null; acmeRoles: unknown; leeSees: string[]; acmeBefore: string[] | null; acmeAfter: string[] | null }) | undefined;
  const snapshotUpdate = async () =>
    (updated ??= await (async () => {
      const tag = stamp();
      const roleName = `Hygienist ${tag}`;
      const role = ok<{ id: string }>(await rest('Cedar Admin', 'Cedar').call('roles.create', { name: roleName, rights: { contacts: ['view'] } }), "Cedar's Role");
      const owner = rest(OWNER);
      const snap = ok<{ id: string }>(await owner.call('snapshots.create', { name: `Hygiene ${tag}`, fromSubAccountId: sub('Cedar'), items: [{ kind: 'role', id: role.id }] }), 'the Snapshot');
      const applied = ok<JobOut>(await owner.call('snapshots.apply', { id: snap.id, subAccountIds: [sub('Acme'), sub('Birch')] }), 'applying it to Acme and Birch');
      const job = ok<{ jobs: JobOut[] }>(await owner.call('snapshots.history.get', { jobId: applied.jobId }), 'the apply').jobs[0];
      if (job?.status !== 'finished') throw new Error(`the apply did not finish: ${JSON.stringify(job)}`);
      const rightsIn = async (place: string) => (await rolesIn(OWNER, place)).find((r) => r.name === roleName)?.rights['contacts'] ?? null;
      const acmeBefore = await rightsIn('Acme');
      ok(await rest('Cedar Admin', 'Cedar').call('roles.update', { id: role.id, rights: { contacts: ['view', 'create'] } }), "changing Cedar's Role");
      ok(await owner.call('snapshots.update', { id: snap.id }), 'version 2');
      const agent = h.assistant(OWNER, { subAccount: null }).driver('mcp');
      const input = { id: snap.id, version: 2 };
      const filed = await agent.call('snapshots.update-applied', input);
      const asked = approvalOf(filed);
      return asRole('Lee', LEE_RIGHTS, async () => {
        const preview = await rest('Lee').call('snapshots.update-applied.preview', input);
        const leeSees = preview.ok ? ((preview.data as { results?: { subAccountId: string }[] }).results ?? []).map((s) => (s.subAccountId === sub('Acme') ? 'Acme' : s.subAccountId === sub('Birch') ? 'Birch' : s.subAccountId)) : [why(preview)];
        const seen = asked === null ? { listed: false, get: 'none', attention: false, decide: 'none' } : await leeOn(asked);
        const sent = asked === null ? filed : await agent.call('snapshots.update-applied', input, { approvalId: asked });
        const replay = why(sent);
        await h.engine?.settle();
        const jobId = sent.ok ? (sent.data as JobOut).jobId : null;
        const jobAfter = jobId === null ? null : JSON.stringify(ok<{ jobs: JobOut[] }>(await owner.call('snapshots.history.get', { jobId }), 'the update').jobs[0]).slice(0, 800);
        return { asked, leeSees, ...seen, replay, jobAfter, acmeBefore, acmeAfter: await rightsIn('Acme'), acmeRoles: (await rolesIn(OWNER, 'Acme')).filter((r) => r.name.startsWith('Hygienist')).map((r) => [r.name, r.rights]) };
      });
    })());

  let byOwner: { status: string | null; job: string; birch: string[] | null } | undefined;
  const ownerUpdate = async () =>
    (byOwner ??= await (async () => {
      const tag = stamp();
      const roleName = `Assistant ${tag}`;
      const role = ok<{ id: string }>(await rest('Cedar Admin', 'Cedar').call('roles.create', { name: roleName, rights: { contacts: ['view'] } }), "Cedar's Role");
      const owner = rest(OWNER);
      const snap = ok<{ id: string }>(await owner.call('snapshots.create', { name: `Assisting ${tag}`, fromSubAccountId: sub('Cedar'), items: [{ kind: 'role', id: role.id }] }), 'the Snapshot');
      ok(await owner.call('snapshots.apply', { id: snap.id, subAccountIds: [sub('Birch')] }), 'applying it to Birch');
      await h.engine?.settle();
      ok(await rest('Cedar Admin', 'Cedar').call('roles.update', { id: role.id, rights: { contacts: ['view', 'create'] } }), "changing Cedar's Role");
      ok(await owner.call('snapshots.update', { id: snap.id }), 'version 2');
      const started = ok<JobOut>(await owner.call('snapshots.update-applied', { id: snap.id, version: 2 }), "the Owner's update");
      await h.engine?.settle();
      const job = ok<{ jobs: JobOut[] }>(await owner.call('snapshots.history.get', { jobId: started.jobId }), 'the update').jobs[0];
      const birch = (await rolesIn(OWNER, 'Birch')).find((r) => r.name === roleName)?.rights['contacts'] ?? null;
      return { status: job?.status ?? null, job: JSON.stringify(job).slice(0, 800), birch };
    })());

  it("the Owner's own update of a Sub-account that applied a Snapshot holding a Role brings the Role's new rights there", async () => {
    const out = await ownerUpdate();
    expect({ status: out.status, birch: out.birch }, out.job).toEqual({ status: 'finished', birch: ['view', 'create'] });
  });

  it("the control: the assistant's update of every Sub-account that applied a Snapshot holding a Role asks a person", async () => {
    const out = await snapshotUpdate();
    expect(out.asked, JSON.stringify(out)).not.toBeNull();
    expect(out.acmeBefore).toEqual(['view']);
  });

  it("Lee, who cannot reach Acme, cannot approve an Account-level update of a Snapshot applied to Acme, and Needs attention does not offer it to him", async () => {
    const out = await snapshotUpdate();
    expect({ refused: ['forbidden', 'not_found'].includes(out.decide.split(':')[0] ?? ''), attention: out.attention }, JSON.stringify(out)).toEqual({ refused: true, attention: false });
  });
});

async function approvedByAdmin(tool: string, input: Record<string, unknown>): Promise<{ asked: string | null; decided: string; sent: Outcome }> {
  const agent = h.assistant(OWNER, { subAccount: null }).driver('mcp');
  const filed = await agent.call(tool, input);
  const asked = approvalOf(filed);
  if (asked === null) return { asked, decided: 'none', sent: filed };
  const decided = why(await rest('Admin of Harbor').call('approvals.decide', { id: asked, decision: 'approve' }));
  return { asked, decided, sent: await agent.call(tool, input, { approvalId: asked }) };
}

describe("an agent's Role change a person approved", () => {
  const roleIn = async (place: string, match: (r: RoleOut) => boolean) => (await rolesIn(OWNER, place)).find(match)?.rights['contacts'] ?? null;

  let published: { asked: string | null; decided: string; sent: string; push: string; acme: string[] | null; birch: string[] | null } | undefined;
  const publish = async () =>
    (published ??= await (async () => {
      const owner = rest(OWNER);
      const item = ok<ItemOut>(await owner.call('shared-items.create', { kind: 'role', name: `Front office ${stamp()}`, definition: { rights: { contacts: ['view'] } } }), 'the Role as a Shared item');
      const linked = ok<{ item: ItemOut }>(await owner.call('shared-items.link', { id: item.id, subAccountIds: [sub('Acme'), sub('Birch')] }), 'linking it to Acme and Birch').item;
      const run = await approvedByAdmin('shared-items.publish', { id: item.id, definition: { rights: { contacts: ['view', 'create'] } } });
      const pushId = run.sent.ok ? ((run.sent.data as { push: { id: string } | null }).push?.id ?? null) : null;
      const push = pushId === null ? 'no push' : JSON.stringify(ok(await owner.call('shared-items.pushes.get', { id: pushId }), 'the push')).slice(0, 900);
      const copy = (place: string) => linked.copies.find((c) => c.subAccountId === sub(place))?.objectId ?? '';
      return { asked: run.asked, decided: run.decided, sent: why(run.sent), push, acme: await roleIn('Acme', (r) => r.id === copy('Acme')), birch: await roleIn('Birch', (r) => r.id === copy('Birch')) };
    })());

  it("the control: Harbor's Admin approves the assistant's publish of a Role linked to Acme and Birch, and its call with the approval is taken", async () => {
    const out = await publish();
    expect({ asked: out.asked !== null, decided: out.decided, sent: out.sent.slice(0, 2) }, JSON.stringify(out)).toEqual({ asked: true, decided: 'ok', sent: 'ok' });
  });

  it("the approved publish places the Role's new version in Acme and Birch", async () => {
    const out = await publish();
    expect({ acme: out.acme, birch: out.birch }, JSON.stringify(out)).toEqual({ acme: ['view', 'create'], birch: ['view', 'create'] });
  });

  let appliedRole: { asked: string | null; decided: string; sent: string; job: string; status: string | null; birch: string[] | null } | undefined;
  const applyRole = async () =>
    (appliedRole ??= await (async () => {
      const tag = stamp();
      const roleName = `Coordinator ${tag}`;
      const role = ok<{ id: string }>(await rest('Cedar Admin', 'Cedar').call('roles.create', { name: roleName, rights: { contacts: ['view'] } }), "Cedar's Role");
      const owner = rest(OWNER);
      const snap = ok<{ id: string }>(await owner.call('snapshots.create', { name: `Coordination ${tag}`, fromSubAccountId: sub('Cedar'), items: [{ kind: 'role', id: role.id }] }), 'the Snapshot');
      const run = await approvedByAdmin('snapshots.apply', { id: snap.id, subAccountIds: [sub('Birch')] });
      const jobId = run.sent.ok ? (run.sent.data as JobOut).jobId : null;
      const job = jobId === null ? undefined : ok<{ jobs: JobOut[] }>(await owner.call('snapshots.history.get', { jobId }), 'the apply').jobs[0];
      return { asked: run.asked, decided: run.decided, sent: why(run.sent), job: JSON.stringify(job ?? null).slice(0, 800), status: job?.status ?? null, birch: await roleIn('Birch', (r) => r.name === roleName) };
    })());

  it("the control: Harbor's Admin approves the assistant's apply of a Snapshot holding a Role, and its call with the approval is taken", async () => {
    const out = await applyRole();
    expect({ asked: out.asked !== null, decided: out.decided, sent: out.sent.slice(0, 2) }, JSON.stringify(out)).toEqual({ asked: true, decided: 'ok', sent: 'ok' });
  });

  it('the approved apply of a Snapshot holding a Role finishes and the Role is in Birch', async () => {
    const out = await applyRole();
    expect({ status: out.status, birch: out.birch }, JSON.stringify(out)).toEqual({ status: 'finished', birch: ['view'] });
  });
});
