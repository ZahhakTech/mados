// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { EXAMPLE_ID, PRINCIPALS, dbOf, invalid, kept, notFound, placeOf, recordTool, rows, type Place } from '@mados/record-core';
import { CostKnown, notByAPerson, ToolError, uuidv7, type AnyTool } from '@mados/tools';
import * as z from 'zod';
import { heldMemberHere, memberHere } from '../access.ts';
import { lessonData } from '../courses.ts';
import { MEMBERSHIPS, MEMBER_DATA, iso } from '../store.ts';
import type { CdnSigner } from '../video/cdn.ts';
import { audioKey, sourceKey, streamPrefix, type VideoStore } from '../video/storage.ts';
import { videoContainer } from '../video/transcode.ts';
import { insertVideo, listVideos, liveVideo, logVideo, updateVideo, videoRow, type Caption, type VideoRow } from '../video/videos.ts';
import { Id, Instant, MEMBER, actor, nameOf, requireContacts } from './common.ts';
import { startLesson } from '../progress.ts';
import { completeLesson, lessonPlace, openLesson } from './learn.ts';
import { memberPart } from './portal.ts';

export interface VideoDeps {
  store: VideoStore;
  signer: CdnSigner;
  playerKey: Buffer;
}

export const STREAM_HOURS = 6;
const REPLAY_MARGIN_MS = 15 * 60_000;
const INLINE_LIMIT = 512 * 1024 * 1024;

const Rendition = z.object({ name: z.string(), height: z.number().int(), width: z.number().int(), bandwidth: z.number().int() });
const CaptionOut = z.object({ language: z.string(), label: z.string(), status: z.enum(['draft', 'published']), source: z.enum(['upload', 'generated']) });

export const VideoOut = z.object({
  id: Id,
  name: z.string(),
  status: z.enum(['uploading', 'processing', 'ready', 'failed']),
  failure: z.string().nullable(),
  sizeBytes: z.number().int(),
  durationSeconds: z.number().nullable(),
  renditions: z.array(Rendition),
  hasThumbnail: z.boolean(),
  captions: z.array(CaptionOut),
  createdAt: Instant,
  deletedAt: Instant.nullable(),
});

export function videoOut(v: VideoRow) {
  return {
    id: v.id,
    name: v.name,
    status: v.status,
    failure: v.failure,
    sizeBytes: Number(v.size_bytes),
    durationSeconds: v.duration_seconds === null ? null : Number(v.duration_seconds),
    renditions: v.renditions,
    hasThumbnail: v.thumbnail !== null,
    captions: v.captions.map((c) => ({ language: c.language, label: c.label, status: c.status, source: c.source })),
    createdAt: v.created_at.toISOString(),
    deletedAt: iso(v.deleted_at),
  };
}

const Stream = z.object({
  videoId: Id,
  url: z.string(),
  query: z.string(),
  expiresAt: Instant,
  thumbnailUrl: z.string().nullable(),
  captions: z.array(z.object({ language: z.string(), label: z.string(), url: z.string() })),
  session: z.string(),
});

function sessionSignature(key: Buffer, parts: readonly string[]): string {
  return createHmac('sha256', key).update(parts.join('\n')).digest('base64url').slice(0, 32);
}

export function playerSession(key: Buffer, place: Place, contactId: string, videoId: string, lessonId: string | null, expires: number): string {
  const id = randomBytes(12).toString('base64url');
  const sig = sessionSignature(key, [id, place.subAccountId, contactId, videoId, lessonId ?? '', String(expires)]);
  return `${id}.${expires}.${lessonId ?? '-'}.${sig}`;
}

export function readPlayerSession(key: Buffer, token: string, place: Place, contactId: string, videoId: string, now: number): { id: string; lessonId: string | null } | null {
  const [id, expires, lesson, sig] = token.split('.');
  if (!id || !expires || !lesson || !sig || !/^[A-Za-z0-9_-]{8,64}$/.test(id)) return null;
  if (Number(expires) <= now) return null;
  const lessonId = lesson === '-' ? null : lesson;
  const wanted = Buffer.from(sessionSignature(key, [id, place.subAccountId, contactId, videoId, lessonId ?? '', expires]));
  const got = Buffer.from(sig);
  if (wanted.length !== got.length || !timingSafeEqual(wanted, got)) return null;
  return { id, lessonId };
}

