// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import {
  KIM, MISSING, NO_VIEW, USER, W, ada, addTag, bob, call, done, draft, email, enrol, forbidden, key, manual, publish, rest, role, settle, tagger, template,
  withRole, type Step,
} from './helpers-build.ts';
import { ASK_TOOLS, askFor, mark, promptsSince } from '../_support/ai-gateway.ts';
import { funded } from '../_support/email.ts';

export const uses: BindingFile['uses'] = {
  'workflows.map.ac1': ['workflows.create', 'workflows.publish'],
  'workflows.map.ac2': ['workflows.create', 'workflows.publish'],
  'workflows.map.ac4': ['workflows.create', 'email-templates.create'],
  'workflows.map.ac5': ['workflows.create', 'workflows.publish', 'workflows.enrol', 'workflows.enrollments.get', 'contacts.create', 'records.tags.add'],
  'workflows.map.ac6': ['workflows.create', 'workflows.publish', 'workflows.enrol', 'contacts.create', 'records.tags.add'],
  'workflows.map.ac7': [...ASK_TOOLS, 'workflows.create', 'workflows.publish', 'workflows.usage.find'],
};


export default {
  'workflows.map.ac1': async ({ h, expect }) => {
    const welcome = await tagger(h, expect, 'Welcome series', 'vip');
    const add: Step = { id: key('add'), kind: 'workflow', action: 'add', workflowIds: [welcome.id] };
    const nurture = await draft(h, expect, 'Nurture', manual([addTag('vip'), add]));
    await publish(h, expect, nurture.id);
    const map = await done(expect, rest(h, USER), W.MapGet, {}, 'opening the map');
    expect.ok(map.links.some((l) => l.fromId === nurture.id && l.toId === welcome.id && l.stepId === add.id), "it shows the link from 'Nurture' to 'Welcome series'");
    for (const w of [welcome, nurture]) expect.ok(map.uses.some((u) => u.workflowId === w.id && u.kind === 'tag' && u.ref === 'vip'), `it shows ${w.name}'s use of 'vip'`);
  },
  'workflows.map.ac2': async ({ h, expect }) => {
    await tagger(h, expect, 'Welcome series', 'vip');
    await withRole(h, USER, NO_VIEW, async () => {
      for (const d of h.as(USER, { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, W.MapGet, {}), `opening the map over ${d.surface}`);
    });
  },
  'workflows.map.ac3': async ({ h, expect }) => {
    expect.refused(await call(rest(h, USER), W.UsageFind, { kind: 'tag', ref: MISSING }), 'not_found', 'asking where a tag id that does not exist is used');
  },
  'workflows.map.ac4': async ({ h, expect }) => {
    const welcome = await template(h, expect, `Welcome ${Date.now()}`);
    const made = [];
    for (const name of ['Welcome series', 'Welcome back']) {
      const step = { ...email('Welcome', 'Hi'), emailTemplateId: welcome.id } as Step;
      made.push({ workflow: await draft(h, expect, name, manual([addTag('x'), step])), stepId: step.id });
    }
    const found = await done(expect, rest(h, USER), W.UsageFind, { kind: 'template', ref: welcome.id }, "asking where 'Welcome' is used");
    for (const { workflow, stepId } of made) expect.ok(found.uses.some((u) => u.workflowId === workflow.id && u.stepId === stepId), `${workflow.name} and its exact step are listed`);
    expect.equal(found.uses.length, 2, 'both workflows, and nothing else');
  },
  'workflows.map.ac5': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const three = [];
    for (const name of ['Welcome series', 'Nurture', 'Win back']) {
      const w = await tagger(h, expect, name, key('t'));
      three.push(w);
      await settle(h, expect, (await enrol(h, expect, w.id, a.id)).id, (e) => e.status === 'finished', `Ada passes '${name}'`);
    }
    const trace = await done(expect, rest(h, USER), W.EnrollmentList, { recordId: a.id, limit: 50 }, 'tracing Ada');
    for (const w of three) {
      const e = trace.enrollments.find((x) => x.workflowId === w.id);
      expect.ok(e, `'${w.name}' shows`);
      if (!e) continue;
      expect.equal(e.version, 1, `'${w.name}' shows its version`);
      expect.ok(!Number.isNaN(Date.parse(e.startedAt)) && e.endedAt !== null, `'${w.name}' shows its dates`);
      expect.equal(e.status, 'finished', `'${w.name}' shows how far Ada got`);
    }
  },
  'workflows.map.ac6': async ({ h, expect }) => {
    const b = await bob(h, expect);
    for (const name of ['Welcome series', 'Nurture']) await enrol(h, expect, (await tagger(h, expect, name, key('t'))).id, b.id);
    await withRole(h, KIM, role({}, { onlyAssigned: true, hiddenFields: ['budget'] }), async () => {
      const theirs = await call(rest(h, KIM), W.EnrollmentList, { recordId: b.id });
      const missing = await call(rest(h, KIM), W.EnrollmentList, { recordId: MISSING });
      expect.refused(theirs, 'not_found', 'Kim traces Bob');
      expect.refused(missing, 'not_found', 'a Contact that does not exist');
      if (!theirs.ok && !missing.ok) expect.equal(theirs.error.message, missing.error.message, 'exactly as for a Contact that does not exist');
    });
  },
  'workflows.map.ac7': async ({ h, expect }) => {
    await funded(h, expect);
    const tag = `vip-${key('t')}`;
    const welcome = await tagger(h, expect, `Welcome series ${key('w')}`, tag);
    const nurture = await tagger(h, expect, `Nurture ${key('n')}`, tag);
    const m = mark(h);
    const asked = await askFor(h, expect, USER, `What would break if the tag ${tag} were deleted?`, [{ tool: 'workflows.usage.find', input: { kind: 'tag', ref: tag } }], {
      reply: `${welcome.name} and ${nurture.name} each add it in a step.`,
    });
    expect.equal(asked.message.toolCalls.map((c) => [c.tool, c.ok]), [['workflows.usage.find', true]], 'it reads the map, and calls nothing else');
    const seen = promptsSince(h, m);
    for (const w of [welcome, nurture]) {
      expect.ok(seen.includes(w.id) || seen.includes(w.name), `the map's answer names ${w.name}`);
      const stepId = w.draft.steps[0]?.id ?? 'none';
      expect.ok(seen.includes(stepId), `and its step that adds the tag (${stepId})`);
    }
    expect.equal(asked.message.toolCalls.filter((c) => c.entryId !== null).length, 0, 'it changes nothing');
  },
} satisfies Bindings;
