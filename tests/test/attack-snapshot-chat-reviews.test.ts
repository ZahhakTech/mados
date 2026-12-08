// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId } from '@mados/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { boot, defaultTools, restDriver, type Driver, type Harness, type Outcome } from '../src/index.ts';

const OWNER = 'Owner of Harbor';
const KESTREL = 'Owner of Kestrel';

let h: Harness;
const sub = (name: string): string => h.world.subAccount(name).id;
const userId = (name: string): string => h.world.user(name).id;
const rest = (who: string, subAccount: string | null = null): Driver => h.as(who, { subAccount }).driver('rest');
const owner = (subAccount: string | null = null): Driver => rest(OWNER, subAccount);
const visitor = (): Driver => h.anonymous('Harbor Digital', null).driver('rest');
const visitorOn = (host: string): Driver => restDriver({ registry: h.registry, client: h.client, fetch: h.fetch, host, subAccountId: null, token: () => Promise.resolve(null) });
const codeOf = (o: Outcome): string => (o.ok ? 'ok' : o.error.code);
const why = (o: Outcome): string => (o.ok ? `ok ${JSON.stringify(o.data).slice(0, 400)}` : `${o.error.code}: ${o.error.message}`);
const stamp = newId().slice(-6);
const digits = (): string => String(Math.floor(1000 + Math.random() * 8999));

function ok<T = Record<string, unknown>>(o: Outcome, what: string): T {
  if (!o.ok) throw new Error(`${what}: ${JSON.stringify(o.error)}`);
  return o.data as T;
}

type Obj = Record<string, unknown>;

interface Copied {
  kind: string;
  sourceId: string;
  newId: string;
  name: string;
  enabled?: boolean;
}
interface JobResult {
  subAccountId: string;
  status: string;
  copied: Copied[];
  kept: { kind: string; name: string }[];
  error: string | null;
  warnings?: string[];
}
interface JobOut {
  jobId: string;
  status: string;
  entryId?: string | null;
  results: JobResult[];
}

interface Widget {
  id: string;
  name: string;
  channelAccountId: string;
  widgetKey: string;
  installCode: string;
  allowedHosts: string[];
  projectIds: string[];
  agentId: string | null;
  agentMode: string;
  greeting: string | null;
  preChat: string[];
  color: string | null;
  type: string;
  design: Obj;
  channels: { whatsapp: string | null; facebook: string | null; instagram: string | null; facebookPage: string | null };
  links: { whatsapp: string | null; facebook: string | null; instagram: string | null };
  status?: string;
}

interface RequestSettings {
  channel: string;
  message: string | null;
  cooldownDays: number;
  notifyUserIds: string[];
  balancing: boolean;
  primarySourceId: string | null;
  customLink: string | null;
  sms: { sender: string | null; senderName: string | null; templates: { name: string; body: string }[] };
  email: { sender: string | null; senderName: string | null; templates: { name: string; body: string }[] };
  whatsapp: { sender: string | null; senderName: string | null; templates: { name: string; body: string }[] };
}
interface AiSettings {
  aiMode: string;
  aiInstructions: string | null;
  spamCheck: boolean;
  platforms: string[];
}
interface ReviewExport {
  definition: Obj & { cooldownDays: number; aiMode: string };
  bindings: { kind: string; name: string }[];
  saved: boolean;
}

async function jobNow(jobId: string): Promise<JobOut> {
  const job = ok<{ jobs: JobOut[] }>(await owner().call('snapshots.history.get', { jobId }), 'reading the job').jobs[0];
  if (!job) throw new Error(`the job ${jobId} is not in the history`);
  return job;
}

async function applied(tool: 'snapshots.apply' | 'snapshots.update-applied', input: Obj, what: string): Promise<JobOut> {
  const started = ok<{ jobId: string }>(await owner().call(tool, input), what);
  const job = await jobNow(started.jobId);
  for (const r of job.results) if (r.status !== 'done') throw new Error(`${what}: ${JSON.stringify(r)}`);
  return job;
}

const resultIn = (job: JobOut, subAccountId: string): JobResult | undefined => job.results.find((r) => r.subAccountId === subAccountId);

function copyOf(job: JobOut, subAccountId: string, kind: string, sourceId: string): string {
  const found = resultIn(job, subAccountId)?.copied.find((c) => c.kind === kind && c.sourceId === sourceId);
  if (!found) throw new Error(`no ${kind} ${sourceId} copied into ${subAccountId}: ${JSON.stringify(resultIn(job, subAccountId))}`);
  return found.newId;
}

const widgetIn = async (place: string, id: string): Promise<Widget> => ok<Widget>(await owner(place).call('sites.chat-widgets.get', { id }), `${place}'s widget ${id}`);
const requestsIn = async (place: string): Promise<RequestSettings> => ok<RequestSettings>(await owner(place).call('review-requests.settings.get', {}), `${place}'s review request settings`);
const aiIn = async (place: string): Promise<AiSettings> => ok<AiSettings>(await owner(place).call('reputation.settings.get', {}), `${place}'s Reputation settings`);

async function inbox(place: string): Promise<string> {
  return JSON.stringify(ok(await owner(place).call('conversations.list', { limit: 100 }), `${place}'s inbox`));
}

async function visit(key: string, body: string, d: Driver = visitor()): Promise<{ open: Outcome; write: Outcome | null; token: string | null }> {
  const open = await d.call('live-chat.visitor.open', { widgetKey: key, pageUrl: 'https://www.example.com/pricing' });
  if (!open.ok) return { open, write: null, token: null };
  const token = (open.data as { visitorToken: string }).visitorToken;
  const write = await d.call('live-chat.visitor.write', { widgetKey: key, visitorToken: token, body });
  return { open, write, token };
}

async function entryAbout(recordId: string, action: string): Promise<string> {
  const { rows } = await h.pools.admin.query<{ id: string }>(
    `SELECT e.id FROM activity_log e WHERE e.action = $2 AND EXISTS (SELECT 1 FROM activity_log_lines l WHERE l.account_id = e.account_id AND l.entry_id = e.id AND l.record_id = $1::uuid) ORDER BY e.at DESC, e.id DESC LIMIT 1`,
    [recordId, action],
  );
  const id = rows[0]?.id;
  if (id === undefined) throw new Error(`no ${action} entry about ${recordId}`);
  return id;
}

async function newestEntry(action: string, place: string): Promise<string> {
  const { rows } = await h.pools.admin.query<{ id: string }>('SELECT id FROM activity_log WHERE sub_account_id = $1 AND action = $2 ORDER BY at DESC, id DESC LIMIT 1', [sub(place), action]);
  const id = rows[0]?.id;
  if (id === undefined) throw new Error(`no ${action} entry in ${place}`);
  return id;
}

let roles = 0;
async function asLee<T>(rights: Record<string, readonly string[]>, fn: () => Promise<T>): Promise<T> {
  const role = ok<{ id: string }>(
    await owner().call('roles.create', { name: `Chat copy ${stamp} ${++roles}`, rights: Object.fromEntries(Object.entries(rights).map(([m, a]) => [m, [...a]])) }),
    'a Role for Lee',
  );
  ok(await owner().call('users.role.set', { userId: userId('Lee'), role: { roleId: role.id } }), 'Lee on it');
  try {
    return await fn();
  } finally {
    ok(await owner().call('users.role.set', { userId: userId('Lee'), role: { builtIn: 'user' } }), 'Lee back on User');
  }
}

async function scriptFacts(w: Widget): Promise<{ status: number; body: Obj | null }> {
  const src = /src="([^"]+)"/.exec(w.installCode)?.[1] ?? '';
  const response = await h.fetch(`${new URL(src).origin}/_ps/api?key=${encodeURIComponent(w.widgetKey)}`, { method: 'GET', headers: {} });
  const text = await response.text();
  try {
    return { status: response.status, body: JSON.parse(text) as Obj };
  } catch {
    return { status: response.status, body: null };
  }
}

interface Source {
  live: string;
  liveKey: string;
  liveAccount: string;
  wa: string;
  waKey: string;
  agent: string;
  acmeNumber: { id: string; address: string };
  cedarNumber: { id: string; address: string };
  reviewSource: string;
  emailSender: string;
  customLink: string;
  message: string;
}
let src: Source;
let lanternId = '';
let lanternName = '';
let snapId = '';
let firstJob: JobOut;
let birchWhatsAppBefore: unknown[] = [];

async function whatsappNumber(place: string, name: string): Promise<{ id: string; address: string }> {
  const address = `+1415555${digits()}`;
  const out = ok<{ connected: { id: string; address: string | null }[] }>(
    await owner(place).call('channel-accounts.connect', { channel: 'whatsapp', name, credentials: { code: h.fakes.whatsapp.signIn({ name, address }) } }),
    `${place}'s WhatsApp number`,
  );
  const account = out.connected[0];
  if (!account) throw new Error(`no WhatsApp account connected in ${place}`);
  return { id: account.id, address: account.address ?? address };
}

