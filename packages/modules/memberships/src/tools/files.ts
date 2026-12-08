// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EXAMPLE_ID, PRINCIPALS, dbOf, holdRecords, invalid, kept, notFound, one, placeOf, recordNames, recordTool, rows, standardValues, type Place } from '@mados/record-core';
import { EventJobInput, ToolError, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { memberHere } from '../access.ts';
import { endShare, fileRecord, hiddenSources, insertShare, contactFile, liveShares, sharedFiles, SHARE_LINE, type ShareRow } from '../files.ts';
import { isMember, liveMember, memberName, memberRow } from '../members.ts';
import { portalOfPlace, PORTAL_URL_CALLS, portalUrl } from '../portal.ts';
import { MEMBERSHIPS, MEMBER_DATA } from '../store.ts';
import { Id, Instant, MEMBER, actor, lockedContacts, requireContacts, unique } from './common.ts';
import { businessName, memberPart } from './portal.ts';

export const FILES_SHARED = 'memberships.portal.files-shared';
export const FILE_UPLOADED = 'memberships.portal.file-uploaded';
export const FILES_PURPOSE = 'informational:portal-files';

const UPLOAD_TYPES: Readonly<Record<string, readonly string[]>> = {
  'application/pdf': ['pdf'],
  'image/png': ['png'],
  'image/jpeg': ['jpg', 'jpeg'],
  'image/gif': ['gif'],
  'image/webp': ['webp'],
  'image/heic': ['heic', 'heif'],
  'image/heif': ['heic', 'heif'],
  'text/plain': ['txt'],
  'text/csv': ['csv'],
  'application/rtf': ['rtf'],
  'application/msword': ['doc'],
  'application/vnd.ms-excel': ['xls'],
  'application/vnd.ms-powerpoint': ['ppt'],
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': ['docx'],
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': ['xlsx'],
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': ['pptx'],
  'application/vnd.oasis.opendocument.text': ['odt'],
  'application/vnd.oasis.opendocument.spreadsheet': ['ods'],
  'application/vnd.oasis.opendocument.presentation': ['odp'],
};
const BY_EXTENSION = new Map(Object.entries(UPLOAD_TYPES).flatMap(([type, extensions]) => extensions.map((e) => [e, type] as const)));

function uploadType(name: string, declared: string | undefined): string {
  const extension = (/\.([a-z0-9]+)$/i.exec(name.trim())?.[1] ?? '').toLowerCase();
  const type = (declared ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  const allowed = 'PDF, pictures (PNG, JPEG, GIF, WebP, HEIC), text, CSV and office documents';
  const byName = BY_EXTENSION.get(extension);
  if (byName === undefined) throw invalid('contentBase64', `${name} is not a type you can upload here. You can upload ${allowed}.`);
  if (type !== '' && type !== 'application/octet-stream' && !(UPLOAD_TYPES[type] ?? []).includes(extension)) {
    throw invalid('contentBase64', `${name} says it is ${type}, which its name does not match. You can upload ${allowed}.`);
  }
  return byName;
}

function base64Bytes(content: string): number {
  const clean = content.replace(/\s/g, '');
  const padding = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((clean.length * 3) / 4) - padding);
}

const SharedFileOut = z.object({ id: Id, shareId: Id, sourceFileId: Id, name: z.string(), contentType: z.string(), sizeBytes: z.number().int(), folder: z.string().nullable() });
const ShareOut = z.object({ id: Id, kind: z.enum(['file', 'folder']), targetId: Id, name: z.string(), sharedAt: Instant });
const shareOut = (s: ShareRow) => ({ id: s.id, kind: s.kind, targetId: s.target_id, name: s.name, sharedAt: s.created_at.toISOString() });

const Targets = z.object({
  contactId: Id.optional(),
  fileIds: z.array(Id).max(100).optional(),
  folderIds: z.array(Id).max(100).optional(),
  fileId: Id.optional(),
  folderId: Id.optional(),
});
async function contactOf(context: ToolContext, db: ClientBase, place: Place, input: z.infer<typeof Targets>, named: { files: string[]; folders: string[] }): Promise<string> {
  let id = input.contactId ?? null;
  if (id === null) {
    const first = named.files[0] !== undefined ? await fileRecord(db, place, 'file', named.files[0]) : named.folders[0] !== undefined ? await fileRecord(db, place, 'folder', named.folders[0]) : null;
    if (first === null) {
      if (named.files.length + named.folders.length === 0) throw invalid('fileIds', 'Name the files or folders, or the Member.');
      throw notFound();
    }
    id = first;
  }
  const [contactId = ''] = await lockedContacts(context, db, place, [id]);
  return contactId;
}

async function requireMember(context: ToolContext, db: ClientBase, place: Place, contactId: string): Promise<void> {
  const row = await memberRow(db, place, contactId);
  if (isMember(row)) return;
  const name = (await recordNames(db, place.subAccountId, [contactId], context.visibility)).get(contactId) ?? 'this contact';
  const who = name.startsWith('this ') ? `This${name.slice(4)}` : name;
  throw invalid('contactId', `${who} is not a Member${row === null ? ' yet' : ''}: invite them with memberships.members.invite, then share.`);
}

const targetsOf = (input: z.infer<typeof Targets>) => ({
  files: unique([...(input.fileIds ?? []), ...(input.fileId === undefined ? [] : [input.fileId])]),
  folders: unique([...(input.folderIds ?? []), ...(input.folderId === undefined ? [] : [input.folderId])]),
});

export function fileTools(): AnyTool[] {
  const share = recordTool({
    name: 'memberships.portal.files.share',
    title: "Share files with a Member's portal",
    description:
      "Shares some of a Contact's own files, or folders with what they hold now, with that Contact's Client Portal (the Contact named, or the one the files are on); they must be a Member. The Member gets one email saying files were shared (one they can turn off) and opens each through a short-lived link. Files already shared are kept. Undo takes them out of the portal at once, and links already issued stop working.",
    input: Targets,
    output: z.object({ contactId: Id, shared: z.array(z.object({ kind: z.enum(['file', 'folder']), id: Id, name: z.string() })) }),
    tables: ['membership_file_shares', 'owned_files'],
    actionClass: 'reversible',
    permission: { module: 'contacts', action: 'edit' },
    copy: MEMBER_DATA,
    examples: [{ fileId: EXAMPLE_ID }, { folderId: EXAMPLE_ID }, { contactId: EXAMPLE_ID, folderIds: [EXAMPLE_ID] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const { files, folders } = targetsOf(input);
      const contactId = await contactOf(context, db, place, input, { files, folders });
      await requireMember(context, db, place, contactId);
      const asked = [...files.map((id) => ({ kind: 'file' as const, id })), ...folders.map((id) => ({ kind: 'folder' as const, id }))];
      if (asked.length === 0) throw invalid('fileIds', 'Name the files or folders to share.');
      const held = await liveShares(db, place, contactId, true);
      const shared: { kind: 'file' | 'folder'; id: string; name: string }[] = [];
      let batchId: string | null = null;
      for (const target of asked) {
        const found = await contactFile(db, place, contactId, target.kind, target.id);
        if (found === null) throw notFound();
        shared.push({ kind: target.kind, id: found.id, name: found.name });
        if (held.some((s) => s.kind === target.kind && s.target_id === target.id)) continue;
        const made = await insertShare(context, db, place, { batchId, contactId, kind: target.kind, targetId: found.id, name: found.name, sharedBy: actor(context) });
        batchId ??= made.batch_id;
      }
      if (batchId === null) return kept(context, { contactId, shared });
      context.activity.event({ type: FILES_SHARED, schemaVersion: 1, recordKind: SHARE_LINE, recordId: batchId, data: { contactId } });
      return { contactId, shared };
    },
  });

  const unshare = recordTool({
    name: 'memberships.portal.files.unshare',
    title: "Take files out of a Member's portal",
    description: "Takes shared files or folders out of a Contact's Client Portal at once; links already issued for them stop working. Ones not shared are kept. Undo shares them again.",
    input: Targets,
    output: z.object({ unshared: z.array(ShareOut) }),
    tables: ['membership_file_shares', 'owned_files'],
    actionClass: 'reversible',
    permission: { module: 'contacts', action: 'edit' },
    copy: MEMBER_DATA,
    examples: [{ fileId: EXAMPLE_ID }, { contactId: EXAMPLE_ID, fileIds: [EXAMPLE_ID] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const named = targetsOf(input);
      const contactId = await contactOf(context, db, place, input, named);
      const files = new Set(named.files);
      const folders = new Set(named.folders);
      if (files.size + folders.size === 0) throw invalid('fileIds', 'Name the files or folders to take out of the portal.');
      const ending = (await liveShares(db, place, contactId, true)).filter((s) => (s.kind === 'file' ? files : folders).has(s.target_id));
      if (ending.length === 0) return kept(context, { unshared: [] });
      const unshared = [];
      for (const s of ending) unshared.push(shareOut(await endShare(context, db, place, s)));
      return { unshared };
    },
  });

  const list = recordTool({
    name: 'memberships.portal.files.list',
    title: "List a Member's portal files",
    description:
      "The files shared with a Member's portal, each with the folder it sits in, and the shares that hold them. A signed-in Member reads their own (not found while the portal's files part is off); staff name the Member's Contact.",
    input: z.object({ contactId: Id.optional() }),
    output: z.object({ contactId: Id, files: z.array(SharedFileOut), shares: z.array(ShareOut) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MEMBERSHIPS, action: 'view' },
    principals: [...PRINCIPALS, ...MEMBER],
    copy: MEMBER_DATA,
    examples: [{ contactId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      let contactId: string;
      if (context.tenant.principal.kind === 'member') {
        contactId = await memberHere(context, db, place);
        if (input.contactId !== undefined && input.contactId !== contactId) throw notFound();
        await memberPart(db, place, 'files');
      } else {
        if (input.contactId === undefined) throw invalid('contactId', "Name the Member's Contact.");
        [contactId = ''] = await requireContacts(context, db, place, [input.contactId]);
        await liveMember(db, place, contactId);
      }
      const files = await sharedFiles(db, place, contactId);
      const shares = await liveShares(db, place, contactId);
      const hidden = context.tenant.principal.kind === 'member' ? new Set<string>() : await hiddenSources(context, db, place, [...files.map((f) => f.sourceFileId), ...shares.flatMap((s) => (s.kind === 'file' ? [s.target_id] : []))]);
      return { contactId, files: files.filter((f) => !hidden.has(f.sourceFileId)), shares: shares.filter((s) => s.kind !== 'file' || !hidden.has(s.target_id)).map(shareOut) };
    },
  });

  const link = recordTool({
    name: 'memberships.portal.files.link',
    title: 'Open a shared file',
    description: "A signed-in Member's short-lived link (minutes) to one file shared with them, by its id in their portal files. It works only while the file stays shared with them.",
    input: z.object({ fileId: Id }),
    output: z.object({ url: z.string(), expiresAt: Instant }),
    tables: [],
    actionClass: 'read',
    permission: { module: MEMBERSHIPS, action: 'view' },
    principals: MEMBER,
    copy: MEMBER_DATA,
    includes: ['records.files.link'],
    examples: [{ fileId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const contactId = await memberHere(context, db, place);
      await memberPart(db, place, 'files');
      if (!(await sharedFiles(db, place, contactId)).some((f) => f.id === input.fileId)) throw notFound();
      const issued = await context.tools.call('records.files.link', { fileId: input.fileId });
      if (!issued.ok) throw new ToolError(issued.error);
      return issued.data as { url: string; expiresAt: string };
    },
  });

  const upload = recordTool({
    name: 'memberships.portal.files.upload',
    title: 'Upload a document to the portal',
    description:
      "A signed-in Member uploads a document or picture into their own Contact's files, in the folder the business picked for portal uploads, within the portal's size limit; anything that could run is refused. Staff get a Notification. Not found while the portal's files part is off.",
    input: z.object({ name: z.string().trim().min(1).max(255), contentType: z.string().max(200).optional(), contentBase64: z.string() }),
    output: z.object({ fileId: Id, name: z.string(), sizeBytes: z.number().int(), folderId: Id.nullable() }),
    tables: ['record_files', 'record_file_blobs', 'record_file_folders'],
    actionClass: 'reversible',
    permission: { module: MEMBERSHIPS, action: 'create' },
    principals: MEMBER,
    copy: MEMBER_DATA,
    includes: ['records.files.upload', 'records.files.folders.create'],
    examples: [{ name: 'ID.pdf', contentType: 'application/pdf', contentBase64: 'JVBERi0xLjQK' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const contactId = await memberHere(context, db, place);
      const portal = await memberPart(db, place, 'files');
      const limit = portal.settings.uploads.limitMb;
      const size = base64Bytes(input.contentBase64);
      if (size > limit * 1024 * 1024) throw invalid('contentBase64', `${input.name} is larger than this portal's upload limit of ${limit} MB; nothing was stored.`);
      if (size === 0) throw invalid('contentBase64', `${input.name} is empty; nothing was stored.`);
      const contentType = uploadType(input.name, input.contentType);
      let folderId: string | null = null;
      const picked = portal.settings.uploads.folderId;
      if (picked !== null) {
        const folder = await one<{ record_id: string; name: string }>(db, 'SELECT record_id, name FROM record_file_folders WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
          place.subAccountId,
          place.accountId,
          picked,
        ]);
        if (folder?.record_id === contactId) folderId = picked;
        else if (folder) {
          const [mine] = await rows<{ id: string }>(
            db,
            'SELECT id FROM record_file_folders WHERE sub_account_id = $1 AND account_id = $2 AND record_id = $3 AND parent_id IS NULL AND lower(name) = lower($4) AND deleted_at IS NULL ORDER BY id LIMIT 1',
            [place.subAccountId, place.accountId, contactId, folder.name],
          );
          if (mine) folderId = mine.id;
          else {
            const made = await context.tools.call('records.files.folders.create', { recordId: contactId, name: folder.name });
            if (!made.ok) throw new ToolError(made.error);
            folderId = (made.data as { id: string }).id;
          }
        }
      }
      const saved = await context.tools.call('records.files.upload', { recordId: contactId, name: input.name, contentType, contentBase64: input.contentBase64, ...(folderId === null ? {} : { folderId }) });
      if (!saved.ok) throw new ToolError(saved.error);
      const file = saved.data as { id: string; name: string; size: number; folderId: string | null };
      context.activity.event({ type: FILE_UPLOADED, schemaVersion: 1, recordKind: 'contact', recordId: contactId, data: { contactId, fileId: file.id, name: file.name } });
      return { fileId: file.id, name: file.name, sizeBytes: file.size, folderId: file.folderId };
    },
  });

  const tell = recordTool({
    name: 'memberships.portal.files.tell',
    title: 'Tell a Member files were shared',
    description:
      "The platform's own job: once staff share files with a Member's portal, sends the Member one email saying so, with a link to their portal files, in its own informational category (portal files) they can turn off; once per share.",
    input: EventJobInput,
    output: z.object({ sent: z.boolean(), skipped: z.string().nullable() }),
    tables: ['messages'],
    actionClass: 'irreversible',
    undo: { none: 'A message sent cannot be taken back.' },
    principals: ['system'],
    permission: { module: MEMBERSHIPS, action: 'view' },
    copy: MEMBER_DATA,
    onEvents: [FILES_SHARED],
    platformCalls: ['conversations.send', ...PORTAL_URL_CALLS],
    examples: [{ eventId: EXAMPLE_ID, type: FILES_SHARED, recordKind: SHARE_LINE, recordId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const nothing = (skipped: string) => kept(context, { sent: false, skipped });
      if (input.recordKind !== SHARE_LINE || input.recordId === null) return nothing('The event names no share.');
      const batch = [place.subAccountId, place.accountId, input.recordId];
      const source = await one<{ contact_id: string }>(db, 'SELECT contact_id FROM membership_file_shares WHERE sub_account_id = $1 AND account_id = $2 AND batch_id = $3 AND deleted_at IS NULL LIMIT 1', batch);
      if (!source) return nothing('The shares are gone.');
      const contactId = source.contact_id;
      await holdRecords(db, place, [contactId]);
      const shares = await rows<{ name: string }>(db,
        'SELECT name FROM membership_file_shares WHERE sub_account_id = $1 AND account_id = $2 AND batch_id = $3 AND contact_id = $4 AND deleted_at IS NULL ORDER BY created_at, id',
        [...batch, contactId],
      );
      if (shares.length === 0) return nothing('The shares are gone.');
      const portal = await portalOfPlace(db, place);
      if (!portal.settings.enabled || !portal.published || !portal.settings.parts.files) return nothing('The portal does not show files.');
      const reach = (await standardValues(db, place, 'contact', [contactId], ['email'])).get(contactId) ?? {};
      if (typeof reach['email'] !== 'string' || reach['email'] === '') return nothing('The Member has no email.');
      const name = await businessName(context, portal);
      const first = (await memberName(db, place, contactId))?.split(' ')[0] ?? '';
      const what = shares.length === 1 ? `"${shares[0]?.name ?? ''}"` : `${shares.length} items`;
      const base = ((await portalUrl(context, portal)) ?? '').replace(/\/$/, '');
      const body = `${first ? `Hi ${first},\n\n` : ''}${name} shared ${what} with you. Open your portal to see it:\n\n${base}/files`;
      const result = await context.tools.call(
        'conversations.send',
        { contactId, channel: 'email', subject: `${name} shared ${shares.length === 1 ? 'a file' : 'files'} with you`, body, purpose: FILES_PURPOSE, system: {} },
        { key: `files-shared-${input.recordId}` },
      );
      if (!result.ok) return { sent: false, skipped: result.error.message };
      return { sent: true, skipped: null };
    },
  });

  const notify = recordTool({
    name: 'memberships.portal.files.notify',
    title: 'Tell staff a Member uploaded a file',
    description:
      "The platform's own job: once a Member uploads a file through the portal, sends a Notification to the Users who own or follow their Contact (or, when none do, the Sub-account's Users, at most 20); once per upload.",
    input: EventJobInput,
    output: z.object({ notified: z.number().int(), skipped: z.string().nullable() }),
    tables: ['platform_notifications'],
    actionClass: 'irreversible',
    undo: { none: 'A Notification sent cannot be taken back.' },
    principals: ['system'],
    permission: { module: MEMBERSHIPS, action: 'view' },
    copy: MEMBER_DATA,
    onEvents: [FILE_UPLOADED],
    platformCalls: ['notifications.send'],
    examples: [{ eventId: EXAMPLE_ID, type: FILE_UPLOADED, recordKind: 'contact', recordId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      if (input.recordKind !== 'contact' || input.recordId === null) return kept(context, { notified: 0, skipped: 'The event names no Contact.' });
      const contactId = input.recordId;
      const file = await one<{ id: string; name: string }>(
        db,
        "SELECT id, name FROM record_files WHERE sub_account_id = $1 AND account_id = $2 AND record_id = $3 AND created_by_kind = 'member' AND created_by_id = $3::text AND deleted_at IS NULL ORDER BY created_at DESC, id DESC LIMIT 1",
        [place.subAccountId, place.accountId, contactId],
      );
      if (!file) return kept(context, { notified: 0, skipped: 'The file is gone.' });
      const owners = await rows<{ id: string }>(
        db,
        `SELECT owner_id AS id FROM record_state WHERE sub_account_id = $1 AND account_id = $2 AND record_id = $3 AND owner_id IS NOT NULL
         UNION SELECT user_id FROM record_followers WHERE sub_account_id = $1 AND account_id = $2 AND record_id = $3`,
        [place.subAccountId, place.accountId, contactId],
      );
      const staff = owners.length
        ? owners
        : await rows<{ id: string }>(
            db,
            `SELECT u.id FROM users u WHERE u.account_id = $2 AND u.deactivated_at IS NULL
               AND (u.reach = 'all' OR EXISTS (SELECT 1 FROM user_reach r WHERE r.account_id = u.account_id AND r.user_id = u.id AND r.sub_account_id = $1))
             ORDER BY u.id LIMIT 20`,
            [place.subAccountId, place.accountId],
          );
      if (staff.length === 0) return kept(context, { notified: 0, skipped: 'No User to tell.' });
      const who = (await memberName(db, place, contactId)) ?? 'A Member';
      const sent = await context.tools.call(
        'notifications.send',
        { userIds: staff.map((s) => s.id), kind: 'portal-upload', title: `${who} uploaded a file`, body: `${who} uploaded "${file.name}" through the Client portal.`, recordId: contactId },
        { key: `portal-upload-${file.id}` },
      );
      if (!sent.ok) return { notified: 0, skipped: sent.error.message };
      return { notified: staff.length, skipped: null };
    },
  });

  return [share, unshare, list, link, upload, tell, notify];
}
