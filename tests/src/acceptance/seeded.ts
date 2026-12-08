// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomBytes } from 'node:crypto';
import pg from 'pg';
import type { Harness } from '../boot.ts';
import { boot } from '../boot.ts';
import { copyDatabase, databaseTarget, dropDatabase, harnessPrefix, sealTemplate, serverUrl, templateTarget, type DatabaseTarget } from '../database.ts';
import { adoptSesRefs, sesRefs } from '../fakes-email.ts';
import { seedFile } from '../seed.ts';

const SURNAMES = ['Lovelace', 'Ivanov', 'Novak', 'Smith', 'Okafor', 'Garcia', 'Provost', 'Chen', 'Dubois', 'Kovacs'];

function promised(): number {
  const n = (seedFile().boot as { contactsPerSubAccount?: unknown }).contactsPerSubAccount;
  return typeof n === 'number' && Number.isInteger(n) && n > 0 ? n : 0;
}

function ownerOf(h: Harness, accountId: string): string {
  const account = h.world.accounts.find((a) => a.id === accountId);
  if (!account) throw new Error(`no Account ${accountId} in the seed`);
  return `Owner of ${account.name}`;
}

async function addContacts(h: Harness, perSubAccount: number): Promise<void> {
  for (const sub of h.world.subAccounts) {
    const owner = h.as(ownerOf(h, sub.accountId), { subAccount: sub.name }).driver('rest');
    const slug = sub.name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
    for (let start = 0; start < perSubAccount; start += start === 0 ? 1 : 20) {
      const batch = Array.from({ length: Math.min(start === 0 ? 1 : 20, perSubAccount - start) }, (_, i) => start + i);
      const outcomes = await Promise.all(
        batch.map((n) =>
          owner.call('contacts.create', {
            firstName: `Seeded${n}`,
            lastName: `${SURNAMES[n % SURNAMES.length] ?? 'Smith'}${n}`,
            email: `seeded${n}@${slug}.example`,
            ...(sub.name === 'Acme' ? { tags: ['seeded'] } : {}),
          }),
        ),
      );
      const failed = outcomes.find((o) => !o.ok);
      if (failed && !failed.ok) {
        const cause = h.unexpectedErrors.at(-1)?.error;
        throw new Error(`seeding ${sub.name}'s Contacts: contacts.create failed: ${JSON.stringify(failed.error)}${cause instanceof Error ? `: ${cause.message}` : ''}`);
      }
    }
  }
}

const SENDER_TOOLS = ['email-domains.get', 'email-domains.create', 'email-domains.verify', 'email-senders.create', 'email-senders.update'] as const;

async function addSenders(h: Harness): Promise<void> {
  const domains = (seedFile() as { cast?: { sendingDomains?: { domain: string; subAccount: string; senders?: string[] }[] } }).cast?.sendingDomains ?? [];
  for (const seed of domains) {
    const sub = h.world.subAccounts.find((s) => s.name === seed.subAccount);
    if (!sub) throw new Error(`the seed's sending domain ${seed.domain} names no Sub-account ${seed.subAccount}`);
    const owner = h.as(ownerOf(h, sub.accountId), { subAccount: sub.name }).driver('rest');
    const must = async (tool: string, input: unknown): Promise<Record<string, unknown>> => {
      const outcome = await owner.call(tool, input);
      if (!outcome.ok) throw new Error(`seeding ${sub.name}'s sender: ${tool} failed: ${JSON.stringify(outcome.error)}`);
      return outcome.data as Record<string, unknown>;
    };
    const found = await owner.call('email-domains.get', { domain: seed.domain });
    let domain = found.ok ? (found.data as Record<string, unknown>) : await must('email-domains.create', { domain: seed.domain });
    if (domain['canSend'] !== true) {
      const records = (domain['records'] as { type: string; host: string; value: string }[] | undefined) ?? [];
      h.fakes.dns.publish(records.map((r) => ({ type: r.type, host: r.host, value: r.value })));
      domain = await must('email-domains.verify', { id: domain['id'] });
      if (domain['canSend'] !== true) throw new Error(`seeding ${sub.name}'s sender: ${seed.domain} cannot send once published: ${String(domain['statusReason'])}`);
    }
    const existing = (domain['senders'] as { id: string; address: string }[] | undefined) ?? [];
    for (const [i, address] of (seed.senders ?? []).entries()) {
      const sender = existing.find((s) => s.address === address) ?? ((await must('email-senders.create', { address, displayName: sub.name })) as { id: string; address: string });
      if (i === 0) await must('email-senders.update', { id: sender.id, default: 'sub-account' });
    }
  }
}

const TOPUP_TOOL = 'wallet.topups.create';
const STARTING_FUNDS = { amountMicros: 100_000_000, currency: 'USD' };

async function fundWallets(h: Harness): Promise<void> {
  for (const account of h.world.accounts) {
    const owner = h.as(`Owner of ${account.name}`, { subAccount: null }).driver('rest');
    const outcome = await owner.call(TOPUP_TOOL, { amount: STARTING_FUNDS });
    if (!outcome.ok) throw new Error(`funding ${account.name}'s Wallet: ${TOPUP_TOOL} failed: ${JSON.stringify(outcome.error)}`);
  }
}

let built: Promise<DatabaseTarget> | null = null;

interface Built {
  base: boolean;
  sesRefs: string[];
}

export function acceptanceTemplate(server: string = serverUrl()): Promise<DatabaseTarget> {
  built ??= (async () => {
    const prefix = harnessPrefix(server);
    if (prefix.endsWith('_e2e')) return (await buildAcceptanceTemplate(databaseTarget(`${prefix}_acceptance_${randomBytes(4).toString('hex')}`, server), server)).template;
    const target = databaseTarget(`${prefix}_acceptance`, server);
    const lock = new pg.Client({ connectionString: server });
    await lock.connect();
    try {
      await lock.query('SELECT pg_advisory_lock(hashtext($1))', [target.name]);
      const { rows } = await lock.query<{ said: string | null }>("SELECT shobj_description(oid, 'pg_database') AS said FROM pg_database WHERE datname = $1", [target.name]);
      const said = rows[0]?.said ?? null;
      if (said !== null) {
        const done = JSON.parse(said) as Built;
        adoptSesRefs(done.sesRefs);
        return done.base ? templateTarget(server) : target;
      }
      const made = await buildAcceptanceTemplate(target, server);
      await lock.query(`COMMENT ON DATABASE ${target.name} IS ${lock.escapeLiteral(JSON.stringify(made.built))}`);
      return made.template;
    } finally {
      await lock.end();
    }
  })();
  return built;
}

async function buildAcceptanceTemplate(target: DatabaseTarget, server: string): Promise<{ template: DatabaseTarget; built: Built }> {
  const perSubAccount = promised();
  const base = templateTarget(server);
  const refsBefore = sesRefs().length;
  await dropDatabase(target, server);
  await copyDatabase(target, base.name, server);
  const h = await boot({ database: target });
  let seeded = false;
  try {
    if (perSubAccount > 0 && h.registry.get('contacts.create')) {
      await addContacts(h, perSubAccount);
      seeded = true;
    }
    if (SENDER_TOOLS.every((tool) => h.registry.get(tool))) {
      await addSenders(h);
      seeded = true;
    }
    if (h.registry.get(TOPUP_TOOL)) {
      await fundWallets(h);
      seeded = true;
    }
  } finally {
    await h.close();
  }
  await sealTemplate(target, server);
  return { template: seeded ? target : base, built: { base: !seeded, sesRefs: sesRefs().slice(refsBefore) } };
}