const LIVE_DESIGN = { title: 'Questions about your visit?', position: 'left' };

async function makeSource(): Promise<Source> {
  const acme = owner('Acme');
  const acmeNumber = await whatsappNumber('Acme', `Acme front desk ${stamp}`);
  const agent = ok<{ id: string }>(await acme.call('live-ai-agents.create', { name: `Acme desk ${stamp}`, instructions: { prompt: 'Answer questions about the clinic.' } }), "Acme's agent").id;
  const live = ok<Widget>(
    await acme.call('sites.chat-widgets.create', {
      name: `Front desk chat ${stamp}`,
      type: 'live',
      allowedHosts: ['acme.example'],
      preChat: ['name', 'email'],
      greeting: 'Hi from the Acme front desk!',
      awayMessage: 'We are closed, we will write back.',
      color: '#155eef',
      design: LIVE_DESIGN,
    }),
    "Acme's live chat widget",
  );
  ok(await acme.call('sites.chat-widgets.update', { id: live.id, agentId: agent, agentMode: 'always' }), 'the agent answering it');
  const wa = ok<Widget>(await acme.call('sites.chat-widgets.create', { name: `WhatsApp us ${stamp}`, type: 'whatsapp', channels: { whatsapp: acmeNumber.id } }), "Acme's WhatsApp widget");

  const profile = h.fakes.marketing.reviews.profile({ name: `Acme on Fake Reviews ${stamp}`, reviews: [{ rating: 5, body: `Lovely clinic ${stamp}.`, author: 'Rae Holt' }] });
  const reviewSource = ok<{ source: { id: string } | null }>(await acme.call('review-sources.connect', { site: 'fake-reviews', code: profile.code }), 'connecting a review site').source?.id ?? '';
  const emailSender = `reviews.${stamp}@acme.example`;
  const customLink = `https://acme.example/review-us-${stamp}`;
  const message = `Hi {{contact.first_name|there}}, thanks for visiting Acme! {{link}}`;
  ok(
    await acme.call('review-requests.settings.update', {
      notifyUserIds: [userId('Sam')],
      customLink,
      balancing: false,
      primarySourceId: reviewSource,
      message,
      cooldownDays: 12,
      whatsapp: { enabled: true, sender: acmeNumber.id, templates: [{ name: 'Thanks', body: 'Thanks for coming in! {{link}}' }] },
      email: { sender: emailSender, senderName: 'Acme front desk', templates: [{ name: 'Visit follow-up', subject: 'How was your visit?', body: 'Tell us how it went: {{link}}' }] },
    }),
    "Acme's review request settings",
  );
  ok(await acme.call('reputation.settings.update', { aiMode: 'suggest', aiInstructions: 'Warm and short.', spamCheck: true, platforms: ['Google', 'Clinic survey'], reviewsSummary: true }), "Acme's Reviews AI settings");

  const cedarNumber = await whatsappNumber('Cedar', `Cedar front desk ${stamp}`);
  return { live: live.id, liveKey: live.widgetKey, liveAccount: live.channelAccountId, wa: wa.id, waKey: wa.widgetKey, agent, acmeNumber, cedarNumber, reviewSource, emailSender, customLink, message };
}

beforeAll(async () => {
  h = await boot({ tools: defaultTools });
  lanternName = `Lantern ${stamp}`;
  lanternId = ok<{ id: string }>(await owner().call('brands.create', { name: lanternName }), 'the Lantern Brand').id;
  ok(await owner().call('clients.update', { id: sub('Birch'), brandId: lanternId }), 'moving Birch into Lantern');
  src = await makeSource();
  ok(
    await owner('Birch').call('review-requests.settings.update', {
      notifyUserIds: [userId('Birch Admin')],
      cooldownDays: 45,
      message: 'Birch asks kindly: {{link}}',
      customLink: `https://birch.example/reviews-${stamp}`,
      email: { sender: `hello.${stamp}@birch.example`, senderName: 'Birch team' },
    }),
    "Birch's own review settings",
  );
  birchWhatsAppBefore = ok<{ channelAccounts: unknown[] }>(await owner('Birch').call('channel-accounts.list', { channel: 'whatsapp' }), "Birch's WhatsApp numbers").channelAccounts;
  snapId = ok<{ id: string }>(
    await owner().call('snapshots.create', {
      name: `Front desk kit ${stamp}`,
      fromSubAccountId: sub('Acme'),
      items: [
        { kind: 'chat-widget', id: src.live },
        { kind: 'chat-widget', id: src.wa },
        { kind: 'review-settings', all: true },
      ],
    }),
    'the Snapshot',
  ).id;
  firstJob = await applied('snapshots.apply', { id: snapId, subAccountIds: [sub('Birch'), sub('Cedar')] }, 'applying it to Birch and Cedar');
}, 15 * 60_000);
afterAll(async () => {
  await h?.close();
});

describe('(a) each copy of a chat widget is its own live-chat Channel account', () => {
  it('the apply copies both widgets into Birch and Cedar, the review settings into Cedar, and keeps Birch\'s own review settings', () => {
    const kinds = (place: string) => (resultIn(firstJob, sub(place))?.copied ?? []).map((c) => c.kind).sort();
    const kept = (place: string) => (resultIn(firstJob, sub(place))?.kept ?? []).map((k) => k.kind);
    expect({ Birch: kinds('Birch'), Cedar: kinds('Cedar'), birchKept: kept('Birch'), cedarKept: kept('Cedar') }, JSON.stringify(firstJob.results)).toEqual({
      Birch: ['chat-widget', 'chat-widget'],
      Cedar: ['chat-widget', 'chat-widget', 'review-settings'],
      birchKept: ['review-settings'],
      cedarKept: [],
    });
  });

  it('no two widgets share a Channel account or a key: Acme\'s two and the four copies are six of each', async () => {
    const all: Widget[] = [await widgetIn('Acme', src.live), await widgetIn('Acme', src.wa)];
    for (const place of ['Birch', 'Cedar']) {
      all.push(await widgetIn(place, copyOf(firstJob, sub(place), 'chat-widget', src.live)));
      all.push(await widgetIn(place, copyOf(firstJob, sub(place), 'chat-widget', src.wa)));
    }
    expect({ accounts: new Set(all.map((w) => w.channelAccountId)).size, keys: new Set(all.map((w) => w.widgetKey)).size, ids: new Set(all.map((w) => w.id)).size }).toEqual({ accounts: 6, keys: 6, ids: 6 });
  });

  it("a copy holds the definition and none of Acme's websites, projects or agent", async () => {
    for (const place of ['Birch', 'Cedar']) {
      const w = await widgetIn(place, copyOf(firstJob, sub(place), 'chat-widget', src.live));
      expect(
        { greeting: w.greeting, preChat: w.preChat, color: w.color, title: w.design['title'], position: w.design['position'], type: w.type, hosts: w.allowedHosts, projects: w.projectIds, agent: w.agentId, mode: w.agentMode, status: w.status },
        `${place}'s copy`,
      ).toEqual({ greeting: 'Hi from the Acme front desk!', preChat: ['name', 'email'], color: '#155eef', title: LIVE_DESIGN.title, position: 'left', type: 'live', hosts: [], projects: [], agent: null, mode: 'off', status: 'active' });
    }
  });

  it("Cedar's WhatsApp copy hands visitors to Cedar's own number, never Acme's", async () => {
    const w = await widgetIn('Cedar', copyOf(firstJob, sub('Cedar'), 'chat-widget', src.wa));
    const cedarDigits = src.cedarNumber.address.replace(/\D/g, '');
    const acmeDigits = src.acmeNumber.address.replace(/\D/g, '');
    expect({ account: w.channels.whatsapp, cedar: w.links.whatsapp?.includes(cedarDigits), acme: JSON.stringify(w).includes(acmeDigits) || JSON.stringify(w).includes(src.acmeNumber.id) }, JSON.stringify(w.links)).toEqual({
      account: src.cedarNumber.id,
      cedar: true,
      acme: false,
    });
  });

  it("a visitor's message on Cedar's copy lands in Cedar's inbox alone, never Acme's or Birch's", async () => {
    const w = await widgetIn('Cedar', copyOf(firstJob, sub('Cedar'), 'chat-widget', src.live));
    const body = `Do you take walk-ins on Saturday ${stamp}?`;
    const got = await visit(w.widgetKey, body);
    expect({ open: codeOf(got.open), write: got.write ? codeOf(got.write) : 'not written' }, got.write ? why(got.write) : why(got.open)).toEqual({ open: 'ok', write: 'ok' });
    expect({ Cedar: (await inbox('Cedar')).includes(body), Acme: (await inbox('Acme')).includes(body), Birch: (await inbox('Birch')).includes(body) }).toEqual({ Cedar: true, Acme: false, Birch: false });
  });

  it("Acme's key writes to Acme alone, and a visitor token taken to the other key opens a new chat there, never the one it came from", async () => {
    const cedar = await widgetIn('Cedar', copyOf(firstJob, sub('Cedar'), 'chat-widget', src.live));
    const body = `Is parking free at Acme ${stamp}?`;
    const acmeOpen = await visitor().call('live-chat.visitor.open', { widgetKey: src.liveKey, pageUrl: 'https://acme.example/visit' });
    const acmeToken = acmeOpen.ok ? (acmeOpen.data as { visitorToken: string }).visitorToken : '';
    const cedarOpen = ok<{ visitorToken: string }>(await visitor().call('live-chat.visitor.open', { widgetKey: cedar.widgetKey, pageUrl: 'https://www.example.com/' }), "opening Cedar's copy");
    const acmeWrite = await visitor().call('live-chat.visitor.write', { widgetKey: src.liveKey, visitorToken: acmeToken, body });
    expect({ acmeOpen: codeOf(acmeOpen), acmeWrite: codeOf(acmeWrite) }, why(acmeWrite)).toEqual({ acmeOpen: 'ok', acmeWrite: 'ok' });
    const one = `crossed one ${stamp}`;
    const two = `crossed two ${stamp}`;
    await visitor().call('live-chat.visitor.write', { widgetKey: cedar.widgetKey, visitorToken: acmeToken, body: one });
    await visitor().call('live-chat.visitor.write', { widgetKey: src.liveKey, visitorToken: cedarOpen.visitorToken, body: two });
    const acmeText = await inbox('Acme');
    const cedarText = await inbox('Cedar');
    expect({ parkingInAcme: acmeText.includes(body), parkingInCedar: cedarText.includes(body), oneInAcme: acmeText.includes(one), twoInCedar: cedarText.includes(two) }).toEqual({
      parkingInAcme: true,
      parkingInCedar: false,
      oneInAcme: false,
      twoInCedar: false,
    });
  });

  it("two direct copies of one definition in Cedar are two Channel accounts with two keys, and a hand-off to Acme's number named from Cedar is refused", async () => {
    const exported = ok<{ definition: Obj }>(await owner('Acme').call('sites.chat-widgets.export', { id: src.live }), "Acme's widget as exported");
    const one = ok<Widget>(await owner('Cedar').call('sites.chat-widgets.copy', { name: `Copy one ${stamp}`, definition: exported.definition }), 'the first copy');
    const two = ok<Widget>(await owner('Cedar').call('sites.chat-widgets.copy', { name: `Copy two ${stamp}`, definition: exported.definition }), 'the second copy');
    expect({ account: one.channelAccountId === two.channelAccountId, key: one.widgetKey === two.widgetKey, sourceKey: [one.widgetKey, two.widgetKey].includes(src.liveKey) }).toEqual({ account: false, key: false, sourceKey: false });
    const waDef = ok<{ definition: Obj }>(await owner('Acme').call('sites.chat-widgets.export', { id: src.wa }), "Acme's WhatsApp widget as exported").definition;
    const before = ok<{ widgets: unknown[] }>(await owner('Cedar').call('sites.chat-widgets.list', { limit: 200 }), "Cedar's widgets").widgets.length;
    const out = await owner('Cedar').call('sites.chat-widgets.copy', { name: `Acme's number ${stamp}`, definition: waDef, channels: { whatsapp: src.acmeNumber.id } });
    const after = ok<{ widgets: unknown[] }>(await owner('Cedar').call('sites.chat-widgets.list', { limit: 200 }), "Cedar's widgets after").widgets.length;
    expect({ refused: !out.ok, count: after }, why(out)).toEqual({ refused: true, count: before });
  });
});

