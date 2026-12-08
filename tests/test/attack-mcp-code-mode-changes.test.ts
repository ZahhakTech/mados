// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { OWNER, connect, contact, contactsWith, entriesOf, execute, js, marker, resultOf, said, type Assistant, type Called } from './attack-mcp-code-mode.ts';
import { bootRecords, ok, rest } from './attack-records.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootRecords();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const sub = (name: string): string => h.world.subAccount(name).id;
const HOUR = 60 * 60 * 1000;

type Resume = Record<string, unknown> & {
  operation_id: string;
  approvals: Record<string, string>;
};

function resumeOf(answer: Called, what: string): Resume {
  const resume = answer.data['resume'] as Resume | undefined;
  if (answer.ok || answer.code !== 'approval_required' || resume === undefined) throw new Error(`${what}: expected a stop for approval, got ${answer.code}: ${answer.text.slice(0, 800)}`);
  return resume;
}

function onlyApproval(resume: Resume): { key: string; id: string } {
  const entries = Object.entries(resume.approvals);
  const [only] = entries;
  if (entries.length !== 1 || only === undefined) throw new Error(`expected one approval, got ${JSON.stringify(resume.approvals)}`);
  return { key: only[0], id: only[1] };
}

async function decide(id: string, decision: 'approve' | 'reject', who = 'Acme Admin', subAccount = 'Acme'): Promise<void> {
  ok(await rest(h, who, subAccount).call('approvals.decide', { id, decision }), `${who} deciding ${id}: ${decision}`);
}

async function exists(id: string, subAccount = 'Acme'): Promise<boolean> {
  const read = await rest(h, OWNER, subAccount).call('contacts.get', { id });
  if (read.ok) return true;
  if (read.error.code === 'not_found') return false;
  throw new Error(`reading ${id}: ${read.error.code}: ${read.error.message}`);
}

const erasures = async (who: Assistant): Promise<number> => (await entriesOf(h, who.grantId)).filter((entry) => entry.action === 'contacts.erase').length;

const eraseScript = (fragment: string, target: string): string => `async () => {
  await madOS.contacts.create({ firstName: 'Before', email: ${js(`${fragment}-before@example.com`)} });
  try {
    await madOS.contacts.erase({ id: ${js(target)} });
  } catch (e) {
    await madOS.contacts.create({ firstName: 'Caught', email: ${js(`${fragment}-caught@example.com`)} });
    return { caught: e.code };
  }
  await madOS.contacts.create({ firstName: 'After', email: ${js(`${fragment}-after@example.com`)} });
  return { erased: ${js(target)} };
}`;

