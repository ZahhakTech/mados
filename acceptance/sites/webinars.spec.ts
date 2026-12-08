// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { ada } from '../_support/steps.ts';
import * as M from '../contracts/memberships.ts';
import { DAY, S, USER, asKim, assistant, call, data, done, entries, forbiddenEach, loggedByAssistant, publish, refused, rest, visitor, without } from './helpers.ts';

const BASE = ['sites.projects.get', 'sites.projects.publish', 'sites.webinars.get', 'sites.webinars.watch', 'contacts.create'];

export const uses: BindingFile['uses'] = {
  'sites.webinar.create.ac1': BASE,
  'sites.webinar.create.ac2': BASE,
  'sites.webinar.create.ac3': BASE,
  'sites.webinar.create.ac4': BASE,
  'sites.webinar.create.ac5': [...BASE, 'memberships.videos.upload'],
  'sites.webinar.create.ac6': [...BASE, 'grants.create'],
};

const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypmp42'), Buffer.alloc(256, 7)]).toString('base64');

const WEEKLY = { rule: 'FREQ=WEEKLY;BYDAY=TU', timeZone: 'Europe/Paris', startsAt: '18:00' };

function tokenOf(watchUrl: string | null): string {
  if (watchUrl === null) throw new Error('a first registration answered no watch link');
  return new URL(watchUrl).pathname.split('/').filter(Boolean).at(-1) ?? '';
}

function nextTuesday(now: number): string {
  for (let d = 1; d <= 8; d++) {
    const day = new Date(now + d * DAY);
    if (day.getUTCDay() !== 2) continue;
    const ymd = day.toISOString().slice(0, 10);
    const offset = new Intl.DateTimeFormat('en-US', { timeZone: 'Europe/Paris', timeZoneName: 'shortOffset' }).formatToParts(new Date(`${ymd}T12:00:00Z`)).find((p) => p.type === 'timeZoneName')?.value ?? 'GMT+1';
    const hours = Number(/GMT([+-]\d+)/.exec(offset)?.[1] ?? '1');
    return new Date(Date.parse(`${ymd}T18:00:00Z`) - hours * 3600_000).toISOString();
  }
  throw new Error('no Tuesday in the next 8 days');
}

async function growthClinic(h: Parameters<typeof rest>[0], expect: Parameters<typeof done>[0]) {
  const made = await done(expect, rest(h, USER), S.WebinarCreate, { name: `Growth clinic ${Date.now()}`, sessions: [{ startsAt: null, recurrence: WEEKLY, mode: 'live' }] }, "creating 'Growth clinic'");
  await publish(h, expect, made.project);
  const session = made.sessions[0];
  if (!session) throw new Error('the webinar has no session');
  return { ...made, session };
}