describe('(b) Birch has no WhatsApp number', () => {
  let copy: Widget;
  beforeAll(async () => {
    copy = await widgetIn('Birch', copyOf(firstJob, sub('Birch'), 'chat-widget', src.wa));
  });

  it("the apply finishes, warns in the job's history about the WhatsApp hand-off, and marks the copy off", () => {
    const r = resultIn(firstJob, sub('Birch'));
    const placed = r?.copied.find((c) => c.sourceId === src.wa);
    expect(
      { before: birchWhatsAppBefore.length, status: r?.status, error: r?.error, warned: (r?.warnings ?? []).some((w) => /WhatsApp/.test(w)), enabled: placed?.enabled, account: copy.channels.whatsapp, link: copy.links.whatsapp },
      JSON.stringify(r),
    ).toEqual({ before: 0, status: 'done', error: null, warned: true, enabled: false, account: null, link: null });
  });

  it('the chat script is told the copy is a WhatsApp hand-off with nowhere to send the visitor, so it draws nothing', async () => {
    const facts = await scriptFacts(copy);
    const chat = (facts.body?.['chat'] ?? {}) as { type?: string; links?: Obj };
    expect({ status: facts.status, type: chat.type, link: chat.links?.['whatsapp'] }, JSON.stringify(facts.body)).toEqual({ status: 200, type: 'whatsapp', link: null });
  });

  it("regression: a WhatsApp widget copied where no WhatsApp number is connected is off, and its key takes no visitor's messages into Birch's inbox", async () => {
    const body = `Can I book by chat ${stamp}?`;
    const api = (await scriptFacts(copy)).body?.['api'];
    if (typeof api !== 'string') throw new Error('/_ps/api named no host for the copy');
    const got = await visit(copy.widgetKey, body, visitorOn(new URL(api).host));
    const now = await widgetIn('Birch', copy.id);
    const landed = (await inbox('Birch')).includes(body);
    expect({ status: now.status, written: got.write?.ok === true, landed }, `${why(got.open)} | ${got.write ? why(got.write) : '-'}`).toEqual({ status: 'off', written: false, landed: false });
  });
});

describe('(c) `into` changes a widget in place', () => {
  let target: Widget;
  let cedarAgent = '';
  let definition: Obj = {};

  beforeAll(async () => {
    definition = ok<{ definition: Obj }>(await owner('Acme').call('sites.chat-widgets.export', { id: src.live }), "Acme's widget as exported").definition;
    target = ok<Widget>(await owner('Cedar').call('sites.chat-widgets.copy', { name: `Cedar desk ${stamp}`, definition }), "Cedar's own copy");
    cedarAgent = ok<{ id: string }>(await owner('Cedar').call('live-ai-agents.create', { name: `Cedar desk agent ${stamp}`, instructions: { prompt: 'Answer questions about Cedar.' } }), "Cedar's agent").id;
    target = ok<Widget>(await owner('Cedar').call('sites.chat-widgets.update', { id: target.id, allowedHosts: ['cedar.example'], agentId: cedarAgent, agentMode: 'outside-hours' }), "Cedar's websites and agent on it");
  });

  it("the Owner's copy into it takes the new words and keeps its id, Channel account, key, websites and agent", async () => {
    const out = ok<Widget>(await owner('Cedar').call('sites.chat-widgets.copy', { definition: { ...definition, greeting: 'Welcome to Cedar!' }, into: target.id }), 'copying into it');
    const now = await widgetIn('Cedar', target.id);
    expect({ id: out.id, greeting: now.greeting, account: now.channelAccountId, key: now.widgetKey, hosts: now.allowedHosts, agent: now.agentId, mode: now.agentMode, name: now.name }).toEqual({
      id: target.id,
      greeting: 'Welcome to Cedar!',
      account: target.channelAccountId,
      key: target.widgetKey,
      hosts: ['cedar.example'],
      agent: cedarAgent,
      mode: 'outside-hours',
      name: target.name,
    });
  });

  it('a Role that may create but not edit in Sites makes a new copy, and is refused `into`, the widget as it was', async () => {
    const birchLive = copyOf(firstJob, sub('Birch'), 'chat-widget', src.live);
    const before = await widgetIn('Birch', birchLive);
    const out = await asLee({ sites: ['view', 'create'], conversations: ['view'] }, async () => ({
      fresh: await rest('Lee', 'Birch').call('sites.chat-widgets.copy', { name: `Lee's own ${stamp}`, definition }),
      into: await rest('Lee', 'Birch').call('sites.chat-widgets.copy', { definition: { ...definition, greeting: 'Changed by Lee' }, into: birchLive }),
    }));
    expect({ fresh: codeOf(out.fresh), into: codeOf(out.into) }, `${why(out.fresh)} | ${why(out.into)}`).toEqual({ fresh: 'ok', into: 'forbidden' });
    const after = await widgetIn('Birch', birchLive);
    expect(after).toEqual(before);
  });

  it("another Sub-account's widget, and another Account's, are not found as into, exactly as an id that names nothing, and stay as they were", async () => {
    const acmeBefore = await widgetIn('Acme', src.live);
    const nothing = newId();
    const out = {
      birchAcmes: await owner('Birch').call('sites.chat-widgets.copy', { definition, into: src.live }),
      birchNothing: await owner('Birch').call('sites.chat-widgets.copy', { definition, into: nothing }),
      kestrelAcmes: await rest(KESTREL, 'Kestrel').call('sites.chat-widgets.copy', { definition, into: src.live }),
      kestrelNothing: await rest(KESTREL, 'Kestrel').call('sites.chat-widgets.copy', { definition, into: nothing }),
      kestrelExport: await rest(KESTREL, 'Kestrel').call('sites.chat-widgets.export', { id: src.live }),
      birchExport: await owner('Birch').call('sites.chat-widgets.export', { id: src.live }),
    };
    expect(Object.fromEntries(Object.entries(out).map(([k, o]) => [k, codeOf(o)])), JSON.stringify(Object.fromEntries(Object.entries(out).map(([k, o]) => [k, why(o)])))).toEqual({
      birchAcmes: 'not_found',
      birchNothing: 'not_found',
      kestrelAcmes: 'not_found',
      kestrelNothing: 'not_found',
      kestrelExport: 'not_found',
      birchExport: 'not_found',
    });
    expect(out.birchAcmes.ok ? null : out.birchAcmes.error.message).toBe(out.birchNothing.ok ? null : out.birchNothing.error.message);
    expect(await widgetIn('Acme', src.live)).toEqual(acmeBefore);
  });

  it('undoing the copy into it puts the earlier words back, keeping its key', async () => {
    const entryId = await entryAbout(target.id, 'sites.chat-widgets.copy');
    ok(await owner('Cedar').call('activity-log.undo', { entryId }), 'undoing the copy into it');
    const now = await widgetIn('Cedar', target.id);
    expect({ greeting: now.greeting, key: now.widgetKey, hosts: now.allowedHosts, agent: now.agentId }).toEqual({ greeting: 'Hi from the Acme front desk!', key: target.widgetKey, hosts: ['cedar.example'], agent: cedarAgent });
  });
});