export function streamOf(deps: VideoDeps, place: Place, video: VideoRow, contactId: string, lessonId: string | null, now: number, until?: number) {
  const expiresAt = new Date(Math.min(now + STREAM_HOURS * 3_600_000, until ?? Number.POSITIVE_INFINITY));
  const prefix = streamPrefix(place.subAccountId, video.id);
  const signed = deps.signer.sign(prefix, expiresAt);
  const at = (file: string) => `${deps.signer.url(`${prefix}${file}`)}?${signed.query}`;
  return {
    videoId: video.id,
    url: at('master.m3u8'),
    query: signed.query,
    expiresAt: signed.expiresAt.toISOString(),
    thumbnailUrl: video.thumbnail === null ? null : at(video.thumbnail),
    captions: video.captions.filter((c) => c.status === 'published').map((c) => ({ language: c.language, label: c.label, url: at(c.key) })),
    session: playerSession(deps.playerKey, place, contactId, video.id, lessonId, signed.expiresAt.getTime()),
  };
}

const CAPTION_MINUTE_MICROS = 10_000;
const NO_SPEECH = '[No speech]';
const minutesOf = (seconds: number) => Math.max(1, Math.ceil(seconds / 60));
const captionCost = (seconds: number) => ({ amountMicros: minutesOf(seconds) * CAPTION_MINUTE_MICROS, currency: 'USD', description: `AI captions for ${minutesOf(seconds)} minutes of video, about a cent a minute` });

const vttTime = (seconds: number) => {
  const ms = Math.max(0, Math.round(seconds * 1000));
  const pad = (n: number, width = 2) => String(n).padStart(width, '0');
  return `${pad(Math.floor(ms / 3_600_000))}:${pad(Math.floor(ms / 60_000) % 60)}:${pad(Math.floor(ms / 1000) % 60)}.${pad(ms % 1000, 3)}`;
};

export function transcriptCues(text: string, durationSeconds: number): string {
  const words = text.replace(/\s+/g, ' ').trim().split(' ').filter((w) => w !== '');
  const cues: string[] = [];
  let line = '';
  for (const word of words) {
    const next = line === '' ? word : `${line} ${word}`;
    if (next.length > 84 && line !== '') {
      cues.push(line);
      line = word;
    } else line = next;
    if (/[.!?]$/.test(word) && line.length >= 30) {
      cues.push(line);
      line = '';
    }
  }
  if (line !== '') cues.push(line);
  const total = cues.reduce((sum, cue) => sum + cue.length, 0) || 1;
  const span = Math.max(1, durationSeconds);
  let at = 0;
  const body = cues.map((cue) => {
    const start = at;
    at += (cue.length / total) * span;
    const split = cue.length > 42 ? cue.lastIndexOf(' ', 42) : -1;
    const shown = split > 0 ? `${cue.slice(0, split)}\n${cue.slice(split + 1)}` : cue;
    return `${vttTime(start)} --> ${vttTime(Math.min(span, at))}\n${shown}`;
  });
  return `WEBVTT\n\n${body.join('\n\n')}\n`;
}

export function webvttProblem(text: string): string | null {
  const lines = text.replace(/^\uFEFF/, '').split(/\r\n|\r|\n/);
  if (!/^WEBVTT(?:[ \t].*)?$/.test(lines[0] ?? '')) return 'Line 1 must start with WEBVTT.';
  const time = /^(?:\d{2,}:)?[0-5]\d:[0-5]\d\.\d{3}$/;
  let cues = 0;
  for (const [i, line] of lines.entries()) {
    if (!line.includes('-->')) continue;
    const [start, rest] = line.split('-->').map((s) => s.trim());
    const end = rest?.split(/\s+/)[0];
    if (!start || !end || !time.test(start) || !time.test(end)) return `Line ${i + 1} is not a cue timing (hh:mm:ss.mmm --> hh:mm:ss.mmm): ${line.slice(0, 80)}`;
    const seconds = (t: string) => t.split(':').reduce((sum, part) => sum * 60 + Number(part), 0);
    if (seconds(end) < seconds(start)) return `Line ${i + 1} ends before it starts: ${line.slice(0, 80)}`;
    cues += 1;
  }
  return cues === 0 ? 'The file holds no cues.' : null;
}

