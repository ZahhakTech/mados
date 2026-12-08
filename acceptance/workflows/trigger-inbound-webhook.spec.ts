// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHmac } from 'node:crypto';
import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import {
  C,
  R,
  USER,
  VIEW_ONLY,
  W,
  ada,
  call,
  done,
  enrolled,
  entries,
  forbidden,
  get,
  key,
  rest,
  trigger,
  withRole,
  type As,
  type Workflow,
} from '../_support/workflows.ts';
import { allEnrollments, handed, listening, quiet } from './helpers-triggers.ts';
import { ident } from '../_support/steps.ts';

const T = W.TRIGGERS;
const LISTEN = ['workflows.create', 'workflows.get', 'workflows.publish', 'workflows.enrollments.list', 'workflows.enrollments.get'];

interface Hook {
  workflow: Workflow;
  triggerId: string;
  url: string;
}

async function signupSync(h: Harness, expect: Expect, options: { mayAddContacts?: boolean; requireSignature?: boolean } = {}, as: As = {}): Promise<Hook> {
  const spec = trigger(T.inboundWebhook, { mapping: { email: 'email' }, keep: ['plan'], mayAddContacts: options.mayAddContacts ?? false, requireSignature: options.requireSignature ?? false });
  const workflow = await listening(h, expect, 'Signup sync', spec, undefined, as);
  const read = await get(h, expect, workflow.id, as.who ?? USER, as.subAccount === undefined ? 'Acme' : as.subAccount);
  const url = read.inboundWebhooks.find((w) => w.triggerId === spec.id)?.url;
  if (!url) throw new Error('the editor sees no inbound webhook address');
  return { workflow, triggerId: spec.id, url };
}

async function post(h: Harness, url: string, body: string, headers: Record<string, string> = {}): Promise<number> {
  const response = await h.fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body });
  return response.status;
}

function sign(secret: string, body: string): string {
  return createHmac('sha256', secret).update(body).digest('hex');
}

export const uses: BindingFile['uses'] = {
  'workflows.trigger.inbound-webhook.ac1': [...LISTEN, 'contacts.create'],
  'workflows.trigger.inbound-webhook.ac2': [...LISTEN],
  'workflows.trigger.inbound-webhook.ac3': [...LISTEN],
  'workflows.trigger.inbound-webhook.ac4': [...LISTEN, 'contacts.create'],
  'workflows.trigger.inbound-webhook.ac5': [...LISTEN, 'contacts.get'],
  'workflows.trigger.inbound-webhook.ac6': [...LISTEN, 'contacts.create', 'records.tags.add'],
  'workflows.trigger.inbound-webhook.ac7': [...LISTEN, 'contacts.create'],
  'workflows.trigger.inbound-webhook.ac8': [...LISTEN, 'contacts.create', 'contacts.get'],
};