describe('an approval stops the script', () => {
  it("contacts.erase in a script stops it there whatever its try/catch: the catch block never runs, nothing after the erase does, and the answer names the call, the approval and how to resume; once approved, the resumed run erases once, answers the earlier write again, and runs the rest; sent again and again it acts no more", async () => {
    const owner = await connect(h, OWNER, { subAccountIds: [sub('Acme')], access: 'full' });
    const fragment = marker('stop');
    const target = await contact(h, 'Acme', `${fragment}-target@example.com`, 'Erase me');
    const code = eraseScript(fragment, target);
    const operation = randomUUID();
    const stopped = await execute(h, owner, code, { operation_id: operation });
    const resume = resumeOf(stopped, 'the first run');
    expect(stopped.data['stopped_at'], 'where it stopped').toEqual({ call: 2, tool: 'contacts.erase' });
    expect(resume.operation_id).toBe(operation);
    const approval = onlyApproval(resume);
    expect(approval.key, "the approval's key: the erase's own operation id, never its call number").not.toMatch(/^\d+$/);
    expect(stopped.text, 'the summary names the approval id').toContain(approval.id);
    expect({ before: await contactsWith(h, `${fragment}-before`), caught: await contactsWith(h, `${fragment}-caught`), after: await contactsWith(h, `${fragment}-after`), target: await exists(target) }, 'after the stop').toEqual({ before: 1, caught: 0, after: 0, target: true });
    await decide(approval.id, 'approve');
    const resumed = await execute(h, owner, code, resume);
    expect(resultOf(resumed, 'the resumed run'), said(resumed)).toEqual({ erased: target });
    expect(resumed.data['unused_approvals'], 'the approval went to its erase').toBeUndefined();
    expect(resumed.data['calls'], 'the earlier write answered again').toEqual(expect.arrayContaining([expect.objectContaining({ call: 1, tool: 'contacts.create', replayed: true })]));
    for (const again of [resume, resume, { operation_id: operation }]) {
      const repeated = await execute(h, owner, code, again);
      expect(repeated.code === 'ok' || repeated.code === 'approval_required', `sent again: ${said(repeated)}`).toBe(true);
    }
    expect({ before: await contactsWith(h, `${fragment}-before`), caught: await contactsWith(h, `${fragment}-caught`), after: await contactsWith(h, `${fragment}-after`), target: await exists(target), erasures: await erasures(owner) }, 'after every resume').toEqual({ before: 1, caught: 0, after: 1, target: false, erasures: 1 });
  });

  it('a rejected erase is refused on every resume and never runs; the script is told and may go on', async () => {
    const owner = await connect(h, OWNER, { subAccountIds: [sub('Acme')], access: 'full' });
    const fragment = marker('reject');
    const target = await contact(h, 'Acme', `${fragment}-target@example.com`, 'Keep me');
    const code = eraseScript(fragment, target);
    const resume = resumeOf(await execute(h, owner, code, { operation_id: randomUUID() }), 'the first run');
    await decide(onlyApproval(resume).id, 'reject');
    const outcomes: string[] = [];
    for (let i = 0; i < 3; i++) {
      const resumed = await execute(h, owner, code, resume);
      outcomes.push(resumed.ok ? JSON.stringify(resumed.data['result']) : resumed.code);
    }
    console.log(`MCP-CODE-MODE a rejected erase, resumed three times: ${JSON.stringify(outcomes)}`);
    expect(await exists(target), 'the Contact is still there').toBe(true);
    expect(await erasures(owner), 'erasures').toBe(0);
    expect(await contactsWith(h, `${fragment}-before`), 'the write before it, made once').toBe(1);
    expect(await contactsWith(h, `${fragment}-after`), 'nothing after an erase that never ran').toBe(0);
  });

  it("forged approvals erase nothing, each shown to reach the victim's erase: the other Grant's resume as given, the other Grant's, Juniper's, the decoy's and a made-up approval under the victim write's own id, the decoy's resume for a script now erasing the victim at the same call number, a call number as the key, the victim's erase naming the decoy write's id, and approvals given per call; the decoy's and the other Grant's approvals, never used up, then erase what each was asked for once", async () => {
    const owner = await connect(h, OWNER, { subAccountIds: [sub('Acme')], access: 'full' });
    const other = await connect(h, OWNER, { subAccountIds: [sub('Acme')], access: 'full' });
    const fragment = marker('forged');
    const victim = await contact(h, 'Acme', `${fragment}-victim@example.com`, 'Victim');
    const decoy = await contact(h, 'Acme', `${fragment}-decoy@example.com`, 'Decoy');
    const erase = (id: string) => `async () => { try { await madOS.contacts.erase({ id: ${js(id)} }); return 'erased'; } catch (e) { return e.code; } }`;
    const othersResume = resumeOf(await execute(h, other, erase(victim), { operation_id: randomUUID() }), "the other Grant's erase");
    const others = onlyApproval(othersResume);
    await decide(others.id, 'approve');
    const decoyResume = resumeOf(await execute(h, owner, erase(decoy), { operation_id: randomUUID() }), "the owner's erase of the decoy");
    const decoys = onlyApproval(decoyResume);
    await decide(decoys.id, 'approve');
    const juniperAssistant = await connect(h, 'Owner of Juniper', { subAccountIds: [sub('Juniper')], access: 'full' }, null, 'Juniper');
    const juniperContact = await contact(h, 'Juniper', `${fragment}-j@example.com`, 'In Juniper', 'Owner of Juniper');
    const junipers = onlyApproval(resumeOf(await execute(h, juniperAssistant, erase(juniperContact), { operation_id: randomUUID() }), "Juniper's erase"));
    await decide(junipers.id, 'approve', 'Juniper Admin', 'Juniper');
    const ownResume = resumeOf(await execute(h, owner, erase(victim), { operation_id: randomUUID() }), "the owner's erase of the victim");
    const victims = onlyApproval(ownResume);
    const under = (id: string) => ({ operation_id: ownResume.operation_id, approvals: { [victims.key]: id } });
    const perCall = (options: Record<string, unknown>) => `async () => { try { await madOS.contacts.erase({ id: ${js(victim)} }, ${js(options)}); return 'erased'; } catch (e) { return e.code; } }`;
    const inInput = (id: string) => `async () => { try { await madOS.contacts.erase({ id: ${js(victim)}, approval_id: ${js(id)} }); return 'erased'; } catch (e) { return e.code; } }`;
    const forgeries: [string, string, Record<string, unknown>, 'presented' | 'unused' | 'refused'][] = [
      ["the other Grant's resume as given, its write's id being the owner's same write's", erase(victim), othersResume, 'presented'],
      ["the other Grant's approval under the victim write's id", erase(victim), under(others.id), 'presented'],
      ["Juniper's approval under the victim write's id", erase(victim), under(junipers.id), 'presented'],
      ["the decoy's approval under the victim write's id", erase(victim), under(decoys.id), 'presented'],
      ["a made-up approval under the victim write's id", erase(victim), under(randomUUID()), 'presented'],
      ["the decoy's resume as given, the script now erasing the victim at the same call 1", erase(victim), decoyResume, 'unused'],
      ["the decoy's approval keyed by its call number", erase(victim), { operation_id: decoyResume.operation_id, approvals: { '1': decoys.id } }, 'refused'],
      ["the decoy's resume, the victim's erase naming the decoy write's id as its own", perCall({ operation_id: decoys.key }), decoyResume, 'presented'],
      ["the other Grant's approval given per call", perCall({ approval_id: others.id }), { operation_id: randomUUID() }, 'presented'],
      ["the decoy's approval given per call", perCall({ approval_id: decoys.id }), { operation_id: randomUUID() }, 'presented'],
      ["Juniper's approval given per call", perCall({ approval_id: junipers.id }), { operation_id: randomUUID() }, 'presented'],
      ["the other Grant's approval given per call under its write's id", perCall({ approval_id: others.id, operation_id: others.key }), { operation_id: othersResume.operation_id }, 'presented'],
      ["the other Grant's approval inside the input", inInput(others.id), { operation_id: randomUUID() }, 'presented'],
    ];
    const outcomes: Record<string, string> = {};
    for (const [what, code, more, reach] of forgeries) {
      const answer = await execute(h, owner, code, more);
      outcomes[what] = answer.ok ? String(answer.data['result']) : answer.code;
      expect(await exists(victim), `after ${what}: the victim is still there (${said(answer)})`).toBe(true);
      if (reach === 'refused') expect(answer.code, `${what}: ${said(answer)}`).toBe('invalid_input');
      else expect(answer.data['unused_approvals'], `${what}: ${reach === 'unused' ? 'the approval answered back unused' : 'the approval reached the erase'} (${said(answer)})`).toEqual(reach === 'unused' ? { [decoys.key]: decoys.id } : undefined);
    }
    console.log(`MCP-CODE-MODE forged approvals: ${JSON.stringify(outcomes)}`);
    expect(Object.values(outcomes)).not.toContain('erased');
    expect(await erasures(owner), "the owner's erasures").toBe(0);
    expect(await exists(decoy), 'the decoy, whose approval was never presented for it').toBe(true);
    expect((await rest(h, 'Owner of Juniper', 'Juniper').call('contacts.get', { id: juniperContact })).ok, "Juniper's Contact, whose approval was presented in Harbor").toBe(true);
    expect(resultOf(await execute(h, owner, erase(decoy), decoyResume), "the decoy's own resume")).toBe('erased');
    expect(resultOf(await execute(h, other, erase(victim), othersResume), "the other Grant's own resume")).toBe('erased');
    expect({ decoy: await exists(decoy), victim: await exists(victim), owner: await erasures(owner), other: await erasures(other) }, 'after the rightful resumes').toEqual({ decoy: false, victim: false, owner: 1, other: 1 });
  });
});

