// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash } from 'node:crypto';
import { addPublicToken } from '@mados/db';
import { hiddenAddresses } from '@mados/shared';
import { DueEvent, scheduleEvent, takeDue } from '@mados/engine';
import { EXAMPLE_ID, Id, actingUser, changed, dbOf, kept, listKey, notFound, one, placeOf, readCursor, recordTool, rows, unseenIds, writeCursor, type Place } from '@mados/record-core';
import { EventJobInput, ToolError, VISITOR_SENDS, countVisitorSends, defineAttemptLimit, sameValue, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { nowIso, projectOut, siteUrl, type Deps } from '../deps.ts';
import { brandStyles, insertNewProject } from '../new-project.ts';
import { Instant, Project } from '../schemas.ts';
import { refuse } from '../save.ts';
import { startFiles } from '../starters.ts';
import type { LiveRooms } from '@mados/rooms';
import { MODULE, requireProject, setSettings, type ProjectRow } from '../store.ts';
import { visitorHosts } from '../visitors/site.ts';
import {
  DEFAULT_MINUTES,
  JOIN_EARLY_MS,
  REGISTERED,
  REGISTERED_AGAIN,
  REGISTRANT_KIND,
  REMINDERS_MS,
  REMINDER_DUE,
  ROOM_KIND,
  WATCH_GRACE_MS,
  WEBINAR_TOKEN,
  isOccurrence,
  localTimeProblem,
  nextOccurrence,
  roomName,
  ruleProblem,
  sessionOut,
  sessionsOf,
  timeZoneProblem,
  todayIn,
  watchToken,
  webinarOfToken,
  type Session,
} from '../webinars.ts';

const ERASED_ADDRESS = /^erased-[0-9a-f-]+@erased\.invalid$/;

const LINK_AGAIN = defineAttemptLimit({
  name: 'sites.webinars.link-again',
  per: 'place',
  rule: { slowAfter: null, pauseAfter: 3, pauseMs: 3_600_000, quietMs: 3_600_000 },
  past: 'skip',
  onPass: 'none',
  message: 'Past this limit the link is not emailed again; the answer is the same.',
});

const VIDEO_GET = 'memberships.videos.get';
const VIDEO_REPLAY = 'memberships.videos.replay';
const IMPORT_RECORDING = 'memberships.videos.import-recording';
const KEEP_DUE = 'sites.webinar.recording';
const KEEP_TOOL = 'sites.webinars.recordings.keep';
const KEEP_EVERY_MS = 5 * 60_000;
const KEEP_TRIES = 12;

const WatchStream = z.object({
  videoId: Id,
  url: z.string(),
  query: z.string(),
  expiresAt: Instant,
  thumbnailUrl: z.string().nullable(),
  captions: z.array(z.object({ language: z.string(), label: z.string(), url: z.string() })),
  session: z.string(),
  durationSeconds: z.number(),
});

const Recurrence = z.object({ rule: z.string().max(500), timeZone: z.string(), startsAt: z.string() });
const SessionOut = z.object({
  id: Id,
  startsAt: Instant.nullable(),
  recurrence: Recurrence.nullable(),
  mode: z.enum(['live', 'recording']),
  recordingVideoId: Id.nullable(),
  durationMinutes: z.number().int(),
});
const SessionIn = z.object({
  id: Id.optional(),
  startsAt: Instant.nullable().optional(),
  recurrence: z.object({ rule: z.string().max(500), timeZone: z.string().optional(), startsAt: z.string() }).nullable().optional(),
  mode: z.enum(['live', 'recording']),
  recordingVideoId: Id.nullable().optional(),
  durationMinutes: z.number().int().min(5).max(24 * 60).optional(),
});
type SessionIn = z.output<typeof SessionIn>;

const WebinarOut = z.object({ webinarId: Id, projectId: Id, sessions: z.array(SessionOut), registrants: z.number().int() });

interface RegistrantRow {
  id: string;
  project_id: string;
  session_id: string;
  starts_at: Date;
  contact_id: string | null;
  email: string;
  device_hash: string | null;
  opened_at: Date | null;
  version: string;
}

interface RoomRow {
  id: string;
  room: string;
  status: 'live' | 'ended';
  recording: boolean;
  video_id: string | null;
  version: string;
}

const REGISTRANT = 'SELECT id, project_id, session_id, starts_at, contact_id, email, device_hash, opened_at, version::text AS version FROM sites_webinar_registrants';
const ROOM = 'SELECT id, room, status, recording, video_id, version::text AS version FROM sites_webinar_rooms';

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

export function webinarTools(deps: Deps & { rooms: LiveRooms | null; roomsUrl: string | null }): AnyTool[] {
  const webinarProject = async (db: ClientBase, place: Place, id: string, lock = false): Promise<ProjectRow> => {
    const project = await requireProject(db, place, id, nowIso(deps), { lock });
    if (project.type !== 'webinar') refuse([{ path: 'webinarId', message: `${project.name} is a ${project.type}, not a webinar.` }]);
    return project;
  };
  const registrantCount = async (db: ClientBase, place: Place, projectId: string): Promise<number> =>
    Number((await one<{ n: string }>(db, 'SELECT count(*)::text AS n FROM sites_webinar_registrants WHERE sub_account_id = $1 AND account_id = $2 AND project_id = $3', [place.subAccountId, place.accountId, projectId]))?.n ?? 0);
  const webinarOut = async (db: ClientBase, place: Place, project: ProjectRow) => ({
    webinarId: project.id,
    projectId: project.id,
    sessions: sessionsOf(project.settings).map(sessionOut),
    registrants: await registrantCount(db, place, project.id),
  });
  const baseUrl = (project: Pick<ProjectRow, 'site_key' | 'domain'>) => (project.domain !== null ? `https://${project.domain}/` : siteUrl(deps, project.site_key));
  const watchUrl = (project: Pick<ProjectRow, 'id' | 'site_key' | 'domain'>, registrantId: string) => `${baseUrl(project)}watch/${watchToken(deps.previewKey, project.id, registrantId)}`;

  const sessionsFrom = async (context: ToolContext, given: readonly SessionIn[], current: readonly Session[]): Promise<Session[]> => {
    const problems: { path: string; message: string }[] = [];
    const seen = new Set<string>();
    const out: Session[] = [];
    const now = deps.now();
    for (const [i, s] of given.entries()) {
      const at = `sessions.${i}`;
      const before = s.id === undefined ? undefined : current.find((c) => c.id === s.id);
      if (s.id !== undefined && seen.has(s.id)) problems.push({ path: `${at}.id`, message: 'Two sessions have the same id.' });
      const startsAt = s.startsAt ?? null;
      const recurrence = s.recurrence ?? null;
      if (startsAt !== null && recurrence !== null) problems.push({ path: at, message: 'A session starts once (startsAt) or repeats (recurrence), not both.' });
      if (startsAt === null && recurrence === null) problems.push({ path: `${at}.startsAt`, message: 'Give the session a start time, or a rule it repeats by.' });
      let rec: Session['recurrence'] = null;
      if (recurrence !== null) {
        const zone = recurrence.timeZone?.trim() ?? '';
        if (zone === '') problems.push({ path: `${at}.recurrence.timeZone`, message: 'A repeating session needs its time zone, such as Europe/Paris, so its time stays right across clock changes.' });
        else {
          const problem = timeZoneProblem(zone);
          if (problem) problems.push({ path: `${at}.recurrence.timeZone`, message: problem });
        }
        const ruleWrong = ruleProblem(recurrence.rule);
        if (ruleWrong) problems.push({ path: `${at}.recurrence.rule`, message: ruleWrong });
        const timeWrong = localTimeProblem(recurrence.startsAt);
        if (timeWrong) problems.push({ path: `${at}.recurrence.startsAt`, message: timeWrong });
        rec = { rule: recurrence.rule.trim(), timeZone: zone, startsAt: recurrence.startsAt };
      }
      const videoId = s.recordingVideoId === undefined ? (before?.recordingVideoId ?? null) : s.recordingVideoId;
      if (videoId !== null && videoId !== before?.recordingVideoId) {
        const video = await context.tools.call(VIDEO_GET, { id: videoId });
        if (!video.ok) {
          if (video.error.code !== 'not_found') throw new ToolError(video.error);
          problems.push({ path: `${at}.recordingVideoId`, message: 'There is no such video in this Sub-account\'s video library.' });
        }
      }
      const id = before?.id ?? s.id ?? uuidv7();
      seen.add(id);
      const sameRule = before?.recurrence !== null && before?.recurrence !== undefined && rec !== null && sameValue(before.recurrence, rec);
      out.push({
        id,
        startsAt,
        recurrence: rec,
        mode: s.mode,
        recordingVideoId: videoId,
        durationMinutes: s.durationMinutes ?? before?.durationMinutes ?? DEFAULT_MINUTES,
        since: rec === null ? null : sameRule ? (before?.since ?? null) : problems.length === 0 ? todayIn(rec.timeZone, now) : null,
      });
    }
    if (problems.length > 0) refuse(problems);
    return out;
  };

  const create = recordTool({
    name: 'sites.webinars.create',
    title: 'Create a webinar',
    description:
      "Creates a webinar as an unpublished draft in the Brand's styles: a project with registration, confirmation and watch pages, and its sessions, each starting once (startsAt) or repeating by a rule (recurrence: an iCalendar RRULE such as FREQ=WEEKLY;BYDAY=TU, a local time such as 18:00 and a named time zone), run live in the live room or played from a course video (mode recording, recordingVideoId). Change the pages with sites.pages.*, the sessions with sites.webinars.sessions.update, and publish with sites.projects.publish.",
    input: z.object({ name: z.string().trim().min(1).max(255), sessions: z.array(SessionIn).max(50).optional() }),
    output: z.object({ project: Project, webinarId: Id, sessions: z.array(SessionOut), registrants: z.number().int() }),
    tables: ['sites_projects', 'sites_versions'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'create' },
    includes: ['brands.theme.get', VIDEO_GET],
    examples: [{ name: 'Growth clinic', sessions: [{ startsAt: null, recurrence: { rule: 'FREQ=WEEKLY;BYDAY=TU', timeZone: 'Europe/Paris', startsAt: '18:00' }, mode: 'live' as const }] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const sessions = await sessionsFrom(context, input.sessions ?? [], []);
      const id = uuidv7();
      const now = nowIso(deps);
      const files = startFiles('webinar', input.name, id, await brandStyles(context));
      await insertNewProject(context, db, place, id, { name: input.name, type: 'webinar', origin: { kind: 'blank' } }, files, now);
      const project = await requireProject(db, place, id, now);
      if (sessions.length > 0) await setSettings(context, db, place, project, { ...project.settings, webinar: { sessions } }, now);
      await addPublicToken(db, { kind: WEBINAR_TOKEN, value: id });
      const saved = await requireProject(db, place, id, now);
      return { project: projectOut(deps, saved), ...(await webinarOut(db, place, saved)) };
    },
  });

  const get = recordTool({
    name: 'sites.webinars.get',
    title: 'Read a webinar',
    description: 'A webinar: its sessions (one-off or repeating, live or a recording) and how many people registered.',
    input: z.object({ webinarId: Id }),
    output: WebinarOut,
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ webinarId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      return webinarOut(db, place, await webinarProject(db, place, input.webinarId));
    },
  });

  const registrants = recordTool({
    name: 'sites.webinars.registrants.list',
    title: "List a webinar's registrants",
    description:
      "A webinar's registrants, newest first, or one session's: each with the occurrence they registered for, their Contact and email, when they registered and whether they opened their watch link. They follow the caller's Record visibility: one whose Contact the Role does not show is left out, and an email the Role hides stays hidden (null), as does an erased registrant's.",
    input: z.object({ webinarId: Id, sessionId: Id.optional(), cursor: z.string().optional(), limit: z.coerce.number().int().min(1).max(200).optional() }),
    output: z.object({
      registrants: z.array(z.object({ id: Id, sessionId: Id, startsAt: Instant, contactId: Id.nullable(), email: z.string().nullable(), registeredAt: Instant, openedAt: Instant.nullable() })),
      cursor: z.string().nullable(),
    }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ webinarId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const project = await webinarProject(db, place, input.webinarId);
      const key = listKey({ list: 'sites.webinars.registrants.list', webinarId: project.id, sessionId: input.sessionId ?? null });
      const offset = input.cursor === undefined ? 0 : readCursor(input.cursor, key);
      const limit = input.limit ?? 50;
      const all = await rows<RegistrantRow & { created_at: Date }>(
        db,
        `SELECT id, project_id, session_id, starts_at, contact_id, email, device_hash, opened_at, version::text AS version, created_at FROM sites_webinar_registrants
          WHERE sub_account_id = $1 AND account_id = $2 AND project_id = $3 AND ($4::uuid IS NULL OR session_id = $4) ORDER BY created_at DESC, id DESC`,
        [place.subAccountId, place.accountId, project.id, input.sessionId ?? null],
      );
      const contacts = [...new Set(all.map((r) => r.contact_id).filter((id): id is string => id !== null))];
      const hidden = await unseenIds(context, place, contacts);
      const shown = all.filter((r) => r.contact_id === null || !hidden.has(r.contact_id));
      const emailHidden = hiddenAddresses(context.visibility.hiddenFields).email;
      return {
        registrants: shown.slice(offset, offset + limit).map((r) => ({
          id: r.id,
          sessionId: r.session_id,
          startsAt: r.starts_at.toISOString(),
          contactId: r.contact_id,
          email: emailHidden || ERASED_ADDRESS.test(r.email) ? null : r.email,
          registeredAt: r.created_at.toISOString(),
          openedAt: r.opened_at?.toISOString() ?? null,
        })),
        cursor: shown.length > offset + limit ? writeCursor(offset + limit, key) : null,
      };
    },
  });

  const update = recordTool({
    name: 'sites.webinars.sessions.update',
    title: "Change a webinar's sessions",
    description:
      "Sets a webinar's sessions, at once: each starts once (startsAt) or repeats by a rule (recurrence: rule, timeZone, local startsAt), runs live or plays a course video (recordingVideoId), and keeps its id when named. People registered for a session keep their seat and link.",
    input: z.object({ webinarId: Id, sessions: z.array(SessionIn).max(50) }),
    output: WebinarOut,
    tables: ['sites_projects'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    includes: [VIDEO_GET],
    examples: [{ webinarId: EXAMPLE_ID, sessions: [{ startsAt: '2026-12-01T17:00:00.000Z', mode: 'live' as const }] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const project = await webinarProject(db, place, input.webinarId, true);
      const current = sessionsOf(project.settings);
      const sessions = await sessionsFrom(context, input.sessions, current);
      await addPublicToken(db, { kind: WEBINAR_TOKEN, value: project.id });
      if (sameValue(sessions, current)) return kept(context, await webinarOut(db, place, project));
      await setSettings(context, db, place, project, { ...project.settings, webinar: { sessions } }, nowIso(deps));
      return webinarOut(db, place, await requireProject(db, place, project.id, nowIso(deps)));
    },
  });

  const register = recordTool({
    name: 'sites.webinars.register',
    title: 'Register for a webinar',
    description:
      "A visitor on a published webinar registers for one occurrence of one session (startsAt, an occurrence of that session yet to end): the Contact is added or matched by email and tagged with the webinar, the registration is recorded, and a confirmation with the personal watch link (watchUrl) is emailed, with reminders a day and an hour before. Registering again for the same occurrence with an address already registered answers the same registration with no link (watchUrl null): the registrant's own link is emailed again, to that address alone, at most three times an hour.",
    input: z.object({
      webinarId: Id,
      sessionId: Id,
      startsAt: Instant,
      email: z.string().trim().min(3).max(320),
      firstName: z.string().trim().max(100).optional(),
      lastName: z.string().trim().max(100).optional(),
    }),
    output: z.object({ registrantId: Id, contactId: z.null(), watchUrl: z.string().nullable() }),
    tables: ['sites_webinar_registrants'],
    actionClass: 'irreversible',
    undo: { none: 'A registration stays; the Contact can be untagged.' },
    permission: { module: MODULE, action: 'create' },
    principals: ['visitor'],
    attemptLimits: [LINK_AGAIN, ...VISITOR_SENDS],
    visitor: { token: (input) => ({ kind: WEBINAR_TOKEN, value: input.webinarId }), mayCall: ['contacts.upsert'], allowedHosts: (_input, context) => visitorHosts(dbOf(context), placeOf(context.tenant), deps) },
    examples: [{ webinarId: EXAMPLE_ID, sessionId: EXAMPLE_ID, startsAt: '2026-12-01T17:00:00.000Z', email: 'ada@example.com' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const project = await requireProject(db, place, input.webinarId, nowIso(deps));
      if (project.type !== 'webinar' || project.live === null) throw notFound();
      const session = sessionsOf(project.settings).find((s) => s.id === input.sessionId);
      if (!session) refuse([{ path: 'sessionId', message: 'This webinar has no such session.' }]);
      const at = Date.parse(input.startsAt);
      const ended = at + session.durationMinutes * 60_000 <= deps.now();
      if (!isOccurrence(session, at) || ended) refuse([{ path: 'startsAt', message: ended ? 'That session has already taken place.' : 'That is not when this session takes place: pick one of its dates.' }]);
      const email = input.email.toLowerCase();
      const again = await one<RegistrantRow>(db, `${REGISTRANT} WHERE sub_account_id = $1 AND account_id = $2 AND project_id = $3 AND session_id = $4 AND starts_at = $5 AND lower(email) = $6`, [
        place.subAccountId,
        place.accountId,
        project.id,
        session.id,
        new Date(at),
        email,
      ]);
      if (again) {
        const answer = { registrantId: again.id, contactId: null, watchUrl: null };
        if ('skipped' in (await context.attempts.count(LINK_AGAIN, again.id))) return kept(context, answer);
        if ((await countVisitorSends(context, [email])) !== null) return kept(context, answer);
        context.activity.event({ type: REGISTERED_AGAIN, schemaVersion: 1, recordKind: REGISTRANT_KIND, recordId: again.id, data: { webinarId: project.id, sessionId: session.id } });
        return answer;
      }
      const refused = await countVisitorSends(context, [email]);
      if (refused !== null) throw refused;
      const tag = `Webinar: ${project.name}`.slice(0, 100);
      const upserted = await context.tools.call('contacts.upsert', {
        email: input.email,
        ...(input.firstName ? { firstName: input.firstName } : {}),
        ...(input.lastName ? { lastName: input.lastName } : {}),
        tags: [tag],
        source: `Webinar: ${project.name}`.slice(0, 200),
        updatesMatched: true,
      });
      if (!upserted.ok) throw new ToolError(upserted.error);
      const contactId = (upserted.data as { contact: { id: string } }).contact.id;
      const id = uuidv7();
      const now = nowIso(deps);
      const state = { projectId: project.id, sessionId: session.id, startsAt: new Date(at).toISOString(), contactId, email };
      await db.query(
        `INSERT INTO sites_webinar_registrants (sub_account_id, account_id, id, project_id, session_id, starts_at, contact_id, email, token_hash, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [place.subAccountId, place.accountId, id, project.id, session.id, new Date(at), contactId, email, sha256(watchToken(deps.previewKey, project.id, id)), now],
      );
      changed(context, REGISTRANT_KIND, id, null, { value: state, version: 1 });
      context.activity.event({ type: REGISTERED, schemaVersion: 1, recordKind: REGISTRANT_KIND, recordId: id, data: { webinarId: project.id, sessionId: session.id, contactId } });
      for (const ahead of REMINDERS_MS) {
        if (at - ahead <= deps.now()) continue;
        await scheduleEvent(db, { key: `sites.webinar.reminder.${id}.${ahead}`, type: REMINDER_DUE, recordKind: REGISTRANT_KIND, recordId: id, data: {}, at: new Date(at - ahead).toISOString(), now: deps.now() });
      }
      return { registrantId: id, contactId: null, watchUrl: watchUrl(project, id) };
    },
  });

  const loadRoom = (db: ClientBase, place: Place, projectId: string, sessionId: string, at: number, lock = false) =>
    one<RoomRow>(db, `${ROOM} WHERE sub_account_id = $1 AND account_id = $2 AND project_id = $3 AND session_id = $4 AND starts_at = $5 ${lock ? 'FOR UPDATE' : ''}`, [place.subAccountId, place.accountId, projectId, sessionId, new Date(at)]);

  const planKeep = (db: ClientBase, roomId: string, name: string, tries: number, at: number) =>
    scheduleEvent(db, { key: `${KEEP_DUE}:${roomId}`, type: KEEP_DUE, recordKind: ROOM_KIND, recordId: roomId, data: { roomId, name, tries }, at: new Date(at), now: deps.now(), tool: KEEP_TOOL });

  const watch = recordTool({
    name: 'sites.webinars.watch',
    title: 'Open a webinar watch link',
    description:
      "The watch page, opened from a registrant's personal link, the one emailed to them (its token), on a device (deviceToken, which the page keeps): the first device to open the link is the registrant's, and any other is refused. A live session's room opens 10 minutes before its start, once its host has started it (roomUrl, a room token minted for this visit); once its host has started it recording, the page says so before and during the session (recordingNotice); a recording plays as if live once its start has come (stream, a signed link minted for this visit that lasts until the broadcast's end), from the minute the visitor joins (positionSeconds), never ahead. Two hours after the occurrence's scheduled end the link opens neither, even if its host never ended the room (ended).",
    input: z.object({ token: z.string().max(200), deviceToken: z.string().min(8).max(200) }),
    output: z.object({ admitted: z.boolean(), positionSeconds: z.number(), canSeekAhead: z.boolean(), roomUrl: z.string().nullable(), recordingNotice: z.boolean(), stream: WatchStream.nullable(), ended: z.boolean() }),
    tables: ['sites_webinar_registrants'],
    actionClass: 'irreversible',
    undo: { none: 'A watch link stays with the device that first opened it.' },
    permission: { module: MODULE, action: 'view' },
    principals: ['visitor'],
    includes: [VIDEO_REPLAY],
    visitor: { token: (input) => ({ kind: WEBINAR_TOKEN, value: webinarOfToken(input.token) ?? input.token }), mayCall: [VIDEO_REPLAY], allowedHosts: (_input, context) => visitorHosts(dbOf(context), placeOf(context.tenant), deps) },
    examples: [{ token: `${'0'.repeat(32)}${'A'.repeat(43)}`, deviceToken: 'device-token-1' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const projectId = webinarOfToken(input.token);
      if (projectId === null) throw notFound();
      const row = await one<RegistrantRow>(db, `${REGISTRANT} WHERE sub_account_id = $1 AND account_id = $2 AND project_id = $3 AND token_hash = $4 FOR UPDATE`, [place.subAccountId, place.accountId, projectId, sha256(input.token)]);
      if (!row) throw notFound();
      const lockedTo = row.device_hash;
      const project = await requireProject(db, place, projectId, nowIso(deps));
      if (project.live === null) throw notFound();
      const device = sha256(input.deviceToken);
      if (lockedTo !== null && lockedTo !== device) throw new ToolError({ code: 'forbidden', message: 'This watch link belongs to the person who registered, on the device they first opened it on.' });
      const at = row.starts_at.getTime();
      const now = deps.now();
      const session = sessionsOf(project.settings).find((s) => s.id === row.session_id);
      const ended = now >= at + (session?.durationMinutes ?? DEFAULT_MINUTES) * 60_000 + WATCH_GRACE_MS;
      let roomUrl: string | null = null;
      let recordingNotice = false;
      if (session?.mode === 'live' && !ended) {
        const room = await loadRoom(db, place, project.id, row.session_id, at);
        recordingNotice = room?.status === 'live' && room.recording;
        if (room?.status === 'live' && deps.rooms !== null && deps.roomsUrl !== null && now >= at - JOIN_EARLY_MS) roomUrl = `${deps.roomsUrl}?access_token=${encodeURIComponent(await deps.rooms.token(room.room, `registrant:${row.id}`, 'watch'))}`;
      }
      let stream: z.infer<typeof WatchStream> | null = null;
      const positionSeconds = Math.max(0, Math.floor((now - at) / 1000));
      if (session?.mode === 'recording' && session.recordingVideoId !== null && now >= at && !ended) {
        const replay = await context.tools.call(VIDEO_REPLAY, { videoId: session.recordingVideoId, startedAt: new Date(at).toISOString() });
        if (replay.ok) {
          const played = replay.data as z.infer<typeof WatchStream> & { positionSeconds: number };
          stream = { videoId: played.videoId, url: played.url, query: played.query, expiresAt: played.expiresAt, thumbnailUrl: played.thumbnailUrl, captions: played.captions, session: played.session, durationSeconds: played.durationSeconds };
        }
      }
      const answer = { admitted: true, positionSeconds, canSeekAhead: false, roomUrl, recordingNotice, stream, ended };
      if (lockedTo !== null) return kept(context, answer);
      const opened = new Date(now);
      const saved = await one<{ version: string }>(db, 'UPDATE sites_webinar_registrants SET device_hash = $4, opened_at = $5, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version::text AS version', [
        place.subAccountId,
        place.accountId,
        row.id,
        device,
        opened,
      ]);
      changed(context, REGISTRANT_KIND, row.id, { value: { opened: false }, version: Number(row.version) }, { value: { opened: true, openedAt: opened.toISOString() }, version: Number(saved?.version ?? 0) });
      return answer;
    },
  });

  const roomsOrRefuse = (): LiveRooms => {
    if (deps.rooms === null) refuse([{ path: 'webinarId', message: 'The live room service is not connected here, so a live session cannot start.' }]);
    return deps.rooms;
  };
  const Occurrence = { webinarId: Id, sessionId: Id, startsAt: Instant.optional() };
  const liveOccurrence = async (db: ClientBase, place: Place, input: { webinarId: string; sessionId: string; startsAt?: string | undefined }) => {
    const project = await webinarProject(db, place, input.webinarId);
    const session = sessionsOf(project.settings).find((s) => s.id === input.sessionId);
    if (!session) refuse([{ path: 'sessionId', message: 'This webinar has no such session.' }]);
    if (session.mode !== 'live') refuse([{ path: 'sessionId', message: 'This session plays a recording; only a live session has a room.' }]);
    const at = input.startsAt === undefined ? nextOccurrence(session, deps.now() - session.durationMinutes * 60_000) : Date.parse(input.startsAt);
    if (at === null) refuse([{ path: 'startsAt', message: 'This session has no date to come.' }]);
    if (!isOccurrence(session, at)) refuse([{ path: 'startsAt', message: 'That is not when this session takes place: pick one of its dates.' }]);
    return { project, session, at };
  };
  const RoomOut = z.object({ roomId: Id, status: z.enum(['live', 'ended']), recording: z.boolean(), videoId: Id.nullable() });
  const roomOut = (row: RoomRow) => ({ roomId: row.id, status: row.status, recording: row.recording, videoId: row.video_id });

  const start = recordTool({
    name: 'sites.webinars.live.start',
    title: 'Go live in a webinar',
    description:
      "A host starts one occurrence of a live session (startsAt; without it, the one under way or the next) in the live room service, recording it or not, and gets their own token for the room; registrants on the watch page join from 10 minutes before its start. Starting one already live answers that room. A start the room service refuses fails with a plain error, and no registrant is let in.",
    input: z.object({ ...Occurrence, record: z.boolean().optional() }),
    output: RoomOut.extend({ joinToken: z.string() }),
    tables: ['sites_webinar_rooms'],
    actionClass: 'irreversible',
    undo: { none: 'End the room with sites.webinars.live.end.' },
    notShownOnce: ['joinToken'],
    permission: { module: MODULE, action: 'edit' },
    examples: [{ webinarId: EXAMPLE_ID, sessionId: EXAMPLE_ID, record: true }, { webinarId: EXAMPLE_ID, sessionId: EXAMPLE_ID, startsAt: '2026-12-01T17:00:00.000Z' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const { project, session, at } = await liveOccurrence(db, place, input);
      const host = actingUser(context.tenant) ?? `${context.tenant.principal.kind}:${context.tenant.principal.id}`;
      const rooms = roomsOrRefuse();
      const existing = await loadRoom(db, place, project.id, session.id, at, true);
      if (existing?.status === 'live') return kept(context, { ...roomOut(existing), joinToken: await rooms.token(existing.room, `host:${host}`) });
      if (existing?.status === 'ended') refuse([{ path: 'startsAt', message: 'This occurrence already ended.' }]);
      const room = roomName(project.id, session.id, at);
      try {
        await rooms.createRoom(room, { subAccountId: place.subAccountId, kind: 'sites-webinar' });
        if (input.record === true) await rooms.recording(room, true);
      } catch {
        refuse([{ path: 'webinarId', message: 'The live room service could not start the session; try again in a moment. No registrant was let in.' }]);
      }
      const id = uuidv7();
      const startedAt = new Date(deps.now());
      const row = await one<RoomRow>(
        db,
        `INSERT INTO sites_webinar_rooms (sub_account_id, account_id, id, project_id, session_id, starts_at, room, status, recording, started_by_kind, started_by_id, started_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'live', $8, $9, $10, $11) RETURNING id, room, status, recording, video_id, version::text AS version`,
        [place.subAccountId, place.accountId, id, project.id, session.id, new Date(at), room, input.record === true, context.tenant.principal.kind, context.tenant.principal.id, startedAt],
      );
      if (!row) throw new Error('a new webinar room came back empty');
      changed(context, ROOM_KIND, id, null, { value: { projectId: project.id, sessionId: session.id, startsAt: new Date(at).toISOString(), status: 'live', recording: row.recording }, version: 1 });
      return { ...roomOut(row), joinToken: await rooms.token(room, `host:${host}`) };
    },
  });

  const end = recordTool({
    name: 'sites.webinars.live.end',
    title: "End a webinar's live room",
    description:
      "A host ends one live occurrence (startsAt; without it, the one under way or the next): its room closes for everyone in it. A recorded room's recording becomes a course video (videoId) once the room service has written it (sites.webinars.recordings.keep, moments later), processed like an upload, which a later session can play as a recording. Ending one already ended changes nothing.",
    input: z.object(Occurrence),
    output: RoomOut,
    tables: ['sites_webinar_rooms', 'engine.scheduled_event'],
    actionClass: 'irreversible',
    undo: { none: 'A room that closed cannot open again; start another occurrence.' },
    permission: { module: MODULE, action: 'edit' },
    examples: [{ webinarId: EXAMPLE_ID, sessionId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const { project, session, at } = await liveOccurrence(db, place, input);
      const room = await loadRoom(db, place, project.id, session.id, at, true);
      if (!room) throw notFound();
      if (room.status === 'ended') return kept(context, roomOut(room));
      const rooms = roomsOrRefuse();
      if (room.recording) await rooms.recording(room.room, false).catch(() => undefined);
      await rooms.close(room.room);
      const row = await one<RoomRow>(
        db,
        `UPDATE sites_webinar_rooms SET status = 'ended', ended_at = $4, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING id, room, status, recording, video_id, version::text AS version`,
        [place.subAccountId, place.accountId, room.id, new Date(deps.now())],
      );
      if (room.recording) await planKeep(db, room.id, `${project.name} (${new Date(at).toISOString().slice(0, 10)})`.slice(0, 200), 0, deps.now());
      if (!row) throw new Error('the webinar room vanished during the call');
      changed(context, ROOM_KIND, room.id, { value: { status: 'live' }, version: Number(room.version) }, { value: { status: 'ended' }, version: Number(row.version) });
      return roomOut(row);
    },
  });

  const email = recordTool({
    name: 'sites.webinars.email',
    title: "Email a webinar's registrant",
    description:
      "The platform's own job: emails a registrant their confirmation when they register, their link again when someone registers again with their address, and a reminder a day and an hour before their session, each with their personal watch link, to the registration's own address, as the Sub-account. It reads the registration and the webinar itself, never anything from the event, and sends nothing for a webinar no longer published, a reminder for a session already started or a link again for one already over.",
    input: EventJobInput,
    output: z.object({ sent: z.boolean(), reason: z.string().nullable() }),
    tables: ['email_messages'],
    actionClass: 'irreversible',
    undo: { none: 'An email that went cannot be called back.' },
    permission: { module: MODULE, action: 'view' },
    principals: ['system'],
    onEvents: [REGISTERED, REGISTERED_AGAIN, REMINDER_DUE],
    platformCalls: ['email.send'],
    examples: [{ eventId: EXAMPLE_ID, type: REGISTERED, recordKind: REGISTRANT_KIND, recordId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const none = (reason: string) => kept(context, { sent: false, reason });
      if (input.recordKind !== REGISTRANT_KIND || input.recordId === null) return none('The event names no registrant.');
      const row = await one<RegistrantRow>(db, `${REGISTRANT} WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`, [place.subAccountId, place.accountId, input.recordId]);
      if (!row) return none('The registration is gone.');
      if (ERASED_ADDRESS.test(row.email)) return none('The registrant was erased.');
      const project = await requireProject(db, place, row.project_id, nowIso(deps)).catch(() => null);
      if (!project || project.live === null) return none('The webinar is no longer published.');
      const session = sessionsOf(project.settings).find((s) => s.id === row.session_id);
      const at = row.starts_at.getTime();
      const zone = session?.recurrence?.timeZone ?? 'UTC';
      const when = `${new Intl.DateTimeFormat('en-GB', { timeZone: zone, dateStyle: 'full', timeStyle: 'short' }).format(new Date(at))} (${zone})`;
      const link = watchUrl(project, row.id);
      let key: string;
      let subject: string;
      let opening: string;
      if (input.type === REGISTERED) {
        key = 'confirmation';
        subject = `You're registered: ${project.name}`;
        opening = `You're registered for ${project.name} on ${when}.`;
      } else if (input.type === REGISTERED_AGAIN) {
        if (at + (session?.durationMinutes ?? DEFAULT_MINUTES) * 60_000 <= deps.now()) return none('The session is over.');
        key = `link-again:${input.eventId}`;
        subject = `Your watch link: ${project.name}`;
        opening = `You're registered for ${project.name} on ${when}. Someone registered again with this email address, so here is your link again. If that wasn't you, you can ignore this email.`;
      } else {
        const left = at - deps.now();
        if (left <= 0) return none('The session has started.');
        key = left > 2 * 3_600_000 ? 'reminder-day' : 'reminder-hour';
        subject = `${key === 'reminder-day' ? 'Tomorrow' : 'Starting soon'}: ${project.name}`;
        opening = `${project.name} starts ${key === 'reminder-day' ? 'tomorrow' : 'within the hour'}, on ${when}.`;
      }
      const text = [opening, '', `Your personal watch link: ${link}`, '', 'It opens on the first device you use it on, so please keep it to yourself.'].join('\n');
      const out = await context.tools.call(
        'email.send',
        { to: row.email, ...(row.contact_id !== null ? { contactId: row.contact_id } : {}), subject, text, purpose: 'informational:webinars', system: { action: { label: 'Watch the webinar', url: link } } },
        { key },
      );
      if (!out.ok) throw new ToolError(out.error);
      return { sent: true, reason: null };
    },
  });

  const keep = recordTool({
    name: KEEP_TOOL,
    title: "Keep a webinar room's recording",
    description:
      "The platform's own job, once a recorded webinar room ended: has its recording kept as a course video (memberships.videos.import-recording, as a call of its own, holding no database connection here while the room service writes the file), processed like an upload, and names it on the room. A file not written yet is asked for again, a few minutes apart, for about an hour.",
    input: DueEvent,
    output: z.object({ videoId: Id.nullable(), skipped: z.string().nullable() }),
    tables: ['sites_webinar_rooms', 'engine.scheduled_event'],
    actionClass: 'irreversible',
    undo: { none: 'The video stays; send it to the trash with memberships.videos.delete.' },
    principals: ['system'],
    permission: { module: MODULE, action: 'edit' },
    examples: [{ eventId: EXAMPLE_ID, type: KEEP_DUE, recordKind: ROOM_KIND, recordId: EXAMPLE_ID, data: { roomId: EXAMPLE_ID, name: 'Spring webinar (2026-11-09)', tries: 0 }, activityId: null, occurredAt: '2026-11-09T09:00:00.000Z' }],
    handler: async (input, context) => {
      let db = dbOf(context);
      const place = placeOf(context.tenant);
      const nothing = (skipped: string) => kept(context, { videoId: null, skipped });
      if (!(await takeDue(db, input.eventId))) return nothing('Not due, or taken already.');
      const roomId = typeof input.data['roomId'] === 'string' ? input.data['roomId'] : null;
      const name = typeof input.data['name'] === 'string' ? input.data['name'] : 'Webinar recording';
      const tries = typeof input.data['tries'] === 'number' ? input.data['tries'] : 0;
      if (roomId === null) return nothing('The event names no room.');
      const room = await one<RoomRow>(db, `${ROOM} WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`, [place.subAccountId, place.accountId, roomId]);
      if (!room || room.status !== 'ended' || !room.recording) return nothing('The room is not a recorded one that ended.');
      if (room.video_id !== null) return nothing('Its recording is kept already.');
      const last = tries + 1 >= KEEP_TRIES;
      if (!last) await planKeep(db, room.id, name, tries + 1, deps.now() + KEEP_EVERY_MS);
      const imported = await context.outside((tools) => tools.call(IMPORT_RECORDING, { room: room.room, name }), { again: 'kept-answers' });
      db = dbOf(context);
      const videoId = imported.ok ? ((imported.data as { video: { id: string } | null }).video?.id ?? null) : null;
      if (videoId === null) return nothing(last ? 'The room service wrote no recording; asked for the last time.' : 'The recording is not written yet; asked again in a few minutes.');
      const row = await one<RoomRow>(
        db,
        `UPDATE sites_webinar_rooms SET video_id = $4, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND video_id IS NULL RETURNING id, room, status, recording, video_id, version::text AS version`,
        [place.subAccountId, place.accountId, room.id, videoId],
      );
      if (!row) return nothing('Its recording is kept already.');
      changed(context, ROOM_KIND, room.id, { value: { status: 'ended', videoId: null }, version: Number(room.version) }, { value: { status: 'ended', videoId }, version: Number(row.version) });
      return { videoId, skipped: null };
    },
  });

  return [create, get, registrants, update, register, watch, start, end, email, keep];
}
