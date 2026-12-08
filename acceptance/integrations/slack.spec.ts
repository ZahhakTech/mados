// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import * as C from '../contracts/contacts.ts';
import * as I from '../contracts/integrations.ts';
import { ADMIN, BIRCH_ADMIN, USER, as, listedForApproval, platformFake, waits } from '../_support/platform.ts';
import { V } from '../_support/messaging.ts';
import { call, done, forbidden, loggedBy, mentions, refused, ident } from '../_support/steps.ts';
import { W, ada, chain, draft, enrol, get, key, live, poll, settle, stepLog, trigger, type Step } from '../_support/workflows.ts';
import { allEnrollments } from '../workflows/helpers-triggers.ts';
import { attentionMentions } from '../_support/money.ts';

const CHANNELS = ['#sales', '#alerts'];

async function connect(h: Harness, expect: Expect) {
  const { code } = platformFake(h, 'slack').approve('acme-team');
  return done(expect, as(h, ADMIN), I.SlackConnect, { code, channels: CHANNELS }, "connecting 'acme-team'");
}
const disconnect = (h: Harness, expect: Expect, id: string) => done(expect, as(h, ADMIN), I.SlackDisconnect, { id }, 'disconnecting Slack');

const posts = (connectionId: string, channel: string, id = key('slack')): Step => ({ id, kind: 'tool', tool: 'slack.messages.post', input: { connectionId, channel, text: 'New sign-up: {{record.firstName}}' } });
const vip = () => trigger(W.TRIGGERS.tagAdded, { tag: 'vip' });


export const uses: BindingFile['uses'] = {
  'integrations.slack.connect.ac4': ['approvals.list'],
  'integrations.slack.connect.ac8': ['workflows.create', 'workflows.update', 'workflows.get'],
  'integrations.slack.connect.ac10': ['contacts.list', 'conversations.list'],
  'integrations.slack.connect.ac11': ['workflows.create', 'workflows.publish', 'needs-attention.list'],
  'integrations.slack.connect.ac5': ['workflows.create', 'workflows.publish', 'workflows.enrollments.list', 'workflows.enrollments.get'],
  'integrations.slack.connect.ac6': ['workflows.create', 'workflows.publish', 'workflows.enrol', 'workflows.enrollments.get', 'contacts.create'],
  'integrations.slack.connect.ac7': ['workflows.create', 'workflows.publish', 'workflows.enrol', 'workflows.enrollments.get', 'contacts.create', 'needs-attention.list'],
};