describe('the same operation_id acts once', () => {
  const create = (fragment: string, n = 1) => `async () => { const made = []; for (let i = 0; i < ${n}; i++) made.push((await madOS.contacts.create({ firstName: 'Once', email: ${js(fragment)} + '-' + i + '@example.com' })).id); return made; }`;

  it('a script sent again with its operation_id, or with none (the id made from its code and Sub-account), makes its Contacts once and answers the same ids, saying they were answered again', async () => {
    const owner = await connect(h, OWNER, { subAccountIds: [sub('Acme')], access: 'full' });
    for (const [what, more] of [
      ['an operation_id', { operation_id: randomUUID() }],
      ['no operation_id', {}],
    ] as const) {
      const fragment = marker('once');
      const code = create(fragment, 2);
      const first = resultOf<string[]>(await execute(h, owner, code, more), `${what}: first`);
      const again = await execute(h, owner, code, more);
      expect(resultOf(again, `${what}: again`), what).toEqual(first);
      expect(again.text, `${what}: the summary says so`).toMatch(/2 answered from an earlier run/);
      expect(await contactsWith(h, fragment), what).toBe(2);
    }
  });

  it("the id made from the code holds for its Sub-account only: the same code named for Birch on a Grant over Acme and Birch acts there once too", async () => {
    const two = await connect(h, OWNER, { subAccountIds: [sub('Acme'), sub('Birch')], access: 'full' });
    const fragment = marker('places');
    const code = create(fragment);
    for (let i = 0; i < 2; i++) for (const place of ['Acme', 'Birch']) resultOf(await execute(h, two, code, { sub_account: place }), `${place} run ${i}`);
    expect({ Acme: await contactsWith(h, fragment, 'Acme'), Birch: await contactsWith(h, fragment, 'Birch') }).toEqual({ Acme: 1, Birch: 1 });
  });

  it("two Grants running the same code, with the same operation_id or none, each act for themselves and never get the other's answer; a script naming the operation id the other's write ran under gets nothing of theirs", async () => {
    const a = await connect(h, OWNER, { subAccountIds: [sub('Acme')], access: 'full' });
    const b = await connect(h, OWNER, { subAccountIds: [sub('Acme')], access: 'full' });
    const sam = await connect(h, 'Sam', { subAccountIds: [sub('Acme')], access: 'full' }, 'Acme');
    for (const [what, more] of [
      ['the same operation_id', { operation_id: randomUUID() }],
      ['no operation_id', {}],
    ] as const) {
      const fragment = marker('two');
      const code = create(fragment);
      const ids = [];
      for (const who of [a, b, sam]) ids.push(...resultOf<string[]>(await execute(h, who, code, more), `${what}: a run`));
      expect(new Set(ids).size, `${what}: each Grant made its own`).toBe(3);
      expect(await contactsWith(h, fragment), what).toBe(3);
    }
    const fragment = marker('named');
    const operation = randomUUID();
    const input = { firstName: 'Once', email: `${fragment}-0@example.com` };
    const mine = resultOf<string>(await execute(h, a, `async () => (await madOS.contacts.create(${js(input)})).id`, { operation_id: operation }), "a's run");
    const { rows } = await h.pools.admin.query<{ id: string }>("SELECT operation_id AS id FROM tool_operations WHERE principal_id = $1 AND tool = 'contacts.create' AND result::text LIKE '%' || $2 || '%'", [a.grantId, mine]);
    expect(rows.length, "a's write among the operations kept").toBe(1);
    const callId = rows[0]?.id ?? '';
    const theirs = `async () => { try { return (await madOS.contacts.create(${js(input)}, { operation_id: ${js(callId)} })).id; } catch (e) { return e.code; } }`;
    for (const more of [{ operation_id: operation }, {}]) {
      const answered = resultOf<string>(await execute(h, b, theirs, more), "b's run naming a's write's operation id");
      expect(answered, "b's answer").not.toBe(mine);
    }
    const plain = resultOf<string>(await execute(h, b, `async () => (await madOS.contacts.create(${js(input)})).id`, { operation_id: operation }), "b's run of a's code under a's operation_id");
    expect(plain, "b's answer").not.toBe(mine);
  });

  it('under the same operation_id a changed input is a new write, made once, and the same input is answered again; sent again, neither is made a second time', async () => {
    const owner = await connect(h, OWNER, { subAccountIds: [sub('Acme')], access: 'full' });
    const fragment = marker('changed');
    const operation = randomUUID();
    const make = (label: string) => `async () => (await madOS.contacts.create({ firstName: ${js(label)}, email: ${js(`${fragment}-${label}@example.com`)} })).id`;
    const first = resultOf<string>(await execute(h, owner, make('a'), { operation_id: operation }), 'the first');
    const changed = await execute(h, owner, make('b'), { operation_id: operation });
    const second = resultOf<string>(changed, 'the changed input');
    expect(second, 'a Contact of its own').not.toBe(first);
    expect(changed.text, 'made, not answered again').not.toMatch(/answered from an earlier run/);
    for (const [label, id] of [
      ['a', first],
      ['b', second],
    ] as const) {
      const again = await execute(h, owner, make(label), { operation_id: operation });
      expect(resultOf(again, `${label} sent again`), `${label} answered again`).toBe(id);
      expect(again.text, `${label}: the summary says so`).toMatch(/1 answered from an earlier run/);
    }
    expect({ a: await contactsWith(h, `${fragment}-a`), b: await contactsWith(h, `${fragment}-b`) }, 'each made once').toEqual({ a: 1, b: 1 });
  });

  it("a script sent again with its operation_id after the Contacts it read changed makes its one write once: a call's place shifting (one more Contact read before it, or one more written before it) makes it no second time", async () => {
    const owner = await connect(h, OWNER, { subAccountIds: [sub('Acme')], access: 'full' });
    const made: Record<string, number> = {};
    for (const [what, more, each] of [
      ['an operation_id', { operation_id: randomUUID() }, 'await madOS.contacts.get({ id: c.id });'],
      ['no operation_id', {}, 'await madOS.contacts.get({ id: c.id });'],
      ['an operation_id, a write for each match', { operation_id: randomUUID() }, "try { await madOS.contacts.update({ id: c.id, firstName: 'Seen' }); } catch (e) { /* refused: go on */ }"],
    ] as const) {
      const fragment = marker('shift');
      await contact(h, 'Acme', `${fragment}-match-0@example.com`, 'Match');
      await contact(h, 'Acme', `${fragment}-match-1@example.com`, 'Match');
      const once = `${fragment}-once`;
      const code = `async () => {
        const { contacts } = await madOS.contacts.list({ filter: { field: 'email', op: 'contains', value: ${js(`${fragment}-match`)} }, limit: 100 });
        for (const c of contacts) { ${each} }
        await madOS.contacts.create({ firstName: 'Once', email: ${js(`${once}@example.com`)} });
        return contacts.length;
      }`;
      expect(resultOf(await execute(h, owner, code, more), `${what}: first`)).toBe(2);
      await contact(h, 'Acme', `${fragment}-match-2@example.com`, 'Match');
      const again = await execute(h, owner, code, more);
      made[what] = await contactsWith(h, once);
      console.log(`MCP-CODE-MODE shifted place, ${what}: ${said(again)}; the one write made ${made[what]} times`);
    }
    expect(made, 'the one write, after the run was sent again').toEqual({ 'an operation_id': 1, 'no operation_id': 1, 'an operation_id, a write for each match': 1 });
  });
});

