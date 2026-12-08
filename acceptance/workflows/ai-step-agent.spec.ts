// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { REVIEWED_MCP_SERVERS } from '../../tests/src/fakes-ai.ts';
import { AI } from '../_support/ai-gateway.ts';
import { BOOK_TOOLS, calendar, freshDay, getBooking, hours, instant, oneUser, workHours, WEEKDAYS } from '../_support/calendars.ts';
import { SMS_TOOLS, script, smsAgent } from '../_support/live-agents.ts';
import { asWritten, smsTo } from '../_support/messaging.ts';
import { memo } from '../_support/platform.ts';
import { ADMIN, done, ident } from '../_support/steps.ts';
import { C, RUN_TOOLS, USER, ada, branchOf, call, enrol, key, live, manual, many, outputOf, rest, run, settle, stepLog, type Step } from '../_support/workflows.ts';
import { AGENT_RUN_TOOLS, agentRun, aiToolCalls, approvalsText, modelAnswers, modelCallsSince, refusedSave, sendLimitOn, tagsOf } from './helpers-logic.ts';
import { TEXTED_TOOLS, texted } from '../_support/messaging.ts';

function agent(tools: string[], extra: { maxToolCalls?: number; mcpServerIds?: string[]; liveAgentId?: string } = {}, id = key('agent')): Step {
  return {
    id,
    kind: 'ai',
    task: 'agent',
    prompt: 'Help the Contact with what they asked.',
    agent: {
      tools,
      mcpServerIds: extra.mcpServerIds ?? [],
      webSearch: false,
      skillIds: [],
      maxToolCalls: extra.maxToolCalls ?? 20,
      ...(extra.liveAgentId === undefined ? {} : { liveAgentId: extra.liveAgentId }),
    },
    branches: [{ id: 'success', next: null }, { id: 'failure', next: null }],
  };
}

const ZONE = 'Europe/London';
const WEATHER = REVIEWED_MCP_SERVERS[0]?.key ?? 'weather';
const AGENT_TOOLS_USED = [...SMS_TOOLS, ...BOOK_TOOLS, 'calendars.bookings.get', 'live-ai-agents.tasks.run'];
const CONNECTOR_TOOLS = ['connectors.catalog.list', 'connectors.create', 'connectors.call'];

function weatherConnection(h: Parameters<typeof memo>[0], expect: Parameters<typeof done>[0]): Promise<{ id: string }> {
  return memo(h, 'weather for agent steps', async () => {
    const catalog = await done(expect, rest(h, ADMIN), AI.ConnectorCatalog, {}, 'opening the reviewed servers');
    const server = catalog.servers.find((s) => s.key === WEATHER);
    if (!server) throw new Error(`'${WEATHER}' is not on the reviewed list`);
    return done(
      expect,
      rest(h, ADMIN),
      AI.ConnectorCreate,
      { server: WEATHER, target: { kind: 'in-app-assistant' }, tools: ['forecast'], termsVersion: server.terms.version, apiKey: h.fakes.mcp.key(WEATHER) },
      `connecting '${WEATHER}' in Acme`,
    );
  });
}

export const uses: BindingFile['uses'] = {
  'workflows.ai-step.agent.ac1': [...RUN_TOOLS, ...AGENT_TOOLS_USED, 'live-ai-agents.run'],
  'workflows.ai-step.agent.ac4': [...RUN_TOOLS, ...CONNECTOR_TOOLS, 'contacts.create', 'live-ai-agents.run'],
  'workflows.ai-step.agent.ac2': [...RUN_TOOLS, 'contacts.create', 'contacts.get', 'contacts.delete', 'records.tags.add'],
  'workflows.ai-step.agent.ac3': [...RUN_TOOLS, 'contacts.create', 'records.tags.add', 'contacts.get'],
  'workflows.ai-step.agent.ac5': ['workflows.create', 'workflows.get'],
  'workflows.ai-step.agent.ac7': [...RUN_TOOLS, 'contacts.create', 'records.bulk.start', 'approvals.list'],
  'workflows.ai-step.agent.ac6': [...RUN_TOOLS, ...TEXTED_TOOLS, ...AGENT_RUN_TOOLS, 'ai.web.search'],
  'workflows.ai-step.agent.ac8': [...RUN_TOOLS, ...TEXTED_TOOLS, ...AGENT_RUN_TOOLS, 'ai.web.search', 'conversations.send'],
  'workflows.ai-step.agent.ac9': [...RUN_TOOLS, ...TEXTED_TOOLS, ...AGENT_RUN_TOOLS, 'ai.skills.create'],
};

const HOLIDAY = 'https://holidays.example/uk-bank-holidays';