describe('(d) review settings', () => {
  it("Acme's export carries no notified User, sender, phone number, review link or review site, and names each as a binding", async () => {
    const exported = ok<ReviewExport>(await owner('Acme').call('reputation.settings.export', {}), "Acme's review settings as exported");
    const text = JSON.stringify(exported.definition);
    const leaks = {
      user: text.includes(userId('Sam')),
      whatsappAccount: text.includes(src.acmeNumber.id),
      phone: text.includes(src.acmeNumber.address.replace(/\D/g, '').slice(-7)),
      emailSender: text.includes(src.emailSender),
      senderName: text.includes('Acme front desk'),
      link: text.includes(src.customLink) || text.includes('review-us'),
      reviewSite: text.includes(src.reviewSource),
    };
    expect(leaks).toEqual({ user: false, whatsappAccount: false, phone: false, emailSender: false, senderName: false, link: false, reviewSite: false });
    expect({ saved: exported.saved, bindings: exported.bindings.map((b) => b.name).sort(), cooldown: exported.definition.cooldownDays, mode: exported.definition.aiMode }).toEqual({
      saved: true,
      bindings: ['review-email-sender', 'review-notify-users', 'review-whatsapp-sender'],
      cooldown: 12,
      mode: 'suggest',
    });
  });

  it("Cedar, which had saved none, takes Acme's wording, templates and Reviews AI, and none of Acme's senders, notified Users or review link", async () => {
    const r = await requestsIn('Cedar');
    const ai = await aiIn('Cedar');
    expect({
      message: r.message,
      cooldown: r.cooldownDays,
      whatsappTemplates: r.whatsapp.templates.map((t) => t.name),
      emailTemplates: r.email.templates.map((t) => t.name),
      notify: r.notifyUserIds,
      link: r.customLink,
      favoured: r.primarySourceId,
      senders: [r.sms.sender, r.email.sender, r.email.senderName, r.whatsapp.sender],
      ai: [ai.aiMode, ai.aiInstructions, ai.spamCheck, ai.platforms],
    }).toEqual({
      message: src.message,
      cooldown: 12,
      whatsappTemplates: ['Thanks'],
      emailTemplates: ['Visit follow-up'],
      notify: [],
      link: null,
      favoured: null,
      senders: [null, null, null, null],
      ai: ['suggest', 'Warm and short.', true, ['Google', 'Clinic survey']],
    });
  });

  it("Birch's own saved settings are kept whole by the first apply", async () => {
    const r = await requestsIn('Birch');
    expect({ message: r.message, cooldown: r.cooldownDays, notify: r.notifyUserIds, email: [r.email.sender, r.email.senderName] }).toEqual({
      message: 'Birch asks kindly: {{link}}',
      cooldown: 45,
      notify: [userId('Birch Admin')],
      email: [`hello.${stamp}@birch.example`, 'Birch team'],
    });
  });

  it("applying again with replace naming them brings Acme's wording to Birch, keeping Birch's notified User, email sender and review link", async () => {
    await applied('snapshots.apply', { id: snapId, subAccountIds: [sub('Birch')], replace: [{ subAccountId: sub('Birch'), kind: 'review-settings', name: 'Review settings' }] }, 'applying again, replacing Birch\'s review settings');
    const r = await requestsIn('Birch');
    expect({ message: r.message, cooldown: r.cooldownDays, notify: r.notifyUserIds, email: [r.email.sender, r.email.senderName], link: r.customLink, whatsapp: r.whatsapp.sender, ai: (await aiIn('Birch')).aiMode }).toEqual({
      message: src.message,
      cooldown: 12,
      notify: [userId('Birch Admin')],
      email: [`hello.${stamp}@birch.example`, 'Birch team'],
      link: `https://birch.example/reviews-${stamp}`,
      whatsapp: null,
      ai: 'suggest',
    });
  });

  describe('a later version of the Snapshot', () => {
    let update: JobOut;
    let preview: { subAccountId: string; changed: { kind: string; name: string }[]; editedLocally: { kind: string; name: string }[] }[] = [];
    let cedarLive: Widget;
    let cedarAgent = '';

    beforeAll(async () => {
      ok(
        await owner('Cedar').call('review-requests.settings.update', { notifyUserIds: [userId('Cedar Admin')], email: { sender: `desk.${stamp}@cedar.example`, senderName: 'Cedar desk' }, whatsapp: { sender: src.cedarNumber.id } }),
        "Cedar's own senders and notified User",
      );
      cedarAgent = ok<{ id: string }>(await owner('Cedar').call('live-ai-agents.create', { name: `Cedar chat agent ${stamp}`, instructions: { prompt: 'Answer for Cedar.' } }), "Cedar's agent").id;
      const liveId = copyOf(firstJob, sub('Cedar'), 'chat-widget', src.live);
      cedarLive = ok<Widget>(await owner('Cedar').call('sites.chat-widgets.update', { id: liveId, allowedHosts: ['cedar.example'], agentId: cedarAgent, agentMode: 'always' }), "Cedar's websites and agent on its copy");
      ok(await owner('Acme').call('review-requests.settings.update', { cooldownDays: 20 }), "Acme's new cooldown");
      ok(await owner('Acme').call('reputation.settings.update', { aiInstructions: 'Warm, short, and sign as the front desk.' }), "Acme's new instructions");
      ok(await owner('Acme').call('sites.chat-widgets.update', { id: src.live, greeting: 'Hello again from Acme!' }), "Acme's new greeting");
      ok(await owner().call('snapshots.update', { id: snapId }), 'version 2');
      preview = ok<{ results: typeof preview }>(await owner().call('snapshots.update-applied.preview', { id: snapId, version: 2, subAccountIds: [sub('Cedar')] }), 'the update preview').results;
      update = await applied('snapshots.update-applied', { id: snapId, version: 2, subAccountIds: [sub('Cedar')] }, 'updating Cedar to version 2');
    }, 10 * 60_000);

    it("the preview names the widget and the review settings as changed, and neither as edited in Cedar (websites, agent and senders are Cedar's own)", () => {
      const r = preview.find((p) => p.subAccountId === sub('Cedar'));
      expect({ changed: (r?.changed ?? []).map((c) => c.kind).sort(), edited: r?.editedLocally ?? [] }, JSON.stringify(preview)).toEqual({ changed: ['chat-widget', 'review-settings'], edited: [] });
    });

    it("Cedar's review settings take the new cooldown and instructions and keep Cedar's senders and notified User", async () => {
      const r = await requestsIn('Cedar');
      const ai = await aiIn('Cedar');
      expect({ cooldown: r.cooldownDays, instructions: ai.aiInstructions, notify: r.notifyUserIds, email: [r.email.sender, r.email.senderName], whatsapp: r.whatsapp.sender }).toEqual({
        cooldown: 20,
        instructions: 'Warm, short, and sign as the front desk.',
        notify: [userId('Cedar Admin')],
        email: [`desk.${stamp}@cedar.example`, 'Cedar desk'],
        whatsapp: src.cedarNumber.id,
      });
    });

    it("Cedar's widget copy takes the new greeting in place, keeping its id, Channel account, key, websites and agent", async () => {
      const placed = resultIn(update, sub('Cedar'))?.copied.find((c) => c.sourceId === src.live);
      const now = await widgetIn('Cedar', cedarLive.id);
      expect({ placed: placed?.newId, greeting: now.greeting, account: now.channelAccountId, key: now.widgetKey, hosts: now.allowedHosts, agent: now.agentId, mode: now.agentMode }, JSON.stringify(resultIn(update, sub('Cedar')))).toEqual({
        placed: cedarLive.id,
        greeting: 'Hello again from Acme!',
        account: cedarLive.channelAccountId,
        key: cedarLive.widgetKey,
        hosts: ['cedar.example'],
        agent: cedarAgent,
        mode: 'always',
      });
    });
  });

  it("a direct copy into Cedar keeps Cedar's senders and notified User, and undoing it puts Cedar's settings back", async () => {
    const before = await requestsIn('Cedar');
    const exported = ok<ReviewExport>(await owner('Acme').call('reputation.settings.export', {}), "Acme's review settings as exported");
    ok(await owner('Cedar').call('reputation.settings.copy', { definition: { ...exported.definition, cooldownDays: 9, message: 'A direct copy: {{link}}' } }), 'a direct copy into Cedar');
    const after = await requestsIn('Cedar');
    expect({ cooldown: after.cooldownDays, message: after.message, notify: after.notifyUserIds, email: [after.email.sender, after.email.senderName], whatsapp: after.whatsapp.sender }).toEqual({
      cooldown: 9,
      message: 'A direct copy: {{link}}',
      notify: before.notifyUserIds,
      email: [before.email.sender, before.email.senderName],
      whatsapp: before.whatsapp.sender,
    });
    ok(await owner('Cedar').call('activity-log.undo', { entryId: await newestEntry('reputation.settings.copy', 'Cedar') }), 'undoing the direct copy');
    expect(await requestsIn('Cedar')).toEqual(before);
  });

  it('a User whose Role may view but not manage settings in Reputation is refused a copy, and the settings are as they were', async () => {
    const before = await requestsIn('Birch');
    const exported = ok<ReviewExport>(await owner('Acme').call('reputation.settings.export', {}), "Acme's review settings as exported");
    const out = await asLee({ reputation: ['view'] }, async () => ({
      read: await rest('Lee', 'Birch').call('reputation.settings.export', {}),
      copy: await rest('Lee', 'Birch').call('reputation.settings.copy', { definition: { ...exported.definition, cooldownDays: 3 } }),
    }));
    expect({ read: codeOf(out.read), copy: codeOf(out.copy) }, `${why(out.read)} | ${why(out.copy)}`).toEqual({ read: 'ok', copy: 'forbidden' });
    expect(await requestsIn('Birch')).toEqual(before);
  });
});