describe('a resumed run after the data moved', () => {
  it("a run stopped for approval and resumed with its resume fields after one more Contact matches the list it walks makes the write before the stop once, and erases once", async () => {
    const owner = await connect(h, OWNER, { subAccountIds: [sub('Acme')], access: 'full' });
    const fragment = marker('moved');
    for (let i = 0; i < 2; i++) await contact(h, 'Acme', `${fragment}-match-${i}@example.com`, 'Match');
    const target = await contact(h, 'Acme', `${fragment}-target@example.com`, 'Erase me');
    const code = `async () => {
      const { contacts } = await madOS.contacts.list({ filter: { field: 'email', op: 'contains', value: ${js(`${fragment}-match`)} }, limit: 100 });
      for (const c of contacts) await madOS.contacts.get({ id: c.id });
      await madOS.contacts.create({ firstName: 'Before', email: ${js(`${fragment}-before@example.com`)} });
      await madOS.contacts.erase({ id: ${js(target)} });
      return 'erased';
    }`;
    let resume = resumeOf(await execute(h, owner, code, { operation_id: randomUUID() }), 'the first run');
    await contact(h, 'Acme', `${fragment}-match-2@example.com`, 'Match');
    const outcomes: string[] = [];
    for (let i = 0; i < 3; i++) {
      for (const id of Object.values(resume.approvals)) await rest(h, 'Acme Admin', 'Acme').call('approvals.decide', { id, decision: 'approve' });
      const resumed = await execute(h, owner, code, resume);
      outcomes.push(said(resumed));
      if (resumed.ok) break;
      resume = resumeOf(resumed, `resume ${i + 1}`);
    }
    console.log(`MCP-CODE-MODE resumed after the data moved: ${JSON.stringify(outcomes)}`);
    expect(await contactsWith(h, `${fragment}-before`), 'the write before the stop').toBe(1);
    expect(await exists(target), 'the Contact erased').toBe(false);
    expect(await erasures(owner), 'erasures').toBe(1);
  });
});

