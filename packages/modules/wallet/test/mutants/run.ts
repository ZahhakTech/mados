// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

type Mutant = { name: string; file: string; find: string; replace: string; tests: string[] };

const MUTANTS: Mutant[] = [
  {
    name: 'check-then-charge: a reservation decided in app code from the slice read before its lock',
    file: 'src/wallet.ts',
    find: `    const permits = new Map(permitRows.map((p) => [p.op_id, p]));

    await this.lockSub(tx, info);`,
    replace: `    const permits = new Map(permitRows.map((p) => [p.op_id, p]));
    const staleRead = await tx.one<{ a: string }>('select available::text as a from wallet.balance_row where id = $1', [info.sliceRow]);
    let staleLeft = BigInt(staleRead.a);
    await this.lockSub(tx, info);`,
    tests: ['test/contention.e2e.test.ts', '-t', 'drain it'],
  },
  {
    name: 'check-then-charge (continued)',
    file: 'src/wallet.ts',
    find: `      const floor = !!req.useFloor;
      add({ lines: lines.filter((l) => l.amount > 0n), cause: floor ? 'reserve-floor' : 'reserve', limit: this.reserveLimit(floor) }, (ok, failedRow, failedAvail) => {`,
    replace: `      const floor = !!req.useFloor;
      if (!floor && staleLeft < e.slice) {
        out[i] = { short: 'slice', required: e.slice };
        return;
      }
      if (!floor) staleLeft -= e.slice;
      add({ lines: lines.filter((l) => l.amount > 0n), cause: floor ? 'reserve-floor' : 'reserve', limit: floor ? this.reserveLimit(floor) : (k) => (k === 'slice' ? null : 0n) }, (ok, failedRow, failedAvail) => {`,
    tests: [],
  },
  {
    name: 'missing conditional update: apply_moves applies a move whatever the row has',
    file: 'migrations/0001_wallet.sql',
    find: `     where b.id = p_row[i]
       and (p_limit[i] is null or b.available + p_avail[i] >= p_limit[i]);`,
    replace: `     where b.id = p_row[i];`,
    tests: ['test/examples.e2e.test.ts'],
  },
  {
    name: 'refund without the Operator check',
    file: 'src/wallet.ts',
    find: `    if (o.actor.kind !== 'operator') throw new WalletRefusal('operators_only', 'Only an Operator can make a refund, and only where the law requires it');`,
    replace: ``,
    tests: ['test/examples-funding.e2e.test.ts', '-t', '11a'],
  },
  {
    name: 'policy without the tenant filter: the app reads every balance row',
    file: 'migrations/0002_wallet_tenancy.sql',
    find: `CREATE POLICY app_in_scope ON wallet.balance_row FOR SELECT TO mados_app
  USING (account_id = tenancy.account_id() AND (
    sub_account_id = ANY (tenancy.sub_account_ids())
    OR (sub_account_id IS NULL AND tenancy.sub_account_id() IS NULL)));`,
    replace: `CREATE POLICY app_in_scope ON wallet.balance_row FOR SELECT TO mados_app USING (true);`,
    tests: ['test/tenancy.e2e.test.ts'],
  },
  {
    name: 'policy without the Account filter: a Sub-account id alone decides',
    file: 'migrations/0002_wallet_tenancy.sql',
    find: `CREATE POLICY app_in_scope ON wallet.reservation FOR SELECT TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));`,
    replace: `CREATE POLICY app_in_scope ON wallet.reservation FOR SELECT TO mados_app
  USING (true);`,
    tests: ['test/tenancy.e2e.test.ts'],
  },
  {
    name: 'a settlement replay is not recognised (no idempotency on the provider id or operation)',
    file: 'src/wallet.ts',
    find: `    const isDup = (u: UsageReport) => seen.has(\`op:\${u.opId}\`) || (!!u.providerRef && seen.has(\`ref:\${u.provider}:\${u.providerRef}\`));`,
    replace: `    const isDup = (u: UsageReport) => (u.opId === '' ? seen.size < 0 : false);`,
    tests: ['test/examples.e2e.test.ts', '-t', 'Example 1:'],
  },
  {
    name: 'refills ignore a dispute pause',
    file: 'src/wallet.ts',
    find: `      if (ar.paused) return { moved: 0n, returned: 0n, covered: false, paused: true };`,
    replace: ``,
    tests: ['test/examples-funding.e2e.test.ts', '-t', '7b'],
  },
  {
    name: 'expiry releases attempted reservations at the deadline, not after the longest hold',
    file: 'src/wallet.ts',
    find: "          `update wallet.permit set status = 'cancelled' where reservation_id = $1 and status = 'queued' returning id`,",
    replace: "          `update wallet.permit set status = 'cancelled' where reservation_id = $1 and status in ('queued', 'attempted') returning id`,",
    tests: ['test/examples.e2e.test.ts', '-t', 'Example 5'],
  },
];

const filter = process.argv[2];
const groups: Mutant[][] = [];
for (const m of MUTANTS) {
  if (m.tests.length === 0) groups[groups.length - 1]?.push(m);
  else groups.push([m]);
}

let missed = 0;
for (const group of groups) {
  const head = group[0];
  if (!head || (filter && !head.name.includes(filter))) continue;
  const originals = new Map<string, string>();
  try {
    for (const m of group) {
      const src = originals.get(m.file) ?? readFileSync(m.file, 'utf8');
      originals.set(m.file, src);
      const current = readFileSync(m.file, 'utf8');
      if (!current.includes(m.find)) throw new Error(`the variant "${m.name}" no longer matches ${m.file}; update it`);
      writeFileSync(m.file, current.replace(m.find, m.replace));
    }
    const r = spawnSync('npx', ['vitest', 'run', ...head.tests], { encoding: 'utf8', env: process.env });
    const caught = r.status !== 0;
    const failed = /Tests\s+(.*)/.exec(r.stdout)?.[1] ?? '';
    const why = (r.stdout + r.stderr).split('\n').find((l) => /^(AssertionError|Error|\w+Error):/.test(l.trim())) ?? '';
    process.stdout.write(`${caught ? 'CAUGHT' : 'MISSED'}  ${head.name}\n        ${head.tests.join(' ')}: ${failed.trim()}\n        ${why.trim().slice(0, 160)}\n`);
    if (!caught) missed++;
  } finally {
    for (const [file, src] of originals) writeFileSync(file, src);
  }
}
process.exitCode = missed ? 1 : 0;