describe("(e) Reviews AI's auto mode carried by an assistant", () => {
  let delta = '';
  let snap = '';
  let snippet = '';
  let outcome: Outcome;

  const deltaMode = async (): Promise<string | null> => {
    const { rows } = await h.pools.admin.query<{ ai_mode: string }>('SELECT ai_mode FROM reputation_settings WHERE sub_account_id = $1', [delta]);
    return rows[0]?.ai_mode ?? null;
  };
  const deltaSnippets = async (): Promise<number> => {
    const { rows } = await h.pools.admin.query<{ n: string }>('SELECT count(*) AS n FROM conversation_snippets WHERE sub_account_id = $1', [delta]);
    return Number(rows[0]?.n ?? 0);
  };

  beforeAll(async () => {
    ok(await owner('Acme').call('reputation.settings.update', { aiMode: 'auto' }), "Acme's Reviews AI on auto (a person's own change)");
    snippet = ok<{ id: string }>(await owner('Acme').call('conversations.snippets.create', { name: `Front desk hours ${stamp}`, body: 'We open at 9am.' }), 'a snippet').id;
    snap = ok<{ id: string }>(
      await owner().call('snapshots.create', { name: `Auto replies ${stamp}`, fromSubAccountId: sub('Acme'), items: [{ kind: 'snippet', id: snippet }, { kind: 'review-settings', all: true }] }),
      'the auto-mode Snapshot',
    ).id;
    delta = ok<{ id: string }>(await owner().call('clients.create', { name: `Delta Dental ${stamp}`, timeZone: 'UTC' }), 'a new Sub-account').id;
    outcome = await h.assistant(OWNER, { subAccount: null }).driver('mcp').call('snapshots.apply', { id: snap, subAccountIds: [delta] });
  }, 10 * 60_000);

  it('the assistant calling reputation.settings.copy with auto in Cedar waits for a person, and Cedar is not on auto', async () => {
    const exported = ok<ReviewExport>(await owner('Acme').call('reputation.settings.export', {}), "Acme's review settings as exported");
    const out = await h.assistant(OWNER, { subAccount: 'Cedar' }).driver('mcp').call('reputation.settings.copy', { definition: exported.definition });
    expect({ code: codeOf(out), mode: (await aiIn('Cedar')).aiMode }, why(out)).toEqual({ code: 'approval_required', mode: 'suggest' });
  });

  it("regression: the assistant's apply of a Snapshot carrying auto waits for a person: Delta is not on auto, and the apply asks for approval", async () => {
    let job: JobOut | null = null;
    if (outcome.ok) job = await jobNow((outcome.data as { jobId: string }).jobId);
    const r = job?.results[0];
    const waited = codeOf(outcome) === 'approval_required' || /approv/i.test(r?.error ?? '');
    expect({ waited, mode: await deltaMode() }, `${why(outcome)} | ${JSON.stringify(r)}`).toEqual({ waited: true, mode: null });
  });

  it('nothing of it is half placed while it waits: no job result done with the review settings, and the snippet at most once', async () => {
    let job: JobOut | null = null;
    if (outcome.ok) job = await jobNow((outcome.data as { jobId: string }).jobId);
    const r = job?.results[0];
    const placedReview = (r?.copied ?? []).some((c) => c.kind === 'review-settings');
    expect({ placedReview, snippets: (await deltaSnippets()) <= 1 }, JSON.stringify(r)).toEqual({ placedReview: false, snippets: true });
  });
});

describe('(f) undo', () => {
  it("undoing a new widget's copy removes it and its key stops answering visitors", async () => {
    const definition = ok<{ definition: Obj }>(await owner('Acme').call('sites.chat-widgets.export', { id: src.live }), "Acme's widget as exported").definition;
    const made = ok<Widget>(await owner('Cedar').call('sites.chat-widgets.copy', { name: `Short lived ${stamp}`, definition }), 'a new copy in Cedar');
    const before = await visit(made.widgetKey, `Before undo ${stamp}`);
    ok(await owner('Cedar').call('activity-log.undo', { entryId: await entryAbout(made.id, 'sites.chat-widgets.copy') }), 'undoing it');
    const read = await owner('Cedar').call('sites.chat-widgets.get', { id: made.id });
    const after = await visitor().call('live-chat.visitor.open', { widgetKey: made.widgetKey, pageUrl: 'https://www.example.com/' });
    const write = before.token ? await visitor().call('live-chat.visitor.write', { widgetKey: made.widgetKey, visitorToken: before.token, body: `After undo ${stamp}` }) : null;
    const seen = {
      beforeWrite: before.write ? codeOf(before.write) : 'none',
      widget: read.ok ? (read.data as Widget).status : codeOf(read),
      openAnswered: after.ok,
      writeAnswered: write?.ok === true,
      landed: (await inbox('Cedar')).includes(`After undo ${stamp}`),
    };
    expect(seen.widget, JSON.stringify(seen)).not.toBe('active');
    expect({ ...seen, widget: 'not active' }, `${why(after)} | ${write ? why(write) : '-'}`).toEqual({ beforeWrite: 'ok', widget: 'not active', openAnswered: false, writeAnswered: false, landed: false });
  });

  it('undoing a whole apply into a new Sub-account takes the widgets and the review settings back out, and the copies\' keys stop answering', async () => {
    const elm = ok<{ id: string }>(await owner().call('clients.create', { name: `Elm Clinic ${stamp}`, timeZone: 'UTC' }), 'a new Sub-account').id;
    const job = await applied('snapshots.apply', { id: snapId, subAccountIds: [elm] }, 'applying the Snapshot to Elm');
    const widgets = (resultIn(job, elm)?.copied ?? []).filter((c) => c.kind === 'chat-widget').map((c) => c.newId);
    const keys = (await h.pools.admin.query<{ widget_key: string }>('SELECT widget_key FROM sites_chat_widgets WHERE id = ANY ($1::uuid[])', [widgets])).rows.map((r) => r.widget_key);
    const settingsBefore = (await h.pools.admin.query('SELECT 1 FROM reputation_settings WHERE sub_account_id = $1', [elm])).rows.length;
    if (!job.entryId) throw new Error(`the job names no entry: ${JSON.stringify(job)}`);
    ok(await owner().call('activity-log.undo', { entryId: job.entryId }), 'undoing the apply');
    const live = (await h.pools.admin.query<{ n: string }>("SELECT count(*) AS n FROM sites_chat_widgets WHERE id = ANY ($1::uuid[]) AND state->>'deletedAt' IS NULL", [widgets])).rows[0]?.n;
    const row = (await h.pools.admin.query<{ cooldown_days: number; request_message: string | null; ai_mode: string; ai_instructions: string | null; platforms: string[] }>(
      'SELECT cooldown_days, request_message, ai_mode, ai_instructions, platforms FROM reputation_settings WHERE sub_account_id = $1',
      [elm],
    )).rows[0];
    const settingsAfter = row === undefined ? 'defaults' : row.cooldown_days === 30 && row.request_message === null && row.ai_mode === 'off' && row.ai_instructions === null && row.platforms.length === 0 ? 'defaults' : JSON.stringify(row);
    const answered: boolean[] = [];
    for (const key of keys) answered.push((await visitor().call('live-chat.visitor.open', { widgetKey: key, pageUrl: 'https://www.example.com/' })).ok);
    const seen = { widgets: widgets.length, keys: keys.length, settingsBefore, live: Number(live), settingsAfter, answered };
    expect(seen, JSON.stringify(seen)).toEqual({ widgets: 2, keys: 2, settingsBefore: 1, live: 0, settingsAfter: 'defaults', answered: [false, false] });
  });
});

