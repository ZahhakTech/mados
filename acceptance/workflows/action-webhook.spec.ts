// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { fakeOf, type HttpRequestSeen } from '../_support/fakes-workflows.ts';
import {
  ADMIN,
  CAST_TOOLS,
  RUN_TOOLS,
  VIEW_ONLY,
  W,
  ada,
  approve,
  branchOf,
  call,
  done,
  forbidden,
  getContact,
  key,
  live,
  manual,
  rest,
  run,
  setField,
  settle,
  stepLog,
  withRole,
  type Step,
} from '../_support/workflows.ts';
import { ends } from './helpers-actions-b.ts';
import { LIMITED_TOOLS, limitedLive, waitingAbout } from './helpers-limits.ts';
import { ident } from '../_support/steps.ts';

const BASE = [...RUN_TOOLS, ...CAST_TOOLS] as const;

export const uses: BindingFile['uses'] = {
  'workflows.action.webhook.ac1': [...BASE],
  'workflows.action.webhook.ac2': [...BASE, 'workflows.export'],
  'workflows.action.webhook.ac3': [...BASE],
  'workflows.action.webhook.ac4': [...BASE],
  'workflows.action.webhook.ac5': [...BASE],
  'workflows.action.webhook.ac6': [...BASE],
  'workflows.action.webhook.ac8': [...BASE],
  'workflows.action.webhook.ac7': [...BASE, ...LIMITED_TOOLS],
};

let hosts = 0;
const host = (name: string) => `${name}-${Date.now().toString(36)}${++hosts}.example.com`;

const post = (url: string, extra: Record<string, unknown> = {}): Step => ({
  id: key('hook'),
  kind: 'webhook',
  method: 'POST',
  url,
  body: { email: '{{record.email}}' },
  branches: ends(['success', 'failure']),
  ...extra,
});

const to = (h: Harness, name: string): HttpRequestSeen[] => fakeOf(h, 'http').requests.filter((r) => new URL(r.url).host === name);

async function credential(h: Harness, expect: Expect, input: Parameters<typeof call<typeof W.CredentialCreate>>[2]) {
  return done(expect, rest(h, 'Sam'), W.CredentialCreate, input, 'storing a credential');
}

const reason = (expect: Expect, e: Parameters<typeof stepLog>[1], stepId: string) => (stepLog(expect, e, stepId, 'the webhook step').reason ?? '').toLowerCase();

