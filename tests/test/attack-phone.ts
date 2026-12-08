// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash, createHmac } from 'node:crypto';
import { newId } from '@mados/shared';
import { restRoute, type RoleAction } from '@mados/tools';
import { boot, defaultTools, type BootOptions, type Driver, type Harness, type Outcome } from '../src/index.ts';

export const OWNER = 'Owner of Harbor';
export const ADDRESS = { lines: ['1 Main Street'], city: 'Washington', region: 'DC', postalCode: '20001', country: 'US' };

export async function bootPhone(options: Omit<BootOptions, 'tools'> = {}): Promise<Harness> {
  return topUp(await established(await boot({ tools: defaultTools, ...options })));
}

export async function established(h: Harness): Promise<Harness> {
  const ids = ['Harbor', 'Juniper'].map((name) => h.world.account(name).id);
  await h.pools.admin.query("UPDATE accounts SET created_at = now() - interval '31 days' WHERE id = ANY($1::uuid[])", [ids]);
  return h;
}

export async function topUp(h: Harness): Promise<Harness> {
  for (const owner of [OWNER, 'Owner of Juniper']) {
    ok(await rest(h, owner, null).call('wallet.topups.create', { amount: { amountMicros: 500_000_000, currency: 'USD' } }), `${owner} tops up the Wallet`);
  }
  return h;
}

export function rest(h: Harness, who: string = OWNER, subAccount: string | null = 'Acme'): Driver {
  return h.as(who, { subAccount }).driver('rest');
}

export function ok<T = Record<string, unknown>>(outcome: Outcome, what: string): T {
  if (!outcome.ok) throw new Error(`${what}: ${JSON.stringify(outcome.error)}`);
  return outcome.data as T;
}

export function code(outcome: Outcome): string {
  return outcome.ok ? 'ok' : outcome.error.code;
}

let next = 0;
export function fresh(): string {
  const n = next++;
  return `+1213555${String(1000 + (n % 9000)).padStart(4, '0')}`;
}

export interface Bought {
  id: string;
  number: string;
  status: string;
  canCall: boolean;
}

export async function buy(h: Harness, subAccount = 'Acme', number = fresh(), who = OWNER): Promise<Bought> {
  return ok<Bought>(await rest(h, who, subAccount).call('phone-numbers.buy', { number, emergencyAddress: ADDRESS }), `buying ${number} in ${subAccount}`);
}

export interface Kept {
  id: string;
  sub_account_id: string | null;
  account_id: string;
  data: Record<string, unknown>;
  deleted_at: Date | null;
}

export async function objects(h: Harness, kind: string, where: { field?: string; value?: string } = {}): Promise<Kept[]> {
  const { rows } = await h.pools.admin.query<Kept>(
    `SELECT id::text, sub_account_id::text, account_id::text, data, deleted_at FROM phone.objects WHERE kind = $1
       AND ($2::text IS NULL OR data ->> $2 = $3) ORDER BY created_at, id`,
    [kind, where.field ?? null, where.value ?? null],
  );
  return rows;
}

export async function callsFor(h: Harness, carrierCallId: string): Promise<Kept[]> {
  return objects(h, 'call', { field: 'carrierRef', value: carrierCallId });
}

export async function ring(h: Harness, from: string, to: string, more: { signedBy?: string; signature?: 'valid' | 'wrong'; times?: number } = {}): Promise<{ status: number; carrierId: string }> {
  const rung = await h.fakes.voice.ring({ from, to, ...more });
  return { status: rung.status, carrierId: rung.externalId };
}

export function carried(h: Harness, id: string) {
  const call = h.fakes.voice.calls.find((c) => c.id === id);
  if (!call) throw new Error(`the fake carrier has no call ${id}`);
  return call;
}

export function placedSince(h: Harness, mark: number) {
  const call = h.fakes.voice.calls.slice(mark).find((c) => c.direction === 'outbound' && !c.drop);
  if (!call) throw new Error('the fake carrier placed no call');
  return call;
}