export function videoTools(deps: VideoDeps): AnyTool[] {
  const upload = recordTool({
    name: 'memberships.videos.upload',
    title: 'Upload a video',
    description:
      "Uploads a video (MP4, MOV or WebM) to the Sub-account's video service, for lessons, posts, member pages and replays. It shows processing while a sandboxed job with no network turns it into several stream qualities and a thumbnail, then ready; a file that is not a video, or is damaged, fails alone with a plain reason. Undo sends it to the trash.",
    input: z.object({ name: z.string().max(200), contentType: z.string().max(100).optional(), contentBase64: z.string().min(1) }),
    output: VideoOut,
    tables: ['membership_videos'],
    actionClass: 'reversible',
    permission: { module: MEMBERSHIPS, action: 'create' },
    copy: { snapshots: 'copy', sharedItems: 'not-applicable', reason: "A course's videos go with it in a Snapshot." },
    examples: [{ name: 'Lesson one.mp4', contentBase64: Buffer.from('\u0000\u0000\u0000\u0018ftypmp42').toString('base64') }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const name = nameOf(input.name);
      const size = Math.floor((input.contentBase64.length * 3) / 4);
      if (size > INLINE_LIMIT) throw invalid('contentBase64', `The file is larger than ${INLINE_LIMIT / 1024 / 1024} MB, the most one upload may hold.`);
      const content = Buffer.from(input.contentBase64, 'base64');
      if (content.length === 0) throw invalid('contentBase64', 'The file is empty.');
      const id = uuidv7();
      const video = await insertVideo(db, place, context.now(), { id, name, contentType: input.contentType ?? (videoContainer(content) === 'webm' ? 'video/webm' : 'video/mp4'), sizeBytes: content.length, uploadedBy: actor(context) });
      await deps.store.put(sourceKey(place.subAccountId, id), content, video.content_type);
      logVideo(context, null, video);
      return videoOut(video);
    },
  });

  const get = recordTool({
    name: 'memberships.videos.get',
    title: 'Read a video',
    description: "A video: whether it is processing, ready or failed (and why), its stream qualities, length and captions. memberships.videos.preview gives staff a signed link to watch it.",
    input: z.object({ id: Id }),
    output: VideoOut,
    tables: [],
    actionClass: 'read',
    permission: { module: MEMBERSHIPS, action: 'view' },
    copy: MEMBER_DATA,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => videoOut(await liveVideo(dbOf(context), placeOf(context.tenant), input.id)),
  });

  const preview = recordTool({
    name: 'memberships.videos.preview',
    title: 'Watch a video as staff',
    description: 'A signed link on the media domain to watch a ready video, with its captions, for staff building courses. It expires like a Member\'s.',
    input: z.object({ id: Id }),
    output: Stream,
    tables: [],
    actionClass: 'read',
    permission: { module: MEMBERSHIPS, action: 'view' },
    copy: MEMBER_DATA,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const video = await liveVideo(db, place, input.id);
      if (video.status !== 'ready') throw invalid('id', video.status === 'failed' ? `The video failed: ${video.failure ?? 'it could not be processed'}.` : 'The video is still processing.');
      return streamOf(deps, place, video, context.tenant.principal.id, null, context.now());
    },
  });

  const list = recordTool({
    name: 'memberships.videos.list',
    title: 'List videos',
    description: "The Sub-account's videos, newest first, with their state.",
    input: z.object({}),
    output: z.object({ videos: z.array(VideoOut) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MEMBERSHIPS, action: 'view' },
    copy: MEMBER_DATA,
    examples: [{}],
    handler: async (_input, context) => ({ videos: (await listVideos(dbOf(context), placeOf(context.tenant))).map(videoOut) }),
  });

  const remove = recordTool({
    name: 'memberships.videos.delete',
    title: 'Delete a video',
    description: "Sends a video to the trash: lessons that play it stop playing it, and links already issued stop opening it at their expiry. Undo brings it back, and those lessons play it again. Its files are erased for good with the trash's purge.",
    input: z.object({ id: Id }),
    output: VideoOut,
    tables: ['membership_videos'],
    actionClass: 'reversible',
    permission: { module: MEMBERSHIPS, action: 'delete' },
    copy: MEMBER_DATA,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await liveVideo(db, place, input.id, true);
      const after = await updateVideo(db, place, before.id, context.now(), { deletedAt: new Date(context.now()) });
      logVideo(context, before, after);
      return videoOut(after);
    },
  });

  const stream = recordTool({
    name: 'memberships.videos.stream',
    title: 'Get a video stream link',
    description:
      "A Member's stream link for a lesson's video: a signed address on our media domain that expires, with the signature the player adds to each request, its published captions and a player session for watch events. Issued only while the Member's entitlement and the course's schedule open the lesson; a locked lesson or one they do not hold gets no link.",
    input: z.object({ lessonId: Id }),
    output: Stream,
    tables: [],
    actionClass: 'read',
    permission: { module: MEMBERSHIPS, action: 'view' },
    principals: MEMBER,
    copy: MEMBER_DATA,
    examples: [{ lessonId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      await memberPart(db, place, 'courses');
      const contactId = await memberHere(context, db, place);
      const { lesson } = await openLesson(context, db, place, contactId, input.lessonId);
      const videoId = lessonData(lesson).videoId;
      if (videoId === null) throw notFound();
      const video = await videoRow(db, place, videoId);
      if (!video || video.status !== 'ready') throw notFound();
      return streamOf(deps, place, video, contactId, lesson.id, context.now());
    },
  });

  const replay = recordTool({
    name: 'memberships.videos.replay',
    title: 'Stream a recording as if live',
    description:
      "For a webinar's registrants only, inside sites.webinars.watch: the stream of a ready video of the Sub-account, as memberships.videos.stream gives a Member, with how far into it the broadcast that started at startedAt is now (positionSeconds), so the player joins at that point and cannot skip ahead. Its link lasts only until the broadcast ends and 15 minutes after (15 minutes for a visit after the end), so each visit to the watch page gets its own. A start still to come is refused; a video that is missing, deleted or not ready is not found.",
    input: z.object({ videoId: Id, startedAt: Instant }),
    output: Stream.extend({ positionSeconds: z.number().min(0), durationSeconds: z.number().min(0) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MEMBERSHIPS, action: 'view' },
    principals: ['visitor'],
    nestedIn: ['sites.webinars.watch'],
    copy: MEMBER_DATA,
    examples: [{ videoId: EXAMPLE_ID, startedAt: '2027-06-16T10:00:00Z' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const started = Date.parse(input.startedAt);
      const now = context.now();
      if (started > now) throw invalid('startedAt', 'This recording has not started yet.');
      const video = await videoRow(db, place, input.videoId);
      if (!video || video.status !== 'ready' || video.deleted_at !== null) throw notFound();
      const duration = Number(video.duration_seconds ?? 0);
      const positionSeconds = Math.min(duration, Math.max(0, (now - started) / 1000));
      const until = Math.max(now, started + duration * 1000) + REPLAY_MARGIN_MS;
      return { ...streamOf(deps, place, video, context.tenant.principal.id, null, now, until), positionSeconds, durationSeconds: duration };
    },
  });

  const events = recordTool({
    name: 'memberships.videos.events',
    title: 'Report watch events',
    description:
      "The player's report of what a Member watched (play, progress, seek, end, each at a position), through our own endpoint, from a player session one of our stream links issued to that Member, while the lesson is still open to them; anything else is refused, so a session issued before an Offer was revoked records nothing after. A report starts the lesson when it was never started (as memberships.lessons.start does), and a lesson's video watched to the end completes the lesson.",
    input: z.object({
      videoId: Id,
      session: z.string().min(10).max(200),
      events: z.array(z.object({ kind: z.enum(['play', 'progress', 'seek', 'ended']), positionSeconds: z.number().min(0).max(1_000_000) })).min(1).max(100),
    }),
    output: z.object({ accepted: z.number().int(), lessonCompleted: z.boolean() }),
    tables: ['membership_watch_events', 'membership_progress', 'membership_certificates'],
    actionClass: 'irreversible',
    undo: { none: 'What was watched stays watched.' },
    permission: { module: MEMBERSHIPS, action: 'create' },
    principals: MEMBER,
    includes: ['contacts.get'],
    copy: MEMBER_DATA,
    examples: [{ videoId: EXAMPLE_ID, session: 'aaaaaaaaaaaaaaaa.1.-.bbbbbbbb', events: [{ kind: 'play', positionSeconds: 0 }] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const contactId = await heldMemberHere(context, db, place);
      const session = readPlayerSession(deps.playerKey, input.session, place, contactId, input.videoId, context.now());
      if (session === null) throw invalid('session', 'This player session is not valid here; open the lesson again for a new one.');
      if (session.lessonId === null) throw notFound();
      await memberPart(db, place, 'courses');
      const opened = await openLesson(context, db, place, contactId, session.lessonId);
      if (lessonData(opened.lesson).videoId !== input.videoId) throw notFound();
      await liveVideo(db, place, input.videoId);
      const at = new Date(context.now());
      for (const e of input.events) {
        await db.query(
          `INSERT INTO membership_watch_events (sub_account_id, account_id, id, video_id, lesson_id, contact_id, session, kind, position_seconds, at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [place.subAccountId, place.accountId, uuidv7(), input.videoId, session.lessonId, contactId, session.id, e.kind, e.positionSeconds, at],
        );
      }
      context.activity.event({ type: 'memberships.video.watched', schemaVersion: 1, recordKind: 'contact', recordId: contactId, data: { contactId, videoId: input.videoId, lessonId: session.lessonId, events: input.events.length } });
      let lessonCompleted = false;
      if (input.events.some((e) => e.kind === 'ended')) lessonCompleted = (await completeLesson(context, db, place, contactId, opened.lesson, opened.outline)).changed;
      else await startLesson(context, db, place, contactId, lessonPlace(opened.lesson, opened.outline));
      return { accepted: input.events.length, lessonCompleted };
    },
  });

  const captionsUpload = recordTool({
    name: 'memberships.videos.captions.upload',
    title: 'Upload captions for a video',
    description: "Adds a WebVTT caption file in one language to a video, as a draft for review until published. A file that is not valid WebVTT is refused, naming its first bad line; the published captions stay.",
    input: z.object({ videoId: Id, language: z.string().regex(/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/), label: z.string().max(60).optional(), text: z.string().min(1).max(5_000_000) }),
    output: VideoOut,
    tables: ['membership_videos'],
    actionClass: 'reversible',
    permission: { module: MEMBERSHIPS, action: 'edit' },
    copy: MEMBER_DATA,
    examples: [{ videoId: EXAMPLE_ID, language: 'en', text: 'WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nHello\n' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const problem = webvttProblem(input.text);
      if (problem !== null) throw invalid('text', problem);
      const before = await liveVideo(db, place, input.videoId, true);
      const version = before.captions.filter((c) => c.language === input.language).map((c) => c.version).reduce((m, v) => Math.max(m, v), 0) + 1;
      const key = `captions/${input.language}-${version}.vtt`;
      await deps.store.put(`${streamPrefix(place.subAccountId, before.id)}${key}`, Buffer.from(input.text, 'utf8'), 'text/vtt');
      const draft: Caption = { language: input.language, label: input.label ?? input.language, status: 'draft', key, version, source: 'upload' };
      const captions = [...before.captions.filter((c) => !(c.language === input.language && c.status === 'draft')), draft];
      const after = await updateVideo(db, place, before.id, context.now(), { captions });
      logVideo(context, before, after);
      return videoOut(after);
    },
  });

  const captionsGenerate = recordTool({
    name: 'memberships.videos.captions.generate',
    title: 'Generate captions for a video with AI',
    description:
      "Transcribes a ready video's sound with AI into captions in one language (English unless named), as a draft for review until published with memberships.videos.captions.publish; it replaces that language's earlier draft and never touches published captions. Its cost shows first, about a cent a minute of video, paid from the Wallet as AI (drafting): held before the model runs and charged what it used, refused when the Wallet cannot cover it, and a failed transcription saves nothing. A video with no sound gets none; one with no speech gets a draft that says so. Asked again for a language whose generated draft is waiting for review, it keeps that draft and charges nothing, unless replace asks for a new transcription. Undo puts that language's earlier draft back; what the transcription cost stays charged.",
    input: z.object({ videoId: Id, language: z.string().regex(/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/).optional(), label: z.string().max(60).optional(), replace: z.boolean().optional() }),
    output: VideoOut,
    tables: ['membership_videos', 'ai_calls', 'ai_cache'],
    actionClass: 'reversible',
    permission: { module: MEMBERSHIPS, action: 'edit' },
    spends: { estimate: () => captionCost(60) },
    includes: ['ai.gateway.call'],
    copy: MEMBER_DATA,
    examples: [{ videoId: EXAMPLE_ID }, { videoId: EXAMPLE_ID, language: 'es', label: 'Español' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await liveVideo(db, place, input.videoId, true);
      if (before.status !== 'ready') throw invalid('videoId', before.status === 'failed' ? `The video failed: ${before.failure ?? 'it could not be processed'}.` : 'The video is still processing; generate captions once it is ready.');
      const waiting = before.captions.find((c) => c.language === (input.language ?? 'en') && c.status === 'draft' && c.source === 'generated');
      if (waiting && input.replace !== true) {
        if (input.label === undefined || input.label === waiting.label) return kept(context, videoOut(before));
        const relabelled = await updateVideo(db, place, before.id, context.now(), { captions: before.captions.map((c) => (c === waiting ? { ...c, label: input.label ?? c.label } : c)) });
        logVideo(context, before, relabelled);
        return videoOut(relabelled);
      }
      const seconds = Number(before.duration_seconds ?? 0);
      const cost = captionCost(seconds);
      if (notByAPerson(context) && (context.costEstimate?.amountMicros ?? 0) < cost.amountMicros) throw new CostKnown(cost);
      const sound = await deps.store.get(audioKey(place.subAccountId, before.id));
      if (sound === null) throw invalid('videoId', 'This video has no sound to caption.');
      const answer = await context.tools.call('ai.gateway.call', {
        feature: 'drafting',
        kind: 'transcribe',
        messages: [{ role: 'user', content: 'Write down what is said in this audio, in the language it is spoken in.' }],
        files: [{ name: 'audio.m4a', contentType: 'audio/mp4', contentBase64: sound.toString('base64') }],
      });
      if (!answer.ok) throw new ToolError(answer.error);
      const reply = (answer.data as { reply: { kind: string; text?: string } }).reply;
      const text = reply.kind === 'transcript' || reply.kind === 'text' ? (reply.text ?? '').trim() : '';
      const heard = text === '' ? NO_SPEECH : text;
      const language = input.language ?? 'en';
      const version = before.captions.filter((c) => c.language === language).reduce((most, c) => Math.max(most, c.version), 0) + 1;
      const key = `captions/${language}-${version}.vtt`;
      await deps.store.put(`${streamPrefix(place.subAccountId, before.id)}${key}`, Buffer.from(transcriptCues(heard, seconds), 'utf8'), 'text/vtt');
      const draft: Caption = { language, label: input.label ?? language, status: 'draft', key, version, source: 'generated' };
      const captions = [...before.captions.filter((c) => !(c.language === language && c.status === 'draft')), draft];
      const after = await updateVideo(db, place, before.id, context.now(), { captions });
      logVideo(context, before, after);
      return videoOut(after);
    },
  });

  const captionsPublish = recordTool({
    name: 'memberships.videos.captions.publish',
    title: 'Publish a video’s captions',
    description: 'Publishes the draft captions of a video (one language, or every draft), replacing the published ones of that language, so Members can turn them on in the player. Undo puts the earlier captions back.',
    input: z.object({ videoId: Id, language: z.string().max(20).optional() }),
    output: VideoOut,
    tables: ['membership_videos'],
    actionClass: 'reversible',
    permission: { module: MEMBERSHIPS, action: 'edit' },
    copy: MEMBER_DATA,
    examples: [{ videoId: EXAMPLE_ID }, { videoId: EXAMPLE_ID, language: 'en' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await liveVideo(db, place, input.videoId, true);
      const drafts = before.captions.filter((c) => c.status === 'draft' && (input.language === undefined || c.language === input.language));
      if (drafts.length === 0) return kept(context, videoOut(before));
      const languages = new Set(drafts.map((d) => d.language));
      const captions = [...before.captions.filter((c) => !languages.has(c.language)), ...drafts.map((d) => ({ ...d, status: 'published' as const }))];
      const after = await updateVideo(db, place, before.id, context.now(), { captions });
      logVideo(context, before, after);
      return videoOut(after);
    },
  });

  const analytics = recordTool({
    name: 'memberships.videos.analytics.get',
    title: 'Read video analytics',
    description:
      "Watch figures for a video (or a lesson's video, or every video when neither is named): how many Members started, how many finished, where they dropped off (by tenth of the video) and what they watched again; or, for one Contact, their own watch history. Erased Members count in the totals without their identity.",
    input: z.object({ videoId: Id.optional(), lessonId: Id.optional(), contactId: Id.optional() }),
    output: z.object({
      starts: z.number().int(),
      completions: z.number().int(),
      averageWatchedPercent: z.number(),
      dropOff: z.array(z.object({ fromPercent: z.number().int(), viewers: z.number().int() })),
      rewatches: z.number().int(),
      history: z.array(z.object({ videoId: Id, lessonId: Id.nullable(), watchedPercent: z.number(), finished: z.boolean(), lastAt: Instant })),
    }),
    tables: [],
    actionClass: 'read',
    permission: { module: MEMBERSHIPS, action: 'view' },
    principals: PRINCIPALS,
    copy: MEMBER_DATA,
    examples: [{ videoId: EXAMPLE_ID }, { lessonId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const values: unknown[] = [place.subAccountId, place.accountId];
      const where: string[] = [];
      let duration = 0;
      if (input.videoId !== undefined) {
        const video = await liveVideo(db, place, input.videoId);
        duration = Number(video.duration_seconds ?? 0);
        values.push(video.id);
        where.push(`e.video_id = $${values.length}`);
      }
      if (input.lessonId !== undefined) {
        const lesson = await rows<{ video: string | null }>(db, "SELECT data->>'videoId' AS video FROM membership_objects WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND kind = 'lesson'", [
          place.subAccountId,
          place.accountId,
          input.lessonId,
        ]);
        if (lesson.length === 0) throw notFound();
        values.push(input.lessonId);
        where.push(`e.lesson_id = $${values.length}`);
        if (duration === 0 && lesson[0]?.video) duration = Number((await videoRow(db, place, lesson[0].video, { trash: true }))?.duration_seconds ?? 0);
      }
      if (input.contactId !== undefined) {
        await requireContacts(context, db, place, [input.contactId]);
        values.push(input.contactId);
        where.push(`e.contact_id = $${values.length}`);
      }
      const sessions = await rows<{ session: string; video_id: string; lesson_id: string | null; contact_id: string | null; furthest: string; ended: boolean; plays: string; last_at: Date }>(
        db,
        `SELECT e.session, e.video_id, e.lesson_id, e.contact_id, max(e.position_seconds)::text AS furthest, bool_or(e.kind = 'ended') AS ended,
                count(*) FILTER (WHERE e.kind = 'play')::text AS plays, max(e.at) AS last_at
           FROM membership_watch_events e WHERE e.sub_account_id = $1 AND e.account_id = $2 ${where.map((w) => `AND ${w}`).join(' ')}
          GROUP BY e.session, e.video_id, e.lesson_id, e.contact_id`,
        values,
      );
      const viewers = new Map<string, { furthest: number; ended: boolean; sessions: number; video: string; lesson: string | null; lastAt: Date }>();
      for (const s of sessions) {
        const key = s.contact_id ?? `session:${s.session}`;
        const was = viewers.get(key);
        viewers.set(key, {
          furthest: Math.max(was?.furthest ?? 0, Number(s.furthest)),
          ended: (was?.ended ?? false) || s.ended,
          sessions: (was?.sessions ?? 0) + 1,
          video: s.video_id,
          lesson: s.lesson_id,
          lastAt: was && was.lastAt > s.last_at ? was.lastAt : s.last_at,
        });
      }
      const percent = (v: { furthest: number; ended: boolean }) => (v.ended ? 100 : duration > 0 ? Math.min(100, (v.furthest / duration) * 100) : 0);
      const all = [...viewers.values()];
      const dropOff = Array.from({ length: 10 }, (_, i) => ({ fromPercent: i * 10, viewers: all.filter((v) => !v.ended && percent(v) >= i * 10 && percent(v) < (i + 1) * 10).length }));
      return {
        starts: all.length,
        completions: all.filter((v) => v.ended).length,
        averageWatchedPercent: all.length ? Math.round((all.reduce((sum, v) => sum + percent(v), 0) / all.length) * 10) / 10 : 0,
        dropOff,
        rewatches: all.filter((v) => v.sessions > 1).length,
        history:
          input.contactId === undefined
            ? []
            : all.map((v) => ({ videoId: v.video, lessonId: v.lesson, watchedPercent: Math.round(percent(v) * 10) / 10, finished: v.ended, lastAt: v.lastAt.toISOString() })),
      };
    },
  });

  return [upload, get, preview, list, remove, stream, replay, events, captionsUpload, captionsGenerate, captionsPublish, analytics];
}