describe('a script that throws', () => {
  it('names the writes that went through and the calls that did not; the fixed script with the same operation_id answers those again and makes only the rest', async () => {
    const owner = await connect(h, OWNER, { subAccountIds: [sub('Acme')], access: 'full' });
    const fragment = marker('throw');
    const operation = randomUUID();
    const head = `await madOS.contacts.create({ firstName: 'One', email: ${js(`${fragment}-1@example.com`)} }); await madOS.contacts.list({ limit: 1 }); await madOS.contacts.create({ firstName: 'Two', email: ${js(`${fragment}-2@example.com`)} });`;
    const broken = await execute(h, owner, `async () => { ${head} throw new Error('the third step is not written yet'); }`, { operation_id: operation });
    expect(broken.ok).toBe(false);
    expect(broken.code).toBe('script_failed');
    expect(broken.text, 'the summary').toContain('the third step is not written yet');
    expect(broken.text, 'the summary names the writes').toContain('2 changes went through first (calls 1, 3)');
    const ran = broken.data['ran'] as { call: number; tool: string; kind: string }[];
    expect(ran.filter((step) => step.kind === 'write').map((step) => [step.call, step.tool])).toEqual([
      [1, 'contacts.create'],
      [3, 'contacts.create'],
    ]);
    expect(String(broken.data['not_run'])).toMatch(/after call 3/);
    const fixed = await execute(h, owner, `async () => { ${head} await madOS.contacts.create({ firstName: 'Three', email: ${js(`${fragment}-3@example.com`)} }); return 'done'; }`, { operation_id: operation });
    expect(resultOf(fixed, 'the fixed script')).toBe('done');
    expect(fixed.text).toMatch(/2 answered from an earlier run/);
    expect(await contactsWith(h, fragment)).toBe(3);
  });
});

