// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import * as C from '../contracts/contacts.ts';
import { lacking, sub } from '../_support/platform.ts';
import { ada, call, cast, done, shaped, withRole } from '../_support/steps.ts';

const cli = (h: Parameters<typeof sub>[0], who = 'Sam', subAccount = 'Acme') => h.as(who, { subAccount }).driver('cli');

export const uses: BindingFile['uses'] = {
  'platform.cli.use.ac2': ['contacts.create', 'contacts.delete', 'contacts.get'],
  'platform.cli.use.ac4': ['contacts.create', 'contacts.get'],
};

export default {
  'platform.cli.use.ac3': async ({ h, expect }) => {
    const d = h.as('Sam', { subAccount: 'Acme', keepSession: true }).driver('cli');
    shaped(expect, C.ContactList, await call(d, C.ContactList, { limit: 1 }), 'Sam listing Contacts while signed in');
    const before = await h.pools.migrator.query<{ n: string }>('SELECT count(*)::text AS n FROM activity_log');
    await h.clock.advance(24 * 3_600_000);
    const outcome = await call(d, C.ContactList, { limit: 1 });
    expect.refused(outcome, 'unauthenticated', 'listing Contacts once his CLI session has expired');
    expect.ok(!outcome.ok && /sign in/i.test(outcome.error.message), `the error tells him to sign in again: ${JSON.stringify(outcome)}`);
    const after = await h.pools.migrator.query<{ n: string }>('SELECT count(*)::text AS n FROM activity_log');
    expect.equal(after.rows[0]?.n, before.rows[0]?.n, 'nothing else happens');
  },
  'platform.cli.use.ac1': async ({ h, expect }) => {
    const listed = shaped(expect, C.ContactList, await call(cli(h), C.ContactList, { limit: 20 }), 'Sam listing Contacts as JSON through the CLI');
    expect.ok(listed.contacts.length > 0, "Acme's Contacts are printed as JSON");
  },

  'platform.cli.use.ac2': async ({ h, expect }) => {
    const a = await ada(h, expect);
    await withRole(h, 'Sam', lacking('contacts', ['delete']), async () => {
      const viaCli = await call(cli(h), C.ContactDelete, { id: a.id });
      const viaWeb = await call(h.as('Sam', { subAccount: 'Acme' }).driver('rest'), C.ContactDelete, { id: a.id });
      expect.refused(viaCli, 'forbidden', 'deleting Ada through the CLI');
      expect.equal(!viaCli.ok && viaCli.error.message, !viaWeb.ok && viaWeb.error.message, 'the same error the web app gives');
    });
    expect.equal((await done(expect, h.as('Acme Admin', { subAccount: 'Acme' }).driver('rest'), C.ContactGet, { id: a.id }, 'reading Ada')).deletedAt, null, 'Ada is unchanged');
  },

  'platform.cli.use.ac4': async ({ h, expect }) => {
    const zygmunt = await cast(h, expect, 'Zygmunt');
    expect.refused(await call(cli(h), C.ContactGet, { id: zygmunt.id }), 'not_found', 'Sam getting Zygmunt by id through the CLI');
  },

  'platform.cli.use.ac5': async ({ h, expect }) => {
    const email = `cli-${Date.now()}@example.com`;
    const operationId = `cli-${Date.now()}`;
    const d = cli(h);
    await d.call(C.ContactCreate.name, { firstName: 'Cli', email }, { operationId, loseFirstReply: true });
    const retried = expect.done<{ id: string }>(await d.call(C.ContactCreate.name, { firstName: 'Cli', email }, { operationId }), 'the retry');
    const found = await done(expect, h.as('Acme Admin', { subAccount: 'Acme' }).driver('rest'), C.ContactList, { filter: { field: 'email', op: 'is', value: email } }, 'finding it');
    expect.equal(found.count, 1, 'one Contact exists');
    expect.equal(found.contacts[0]?.id, retried.id, 'the retry prints the saved result');
  },
} satisfies Bindings;
