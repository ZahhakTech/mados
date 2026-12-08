// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { ProviderConnection, TenantDatabase } from '@mados/db';
import { dbOf, exportOwner, invalid, one, readHolds, registerKindHooks, type FileOwner, type FilePut, type RecordUndoTarget } from '@mados/record-core';
import type { AnyTool } from '@mados/tools';
import type { Deps } from './deps.ts';
import { CHANNEL_ACCOUNT, CONVERSATION, DRAFT, MESSAGE, OBJECT_SPECS, TEAM_CHAT, TEAM_CHAT_MESSAGE, VIEW, draftsSeen, loadObject, objectUndoTarget, type Row } from './objects.ts';
import { signatureScan, type ChannelProviders, type NumberWebhooks, type Scan } from './providers.ts';
import { followContact, followContactMerge, messageLoggedAs } from './store.ts';
import { TICKET_KIND, ticketUndoTarget, ticketsSeen } from './tickets.ts';
import { conversationTimeline, linkableConversations } from './timeline.ts';
import { DEFAULT_TEXT_RAMP, textVolume, type TextRamp } from './volume.ts';
import { bulkTools } from './tools/bulk.ts';
import { channelAccountUndoTarget, channelTools } from './tools/channels.ts';
import { commentTools } from './tools/comments.ts';
import { dispatchTools } from './tools/dispatch.ts';
import { contactNamesRetryTool, contactNamesTool, contactNumbersTool, eventsTool } from './tools/events.ts';
import { EXPORT_OWNER, inboxTools } from './tools/inbox.ts';
import { responseTools } from './tools/responses.ts';
import { textingStatsTools } from './tools/texting-stats.ts';
import { workflowMessageTools } from './tools/workflow-messages.ts';
import { manualActionTools } from './tools/manual-actions.ts';
import { TEAM_CHAT_FILE_OWNER, afterUndoTeamChat, inTeamChat, mayUndoTeamChat, mayUndoTeamChatMessage, teamChatTools, teamChatsSeen } from './tools/team-chats.ts';
import { messageTools } from './tools/messages.ts';
import { portalTools } from './tools/portal.ts';
import { hideOnNetwork, snippetTools, socialTools } from './tools/snippets.ts';
import { profileTools } from './tools/profiles.ts';
import { templateTools } from './tools/templates.ts';
import { ticketTools } from './tools/tickets.ts';
import { viewTools } from './tools/views.ts';
import { visitorTools } from './tools/visitor.ts';
import { widgetTools } from './tools/widgets.ts';
import { retentionTools } from './tools/retention.ts';
import { MESSAGES } from './search.ts';
import { registerSearchSource, type SearchIndexOptions } from '@mados/search';

function undoTargetsOf(providers: ChannelProviders, textRamp: TextRamp, numberSecret?: (number: string) => string | null): Readonly<Record<string, RecordUndoTarget>> {
  const targets: Record<string, RecordUndoTarget> = Object.fromEntries(OBJECT_SPECS.map((spec) => [spec.kind, objectUndoTarget(spec)]));
  const message = objectUndoTarget(MESSAGE);
  targets[MESSAGE.kind] = {
    ...message,
    async restore(db, place, id, state, previous) {
      const hiddenOf = (row: Row | null) => (row?.['social_comment'] as { hidden?: boolean } | null | undefined)?.hidden;
      const was = hiddenOf(await loadObject(db, place, MESSAGE, id));
      const out = await message.restore(db, place, id, state, previous);
      const row = await loadObject(db, place, MESSAGE, id);
      const now = hiddenOf(row);
      if (row && now !== undefined && was !== undefined && now !== was) await hideOnNetwork(providers, db, place, row, now);
      return out;
    },
    async afterUndo(context, place, items) {
      const db = dbOf(context);
      for (const { recordId, was } of items) {
        if ((was as { status?: unknown } | null)?.status !== 'cancelled') continue;
        const dispatch = await one<{ due_at: Date }>(
          db,
          `SELECT d.due_at FROM message_dispatches d JOIN messages m ON m.sub_account_id = d.sub_account_id AND m.account_id = d.account_id AND m.id = d.message_id
            WHERE d.sub_account_id = $1 AND d.account_id = $2 AND d.message_id = $3 AND d.state = 'pending' AND d.text_cap IS NOT NULL AND m.status = 'scheduled'`,
          [place.subAccountId, place.accountId, recordId],
        );
        if (!dispatch) continue;
        const volume = await textVolume(db, textRamp);
        if (volume === null || volume.place(dispatch.due_at.getTime()).waitUntil === null) continue;
        throw invalid('entryId', "This text's day has no room for it any more: the Account is new, so it sends a limited number of texts a day for now, and other texts took the place it gave back. Send it again, and it goes on the first day with room.");
      }
    },
  };
  const conversation = objectUndoTarget(CONVERSATION);
  targets[CONVERSATION.kind] = {
    ...conversation,
    async restore(db, place, id, state, previous) {
      const out = await conversation.restore(db, place, id, state, previous);
      const row = await loadObject(db, place, CONVERSATION, id);
      if (row) await followContact(db, place, row);
      return out;
    },
  };
  targets[CHANNEL_ACCOUNT.kind] = channelAccountUndoTarget(objectUndoTarget(CHANNEL_ACCOUNT), providers, numberSecret);
  targets[TICKET_KIND] = ticketUndoTarget;
  targets[TEAM_CHAT_MESSAGE.kind] = { ...objectUndoTarget(TEAM_CHAT_MESSAGE), mayUndo: mayUndoTeamChatMessage };
  targets[TEAM_CHAT.kind] = { ...objectUndoTarget(TEAM_CHAT), mayUndo: mayUndoTeamChat, afterUndo: afterUndoTeamChat };
  return targets;
}