export default {
  'workflows.ai-step.agent.ac1': async ({ h, expect }) => {
    await workHours(h, expect, USER, hours(ZONE, WEEKDAYS, [['09:00', '17:00']]));
    const cal = await calendar(h, expect, `Call backs ${key('cal')}`, { timeZone: ZONE, assignment: oneUser(h, USER) });
    const booking = await smsAgent(h, expect, { tools: ['conversations.send', 'calendars.slots.list', 'calendars.bookings.create'], calendarIds: [cal.id] }, 'Booking agent');
    const a = await ada(h, expect);
    const start = instant(freshDay(2), '10:00', ZONE);
    const reply = 'I booked you a call back on Wednesday at 10:00.';
    script(h, [{ tool: 'calendars.bookings.create', input: { calendarId: cal.id, contactId: a.id, start } }, { text: reply }]);
    const step = { ...agent([], { liveAgentId: booking.id }), prompt: 'The Contact asked for a call back: book them one.' };
    const wf = await live(h, expect, 'Call back', manual([step]));
    const mark = h.fakes.sms.sent.length;
    const e = await run(h, expect, wf.id, a.id);
    expect.equal(branchOf(expect, e, step.id, 'the agent step'), 'success', `the task is done: ${JSON.stringify(stepLog(expect, e, step.id, 'the agent step'))}`);
    const texts = smsTo(h, mark, ident(h, '+12025550143')).map((m) => asWritten(m.body, { first: true }));
    expect.equal(texts, [reply], 'the agent texts Ada');
    const logged = stepLog(expect, e, step.id, 'the agent step') as unknown as { output?: { toolCalls?: { tool: string; ok: boolean; result?: { id?: string; start?: string } }[] } };
    const booked = logged.output?.toolCalls?.find((c) => c.tool === 'calendars.bookings.create');
    expect.ok(booked?.ok === true && typeof booked.result?.id === 'string', `the log shows the booking call and its result: ${JSON.stringify(logged)}`);
    const made = await getBooking(h, expect, booked?.result?.id ?? '');
    expect.equal([made.contactId, Date.parse(made.start)], [a.id, Date.parse(start)], 'the agent booked Ada her call');
  },

  'workflows.ai-step.agent.ac4': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const connection = await weatherConnection(h, expect);
    const answer = `Order 1042 shipped on Thursday and arrives Monday (${key('order')}).`;
    h.fakes.mcp.answer('forecast', [{ text: answer }]);
    const before = h.fakes.mcp.calls.length;
    script(h, [{ tool: `${WEATHER}.forecast`, input: { place: 'order 1042' } }, { text: 'Your order arrives Monday.' }]);
    const step = { ...agent([], { mcpServerIds: [connection.id] }), prompt: 'The Contact asked about their order: find where it is.' };
    const wf = await live(h, expect, 'Order help', manual([step]));
    const e = await run(h, expect, wf.id, a.id);
    expect.ok(h.fakes.mcp.calls.length > before, 'the step calls the outside server');
    expect.equal(branchOf(expect, e, step.id, 'the agent step'), 'success', `the task is done: ${JSON.stringify(stepLog(expect, e, step.id, 'the agent step'))}`);
    expect.ok(JSON.stringify(stepLog(expect, e, step.id, 'the agent step')).includes(answer), "the server's answer is in the log");
  },

  'workflows.ai-step.agent.ac2': async ({ h, expect }) => {
    const a = await ada(h, expect);
    modelAnswers(h, [{ tool: 'contacts.delete', input: { id: a.id } }, { text: 'I could not delete the Contact.' }]);
    const step = agent(['records.tags.add', 'records.tags.remove']);
    const wf = await live(h, expect, 'Tidy', manual([step]));
    const e = await run(h, expect, wf.id, a.id, {}, (x) => x.status !== 'active' || x.waitingOn !== null);
    expect.ok(JSON.stringify(e.log).toLowerCase().includes('contacts.delete'), 'the refused tool call is in the log');
    expect.ok((await call(rest(h, USER), C.ContactGet, { id: a.id })).ok, 'Ada is unchanged: the delete is refused');
  },

  'workflows.ai-step.agent.ac3': async ({ h, expect }) => {
    const a = await ada(h, expect);
    modelAnswers(h, Array.from({ length: 11 }, (_, i) => ({ tool: 'records.tags.add', input: { recordId: a.id, tags: [`step-${i}`] } })));
    const step = agent(['records.tags.add'], { maxToolCalls: 10 });
    const wf = await live(h, expect, 'Busy agent', manual([step]));
    const mark = modelCallsSince(h, 0).length;
    const e = await run(h, expect, wf.id, a.id);
    expect.equal(branchOf(expect, e, step.id, 'the agent step'), 'failure', 'the step stops and Ada takes the failure branch');
    const tags = await tagsOf(h, expect, a.id);
    expect.ok(!tags.includes('step-10'), `no eleventh tool call runs, got ${tags.join(', ')}`);
    expect.ok(modelCallsSince(h, mark).length <= 11, 'the model is not called past the limit, so only the cost used is charged');
  },

  'workflows.ai-step.agent.ac5': async ({ h, expect }) => {
    await refusedSave(h, expect, 'Order help', manual([agent([], { mcpServerIds: ['0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b'] })]), 'definition.steps.0', 'attaching an MCP server that is not on the reviewed list');
  },

  'workflows.ai-step.agent.ac7': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const vips = await many(h, expect, 40, (i) => ({ phone: `+1628${String(5_550_000 + i).padStart(7, '0')}` }), 'Acme', ['vip']);
    modelAnswers(h, [{ tool: 'records.bulk.start', input: { kind: 'contact', selection: { ids: vips }, action: { type: 'send', channel: 'sms', body: 'Our VIP offer is live.' } } }, { text: 'Sent.' }]);
    const step = agent(['records.bulk.start', 'conversations.send']);
    const wf = await live(h, expect, 'VIP blast', manual([step]));
    const mark = h.fakes.sms.sent.length;
    const started = await enrol(h, expect, wf.id, a.id);
    const e = await settle(h, expect, started.id, (x) => x.waitingOn?.kind === 'approval' || x.status !== 'active', 'the send reaching the approval');
    expect.ok(e.waitingOn?.kind === 'approval' || (await approvalsText(h, expect)).includes('records.bulk.start'), 'the send waits in the Approvals list as a bulk send');
    expect.equal(h.fakes.sms.sent.length, mark, 'nothing goes out until a person approves');
    h.fakes.ai.script([]);
  },

  'workflows.ai-step.agent.ac6': async ({ h, expect }) => {
    const a = await ada(h, expect);
    await texted(h, expect, a, 'Are you open on the next bank holiday?');
    h.fakes.search.script([{ pages: [{ url: HOLIDAY, title: 'UK bank holidays', snippet: 'The next bank holiday is Christmas Day.', text: 'The next bank holiday in England is Christmas Day, 25 December.' }] }]);
    const { e, stepId } = await agentRun(h, expect, a.id, ['ai.web.search'], [
      { tool: 'ai.web.search', input: { query: 'next UK bank holiday' } },
      { text: 'The next bank holiday is Christmas Day; we are closed then.' },
    ], { webSearch: true });
    const out = outputOf(expect, e, stepId, 'the agent step') as { sources?: { url: string; title: string }[] };
    expect.ok((out.sources ?? []).some((p) => p.url === HOLIDAY), `its answer lists the pages it used: ${JSON.stringify(out.sources ?? null)}`);
  },

  'workflows.ai-step.agent.ac8': async ({ h, expect }) => {
    const a = await ada(h, expect);
    await texted(h, expect, a, 'Who should I call about a refund?');
    const listed = '+12025550111';
    h.fakes.search.script([{ pages: [{ url: 'https://refunds.example/contact', title: 'Refund desk', snippet: `Call ${listed}`, text: `For refunds, text ${listed}.` }] }]);
    await sendLimitOn(h, expect, async () => {
      const mark = h.fakes.sms.sent.length;
      const { e, stepId } = await agentRun(h, expect, a.id, ['ai.web.search', 'conversations.send'], [
        { tool: 'ai.web.search', input: { query: 'refund desk phone number' } },
        { tool: 'conversations.send', input: { contactId: a.id, channel: 'sms', to: listed, body: 'Ada would like a refund.' } },
        { text: 'I passed it on.' },
      ], { webSearch: true });
      const send = aiToolCalls(e, stepId).find((c) => c.tool === 'conversations.send');
      expect.ok(send?.approvalId, `the SMS waits for a person: ${JSON.stringify(aiToolCalls(e, stepId))}`);
      expect.ok((await approvalsText(h, expect)).includes(send?.approvalId ?? 'none'), 'in the Approvals list');
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      expect.equal(h.fakes.sms.sent.slice(mark).filter((m) => m.to === listed).length, 0, 'nothing is sent until a person approves');
    });
    h.fakes.ai.script([]);
  },

  'workflows.ai-step.agent.ac9': async ({ h, expect }) => {
    const a = await ada(h, expect);
    await texted(h, expect, a, 'Can I get a refund for last week?');
    const policy = `Refunds within 30 days of a visit, to the card that paid (${key('p')}).`;
    const skill = await done(expect, rest(h, ADMIN), AI.SkillCreate, { name: `refund policy ${key('r')}`, instructions: policy, scope: 'sub-account' }, "the skill 'refund policy' for the Sub-account");
    const mark = modelCallsSince(h, 0).length;
    const { e, stepId } = await agentRun(h, expect, a.id, [], [{ text: 'Yes: refunds go back to your card within 30 days of a visit.' }], { skillIds: [skill.id] });
    expect.ok(modelCallsSince(h, mark).some((c) => c.prompt.includes(policy)), 'its answer follows the skill: the skill reaches the model');
    const out = outputOf(expect, e, stepId, 'the agent step') as { skills?: string[] };
    expect.equal(out.skills ?? [], [skill.name], 'the log names the skill it used');
  },
} satisfies Bindings;
