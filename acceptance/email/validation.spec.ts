// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { E, LOG_TOOLS, MARKETING_TOOLS, SENDER_TOOLS, emails, marketingReady, sender } from '../_support/email.ts';
import { fake } from '../_support/fakes.ts';
import { attentionMentions } from '../_support/money.ts';
import { ADMIN, R, ada, bob, call, cast, done, forbidden, many, mentions, poll, rest, runBulk, waitJob, ident } from '../_support/steps.ts';
import { withEmptyWallet } from '../_support/wallet.ts';

async function checksOn(h: Harness, expect: Expect): Promise<void> {
  const hello = await sender(h, expect);
  await marketingReady(h, expect);
  await done(expect, rest(h, ADMIN), E.SenderUpdate, { id: hello.id, default: 'sub-account' }, 'hello@acme.example is the default sender');
  await done(expect, rest(h, ADMIN), E.ValidationSettingsUpdate, { enabled: true }, 'address checks are on');
}

async function bulkEmail(h: Harness, expect: Expect, ids: string[]) {
  return runBulk(expect, rest(h, ADMIN), { kind: 'contact', selection: { ids }, action: { type: 'send', channel: 'email', subject: `Spring news ${Date.now()}`, body: 'Our spring news' } }, 'a bulk email');
}

const checksOf = (h: Harness, address: string) => fake(h, 'validation').checked.filter((c) => c.address === address).length;

const BULK = [...SENDER_TOOLS, ...MARKETING_TOOLS, ...LOG_TOOLS, 'email-senders.update', 'contacts.create', 'records.bulk.start', 'records.bulk.get'];

export const uses: BindingFile['uses'] = {
  'email.validation.ac1': [...BULK],
  'email.validation.ac2': [...BULK, 'wallet.usage.list'],
  'email.validation.ac3': [],
  'email.validation.ac5': [...BULK],
  'email.validation.ac4': [...BULK, 'needs-attention.list'],
  'email.validation.ac6': [...SENDER_TOOLS, ...MARKETING_TOOLS, 'email-senders.update'],
};

export default {
  'email.validation.ac4': async ({ h, expect }) => {
    await checksOn(h, expect);
    const ids = await many(h, expect, 200);
    await withEmptyWallet(h, async () => {
      const d = rest(h, ADMIN);
      const started = await done(expect, d, R.BulkStart, { kind: 'contact', selection: { ids }, action: { type: 'send', channel: 'email', subject: `Spring news ${Date.now()}`, body: 'Our spring news' } }, 'a bulk email to 200 Contacts');
      const job = await waitJob(expect, d, started.id, (j) => j.status === 'waiting' || j.status === 'finished');
      expect.equal({ status: job.status, waitingFor: job.waitingFor?.kind }, { status: 'waiting', waitingFor: 'wallet' }, 'the send waits on the Wallet');
      await attentionMentions(expect, h, ADMIN, ['wallet', 'check'], 'Needs attention says the Wallet cannot cover the checks', 'Acme');
    });
  },
  'email.validation.ac6': async ({ h, expect }) => {
    await checksOn(h, expect);
    const addresses = ['first', 'second', 'third'].map((n) => ident(h, `${n}.check@example.com`));
    const asked = fake(h, 'validation').checked.length;
    const acme = h.world.subAccount('Acme').id;
    const usage = async () => (await h.pools.migrator.query<{ n: number }>('SELECT count(*)::int AS n FROM wallet.usage_event WHERE sub_account_id = $1', [acme])).rows[0]?.n ?? 0;
    const before = await usage();
    await withEmptyWallet(h, async () => {
      const out = await call(rest(h, ADMIN), E.ValidationRun, { addresses });
      expect.ok(!out.ok, `checking three addresses is refused: ${JSON.stringify(out.ok ? out.data : out.error)}`);
      mentions(expect, out.ok ? '' : out.error.message, ['wallet'], "with the Wallet's reason");
    });
    expect.equal(fake(h, 'validation').checked.length - asked, 0, 'the validation provider is not asked');
    expect.equal(await usage(), before, 'and nothing is charged');
  },
  'email.validation.ac1': async ({ h, expect }) => {
    await checksOn(h, expect);
    const a = await ada(h, expect);
    const cy = await cast(h, expect, 'Cy');
    const before = { ada: checksOf(h, ident(h, 'ada@example.com')), cy: checksOf(h, ident(h, 'cy@example.com')) };
    await bulkEmail(h, expect, [a.id, cy.id]);
    expect.equal(checksOf(h, ident(h, 'ada@example.com')), before.ada + 1, "Ada's address is checked first");
    expect.equal(checksOf(h, ident(h, 'cy@example.com')), before.cy + 1, "Cy's address is checked first");
    const row = await poll(async () => (await emails(h, expect, ident(h, 'cy@example.com'))).find((e) => e.validation !== null) ?? null, "Cy's email with its check");
    expect.ok(row.validation?.result === 'valid' && row.validation.checkedAt.length > 0, "Cy's email shows the result and its date");
  },
  'email.validation.ac2': async ({ h, expect }) => {
    await checksOn(h, expect);
    fake(h, 'validation').set(ident(h, 'bob@example.com'), 'invalid');
    const b = await bob(h, expect);
    const mark = fake(h, 'email').sent.length;
    const job = await bulkEmail(h, expect, [b.id]);
    const results = (await done(expect, rest(h, ADMIN), R.BulkGet, { id: job.id, results: true }, 'reading the job')).results ?? [];
    const result = results.find((r) => r.recordId === b.id);
    expect.ok(result?.outcome === 'skipped' && /invalid/i.test(result.reason ?? ''), `Bob is skipped with the reason: ${JSON.stringify(result)}`);
    expect.equal(fake(h, 'email').sent.slice(mark).filter((m) => m.to.includes(ident(h, 'bob@example.com'))), [], 'nothing is sent to Bob');
    const usage = JSON.stringify(expect.done(await rest(h, 'Owner of Harbor', 'Acme').call('wallet.usage.list', {}), 'reading Wallet usage')).toLowerCase();
    expect.ok(usage.includes('validation'), 'the Wallet is charged for the check');
  },
  'email.validation.ac3': async ({ h, expect }) => {
    forbidden(expect, await call(rest(h, 'Sam'), E.ValidationSettingsUpdate, { enabled: true }), 'a User without manage settings in Email turns checks on');
  },
  'email.validation.ac5': async ({ h, expect }) => {
    await checksOn(h, expect);
    const a = await ada(h, expect);
    await done(expect, rest(h, ADMIN), E.ValidationRun, { addresses: [ident(h, 'ada@example.com')] }, "Ada's email is checked");
    const before = checksOf(h, ident(h, 'ada@example.com'));
    await bulkEmail(h, expect, [a.id]);
    expect.equal(checksOf(h, ident(h, 'ada@example.com')), before, 'her address is not checked or charged again');
  },
} satisfies Bindings;