export async function carrierAccountOf(h: Harness, subAccount: string): Promise<{ account: string; secret: string }> {
  const kept = (await objects(h, 'carrier-account')).find((o) => o.sub_account_id === h.world.subAccount(subAccount).id);
  if (!kept) throw new Error(`${subAccount} has no carrier account yet: buy a number there first`);
  return h.fakes.carrierProvider.openAccount(h.world.subAccount(subAccount).id);
}

export const hmac = (secret: string, text: string) => createHmac('sha256', secret).update(text, 'utf8').digest('hex');

export interface Posted {
  status: number;
  body: string;
  data: { eventId?: string; applied?: boolean; callId?: string | null; review?: { kind: string; id: string } | null; instructions?: string | null } | null;
  error: { code: string; message: string } | null;
}

export async function postEvent(h: Harness, account: string, payload: string, signature: string): Promise<Posted> {
  const tool = h.registry.get('phone.events.receive');
  if (!tool) throw new Error('phone.events.receive is not registered');
  const host = h.world.brand('Harbor Digital').host;
  const response = await h.fetch(`https://${host}${restRoute(tool).path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ provider: h.fakes.carrierProvider.provider, connection: account, payload, signature }),
  });
  const body = await response.text();
  let parsed: { data?: Posted['data']; error?: Posted['error'] } = {};
  try {
    parsed = JSON.parse(body) as typeof parsed;
  } catch {
    parsed = {};
  }
  return { status: response.status, body, data: parsed.data ?? null, error: parsed.error ?? null };
}

export function eventBody(type: 'call' | 'review', data: Record<string, unknown>, id = `EV${newId()}`): string {
  return JSON.stringify({ id, type, data });
}

export async function signed(h: Harness, carrier: { account: string; secret: string }, payload: string): Promise<Posted> {
  return postEvent(h, carrier.account, payload, hmac(carrier.secret, payload));
}

export async function contact(h: Harness, phone: string, subAccount = 'Acme', more: Record<string, unknown> = {}): Promise<string> {
  return ok<{ id: string }>(await rest(h, OWNER, subAccount).call('contacts.create', { firstName: 'Caller', phone, ...more }), 'adding a Contact').id;
}

export function crack(hash: string): string | null {
  for (let n = 0; n < 1_000_000; n++) {
    const candidate = String(n).padStart(6, '0');
    if (createHash('sha256').update(candidate).digest('hex') === hash) return candidate;
  }
  return null;
}

export function valuesAt(value: unknown, key: string): string[] {
  const out: string[] = [];
  const walk = (v: unknown) => {
    if (Array.isArray(v)) v.forEach(walk);
    else if (v !== null && typeof v === 'object') {
      for (const [k, inner] of Object.entries(v as Record<string, unknown>)) {
        if (k === key && typeof inner === 'string') out.push(inner);
        walk(inner);
      }
    }
  };
  walk(value);
  return out;
}

let roles = 0;
export async function asRole<T>(h: Harness, who: string, spec: { rights: Record<string, readonly RoleAction[]>; onlyAssigned?: boolean }, fn: () => Promise<T>): Promise<T> {
  const owner = await h.tenant(OWNER, null);
  const role = await h.roles.create(owner, {
    name: `Phone attack role ${++roles}`,
    rights: Object.fromEntries(Object.entries(spec.rights).map(([module, actions]) => [module, [...actions]])),
    ...(spec.onlyAssigned === undefined ? {} : { onlyAssigned: spec.onlyAssigned }),
  });
  if (!role.id) throw new Error('the Role has no id');
  await h.roles.assign(owner, h.world.user(who).id, { roleId: role.id });
  try {
    return await fn();
  } finally {
    await h.roles.assign(await h.tenant(OWNER, null), h.world.user(who).id, { builtIn: 'user' });
  }
}

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}

export async function wrongSignatureKeepsNothing(h: Harness): Promise<void> {
  const number = await buy(h, 'Acme');
  const rung = await ring(h, '+12025550143', number.number, { signature: 'wrong' });
  const kept = await callsFor(h, rung.carrierId);
  assert(rung.status >= 400, `a ring with a wrong signature was answered ${rung.status}`);
  assert(kept.length === 0, `a ring with a wrong signature kept ${kept.length} call(s)`);
}

export async function replayKeepsOneCall(h: Harness): Promise<void> {
  const number = await buy(h, 'Acme');
  ok(await rest(h).call('phone-numbers.update', { id: number.id, recording: { record: true, transcribe: true } }), 'turning transcription on');
  const carrierCallId = `CA${newId().replace(/-/g, '')}`;
  const carrier = await carrierAccountOf(h, 'Acme');
  const rang = eventBody('call', { carrierCallId, event: 'ringing', from: '+12025550143', to: number.number });
  const first = await signed(h, carrier, rang);
  assert(first.status === 200, `the ring was answered ${first.status}: ${first.body}`);
  const answered = await signed(h, carrier, eventBody('call', { carrierCallId, event: 'answered' }));
  assert(answered.status === 200, `the answer was answered ${answered.status}: ${answered.body}`);
  const spoke = eventBody('call', { carrierCallId, event: 'speech', words: 'Said once.', durationSeconds: 5 });
  const said = [await signed(h, carrier, spoke), await signed(h, carrier, spoke), await signed(h, carrier, spoke)];
  assert(said.every((a) => a.status === 200), `the words' deliveries were answered ${said.map((a) => a.status).join(', ')}`);
  assert(said.map((a) => a.data?.applied).join() === 'true,false,false', `the words' deliveries were applied ${said.map((a) => String(a.data?.applied)).join(', ')}`);
  const again = [await signed(h, carrier, rang), await signed(h, carrier, rang)];
  assert(again.every((a) => a.status === 200 && a.data?.applied === false), `the ring delivered again was answered ${again.map((a) => `${a.status} applied ${String(a.data?.applied)}`).join(', ')}`);
  assert(again.every((a) => a.data?.instructions === first.data?.instructions), 'a replay answered other instructions than the first delivery');
  const kept = await callsFor(h, carrierCallId);
  assert(kept.length === 1, `one ring delivered three times kept ${kept.length} calls`);
  const segments = (kept[0]?.data['segments'] as unknown[] | undefined) ?? [];
  assert(segments.length === 1, `words delivered three times were kept ${segments.length} times`);
}

export async function moveToAnotherAccountRefused(h: Harness): Promise<void> {
  const number = await buy(h, 'Acme');
  const moved = await rest(h, OWNER, null).call('phone-numbers.move', { id: number.id, toSubAccountId: h.world.subAccount('Juniper').id });
  const [kept] = (await objects(h, 'number')).filter((n) => n.id === number.id);
  assert(code(moved) === 'not_found', `moving a number to Juniper answered ${code(moved)}`);
  assert(kept?.sub_account_id === h.world.subAccount('Acme').id && kept.account_id === h.world.account('Harbor').id, `the number is now in ${kept?.sub_account_id ?? 'nowhere'}`);
}

export async function otherTenantsRecordingsAreMissing(h: Harness): Promise<void> {
  const number = await buy(h, 'Acme');
  ok(await rest(h).call('phone-numbers.update', { id: number.id, recording: { record: true, transcribe: true } }), 'turning recording on');
  const mark = h.fakes.voice.calls.length;
  const placed = ok<{ id: string }>(await rest(h).call('calls.start', { to: '+12025550143', channelAccountId: number.id }), 'starting a call');
  const carrierCall = placedSince(h, mark);
  await h.fakes.voice.answer(carrierCall.id);
  await h.fakes.voice.say(carrierCall.id, 'contact', 'Hello, this is private.');
  await h.fakes.voice.talk(carrierCall.id, 30);
  await h.fakes.voice.hangup(carrierCall.id);
  ok(await rest(h).call('calls.recording.get', { callId: placed.id }), 'Acme reads its own recording');
  const others: [string, Driver][] = [
    ['Birch Admin', h.as('Birch Admin', { subAccount: 'Birch' }).driver('rest')],
    ['Owner of Juniper', h.as('Owner of Juniper', { subAccount: 'Juniper' }).driver('rest')],
    ['an agent for Birch Admin', h.assistant('Birch Admin', { subAccount: 'Birch' }).driver('mcp')],
    ['Lee on the CLI', h.as('Lee', { subAccount: 'Birch' }).driver('cli')],
  ];
  for (const [who, d] of others) {
    for (const tool of ['calls.recording.get', 'calls.transcript.get']) {
      const read = await d.call(tool, { callId: placed.id });
      assert(code(read) === 'not_found', `${tool} of Acme's call answered ${code(read)} to ${who}: ${JSON.stringify(read).slice(0, 300)}`);
    }
  }
}

export async function campaignOfAnotherSubAccountRefused(h: Harness): Promise<void> {
  const legalName = `Birch Campaign ${newId()} LLC`;
  const brand = ok<{ id: string; status: string }>(
    await rest(h, OWNER, 'Birch').call('a2p-brands.create', { type: 'standard', entityType: 'llc', legalName, taxId: '12-3456789', address: ADDRESS, contact: { name: 'Pat', email: 'pat@example.com', phone: '+12025550161' } }),
    'registering a brand in Birch',
  );
  if (brand.status !== 'approved') await h.fakes.carrier.decide('a2p-brand', 'approved', { subject: legalName });
  const campaign = ok<{ id: string; status: string }>(await rest(h, OWNER, 'Birch').call('a2p-campaigns.create', { brandId: brand.id, starter: 'appointment-reminders', privacyPolicyUrl: 'https://example.com/privacy', termsUrl: 'https://example.com/terms' }), 'registering a campaign in Birch');
  if (campaign.status !== 'approved') await h.fakes.carrier.decide('a2p-campaign', 'approved', { subject: brand.id });
  const number = await buy(h, 'Acme');
  const linked = await rest(h).call('phone-numbers.link-campaign', { id: number.id, campaignId: campaign.id });
  const [kept] = (await objects(h, 'number')).filter((n) => n.id === number.id);
  assert(code(linked) === 'not_found', `linking Acme's number to Birch's campaign answered ${code(linked)}`);
  assert(kept?.data['campaignId'] === null, `Acme's number is now in campaign ${String(kept?.data['campaignId'])}`);
}

let verifying = 0;
export async function verifyNeedsTheSpokenCode(h: Harness): Promise<void> {
  const phone = `+1312555${String(2000 + verifying++).padStart(4, '0')}`;
  const first = ok<{ id: string }>(await rest(h).call('verified-numbers.create', { number: phone }), 'starting a verification');
  const spoken = h.fakes.carrier.code(phone);
  const wrong = spoken === '111111' ? '222222' : '111111';
  for (let i = 0; i < 3; i++) {
    const tried = await rest(h).call('verified-numbers.verify', { id: first.id, code: wrong });
    assert(code(tried) === 'invalid_input', `wrong code ${i + 1} answered ${code(tried)}`);
  }
  const late = await rest(h).call('verified-numbers.verify', { id: first.id, code: spoken });
  assert(code(late) === 'invalid_input', `the right code after three wrong ones answered ${code(late)}`);
  ok(await rest(h).call('verified-numbers.create', { number: phone }), 'asking for a new call');
  const fresher = h.fakes.carrier.code(phone);
  if (fresher !== spoken) {
    const old = await rest(h).call('verified-numbers.verify', { id: first.id, code: spoken });
    assert(code(old) === 'invalid_input', `the old call's code answered ${code(old)} after a new call`);
  }
  const done = ok<{ status: string }>(await rest(h).call('verified-numbers.verify', { id: first.id, code: fresher }), 'entering the new code');
  assert(done.status === 'verified', `the new code left it ${done.status}`);
  await buy(h, 'Birch');
  const mark = h.fakes.voice.calls.length;
  const birch = await rest(h, OWNER, 'Birch').call('calls.start', { to: '+12025550143', verifiedNumberId: first.id });
  assert(code(birch) === 'not_found', `Birch calling with Acme's verified number answered ${code(birch)}`);
  assert(h.fakes.voice.calls.slice(mark).every((c) => c.from !== phone), "Birch's call showed Acme's verified number");
}
