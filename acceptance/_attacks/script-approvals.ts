// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import { restDriver } from '../../tests/src/drivers.ts';
import { OWNER, P, USER, account, as, fresh } from '../_support/platform.ts';
import { firstPage, project } from '../_support/sites.ts';
import { C, R, approvalOf, call, done, many } from '../_support/steps.ts';

const CREDENTIAL = /pss_|"(token|connectionToken|feedToken)":"[^"]/;

const checks: AttackChecks = {
  "a script's sensitive call waits for the viewing User, the script cannot approve it, and the approved call runs once": async ({ h, expect }) => {
    const s = await done(
      expect,
      account(h, OWNER),
      P.ScriptCreate,
      { name: fresh('cleaner'), source: 'app.ready();', scopes: ['contacts.view', 'contacts.edit', 'approvals.view', 'approvals.edit'], hosts: [], slots: [] },
      "publishing a script that may edit Contacts and decide approvals",
    );
    try {
      const tag = fresh('script-del').replace(/[^a-z0-9-]/gi, '-');
      const ids = await many(h, expect, 21, (i) => ({ firstName: `Gone${i}`, lastName: tag }), 'Acme', [tag]);
      const sam = as(h, USER);
      const asked = await call(sam, P.ScriptToolCall, { scriptId: s.id, name: R.BulkStart.name, input: { kind: 'contact', selection: { ids }, action: { type: 'delete' } } });
      const approvalId = approvalOf(expect, asked, "the script deleting 21 Contacts by id while Sam's tab runs it");
      const listed = await done(expect, sam, P.ApprovalList, {}, "Sam's Approvals");
      expect.ok(JSON.stringify(listed).includes(approvalId), `the request is in Sam's Approvals: ${JSON.stringify(listed).slice(0, 300)}`);

      const self = await call(sam, P.ScriptToolCall, { scriptId: s.id, name: R.ApprovalDecide.name, input: { id: approvalId, decision: 'approve' } });
      expect.ok(!self.ok && self.error.code === 'forbidden', `the script approving its own request is forbidden: ${JSON.stringify(self).slice(0, 300)}`);
      const still = await done(expect, sam, R.ApprovalGet, { id: approvalId }, 'reading the request');
      expect.equal(still.status, 'waiting', 'the request still waits');
      for (const id of ids.slice(0, 3)) expect.ok((await call(sam, C.ContactGet, { id })).ok, 'nothing is deleted');

      await done(expect, sam, R.ApprovalDecide, { id: approvalId, decision: 'approve' }, 'Sam approving it himself');
      const ran = await call(sam, P.ScriptToolCall, { scriptId: s.id, name: R.BulkStart.name, input: { kind: 'contact', selection: { ids }, action: { type: 'delete' } } }, { approvalId });
      expect.ok(ran.ok, `the same call with the approval runs: ${JSON.stringify(ran).slice(0, 300)}`);
      const again = await call(sam, P.ScriptToolCall, { scriptId: s.id, name: R.BulkStart.name, input: { kind: 'contact', selection: { ids }, action: { type: 'delete' } } }, { approvalId });
      expect.ok(!again.ok, `a second use of the approval is refused: ${JSON.stringify(again).slice(0, 300)}`);
    } finally {
      await done(expect, account(h, OWNER), P.ScriptSwitches, { id: s.id, on: false }, 'turning the script off');
    }
  },
  "a script given view scopes alone is refused every tool that answers a credential, and the same User's own call still answers it": async ({ h, expect }) => {
    const host = `chat-${randomUUID().slice(0, 6)}.vendor.example`;
    const s = await done(
      expect,
      account(h, OWNER),
      P.ScriptCreate,
      { name: fresh('viewer'), source: 'app.ready();', scopes: ['sites.view', 'contacts.view', 'conversations.view'], hosts: [host], slots: [] },
      'publishing a script that may only view Sites, Contacts and Conversations',
    );
    try {
      const sam = as(h, USER);
      const site = await project(h, expect, 'website', 'Script target');
      const pageId = firstPage(site).id;
      const credentials: { name: string; input: Record<string, unknown> }[] = [
        { name: 'sites.editor.open', input: { projectId: site.id, pageId } },
        { name: 'live-updates.token', input: {} },
        { name: 'calls.softphone-token', input: {} },
      ];
      for (const c of credentials) {
        const through = await call(sam, P.ScriptToolCall, { scriptId: s.id, name: c.name, input: c.input });
        const said = JSON.stringify(through);
        expect.ok(!through.ok && through.error.code === 'forbidden', `the script calling ${c.name} through the app is forbidden: ${said.slice(0, 400)}`);
        expect.ok(!CREDENTIAL.test(said), `no credential reaches the script from ${c.name}: ${said.slice(0, 400)}`);
        const own = await sam.call(c.name, c.input);
        expect.ok(own.ok, `Sam's own ${c.name} still answers: ${JSON.stringify(own).slice(0, 400)}`);
      }
      const direct = await call(sam, P.ScriptToolCall, { scriptId: s.id, name: 'sites.pages.update', input: { projectId: site.id, pageId } });
      expect.ok(!direct.ok && direct.error.code === 'forbidden', `the script editing a page is outside its scopes: ${JSON.stringify(direct).slice(0, 300)}`);
    } finally {
      await done(expect, account(h, OWNER), P.ScriptSwitches, { id: s.id, on: false }, 'turning the script off');
    }
  },
  "a script gets an identity assertion for itself alone, to a host it lists": async ({ h, expect }) => {
    const host = `chat-${randomUUID().slice(0, 6)}.vendor.example`;
    const make = (name: string) =>
      done(expect, account(h, OWNER), P.ScriptCreate, { name: fresh(name), source: 'app.ready();', scopes: ['contacts.view'], hosts: [host], slots: [] }, `publishing the script '${name}'`);
    const s = await make('identity');
    const other = await make('another');
    try {
      const sam = as(h, USER);
      const assert = (input: Record<string, unknown>) => call(sam, P.ScriptToolCall, { scriptId: s.id, name: 'scripts.identity.assert', input });
      const own = await assert({ scriptId: s.id, host });
      expect.ok(own.ok && CREDENTIAL.test(JSON.stringify(own)), `its own id, to a host it lists, answers an assertion: ${JSON.stringify(own).slice(0, 300)}`);
      const assertion = JSON.stringify(own).match(/"token":"([^"]+)"/)?.[1] ?? '';
      const bearing = restDriver({ registry: h.registry, client: h.client, fetch: h.fetch, host: h.world.brand('Harbor Digital').host, subAccountId: h.world.subAccount('Acme').id, token: () => Promise.resolve(assertion) });
      for (const [tool, input] of [['contacts.list', {}], ['live-updates.token', {}], ['scripts.identity.assert', { scriptId: s.id, host }]] as const) {
        const used = await bearing.call(tool, input);
        expect.ok(!used.ok && ['unauthenticated', 'forbidden'].includes(used.error.code), `the assertion used as a bearer token is refused for ${tool}: ${JSON.stringify(used).slice(0, 300)}`);
      }
      const theirs = await assert({ scriptId: other.id, host });
      expect.ok(!theirs.ok && theirs.error.code === 'forbidden', `another script's id is forbidden: ${JSON.stringify(theirs).slice(0, 300)}`);
      expect.ok(!CREDENTIAL.test(JSON.stringify(theirs)), `no assertion for another script: ${JSON.stringify(theirs).slice(0, 300)}`);
      const unlisted = await assert({ scriptId: s.id, host: `other-${randomUUID().slice(0, 6)}.vendor.example` });
      expect.ok(!unlisted.ok && unlisted.error.code === 'invalid_input', `a host it does not list is invalid input: ${JSON.stringify(unlisted).slice(0, 300)}`);
      expect.ok(!CREDENTIAL.test(JSON.stringify(unlisted)), `no assertion for a host it does not list: ${JSON.stringify(unlisted).slice(0, 300)}`);
    } finally {
      for (const id of [s.id, other.id]) await done(expect, account(h, OWNER), P.ScriptSwitches, { id, on: false }, 'turning the script off');
    }
  },
};

export default checks;