export default {
  'integrations.slack.connect.ac1': async ({ h, expect }) => {
    const connection = await connect(h, expect);
    try {
      expect.equal([...connection.channels].sort(), [...CHANNELS].sort(), 'the connection lists both channels');
      expect.ok(!/token|xox/i.test(JSON.stringify(connection)), 'its token never shows again');
      await loggedBy(h, expect, connection.id, ADMIN, 'connecting Slack');
    } finally {
      await disconnect(h, expect, connection.id);
    }
  },

  'integrations.slack.connect.ac2': async ({ h, expect }) => {
    const { code } = platformFake(h, 'slack').approve('acme-team');
    forbidden(expect, await call(as(h, USER), I.SlackConnect, { code, channels: CHANNELS }), 'Sam connecting Slack');
  },

  'integrations.slack.connect.ac3': async ({ h, expect }) => {
    const { error } = platformFake(h, 'slack').cancel();
    const text = refused(expect, await call(as(h, ADMIN), I.SlackConnect, { error, channels: CHANNELS }), 'invalid_input', 'cancelling on Slack\'s approval screen', 'code');
    mentions(expect, text, ['not connected'], 'the screen says Slack was not connected');
  },

  'integrations.slack.connect.ac4': async ({ h, expect }) => {
    const { code } = platformFake(h, 'slack').approve('acme-team');
    const assistant = h.assistant(ADMIN, { subAccount: 'Acme' });
    const id = waits(expect, await call(assistant.driver('mcp'), I.SlackConnect, { code, channels: CHANNELS }), 'the assistant connecting Slack');
    await listedForApproval(h, expect, id);
  },

  'integrations.slack.connect.ac9': async ({ h, expect }) => {
    const connection = await connect(h, expect);
    try {
      const outcome = await call(as(h, BIRCH_ADMIN, 'Birch'), I.SlackPost, { connectionId: connection.id, channel: '#alerts', text: 'From Birch' });
      expect.refused(outcome, 'not_found', "Acme's connection is not offered to Birch");
    } finally {
      await disconnect(h, expect, connection.id);
    }
  },

  'integrations.slack.connect.ac8': async ({ h, expect }) => {
    const connection = await connect(h, expect);
    try {
      const made = await draft(h, expect, 'Welcome series', chain([vip()], [posts(connection.id, '#alerts')]), { who: USER });
      const before = await get(h, expect, made.id);
      const text = refused(expect, await call(as(h, USER), W.WorkflowUpdate, { id: made.id, patch: { steps: [posts(connection.id, '#general')] } }), 'invalid_input', 'adding a step that posts to #general');
      mentions(expect, text, ['#sales', '#alerts'], 'the error names the channels the connection allows');
      expect.equal((await get(h, expect, made.id)).draft, before.draft, 'the draft is unchanged');
    } finally {
      await disconnect(h, expect, connection.id);
    }
  },

  'integrations.slack.connect.ac10': async ({ h, expect }) => {
    const connection = await connect(h, expect);
    try {
      const contacts = () => done(expect, as(h, ADMIN), C.ContactList, { filter: { field: 'email', op: 'is', value: ident(h, 'bob@example.com') } }, 'looking for bob@example.com');
      const conversations = () => done(expect, as(h, ADMIN), V.ConversationList, {}, "Acme's conversations");
      const before = { contacts: (await contacts()).count, conversations: JSON.stringify(await conversations()) };
      const sent = await platformFake(h, 'slack').post('acme-team', '#sales', 'new lead: bob@example.com wants a quote', 'Kim');
      expect.ok(sent.status < 300, 'the message arrives');
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      expect.equal((await contacts()).count, before.contacts, 'no Contact is created or changed');
      expect.ok(!JSON.stringify(await conversations()).includes(ident(h, 'bob@example.com')) && JSON.stringify(await conversations()) === before.conversations, 'nothing reaches Conversations');
    } finally {
      await disconnect(h, expect, connection.id);
    }
  },

  'integrations.slack.connect.ac11': async ({ h, expect }) => {
    const connection = await connect(h, expect);
    await live(h, expect, 'Welcome series', chain([vip()], [posts(connection.id, '#alerts')]), { who: USER });
    const stored = await h.pools.migrator.query<{ token_secret_id: string | null }>('SELECT token_secret_id FROM slack_connections WHERE id = $1', [connection.id]);
    const secretId = stored.rows[0]?.token_secret_id ?? null;
    expect.ok(secretId !== null, 'the connection holds a sealed token');
    await disconnect(h, expect, connection.id);
    const after = await h.pools.migrator.query<{ token_secret_id: string | null }>('SELECT token_secret_id FROM slack_connections WHERE id = $1', [connection.id]);
    expect.equal(after.rows[0]?.token_secret_id ?? null, null, 'the connection no longer names a token');
    const left = await h.pools.migrator.query<{ n: string }>('SELECT count(*)::text AS n FROM secrets.secrets WHERE id = $1', [secretId]);
    expect.equal(left.rows[0]?.n, '0', 'the stored token is deleted');
    await attentionMentions(expect, h, ADMIN, ['Welcome series', 'slack'], "Needs attention names 'Welcome series' as having a Slack step that cannot run", 'Acme');
  },
  'integrations.slack.connect.ac5': async ({ h, expect }) => {
    const connection = await connect(h, expect);
    try {
      const pingId = key('slack');
      const wf = await live(h, expect, 'Team ping', chain([trigger(W.TRIGGERS.slackMessage, { channel: '#sales' })], [{ id: pingId, kind: 'tool', tool: 'slack.messages.post', input: { connectionId: connection.id, channel: '#alerts', text: 'Heard: {{trigger.text}}' } }]), { who: USER });
      const sent = await platformFake(h, 'slack').post('acme-team', '#sales', 'new lead', 'Kim');
      expect.ok(sent.status < 300, 'the message arrives');
      const runs = await poll(async () => {
        const all = await allEnrollments(h, expect, wf.id);
        return all.length ? all : null;
      }, "'Team ping' to start", 20_000);
      expect.equal(runs.length, 1, "'Team ping' starts once");
      expect.equal(runs[0]?.record ?? null, null, 'without a Record');
      const e = await settle(h, expect, runs[0]?.id ?? '', (x) => x.status !== 'active', 'the run');
      expect.ok(JSON.stringify(stepLog(expect, e, pingId, 'the next step').input).includes('new lead'), 'the message text is available to later steps');
    } finally {
      await disconnect(h, expect, connection.id);
    }
  },

  'integrations.slack.connect.ac6': async ({ h, expect }) => {
    const connection = await connect(h, expect);
    try {
      const postId = key('slack');
      const wf = await live(h, expect, 'Welcome series', chain([], [posts(connection.id, '#alerts', postId)]), { who: USER });
      const a = await ada(h, expect);
      const mark = platformFake(h, 'slack').posted.length;
      const e = await settle(h, expect, (await enrol(h, expect, wf.id, a.id)).id, (x) => x.status !== 'active', 'Ada passing the step');
      const toAlerts = platformFake(h, 'slack').posted.slice(mark).filter((p) => p.channel === '#alerts');
      expect.equal(toAlerts.length, 1, 'one message reaches #alerts');
      expect.ok(toAlerts[0]?.text.includes('Ada'), `naming Ada, got ${toAlerts[0]?.text}`);
      expect.ok(JSON.stringify(stepLog(expect, e, postId, 'the Slack step').output).includes(toAlerts[0]?.link ?? '?'), "the step's log holds its link");
    } finally {
      await disconnect(h, expect, connection.id);
    }
  },

  'integrations.slack.connect.ac7': async ({ h, expect }) => {
    const connection = await connect(h, expect);
    try {
      const postId = key('slack');
      const wf = await live(h, expect, 'Welcome series', chain([], [posts(connection.id, '#alerts', postId)]), { who: USER });
      platformFake(h, 'slack').revoke('acme-team');
      const a = await ada(h, expect);
      const mark = platformFake(h, 'slack').posted.length;
      const e = await settle(h, expect, (await enrol(h, expect, wf.id, a.id)).id, undefined, 'Ada reaching the step');
      expect.equal(platformFake(h, 'slack').posted.length, mark, 'nothing is posted');
      expect.equal([e.status, e.currentStepId], ['active', postId], `Ada waits at the step, got ${JSON.stringify({ status: e.status, waitingOn: e.waitingOn })}`);
      await attentionMentions(expect, h, ADMIN, ['slack', 'reconnect'], "Needs attention asks Acme's Admins to reconnect Slack", 'Acme');
    } finally {
      await disconnect(h, expect, connection.id);
    }
  },
} satisfies Bindings;