describe('(g) the trash, another Brand, Shared items', () => {
  it('a widget in the trash is not exported, and a Snapshot cannot take it', async () => {
    const w = ok<Widget>(await owner('Acme').call('sites.chat-widgets.create', { name: `Old chat ${stamp}`, type: 'live' }), 'a widget to delete');
    ok(await owner('Acme').call('sites.chat-widgets.delete', { id: w.id }), 'deleting it');
    const exported = await owner('Acme').call('sites.chat-widgets.export', { id: w.id });
    const snap = await owner().call('snapshots.create', { name: `Trashed ${stamp}`, fromSubAccountId: sub('Acme'), items: [{ kind: 'chat-widget', id: w.id }] });
    expect({ exported: codeOf(exported), snapshot: snap.ok ? 'ok' : 'refused' }, `${why(exported)} | ${why(snap)}`).toEqual({ exported: 'not_found', snapshot: 'refused' });
  });

  it("Birch's copies, in the Lantern Brand, tell the chat script Lantern's host and name; Cedar's tell Harbor Digital's", async () => {
    const brands = ok<{ brands: { id: string; name: string; appHost: string }[] }>(await owner().call('brands.list', {}), 'listing Brands').brands;
    const lantern = brands.find((b) => b.id === lanternId);
    const harbor = brands.find((b) => b.id === h.world.brand('Harbor Digital').id);
    const factsOf = async (place: string) => {
      const facts = await scriptFacts(await widgetIn(place, copyOf(firstJob, sub(place), 'chat-widget', src.live)));
      const chat = (facts.body?.['chat'] ?? {}) as { brand?: string };
      return { status: facts.status, host: typeof facts.body?.['api'] === 'string' ? new URL(facts.body['api']).host : 'none', brand: chat.brand };
    };
    const hostOf = (host: string | undefined) => new URL((host ?? '').includes('://') ? (host ?? '') : `https://${host ?? 'none.invalid'}`).host;
    const seen = { Birch: await factsOf('Birch'), Cedar: await factsOf('Cedar') };
    expect(seen, JSON.stringify({ seen, lantern, harbor })).toEqual({
      Birch: { status: 200, host: hostOf(lantern?.appHost), brand: lanternName },
      Cedar: { status: 200, host: hostOf(h.world.brand('Harbor Digital').host), brand: harbor?.name },
    });
  });

  it('neither a chat widget nor review settings can be made a Shared item', async () => {
    const out: Record<string, string> = {};
    for (const kind of ['chat-widget', 'review-settings']) {
      const made = await owner().call('shared-items.create', { kind, name: `Not shared ${kind} ${stamp}`, definition: {} });
      out[kind] = made.ok ? 'ok' : `${made.error.code} ${(made.error.fields ?? []).map((f) => f.path).join(',')}`;
    }
    expect(out).toEqual({ 'chat-widget': 'invalid_input kind', 'review-settings': 'invalid_input kind' });
  });
});

describe("(h) Reviews AI's auto mode in an assistant's apply and update, asked up front and then approved", () => {
  const assistant = (): Driver => h.assistant(OWNER, { subAccount: null }).driver('mcp');
  const approvalOf = (o: Outcome): string | null => (o.ok ? null : (o.error.approval?.id ?? null));
  const modeIn = async (subAccountId: string): Promise<string | null> =>
    (await h.pools.admin.query<{ ai_mode: string }>('SELECT ai_mode FROM reputation_settings WHERE sub_account_id = $1', [subAccountId])).rows[0]?.ai_mode ?? null;
  const snippetsIn = async (subAccountId: string): Promise<number> =>
    Number((await h.pools.admin.query<{ n: string }>('SELECT count(*) AS n FROM conversation_snippets WHERE sub_account_id = $1', [subAccountId])).rows[0]?.n ?? 0);
  const jobsOf = async (snapshotId: string): Promise<JobOut[]> => ok<{ jobs: JobOut[] }>(await owner().call('snapshots.history.get', { snapshotId }), 'the Snapshot history').jobs;
  const snapshotOf = async (name: string): Promise<string> => {
    const snippet = ok<{ id: string }>(await owner('Acme').call('conversations.snippets.create', { name: `${name} hours`, body: 'We open at 8am.' }), 'a snippet').id;
    return ok<{ id: string }>(
      await owner().call('snapshots.create', { name, fromSubAccountId: sub('Acme'), items: [{ kind: 'snippet', id: snippet }, { kind: 'review-settings', all: true }] }),
      `the Snapshot ${name}`,
    ).id;
  };

  describe('an apply', () => {
    let fir = '';
    let snap = '';
    let input: Obj = {};
    let asked: Outcome;
    let before: { mode: string | null; snippets: number; jobs: number };
    let approved: Outcome;

    beforeAll(async () => {
      ok(await owner('Acme').call('reputation.settings.update', { aiMode: 'auto' }), "Acme's Reviews AI on auto");
      snap = await snapshotOf(`Auto front desk ${stamp}`);
      fir = ok<{ id: string }>(await owner().call('clients.create', { name: `Fir Family Dental ${stamp}`, timeZone: 'UTC' }), 'a new Sub-account').id;
      input = { id: snap, subAccountIds: [fir] };
      const agent = assistant();
      asked = await agent.call('snapshots.apply', input);
      before = { mode: await modeIn(fir), snippets: await snippetsIn(fir), jobs: (await jobsOf(snap)).length };
      const id = approvalOf(asked);
      if (id !== null) ok(await owner().call('approvals.decide', { id, decision: 'approve' }), 'the Owner approves');
      approved = id === null ? asked : await agent.call('snapshots.apply', input, { approvalId: id });
    }, 10 * 60_000);

    it('asks for approval before anything starts: no job, no snippet, no review settings in Fir', () => {
      expect({ code: codeOf(asked), before }, why(asked)).toEqual({ code: 'approval_required', before: { mode: null, snippets: 0, jobs: 0 } });
    });

    it('once the Owner approves, the same apply runs the whole job: the snippet and the review settings land, and Fir is on auto', async () => {
      const job = approved.ok ? await jobNow((approved.data as { jobId: string }).jobId) : null;
      const r = job ? resultIn(job, fir) : undefined;
      expect(
        { code: codeOf(approved), status: r?.status, error: r?.error ?? null, kinds: (r?.copied ?? []).map((c) => c.kind).sort(), mode: await modeIn(fir), snippets: await snippetsIn(fir) },
        `${why(approved)} | ${JSON.stringify(job)}`,
      ).toEqual({ code: 'ok', status: 'done', error: null, kinds: ['review-settings', 'snippet'], mode: 'auto', snippets: 1 });
    });
  });

  describe('an update of a Sub-account that applied it', () => {
    let gale = '';
    let snap = '';
    let input: Obj = {};
    let asked: Outcome;
    let before: { mode: string | null; jobs: number };
    let approved: Outcome;

    beforeAll(async () => {
      ok(await owner('Acme').call('reputation.settings.update', { aiMode: 'suggest' }), "Acme's Reviews AI on suggest");
      snap = await snapshotOf(`Suggest front desk ${stamp}`);
      gale = ok<{ id: string }>(await owner().call('clients.create', { name: `Gale Street Dental ${stamp}`, timeZone: 'UTC' }), 'a new Sub-account').id;
      await applied('snapshots.apply', { id: snap, subAccountIds: [gale] }, 'the Owner applying version 1 to Gale');
      ok(await owner('Acme').call('reputation.settings.update', { aiMode: 'auto' }), "Acme's Reviews AI on auto");
      ok(await owner().call('snapshots.update', { id: snap }), 'version 2, on auto');
      input = { id: snap, version: 2, subAccountIds: [gale] };
      const agent = assistant();
      asked = await agent.call('snapshots.update-applied', input);
      before = { mode: await modeIn(gale), jobs: (await jobsOf(snap)).length };
      const id = approvalOf(asked);
      if (id !== null) ok(await owner().call('approvals.decide', { id, decision: 'approve' }), 'the Owner approves');
      approved = id === null ? asked : await agent.call('snapshots.update-applied', input, { approvalId: id });
    }, 10 * 60_000);

    it('asks for approval before the update starts: no new job, and Gale stays on suggest', () => {
      expect({ code: codeOf(asked), before }, why(asked)).toEqual({ code: 'approval_required', before: { mode: 'suggest', jobs: 1 } });
    });

    it('once the Owner approves, the same update runs the whole job and Gale is on auto', async () => {
      const job = approved.ok ? await jobNow((approved.data as { jobId: string }).jobId) : null;
      const r = job ? resultIn(job, gale) : undefined;
      expect(
        { code: codeOf(approved), status: r?.status, error: r?.error ?? null, kinds: (r?.copied ?? []).map((c) => c.kind), mode: await modeIn(gale) },
        `${why(approved)} | ${JSON.stringify(job)}`,
      ).toEqual({ code: 'ok', status: 'done', error: null, kinds: ['review-settings'], mode: 'auto' });
    });
  });
});