export default {
  'sites.webinar.create.ac1': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const clinic = await growthClinic(h, expect);
    const mark = h.fakes.email.sent.length;
    const before = (await entries(h, a.id)).length;
    const registered = await done(expect, visitor(h), S.WebinarRegister, { webinarId: clinic.webinarId, sessionId: clinic.session.id, startsAt: nextTuesday(h.clock.now()), email: a.email ?? '' }, "registering for next Tuesday's session");
    expect.equal(registered.contactId ?? null, null, "the visitor's answer names no Contact");
    expect.ok((await entries(h, a.id)).length > before, "Ada's Contact records the session");
    await h.engine?.settle();
    const mail = h.fakes.email.sent.slice(mark).find((m) => m.to.includes(a.email ?? '?'));
    const link = registered.watchUrl;
    expect.ok(link !== null && mail !== undefined && `${mail.html ?? ''} ${mail.text ?? ''}`.includes(link), 'a confirmation email with her personal watch link reaches her');
    expect.equal((await done(expect, rest(h, USER), S.WebinarGet, { webinarId: clinic.webinarId }, 'reading the webinar')).registrants, 1, 'the registrant count shows 1');
  },
  'sites.webinar.create.ac2': async ({ h, expect }) => {
    await asKim(h, without('create'), async (kim) => forbiddenEach(expect, await call(kim, S.WebinarCreate, { name: `Growth clinic ${Date.now()}` }), 'creating a webinar'));
  },
  'sites.webinar.create.ac3': async ({ h, expect }) => {
    const made = await done(expect, rest(h, USER), S.WebinarCreate, { name: `Growth clinic ${Date.now()}` }, "the draft 'Growth clinic'");
    refused(expect, await call(rest(h, USER), S.WebinarSessionsUpdate, { webinarId: made.webinarId, sessions: [{ recurrence: { rule: WEEKLY.rule, startsAt: '18:00' }, mode: 'live' }] }), 'invalid_input', 'a recurring session with no time zone', 'sessions.0.recurrence.timeZone');
  },
  'sites.webinar.create.ac4': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const clinic = await growthClinic(h, expect);
    const registered = await done(expect, visitor(h), S.WebinarRegister, { webinarId: clinic.webinarId, sessionId: clinic.session.id, startsAt: nextTuesday(h.clock.now()), email: a.email ?? '' }, 'Ada registering');
    const token = tokenOf(registered.watchUrl);
    expect.equal(data<{ admitted: boolean }>(await call(visitor(h), S.WebinarWatch, { token, deviceToken: 'ada-phone' }), 'Ada opening her link').admitted, true, 'Ada is admitted');
    forbiddenEach(expect, await call(visitor(h), S.WebinarWatch, { token, deviceToken: 'bob-laptop' }), 'Bob opening the forwarded link');
  },
  'sites.webinar.create.ac5': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const recording = await done(expect, rest(h, USER), M.VideosUpload, { name: 'Growth clinic, last month', contentType: 'video/mp4', contentBase64: MP4 }, "uploading last month's recording");
    await h.engine?.settle();
    const tuesday = nextTuesday(h.clock.now());
    const made = await done(expect, rest(h, USER), S.WebinarCreate, { name: `Growth clinic ${Date.now()}`, sessions: [{ startsAt: tuesday, recurrence: null, mode: 'recording', recordingVideoId: recording.id }] }, "'Growth clinic' playing the recording on Tuesday at 18:00");
    await publish(h, expect, made.project);
    const session = made.sessions[0];
    if (!session) throw new Error('the webinar has no session');
    const registered = await done(expect, visitor(h), S.WebinarRegister, { webinarId: made.webinarId, sessionId: session.id, startsAt: tuesday, email: a.email ?? '' }, 'Ada registering');
    const token = tokenOf(registered.watchUrl);
    await h.clock.advance(Date.parse(tuesday) + 5 * 60_000 - h.clock.now());
    const watching = data<{ admitted: boolean; positionSeconds: number; canSeekAhead: boolean }>(await call(visitor(h), S.WebinarWatch, { token, deviceToken: 'ada-phone' }), 'Ada joining at 18:05');
    expect.equal(watching.admitted, true, 'Ada is admitted');
    expect.ok(Math.abs(watching.positionSeconds - 300) <= 5, `she sees the recording at minute 5, as if live (${watching.positionSeconds} s)`);
    expect.equal(watching.canSeekAhead, false, 'and cannot skip ahead');
  },
  'sites.webinar.create.ac6': async ({ h, expect }) => {
    const { grant, driver } = await assistant(h, expect);
    const made = await done(expect, driver, S.WebinarCreate, { name: `Growth clinic ${Date.now()}`, sessions: [{ startsAt: null, recurrence: WEEKLY, mode: 'live' }] }, "the assistant creating 'Growth clinic'");
    expect.equal([made.project.type, made.project.status], ['webinar', 'draft'], 'a draft webinar exists');
    const names = made.project.pages.map((p) => `${p.name} ${p.path}`.toLowerCase()).join(' ');
    for (const page of ['registration', 'confirmation', 'watch']) expect.ok(names.includes(page), `with a ${page} page`);
    await loggedByAssistant(h, expect, made.project.id, grant.id, USER, 'the creation');
  },
} satisfies Bindings;