export const conversationFileOwners: Readonly<Record<string, FileOwner>> = {
  [EXPORT_OWNER]: exportOwner({
    right: { module: 'conversations', action: 'export' },
    async find(context, place, ownerId) {
      const row = await one<{ created_by_kind: string; created_by_id: string; created_for: string | null; holds: unknown }>(
        dbOf(context),
        'SELECT created_by_kind, created_by_id, created_for, holds FROM conversation_exports WHERE sub_account_id = $1 AND account_id = $2 AND id = $3',
        [place.subAccountId, place.accountId, ownerId],
      );
      if (row) return { madeBy: { kind: row.created_by_kind, id: row.created_by_id, for: row.created_for }, holds: readHolds(row.holds) };
      return { madeBy: { kind: context.tenant.principal.kind, id: ownerId, for: ownerId }, holds: null };
    },
  }),
  [TEAM_CHAT_FILE_OWNER]: { canOpen: (context, place, chatId) => inTeamChat(context, place, chatId) },
};

export interface ConversationsOptions {
  db: TenantDatabase;
  guidePrice: Deps['guidePrice'];
  files: FilePut;
  providers?: ChannelProviders;
  scan?: Scan;
  findConnection?: (provider: string, ref: string) => Promise<ProviderConnection | null>;
  numbers?: NumberWebhooks;
  defaultSender?: (place: { subAccountId: string; accountId: string }) => Promise<string | null>;
  now?: () => number;
  search?: SearchIndexOptions;
  textRamp?: TextRamp;
}

export interface ConversationsModule {
  tools: AnyTool[];
  undoTargets: Readonly<Record<string, RecordUndoTarget>>;
  fileOwners: Readonly<Record<string, FileOwner>>;
}

export function createConversations(options: ConversationsOptions): ConversationsModule {
  const deps: Deps = {
    db: options.db,
    files: options.files,
    providers: options.providers ?? {},
    guidePrice: options.guidePrice,
    scan: options.scan ?? signatureScan,
    numbers: options.numbers ?? null,
    findConnection: options.findConnection ?? (() => Promise.resolve(null)),
    defaultSender: options.defaultSender ?? (() => Promise.resolve(null)),
    now: options.now ?? Date.now,
    search: options.search ?? null,
    textRamp: options.textRamp ?? DEFAULT_TEXT_RAMP,
  };
  registerSearchSource(MESSAGES);
  const tools = [
    ...channelTools(deps),
    ...messageTools(deps),
    ...dispatchTools(deps.now),
    ...bulkTools(),
    eventsTool(deps),
    contactNamesTool(deps),
    contactNamesRetryTool(deps),
    contactNumbersTool(),
    ...profileTools(deps),
    ...inboxTools(deps),
    ...responseTools(deps),
    ...textingStatsTools(),
    ...workflowMessageTools(),
    ...manualActionTools(deps),
    ...teamChatTools(deps),
    ...viewTools(),
    ...commentTools(),
    ...snippetTools(),
    ...socialTools(deps),
    ...ticketTools(deps),
    ...portalTools(deps),
    ...templateTools(deps),
    ...visitorTools(deps),
    ...widgetTools(),
    ...retentionTools(deps.search),
  ];
  registerKindHooks(TICKET_KIND, { merged: followContactMerge, sees: ticketsSeen });
  registerKindHooks(CONVERSATION.kind, { timeline: conversationTimeline, linkable: linkableConversations });
  registerKindHooks(MESSAGE.kind, { loggedAs: messageLoggedAs }, 'conversations');
  registerKindHooks('team-chat', { seesObjects: (context, place, ids) => teamChatsSeen(context, place, ids, false) });
  registerKindHooks('team-chat-message', { seesObjects: (context, place, ids) => teamChatsSeen(context, place, ids, true) });
  registerKindHooks(DRAFT.kind, { seesObjects: draftsSeen });
  registerKindHooks(VIEW.kind, { private: true });
  const numbers = deps.numbers;
  return { tools, undoTargets: undoTargetsOf(deps.providers, deps.textRamp, numbers ? (number) => numbers.secret(number) : undefined), fileOwners: conversationFileOwners };
}

export { DEFAULT_TEXT_RAMP, type TextRamp } from './volume.ts';
export { verifyWebhook, signAppWebhook, twilioSignature, bodySignature, type SignatureMethod } from './webhooks.ts';
export type { ChannelPost, ChannelProfile, ChannelProvider, ChannelProviders, ChannelSignIn, ConnectResult, ConnectedAccount, NumberWebhooks, RelayChannelOptions, Scan, TemplateForReview } from './providers.ts';
export { channelNetwork, channelSeam, channelSendHandles, channelEither, channelSendEither, relayChannelProvider } from './providers.ts';

export const MIGRATIONS_DIR: URL = new URL('../migrations/', import.meta.url);

export { TelnyxTextEvent, telnyxStop, TELNYX_STOP } from './telnyx-event.ts';
export { startPageFields, type PageFields, type PageFieldsOptions } from './page-fields.ts';
