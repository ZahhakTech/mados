// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { MemberLookup } from '@mados/identity';
import type { MemberAccess, Source } from '@mados/roles';
import { registerKindHooks, type FileOwner, type RecordUndoTarget } from '@mados/record-core';
import type { LiveRooms } from '@mados/rooms';
import type { AnyTool } from '@mados/tools';
import type { Pool } from 'pg';
import { ENTITLEMENT_LINE, entitlementUndoTarget } from './access.ts';
import { MEMBER_LINE, memberSource, memberSubjects, memberUndoTarget } from './members.ts';
import { PORTAL_LINE, portalUndoTarget } from './portal.ts';
import { PROGRESS_LINE, progressUndoTarget } from './progress.ts';
import { KINDS, lineKind, objectUndoTarget } from './store.ts';
import { courseCopyTools } from './tools/course-copy.ts';
import { offerCopyTools } from './tools/offer-copy.ts';
import { courseTools } from './tools/courses.ts';
import { entitlementTools } from './tools/entitlements.ts';
import { learnTools } from './tools/learn.ts';
import { memberTools } from './tools/members.ts';
import { offerTools } from './tools/offers.ts';
import { portalTools } from './tools/portal.ts';
import { videoTools } from './tools/videos.ts';
import { GROUP_MEMBER_LINE, channelMergeCheck, followChannelMerge, groupMemberUndoTarget } from './community.ts';
import { BADGE_AWARD_LINE, POINTS_LINE, awardUndoTarget, pointsUndoTarget } from './points.ts';
import { POST_LINE, postUndoTarget } from './posts.ts';
import { communityTools } from './tools/communities.ts';
import { dmTools } from './tools/dms.ts';
import { moderationTools } from './tools/moderation.ts';
import { pointTools } from './tools/points.ts';
import { postTools } from './tools/posts.ts';
import { CERTIFICATE_LINE, certificateTools, certificateUndoTarget } from './tools/certificates.ts';
import { eventTools, eventUndoTarget } from './tools/events.ts';
import { authTools, type MemberPasswords } from './tools/auth.ts';
import { checkoutTools } from './tools/checkout.ts';
import { assessmentTools, attemptUndoTarget } from './tools/assessments.ts';
import { billingTools } from './tools/billing.ts';
import { fileTools } from './tools/files.ts';
import { bookingTools } from './tools/bookings.ts';
import { pageTools } from './tools/pages.ts';
import { SHARE_LINE, SHARE_OWNER, shareFileOwner, shareUndoTarget } from './files.ts';
import { visibleContacts } from './tools/common.ts';
import { catalogueTools } from './tools/catalogue.ts';
import { deletionTools } from './tools/deletion.ts';
import { appTools } from './tools/app.ts';
import type { CdnSigner } from './video/cdn.ts';
import type { VideoStore } from './video/storage.ts';
import type { TranscodeLimits, Transcoder } from './video/transcode.ts';
import { VIDEO_LINE, createVideoWorker, videoUndoTarget, type VideoWorker } from './video/videos.ts';

export interface MembershipsOptions {
  pools: { migrator: Pool; app?: Pool };
  video: { store: VideoStore; signer: CdnSigner; transcoder: Transcoder; playerKey: Buffer; limits?: Partial<TranscodeLimits>; pollMs?: number };
  passwords?: MemberPasswords;
  rooms?: LiveRooms;
  roomsUrl?: string;
  onError?: (error: unknown) => void;
}

export interface MembershipsModule {
  tools: AnyTool[];
  undoTargets: Readonly<Record<string, RecordUndoTarget>>;
  members: Source<MemberAccess>;
  memberSubjects: MemberLookup;
  videos: VideoWorker;
  fileOwners: Readonly<Record<string, FileOwner>>;
}

export function createMemberships(options: MembershipsOptions): MembershipsModule {
  const undoTargets: Record<string, RecordUndoTarget> = {
    [PORTAL_LINE]: portalUndoTarget,
    [MEMBER_LINE]: memberUndoTarget,
    [ENTITLEMENT_LINE]: entitlementUndoTarget,
    [PROGRESS_LINE]: progressUndoTarget,
    [VIDEO_LINE]: videoUndoTarget,
    [GROUP_MEMBER_LINE]: groupMemberUndoTarget,
    [POST_LINE]: postUndoTarget,
    [POINTS_LINE]: pointsUndoTarget,
    [BADGE_AWARD_LINE]: awardUndoTarget,
    [CERTIFICATE_LINE]: certificateUndoTarget,
    'membership-attempt': attemptUndoTarget,
    [SHARE_LINE]: shareUndoTarget,
  };
  for (const kind of KINDS) undoTargets[lineKind(kind)] = objectUndoTarget(kind);
  undoTargets[lineKind('event')] = eventUndoTarget;
  registerKindHooks('memberships-channels', { merged: followChannelMerge, mergeCheck: channelMergeCheck });
  return {
    tools: [...portalTools(), ...memberTools(), ...offerTools(), ...offerCopyTools(), ...entitlementTools(), ...courseTools(), ...courseCopyTools({ store: options.video.store, key: options.video.playerKey }), ...learnTools(), ...videoTools(options.video), ...communityTools(), ...postTools(), ...moderationTools(), ...dmTools(), ...pointTools(), ...eventTools({ rooms: options.rooms ?? null, roomsUrl: options.roomsUrl ?? null, store: options.video.store }), ...certificateTools(), ...authTools({ passwords: options.passwords ?? null }), ...checkoutTools(), ...catalogueTools(), ...assessmentTools(), ...deletionTools({ passwords: options.passwords ?? null }), ...billingTools(), ...fileTools(), ...bookingTools(), ...pageTools(), ...appTools()],
    undoTargets,
    fileOwners: { [SHARE_OWNER]: shareFileOwner(async (context, place, contactId) => context.db !== null && (await visibleContacts(context, context.db, place, [contactId])).has(contactId)) },
    members: memberSource(options.pools.migrator),
    memberSubjects: memberSubjects(options.pools.app ?? options.pools.migrator),
    videos: createVideoWorker({
      migrator: options.pools.migrator,
      store: options.video.store,
      transcoder: options.video.transcoder,
      ...(options.video.limits === undefined ? {} : { limits: options.video.limits }),
      ...(options.video.pollMs === undefined ? {} : { pollMs: options.video.pollMs }),
      ...(options.onError === undefined ? {} : { onError: options.onError }),
    }),
  };
}

export { cdnSigner, type CdnOptions, type CdnSigner } from './video/cdn.ts';
export type { LiveRooms } from '@mados/rooms';
export type { MemberPasswords, PortalSignIn } from './tools/auth.ts';
export { fileVideoStore, gcsVideoStore, memoryVideoStore, type VideoStore } from './video/storage.ts';
export { mediaServer, type MediaServer } from './video/serve.ts';
export { DEFAULT_LIMITS, TranscodeFailure, ffmpegTranscoder, stubTranscoder, type TranscodeLimits, type Transcoder } from './video/transcode.ts';

export const MIGRATIONS_DIR: URL = new URL('../migrations/', import.meta.url);