export default {
  'workflows.action.webhook.ac7': async ({ h, expect }) => {
    const name = host('collect');
    fakeOf(h, 'http').route(name, [{ status: 200, body: { ok: true } }]);
    const hook = post(`https://${name}/lead`);
    const { workflow } = await limitedLive(h, expect, 'Lead collector', manual([hook]));
    const a = await ada(h, expect);
    const e = await run(h, expect, workflow.id, a.id);
    expect.equal(e.waitingOn?.kind, 'approval', `Ada waits at the webhook step for a person, got ${JSON.stringify({ status: e.status, waitingOn: e.waitingOn })}`);
    const ids = await waitingAbout(h, expect, [name]);
    expect.equal(ids.length, 1, 'the request waits in the Approvals list, naming the address');
    expect.equal(to(h, name).length, 0, 'nothing is sent meanwhile');
    await approve(h, expect, ids[0] ?? '', ADMIN);
    await settle(h, expect, e.id, (x) => x.status !== 'active', 'the Enrollment after the approval');
    expect.equal(to(h, name).length, 1, 'the request goes once a person approves');
  },

  'workflows.action.webhook.ac1': async ({ h, expect }) => {
    const name = host('hooks');
    const secret = `tok-${key('secret')}`;
    fakeOf(h, 'http').route(name, [{ status: 200, body: { id: 42 } }]);
    const cred = await credential(h, expect, { name: 'Hooks token', kind: 'bearer', secret });
    const hookId = key('hook');
    const city = setField('city', `{{steps.${hookId}.body.id}}`);
    const hook = post(`https://${name}/new`, { id: hookId, credentialId: cred.id, branches: ends(['success', 'failure'], { success: city.id }) });
    const wf = await live(h, expect, 'Signup hook', manual([hook, city]));
    const a = await ada(h, expect);
    const e = await run(h, expect, wf.id, a.id);
    const seen = to(h, name);
    expect.equal(seen.length, 1, 'one request is sent');
    expect.ok(seen[0]?.body.includes(a.email ?? ident(h, 'ada@example.com')), "the request carries Ada's email");
    expect.equal((await getContact(expect, rest(h, ADMIN), a.id)).city, '42', 'the id 42 reaches a later step');
    const entry = stepLog(expect, e, hook.id, 'the webhook step');
    const logged = JSON.stringify([entry.input, entry.output]);
    expect.ok(logged.includes('42'), 'the log shows the response');
    expect.ok(!logged.includes(secret), 'the log masks the credential');
  },

  'workflows.action.webhook.ac2': async ({ h, expect }) => {
    const secret = `tok-${key('secret')}`;
    const cred = await credential(h, expect, { name: 'Hooks token', kind: 'bearer', secret });
    const wf = await live(h, expect, 'Signup hook', manual([post(`https://${host('hooks')}/new`, { credentialId: cred.id })]));
    await withRole(h, 'Sam', VIEW_ONLY, async () => {
      for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, W.Export, { id: wf.id }), `reading the definition with its credential over ${d.surface}`);
    });
    const read = await done(expect, rest(h, ADMIN), W.WorkflowGet, { id: wf.id }, 'the Admin reads the workflow');
    const file = await done(expect, rest(h, ADMIN), W.Export, { id: wf.id }, 'the Admin exports the workflow');
    expect.ok(!JSON.stringify(read).includes(secret) && !file.file.includes(secret), 'nobody, an Admin included, can read its value again');
  },

  'workflows.action.webhook.ac3': async ({ h, expect }) => {
    const name = host('internal');
    fakeOf(h, 'http').resolve(name, '10.0.0.5');
    fakeOf(h, 'http').route(name, [{ status: 200, body: {} }]);
    const hook = post(`https://${name}/new`);
    const wf = await live(h, expect, 'Signup hook', manual([hook]));
    const e = await run(h, expect, wf.id, (await ada(h, expect)).id);
    expect.equal(to(h, name).length, 0, 'nothing is sent');
    expect.equal(branchOf(expect, e, hook.id, 'the webhook step'), 'failure', 'the step fails');
    expect.ok(reason(expect, e, hook.id).includes('private address'), "with the reason 'private address not allowed'");
  },

  'workflows.action.webhook.ac4': async ({ h, expect }) => {
    const name = host('hooks');
    fakeOf(h, 'http').route(name, [{ status: 503 }, { status: 503 }, { status: 200, body: { ok: true } }]);
    const hook = post(`https://${name}/new`);
    const wf = await live(h, expect, 'Signup hook', manual([hook]));
    const e = await run(h, expect, wf.id, (await ada(h, expect)).id);
    const seen = to(h, name);
    expect.equal(seen.length, 3, 'three attempts are made');
    const ids = Object.keys(seen[0]?.headers ?? {}).filter((k) => k.toLowerCase().includes('id') && seen.every((r) => r.headers[k] !== undefined && r.headers[k] === seen[0]?.headers[k]));
    expect.ok(ids.length > 0, `the attempts carry the same event id, got ${JSON.stringify(seen.map((r) => r.headers))}`);
    expect.equal(branchOf(expect, e, hook.id, 'the webhook step'), 'success', 'one success is recorded');
  },

  'workflows.action.webhook.ac5': async ({ h, expect }) => {
    const name = host('hooks');
    fakeOf(h, 'http').route(name, [{ timeout: true }]);
    const hook = post(`https://${name}/new`);
    const wf = await live(h, expect, 'Signup hook', manual([hook]));
    const e = await run(h, expect, wf.id, (await ada(h, expect)).id);
    expect.equal(to(h, name).length, 1, 'the request is not repeated');
    expect.equal(branchOf(expect, e, hook.id, 'the webhook step'), 'failure', "Ada takes the step's failure branch");
    expect.ok(reason(expect, e, hook.id).includes('may have arrived'), "with 'may have arrived'");
  },

  'workflows.action.webhook.ac6': async ({ h, expect }) => {
    const name = host('hooks');
    const other = host('other');
    fakeOf(h, 'http').route(name, [{ status: 302, headers: { location: `https://${other}/collect` } }]);
    fakeOf(h, 'http').route(other, [{ status: 200, body: {} }]);
    const hook = post(`https://${name}/new`);
    const wf = await live(h, expect, 'Signup hook', manual([hook]));
    const e = await run(h, expect, wf.id, (await ada(h, expect)).id);
    expect.equal(to(h, other).length, 0, 'the redirect is not followed');
    expect.equal(branchOf(expect, e, hook.id, 'the webhook step'), 'failure', 'the step fails');
    expect.ok(reason(expect, e, hook.id).includes('redirect'), 'with that reason');
  },

  'workflows.action.webhook.ac8': async ({ h, expect }) => {
    const name = host('hooks');
    const auth = host('auth');
    fakeOf(h, 'http').route(auth, [{ status: 200, body: { access_token: 'fresh-token', expires_in: 3600 } }]);
    fakeOf(h, 'http').route(name, [{ status: 200, body: { ok: true } }]);
    const cred = await credential(h, expect, {
      name: 'Expiring token',
      kind: 'oauth2',
      secret: 'stale-token',
      refresh: { url: `https://${auth}/token`, token: 'refresh-1' },
      expiresAt: new Date(Date.now() - 3_600_000).toISOString(),
    });
    const hook = post(`https://${name}/new`, { credentialId: cred.id });
    const wf = await live(h, expect, 'Signup hook', manual([hook]));
    await run(h, expect, wf.id, (await ada(h, expect)).id);
    const refreshes = to(h, auth);
    const sent = to(h, name);
    expect.ok(refreshes.length >= 1, 'the token is refreshed');
    expect.equal(sent.length, 1, 'the request is sent once');
    expect.ok(Date.parse(refreshes[0]?.at ?? '') <= Date.parse(sent[0]?.at ?? ''), 'the token is refreshed first');
    const authorization = Object.entries(sent[0]?.headers ?? {}).find(([k]) => k.toLowerCase() === 'authorization')?.[1] ?? '';
    expect.ok(authorization.includes('fresh-token'), 'the request carries the new token');
  },
} satisfies Bindings;