export default {
  'workflows.trigger.inbound-webhook.ac1': async ({ h, expect }) => {
    const hook = await signupSync(h, expect);
    const email = `ada-${key('w')}@example.com`;
    const a = await ada(h, expect, { email });
    expect.equal(await post(h, hook.url, JSON.stringify({ email, plan: 'gold' })), 200, 'the request is accepted');
    const e = await enrolled(h, expect, hook.workflow.id, a.id, 'Ada enrolled by the request');
    await handed(h, expect, e.id, ['gold'], "the kept value 'plan'");
  },

  'workflows.trigger.inbound-webhook.ac2': async ({ h, expect }) => {
    const hook = await signupSync(h, expect);
    await withRole(h, USER, VIEW_ONLY, async () => {
      const seen = await get(h, expect, hook.workflow.id);
      expect.equal(seen.inboundWebhooks.find((w) => w.triggerId === hook.triggerId)?.url ?? null, null, 'the address stays hidden from a Role without edit');
      forbidden(expect, await call(rest(h, USER), W.InboundRotate, { workflowId: hook.workflow.id, triggerId: hook.triggerId }), 'rotating without edit in Workflows');
    });
    const after = await get(h, expect, hook.workflow.id);
    expect.equal(after.inboundWebhooks.find((w) => w.triggerId === hook.triggerId)?.url, hook.url, 'the address was not rotated');
  },

  'workflows.trigger.inbound-webhook.ac3': async ({ h, expect }) => {
    const hook = await signupSync(h, expect);
    expect.equal(await post(h, hook.url, '{"email": "ada@example.com", plan: '), 400, 'broken JSON is answered with 400');
    await quiet(3_000);
    expect.equal((await allEnrollments(h, expect, hook.workflow.id)).length, 0, 'nobody is enrolled');
  },

  'workflows.trigger.inbound-webhook.ac4': async ({ h, expect }) => {
    const hook = await signupSync(h, expect, { requireSignature: true });
    const rotated = await done(expect, rest(h, USER), W.InboundRotate, { workflowId: hook.workflow.id, triggerId: hook.triggerId }, 'rotating to get the signing secret');
    if (!rotated.secret) throw new Error('a signed trigger gave no secret');
    const email = `ada-${key('w')}@example.com`;
    await ada(h, expect, { email });
    const body = JSON.stringify({ email, plan: 'gold' });
    expect.equal(await post(h, rotated.url, body, { [W.SIGNATURE_HEADER]: sign('not-the-secret', body) }), 401, 'a wrong signature is answered with 401');
    await quiet(3_000);
    expect.equal((await allEnrollments(h, expect, hook.workflow.id)).length, 0, 'nobody is enrolled');
  },

  'workflows.trigger.inbound-webhook.ac5': async ({ h, expect }) => {
    const hook = await signupSync(h, expect, { mayAddContacts: true });
    const email = `newcomer-${key('w')}@example.com`;
    expect.equal(await post(h, hook.url, JSON.stringify({ email, plan: 'silver' })), 200, 'the request is accepted');
    const started = await (async () => {
      for (let i = 0; i < 300; i++) {
        const list = await allEnrollments(h, expect, hook.workflow.id);
        if (list[0]) return list[0];
        await quiet(100);
      }
      throw new Error('timed out waiting for the new Contact to be enrolled');
    })();
    const contact = await done(expect, rest(h, USER), C.ContactGet, { id: started.record?.id ?? '' }, 'reading the added Contact');
    expect.equal(contact.email, email, 'a Contact is added with that email and enrolled');
    const first = (await entries(h, contact.id))[0];
    expect.ok(first?.principalKind.startsWith('workflow') && first.principalId === hook.workflow.id, `the Activity log names the workflow's trigger, got ${JSON.stringify(first)}`);
  },

  'workflows.trigger.inbound-webhook.ac6': async ({ h, expect }) => {
    const hook = await signupSync(h, expect);
    const other = await listening(h, expect, 'VIP welcome', trigger(T.tagAdded, { tag: 'vip' }));
    const body = JSON.stringify({ email: 'nobody@example.com' });
    let limited = false;
    for (let round = 0; round < 40 && !limited; round++) {
      const statuses = await Promise.all(Array.from({ length: 25 }, () => post(h, hook.url, body)));
      limited = statuses.includes(429);
    }
    expect.ok(limited, 'requests over the rate limit are answered with 429');
    const a = await ada(h, expect);
    await done(expect, rest(h, USER), R.TagsAdd, { recordId: a.id, tags: ['vip'] }, 'Sam adds vip to Ada');
    await enrolled(h, expect, other.id, a.id, "Acme's other triggers carry on");
  },

  'workflows.trigger.inbound-webhook.ac7': async ({ h, expect }) => {
    const hook = await signupSync(h, expect);
    const rotated = await done(expect, rest(h, USER), W.InboundRotate, { workflowId: hook.workflow.id, triggerId: hook.triggerId }, 'rotating the address');
    expect.ok(rotated.url !== hook.url, 'the address changes');
    const email = `ada-${key('w')}@example.com`;
    await ada(h, expect, { email });
    expect.equal(await post(h, hook.url, JSON.stringify({ email, plan: 'gold' })), 404, 'the old address answers 404');
    await quiet(3_000);
    expect.equal((await allEnrollments(h, expect, hook.workflow.id)).length, 0, 'nobody is enrolled');
  },

  'workflows.trigger.inbound-webhook.ac8': async ({ h, expect }) => {
    const acmeAda = await ada(h, expect);
    const birch = { who: 'Birch Admin', subAccount: 'Birch' };
    const hook = await signupSync(h, expect, { mayAddContacts: true }, birch);
    expect.equal(await post(h, hook.url, JSON.stringify({ email: ident(h, 'ada@example.com'), plan: 'gold' })), 200, 'the request is accepted');
    let added: string | null = null;
    for (let i = 0; i < 300 && !added; i++) {
      added = (await allEnrollments(h, expect, hook.workflow.id, birch.who, birch.subAccount))[0]?.record?.id ?? null;
      if (!added) await quiet(100);
    }
    if (!added) throw new Error('timed out waiting for the Birch Contact');
    expect.ok(added !== acmeAda.id, 'a new Contact is enrolled, not Ada of Acme');
    const inBirch = await done(expect, rest(h, birch.who, birch.subAccount), C.ContactGet, { id: added }, 'reading the Contact in Birch');
    expect.equal(inBirch.email, ident(h, 'ada@example.com'), 'the new Contact is in Birch');
    const after = await done(expect, rest(h, USER), C.ContactGet, { id: acmeAda.id }, 'reading Ada in Acme');
    expect.equal(after.version, acmeAda.version, 'Ada in Acme is unchanged');
  },
} satisfies Bindings;
