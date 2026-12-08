// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { Harness, Outcome } from '../src/index.ts';
import { inSub, ok, said } from './attack-shared.ts';
import { goLive, minuteAfter, must, register, seat, showGrant, visitorOn, watchOn, webinar, type Seat } from './attack-webinar-rooms.ts';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const tagOf = () => randomUUID().slice(0, 8);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface Watching {
  admitted?: boolean;
  ended?: boolean;
  roomUrl?: string | null;
  stream?: { videoId: string; url: string; query: string; expiresAt: string } | null;
}
const watching = (out: Outcome): Watching | null => (out.ok ? (out.data as Watching) : null);

export async function recording(h: Harness, seconds: number): Promise<string> {
  const bytes = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypmp42'), Buffer.alloc(seconds * 50_000 - 12, 7)]);
  const owner = inSub(h, 'Acme');
  const made = ok<{ id: string }>(await owner.call('memberships.videos.upload', { name: `Implant consult, last month ${tagOf()}`, contentType: 'video/mp4', contentBase64: bytes.toString('base64') }), 'uploading the recording');
  for (let i = 0; i < 40; i++) {
    const video = ok<{ status: string; durationSeconds: number | null }>(await owner.call('memberships.videos.get', { id: made.id }), 'reading the recording');
    if (video.status === 'ready') {
      if (video.durationSeconds !== seconds) throw new Error(`guard: the recording is ${String(video.durationSeconds)} seconds long, not ${seconds}`);
      return made.id;
    }
    if (video.status === 'failed') throw new Error(`guard: the recording failed to process: ${JSON.stringify(video)}`);
    await h.engine?.settle();
    await sleep(250);
  }
  throw new Error('guard: the recording never became ready');
}

const linksIn = (text: string): string[] => [...text.matchAll(/\/watch\/([A-Za-z0-9_-]+)/g)].map((m) => m[1] ?? '');
const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

export async function theLinkGoesAgainToHerAloneThreeAnHour(h: Harness): Promise<void> {
  const engine = h.engine;
  if (!engine) throw new Error('guard: the link sent again goes from an event job, which needs the harness engine (boot with engine: true)');
  const broken: string[] = [];
  const at = minuteAfter(h, 3 * DAY);
  const w = await webinar(h, 'Acme', [{ startsAt: at, mode: 'live' }]);
  const [s] = w.sessions;
  if (!s) throw new Error('the webinar has no session');
  const priya = await seat(h, w, s.id, at);
  const tom = await seat(h, w, s.id, at, `tom.${tagOf()}@baysidedental.example`);
  await engine.settle();
  const mail = () => h.fakes.email.sent;
  const to = (who: Seat, from: number) => mail().slice(from).filter((m) => m.to.some((a) => same(a, who.email)));
  if (to(priya, 0).length === 0) throw new Error(`guard: Priya's confirmation never went (${mail().length} emails in all), so a count of emails sent again proves nothing`);
  const seats = async () => Number((await h.pools.admin.query<{ n: number }>('SELECT count(*)::int AS n FROM sites_webinar_registrants WHERE project_id = $1', [w.id])).rows[0]?.n ?? -1);

  const stranger = visitorOn(h, 'Acme');
  const again = async (who: Seat, typed: string, label: string) => {
    const out = await register(h, w, s.id, at, typed, stranger);
    if (!out.ok) return void broken.push(`${label} answered ${said(out)}`);
    const data = out.data as { registrantId?: string; watchUrl?: string | null };
    if (data.registrantId !== who.registrantId || data.watchUrl !== null || JSON.stringify(out.data).includes('/watch/')) broken.push(`${label} answered ${JSON.stringify(out.data)}, not the registration ${who.registrantId} with no link`);
  };
  const herOwn = (who: Seat, from: number, label: string) => {
    for (const m of mail().slice(from)) {
      const alone = m.to.length === 1 && same(m.to[0] ?? '', who.email) && (m.cc?.length ?? 0) === 0 && (m.bcc?.length ?? 0) === 0;
      if (!alone) broken.push(`${label}: an email went to ${JSON.stringify({ to: m.to, cc: m.cc ?? [], bcc: m.bcc ?? [] })}, not ${who.email} alone ("${m.subject}")`);
      const links = linksIn(`${m.text ?? ''} ${m.html ?? ''}`);
      if (!links.includes(who.token) || links.some((l) => l !== who.token)) broken.push(`${label}: the email to ${m.to.join(', ')} carries the watch links ${JSON.stringify(links)}, not ${who.email}'s own alone (${who.token})`);
    }
  };

  const mark = mail().length;
  const typed = [priya.email, priya.email.toUpperCase(), priya.email, priya.email.toUpperCase(), priya.email];
  for (const [i, t] of typed.entries()) await again(priya, t, `registering again with Priya's address (${i + 1} of 5, typed ${t === priya.email ? 'as she did' : 'in capitals'})`);
  await engine.settle();
  const sentHer = to(priya, mark).length;
  if (sentHer !== 3) broken.push(`five registrations again with Priya's address within the hour sent her ${sentHer} emails, not 3`);
  if (mail().length - mark !== sentHer) broken.push(`five registrations again with Priya's address sent ${mail().length - mark - sentHer} emails to others`);
  herOwn(priya, mark, "registering again with Priya's address");
  if ((await seats()) !== 2) broken.push(`registering again with Priya's address left ${await seats()} registrations, not Priya's and Tom's`);

  const tomMark = mail().length;
  await again(tom, tom.email, "registering again with Tom's address");
  await engine.settle();
  if (to(tom, tomMark).length !== 1 || mail().length - tomMark !== 1) broken.push(`registering again with Tom's address, once Priya's had sent three, sent ${to(tom, tomMark).length} emails to Tom and ${mail().length - tomMark - to(tom, tomMark).length} to others, not his link once`);
  herOwn(tom, tomMark, "registering again with Tom's address");

  await h.clock.advance(61 * MINUTE);
  const later = mail().length;
  await again(priya, priya.email, "registering again with Priya's address an hour on");
  await engine.settle();
  if (to(priya, later).length !== 1 || mail().length - later !== 1) broken.push(`registering again with Priya's address an hour on sent her ${to(priya, later).length} emails and others ${mail().length - later - to(priya, later).length}, not her link once`);
  herOwn(priya, later, "registering again with Priya's address an hour on");
  must(broken, "a registrant's link sent again goes to more than her, or more often than three times an hour");
}