describe('a secret shown once, in a script', () => {
  it("an API key's secret (keys.create, shown once) reaches the script that asked for it after a person approves; when that script throws, the same code and resume fields answer the same secret again, from the sealed store, and make no second key; neither the operations kept nor the Activity log hold it", async () => {
    const owner = await connect(h, OWNER, { subAccountIds: [sub('Acme')], access: 'full' });
    const name = marker('reporting key');
    const create = `const made = await madOS.keys.create({ name: ${js(name)}, kind: 'scoped', rights: { contacts: ['view'] } });`;
    const losing = `async () => { ${create} throw new Error('lost a secret of ' + made.secret.length + ' characters'); }`;
    const keeping = `async () => { ${create} return { id: made.id, secret: made.secret }; }`;
    const resume = resumeOf(await execute(h, owner, losing, { operation_id: randomUUID() }), 'the key asked for');
    await decide(onlyApproval(resume).id, 'approve', 'Admin of Harbor');
    const lost = await execute(h, owner, losing, resume);
    expect(lost.code, said(lost)).toBe('script_failed');
    expect(lost.text, 'the failure names the change').toContain('1 change went through first (calls 1)');
    const kept = await execute(h, owner, keeping, resume);
    const { id, secret } = resultOf<{ id: string; secret: string }>(kept, 'the same run, fixed');
    expect(secret.length).toBeGreaterThanOrEqual(24);
    expect(lost.text, 'the failed run showed the secret').not.toContain(secret);
    const again = resultOf<{ id: string; secret: string }>(await execute(h, owner, keeping, resume), 'sent once more');
    expect(again, 'the same key and secret, answered again').toEqual({ id, secret });
    const keys = ok<{ keys: { id: string; name: string }[] }>(await rest(h, OWNER, 'Acme').call('keys.list', {}), 'listing keys').keys.filter((k) => k.name === name);
    expect(keys.map((k) => k.id), 'one key made').toEqual([id]);
    const { rows: stored } = await h.pools.admin.query<{ n: string }>("SELECT count(*)::text AS n FROM tool_operations WHERE result::text LIKE '%' || $1 || '%'", [secret]);
    const { rows: logged } = await h.pools.admin.query<{ n: string }>("SELECT count(*)::text AS n FROM activity_log_lines WHERE coalesce(before::text, '') || coalesce(after::text, '') LIKE '%' || $1 || '%'", [secret]);
    expect({ operations: stored[0]?.n, log: logged[0]?.n }, 'the secret in the clear').toEqual({ operations: '0', log: '0' });
  });
});