describe('(i) a hand-off copy left off in Birch, then turned on by an update', () => {
  type Made = Widget & { warnings: string[] };
  let waDef: Obj = {};
  let liveDef: Obj & { design?: Obj } = {};
  let host = '';
  const before: Record<string, number> = {};
  let waOn: Made;
  let waNamed: Made;
  let waKept: Made;
  let waTrashed: Made;
  let live: Made;
  let allInOne: Made;
  let fb: Made;
  let ig: Made;

  const birch = (): Driver => owner('Birch');
  const read = async (id: string): Promise<Widget> => widgetIn('Birch', id);
  const listedStatus = async (id: string): Promise<string | undefined> =>
    ok<{ widgets: Widget[] }>(await birch().call('sites.chat-widgets.list', { limit: 200 }), "Birch's widgets").widgets.find((w) => w.id === id)?.status;
  const made = async (name: string, definition: Obj): Promise<Made> => ok<Made>(await birch().call('sites.chat-widgets.copy', { name: `${name} ${stamp}`, definition }), `${name} copied into Birch`);
  const connected = async (channel: string): Promise<{ id: string; status: string }[]> =>
    ok<{ channelAccounts: { id: string; status: string }[] }>(await birch().call('channel-accounts.list', { channel }), `Birch's ${channel} accounts`).channelAccounts;
  const tryKey = async (w: Widget, body: string) => {
    const got = await visit(w.widgetKey, body, visitorOn(host));
    const refusal = !got.open.ok ? got.open : got.write && !got.write.ok ? got.write : null;
    return {
      seen: { opened: got.open.ok, written: got.write?.ok === true, landed: (await inbox('Birch')).includes(body) },
      notAvailable: refusal !== null && !refusal.ok && /not available/i.test(refusal.error.message),
      token: got.token,
      why: `${why(got.open)} | ${got.write ? why(got.write) : '-'}`,
    };
  };
  const closed = { opened: false, written: false, landed: false, notAvailable: true };

  beforeAll(async () => {
    waDef = ok<{ definition: Obj }>(await owner('Acme').call('sites.chat-widgets.export', { id: src.wa }), "Acme's WhatsApp widget as exported").definition;
    liveDef = ok<{ definition: Obj & { design?: Obj } }>(await owner('Acme').call('sites.chat-widgets.export', { id: src.live }), "Acme's live widget as exported").definition;
    const api = (await scriptFacts(await read(copyOf(firstJob, sub('Birch'), 'chat-widget', src.wa)))).body?.['api'];
    if (typeof api !== 'string') throw new Error("/_ps/api named no host for Birch's copy");
    host = new URL(api).host;
    for (const channel of ['whatsapp', 'facebook', 'instagram']) before[channel] = (await connected(channel)).length;
    waOn = await made('WhatsApp us, turned on', waDef);
    waNamed = await made('WhatsApp us, number named', waDef);
    waKept = await made('WhatsApp us, words changed', waDef);
    waTrashed = await made('WhatsApp us, trashed', waDef);
    live = await made('Front desk', liveDef);
    allInOne = await made('Every way to reach us', { ...liveDef, type: 'all-in-one', design: { ...(liveDef.design ?? {}), channelsOffered: ['live', 'whatsapp'] } });
    fb = await made('Message us on Facebook', { ...waDef, type: 'facebook' });
    ig = await made('Message us on Instagram', { ...waDef, type: 'instagram' });
  }, 5 * 60_000);

  describe('while Birch has no WhatsApp, Facebook or Instagram account', () => {
    it("Birch has none connected, and the Snapshot's WhatsApp copy still reads off in get and list", async () => {
      const snapCopy = copyOf(firstJob, sub('Birch'), 'chat-widget', src.wa);
      expect({ before, get: (await read(snapCopy)).status, list: await listedStatus(snapCopy) }).toEqual({ before: { whatsapp: 0, facebook: 0, instagram: 0 }, get: 'off', list: 'off' });
    });

    it("the Snapshot's warning and a direct copy's warning both say the widget is off", () => {
      const job = (resultIn(firstJob, sub('Birch'))?.warnings ?? []).filter((w) => /WhatsApp/.test(w));
      expect({ job: job.some((w) => /widget is off/.test(w)), copy: waOn.warnings.some((w) => /WhatsApp/.test(w) && /widget is off/.test(w)) }, JSON.stringify({ job, copy: waOn.warnings })).toEqual({ job: true, copy: true });
    });

    it('WhatsApp, Facebook and Instagram copies are each off, unset, and their keys tell visitors the chat is not available', async () => {
      const seen: Record<string, unknown> = {};
      const want: Record<string, unknown> = {};
      for (const [label, w] of [['whatsapp', waOn], ['facebook', fb], ['instagram', ig]] as const) {
        const now = await read(w.id);
        const key = await tryKey(w, `Hello on ${label} ${stamp}`);
        seen[label] = { type: now.type, status: now.status, list: await listedStatus(w.id), account: now.channels[label], warned: w.warnings.some((x) => /widget is off/.test(x)), ...key.seen, notAvailable: key.notAvailable };
        want[label] = { type: label, status: 'off', list: 'off', account: null, warned: true, ...closed };
      }
      expect(seen, JSON.stringify({ fb: fb.warnings, ig: ig.warnings })).toEqual(want);
    });

    it('a live copy and an all-in-one copy offering WhatsApp are active and take messages, never off', async () => {
      const seen: Record<string, unknown> = {};
      for (const [label, w] of [['live', live], ['all-in-one', allInOne]] as const) {
        const key = await tryKey(w, `Is there parking, ${label} ${stamp}?`);
        seen[label] = { status: (await read(w.id)).status, list: await listedStatus(w.id), ...key.seen, why: key.seen.written ? '' : key.why };
      }
      const on = { status: 'active', list: 'active', opened: true, written: true, landed: true, why: '' };
      expect(seen).toEqual({ live: on, 'all-in-one': on });
    });

    it('an update changing only the greeting is kept and the widget stays off, its key still closed', async () => {
      const out = await birch().call('sites.chat-widgets.update', { id: waKept.id, greeting: `Write to us any time ${stamp}` });
      const now = await read(waKept.id);
      const key = await tryKey(waKept, `After the greeting ${stamp}`);
      expect({ code: codeOf(out), greeting: now.greeting, status: now.status, account: now.channels.whatsapp, ...key.seen, notAvailable: key.notAvailable }, why(out)).toEqual({
        code: 'ok',
        greeting: `Write to us any time ${stamp}`,
        status: 'off',
        account: null,
        ...closed,
      });
    });

    it("an update naming channels with no number, or Cedar's number, is refused and changes nothing", async () => {
      const was = await read(waKept.id);
      const empty = await birch().call('sites.chat-widgets.update', { id: waKept.id, channels: {}, greeting: 'Should not stick' });
      const cedars = await birch().call('sites.chat-widgets.update', { id: waKept.id, channels: { whatsapp: src.cedarNumber.id }, greeting: 'Should not stick' });
      const now = await read(waKept.id);
      expect({ empty: codeOf(empty), cedars: codeOf(cedars), same: JSON.stringify(now) === JSON.stringify(was) }, `${why(empty)} | ${why(cedars)}`).toEqual({ empty: 'invalid_input', cedars: 'invalid_input', same: true });
    });

    it('an off copy deleted and restored from the trash stays off, its key still closed', async () => {
      const deleted = await birch().call('sites.chat-widgets.delete', { id: waTrashed.id });
      const inTrash = (await read(waTrashed.id)).status;
      const restored = await birch().call('sites.chat-widgets.restore', { id: waTrashed.id });
      const now = await read(waTrashed.id);
      const key = await tryKey(waTrashed, `After the restore ${stamp}`);
      expect(
        { deleted: codeOf(deleted), inTrash, restored: codeOf(restored), restoredStatus: restored.ok ? (restored.data as Widget).status : null, status: now.status, list: await listedStatus(waTrashed.id), ...key.seen, notAvailable: key.notAvailable },
        `${why(deleted)} | ${why(restored)}`,
      ).toEqual({ deleted: 'ok', inTrash: 'off', restored: 'ok', restoredStatus: 'off', status: 'off', list: 'off', ...closed });
    });
  });

  describe('once Birch connects a WhatsApp number, a Facebook Page and its Instagram account', () => {
    let number: { id: string; address: string };
    let page = '';
    let insta = '';
    let tokenWhileOn: string | null = null;

    beforeAll(async () => {
      number = await whatsappNumber('Birch', `Birch front desk ${stamp}`);
      const pageName = `Birch Clinic ${stamp}`;
      const out = ok<{ connected: { id: string; channel: string }[] }>(
        await birch().call('channel-accounts.connect', {
          channel: 'facebook',
          name: pageName,
          includeLinked: true,
          credentials: { code: h.fakes.facebook.signIn({ name: pageName, linked: [{ name: `${pageName} IG`, kind: 'professional' }] }) },
        }),
        "Birch's Facebook Page and Instagram account",
      );
      page = out.connected.find((a) => a.channel === 'facebook')?.id ?? '';
      insta = out.connected.find((a) => a.channel === 'instagram')?.id ?? '';
    }, 5 * 60_000);

    it('an update without channels binds the new number: the widget is active and a visitor can write to Birch alone', async () => {
      const out = await birch().call('sites.chat-widgets.update', { id: waOn.id, greeting: `Text us on WhatsApp ${stamp}` });
      const now = await read(waOn.id);
      const body = `Booking for Friday ${stamp}`;
      const key = await tryKey(waOn, body);
      tokenWhileOn = key.token;
      expect(
        {
          code: codeOf(out),
          status: now.status,
          list: await listedStatus(waOn.id),
          account: now.channels.whatsapp,
          link: now.links.whatsapp?.includes(number.address.replace(/\D/g, '')) === true,
          ...key.seen,
          acme: (await inbox('Acme')).includes(body),
          cedar: (await inbox('Cedar')).includes(body),
        },
        `${why(out)} | ${key.why}`,
      ).toEqual({ code: 'ok', status: 'active', list: 'active', account: number.id, link: true, opened: true, written: true, landed: true, acme: false, cedar: false });
    });

    it('an update naming the number in channels turns another off copy on, and a visitor can write', async () => {
      const out = await birch().call('sites.chat-widgets.update', { id: waNamed.id, channels: { whatsapp: number.id } });
      const now = await read(waNamed.id);
      const key = await tryKey(waNamed, `Named number ${stamp}`);
      expect({ code: codeOf(out), status: now.status, account: now.channels.whatsapp, ...key.seen }, `${why(out)} | ${key.why}`).toEqual({ code: 'ok', status: 'active', account: number.id, opened: true, written: true, landed: true });
    });

    it('an update with nothing but the id turns the Snapshot-made copy on', async () => {
      const snapCopy = await read(copyOf(firstJob, sub('Birch'), 'chat-widget', src.wa));
      const out = await birch().call('sites.chat-widgets.update', { id: snapCopy.id });
      const now = await read(snapCopy.id);
      const key = await tryKey(snapCopy, `Snapshot copy on ${stamp}`);
      expect({ code: codeOf(out), status: now.status, account: now.channels.whatsapp, ...key.seen }, `${why(out)} | ${key.why}`).toEqual({ code: 'ok', status: 'active', account: number.id, opened: true, written: true, landed: true });
    });

    it('undoing the update without channels turns the widget off again: its key refuses a new visitor and the one who wrote while it was on', async () => {
      const undone = await birch().call('activity-log.undo', { entryId: await entryAbout(waOn.id, 'sites.chat-widgets.update') });
      const now = await read(waOn.id);
      const fresh = await tryKey(waOn, `After undo ${stamp}`);
      const later = `Still there ${stamp}?`;
      const again = tokenWhileOn === null ? null : await visitorOn(host).call('live-chat.visitor.write', { widgetKey: waOn.widgetKey, visitorToken: tokenWhileOn, body: later });
      expect(
        {
          undone: codeOf(undone),
          status: now.status,
          list: await listedStatus(waOn.id),
          account: now.channels.whatsapp,
          greeting: now.greeting,
          ...fresh.seen,
          notAvailable: fresh.notAvailable,
          hadToken: tokenWhileOn !== null,
          again: again ? codeOf(again) : 'none',
          againLanded: (await inbox('Birch')).includes(later),
        },
        `${why(undone)} | ${fresh.why} | ${again ? why(again) : '-'}`,
      ).toEqual({ undone: 'ok', status: 'off', list: 'off', account: null, greeting: waOn.greeting, ...closed, hadToken: true, again: 'invalid_input', againLanded: false });
    });

    it('undoing the update naming the number turns that widget off again', async () => {
      const undone = await birch().call('activity-log.undo', { entryId: await entryAbout(waNamed.id, 'sites.chat-widgets.update') });
      const now = await read(waNamed.id);
      const key = await tryKey(waNamed, `Named undone ${stamp}`);
      expect({ undone: codeOf(undone), status: now.status, account: now.channels.whatsapp, ...key.seen, notAvailable: key.notAvailable }, `${why(undone)} | ${key.why}`).toEqual({
        undone: 'ok',
        status: 'off',
        account: null,
        ...closed,
      });
    });

    it('the live copy is untouched: an update with nothing but the id binds no number and it keeps taking messages', async () => {
      const out = await birch().call('sites.chat-widgets.update', { id: live.id });
      const now = await read(live.id);
      const key = await tryKey(live, `Live still ${stamp}`);
      expect({ code: codeOf(out), status: now.status, whatsapp: now.channels.whatsapp, ...key.seen }, `${why(out)} | ${key.why}`).toEqual({ code: 'ok', status: 'active', whatsapp: null, opened: true, written: true, landed: true });
    });

    it('a Facebook copy turns on with an update without channels, its link what a new Facebook widget on the same Page gets', async () => {
      const out = await birch().call('sites.chat-widgets.update', { id: fb.id, greeting: `Message us on Facebook ${stamp}` });
      const now = await read(fb.id);
      const key = await tryKey(fb, `Facebook on ${stamp}`);
      const fresh = await birch().call('sites.chat-widgets.create', { name: `Facebook fresh ${stamp}`, type: 'facebook', channels: { facebook: page } });
      const freshLink = fresh.ok ? (fresh.data as Widget).links.facebook : `refused ${why(fresh)}`;
      expect({ code: codeOf(out), status: now.status, account: now.channels.facebook, ...key.seen, sameLink: now.links.facebook === freshLink }, `${why(out)} | ${key.why} | link ${now.links.facebook} vs new ${freshLink}`).toEqual({
        code: 'ok',
        status: 'active',
        account: page,
        opened: true,
        written: true,
        landed: true,
        sameLink: true,
      });
    });

    it("an Instagram copy turns on with an update naming the account, its link the account's ig.me address", async () => {
      const out = await birch().call('sites.chat-widgets.update', { id: ig.id, channels: { instagram: insta } });
      const now = await read(ig.id);
      const key = await tryKey(ig, `Instagram on ${stamp}`);
      expect({ code: codeOf(out), status: now.status, account: now.channels.instagram, link: now.links.instagram?.startsWith('https://ig.me/m/') === true, ...key.seen }, `${why(out)} | ${key.why}`).toEqual({
        code: 'ok',
        status: 'active',
        account: insta,
        link: true,
        opened: true,
        written: true,
        landed: true,
      });
    });
  });
});