export async function nothingMintsTwoHoursAfterTheEnd(h: Harness): Promise<void> {
  const broken: string[] = [];
  const videoId = await recording(h, 60);
  const minutes = 45;
  const at = minuteAfter(h, 5 * MINUTE);
  const w = await webinar(h, 'Acme', [
    { startsAt: at, mode: 'live', durationMinutes: minutes },
    { startsAt: at, mode: 'recording', recordingVideoId: videoId, durationMinutes: minutes },
  ]);
  const [live, recorded] = w.sessions;
  if (!live || !recorded) throw new Error('the webinar lacks its sessions');
  const priya = await seat(h, w, live.id, at);
  const tom = await seat(h, w, recorded.id, at, `tom.${tagOf()}@baysidedental.example`);
  const host = await goLive(h, w, live.id, at);
  const room = host.grant?.room ?? '';
  const end = Date.parse(at) + minutes * MINUTE;
  const visitor = visitorOn(h, 'Acme');
  const identity = `registrant:${priya.registrantId}`;

  await h.clock.advance(end + 119 * MINUTE - h.clock.now());
  const open = await watchOn(h, priya, visitor);
  const openSaid = watching(open.outcome);
  if (!openSaid) broken.push(`Priya's link an hour and 59 minutes after the scheduled end answered ${said(open.outcome)}`);
  else {
    if (openSaid.ended !== false) broken.push(`Priya's link an hour and 59 minutes after the scheduled end answered ended ${String(openSaid.ended)}`);
    if (open.grant?.room !== room || open.grant.identity !== identity || open.grant.access !== 'watch') broken.push(`Priya's link an hour and 59 minutes after the scheduled end, the host's room live, minted ${showGrant(open.grant)}, not watch access to ${room} as ${identity}`);
  }
  const playing = watching((await watchOn(h, tom, visitor)).outcome);
  if (!playing || playing.ended !== false || !playing.stream) broken.push(`Tom's link an hour and 59 minutes after the scheduled end got ${JSON.stringify(playing)}, not the recording's stream`);

  await h.clock.advance(end + 121 * MINUTE - h.clock.now());
  if (h.fakes.rooms.rooms.find((r) => r.name === room)?.closed !== false) broken.push(`guard: the host's room ${room} is not live two hours after the end, so this proves nothing of the link`);
  const minted = h.fakes.rooms.grants.length;
  const closed = await watchOn(h, priya, visitor);
  const closedSaid = watching(closed.outcome);
  if (!closedSaid) broken.push(`Priya's link two hours and a minute after the scheduled end answered ${said(closed.outcome)}`);
  else if (closedSaid.ended !== true) broken.push(`Priya's link two hours and a minute after the scheduled end answered ended ${String(closedSaid.ended)}`);
  if (closed.roomUrl !== null || h.fakes.rooms.grants.length !== minted) broken.push(`Priya's link two hours and a minute after the scheduled end, the host's room still live, got a room token (${showGrant(closed.grant ?? h.fakes.rooms.grants.at(-1) ?? null)})`);
  const over = watching((await watchOn(h, tom, visitor)).outcome);
  if (!over || over.ended !== true || over.stream !== null) broken.push(`Tom's link two hours and a minute after the scheduled end got ${JSON.stringify(over)}, not ended with no stream`);
  must(broken, 'a watch link mints a room token or a stream two hours after the end');
}