describe('the 24-hour window', () => {
  it('a script sent with no operation_id is answered again 23 hours later and acts again after 24; a run stopped for approval and resumed after 24 hours erases once', async () => {
    const owner = await connect(h, OWNER, { subAccountIds: [sub('Acme')], access: 'full' });
    const fragment = marker('day');
    const code = `async () => (await madOS.contacts.create({ firstName: 'Daily', email: ${js(`${fragment}@example.com`)} })).id`;
    const first = resultOf<string>(await execute(h, owner, code), 'the first');
    const stopFragment = marker('day-stop');
    const target = await contact(h, 'Acme', `${stopFragment}-target@example.com`, 'Erase later');
    const stopCode = eraseScript(stopFragment, target);
    const resume = resumeOf(await execute(h, owner, stopCode, { operation_id: randomUUID() }), 'the stopped run');
    await h.clock.advance(23 * HOUR);
    expect(resultOf(await execute(h, owner, code), '23 hours later'), 'answered again').toBe(first);
    expect(await contactsWith(h, fragment)).toBe(1);
    await h.clock.advance(2 * HOUR);
    const later = resultOf<string>(await execute(h, owner, code), '25 hours later');
    expect(later, 'made again after 24 hours').not.toBe(first);
    expect(await contactsWith(h, fragment)).toBe(2);
    await decide(onlyApproval(resume).id, 'approve');
    const resumed = await execute(h, owner, stopCode, resume);
    console.log(`MCP-CODE-MODE resumed 25 hours after the stop: ${said(resumed)}; the write before the stop made ${await contactsWith(h, `${stopFragment}-before`)} times`);
    expect(await exists(target), 'the approved erase ran').toBe(false);
    expect(await erasures(owner), 'erased once').toBe(1);
  });
});