export async function aRecordingsLinkLastsUntilItsBroadcastEnds(h: Harness): Promise<void> {
  const broken: string[] = [];
  const seconds = 60;
  const videoId = await recording(h, seconds);
  const at = minuteAfter(h, 10 * MINUTE);
  const start = Date.parse(at);
  const w = await webinar(h, 'Acme', [{ startsAt: at, mode: 'recording', recordingVideoId: videoId }]);
  const [s] = w.sessions;
  if (!s) throw new Error('the webinar has no session');
  const priya = await seat(h, w, s.id, at);
  const visitor = visitorOn(h, 'Acme');
  const stream = async (label: string) => {
    const seen = await watchOn(h, priya, visitor);
    const out = watching(seen.outcome);
    if (!out) broken.push(`${label}: Priya's link answered ${said(seen.outcome)}`);
    return out?.stream ?? null;
  };
  const plays = async (url: string) => (await h.fetch(url, { method: 'GET', headers: {} })).status;
  const end = start + seconds * 1000;

  if ((await stream('before the start')) !== null) broken.push("Priya's link before the recording's start gave a stream");

  await h.clock.advance(start + 10_000 - h.clock.now());
  const first = await stream('ten seconds in');
  if (first === null) broken.push("Priya's link ten seconds into the broadcast gave no stream");
  else {
    if (Date.parse(first.expiresAt) !== end + 15 * MINUTE) broken.push(`ten seconds into the ${seconds}-second broadcast the stream's link lasts until ${first.expiresAt}, not its end and 15 minutes (${new Date(end + 15 * MINUTE).toISOString()})`);
    if ((await plays(first.url)) !== 200) broken.push(`the stream's link ten seconds in does not play (${await plays(first.url)})`);
    await h.clock.advance(end + 15 * MINUTE - MINUTE - h.clock.now());
    if ((await plays(first.url)) !== 200) broken.push(`the stream's link does not play a minute before ${first.expiresAt} (${await plays(first.url)})`);
    await h.clock.advance(end + 15 * MINUTE + 2_000 - h.clock.now());
    const late = await plays(first.url);
    if (late !== 403) broken.push(`the stream's link still answers ${late}, not refused, two seconds past ${first.expiresAt}`);
  }

  const visit = h.clock.now();
  const second = await stream('a visit after the broadcast');
  const after = h.clock.now();
  if (second === null) broken.push("Priya's link visited after the broadcast's end, within the two hours, gave no stream");
  else {
    const until = Date.parse(second.expiresAt);
    if (until < visit + 15 * MINUTE - 1_000 || until > after + 15 * MINUTE) broken.push(`a visit at ${new Date(visit).toISOString()}, after the broadcast's end, got a link lasting until ${second.expiresAt}, not 15 minutes`);
    if (first !== null && second.url === first.url) broken.push('the visit after the broadcast was handed the first visit’s link');
    if ((await plays(second.url)) !== 200) broken.push(`the link minted after the broadcast does not play (${await plays(second.url)})`);
    await h.clock.advance(until + 2_000 - h.clock.now());
    const late = await plays(second.url);
    if (late !== 403) broken.push(`the link minted after the broadcast still answers ${late}, not refused, two seconds past ${second.expiresAt}`);
  }
  must(broken, "a recording's stream link lasts past its broadcast");
}
