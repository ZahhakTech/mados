// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { secrets, type TenantDatabase } from '@mados/db';
import { isUuid } from '@mados/shared';
import type { Pool } from 'pg';

export interface VoiceLine {
  accountId: string;
  subAccountId: string;
  number: string;
  numberId: string;
  ringSeconds: number;
  applicationId: string;
  organization: string;
  apiKey: string;
  publicKey: string;
}

export type CommandClaim =
  | { claimed: true }
  | { claimed: false; outcome: 'pending' | 'sent' | 'refused'; ref: string | null };

type Row = { account_id: string; sub_account_id: string; number: string; number_id: string; own_id: string };
type Scope = Pick<VoiceLine, 'accountId' | 'subAccountId'>;
const LINE = `SELECT n.account_id, n.sub_account_id, n.key AS number, n.id AS number_id, n.data->>'ownProviderId' AS own_id
                FROM phone.objects n JOIN platform_objects p ON (p.account_id,p.sub_account_id)=(n.account_id,n.sub_account_id)
                  AND p.id::text=n.data->>'ownProviderId' AND p.kind='own-provider' AND p.data->>'provider'='telnyx'`;

export function telnyxVoiceStore(system: Pick<Pool, 'query'>, db: TenantDatabase) {
  async function key(row: Row): Promise<VoiceLine | null> {
    const { account_id: accountId, sub_account_id: subAccountId } = row;
    return db.withTenantClient({ accountId, subAccountId, principal: { kind: 'system', id: 'carrier' }, permissionVersion: 1 }, async (client) => {
      const result = await client.query<{ application_id: string; secret_id: string; account_secret: string; ring_seconds: number | null }>(
        `SELECT n.data->>'voiceConnectionId' AS application_id, p.data->>'secretId' AS secret_id, c.data->>'accountSecretId' AS account_secret,
                n.data#>'{routing,ringSeconds}' AS ring_seconds
           FROM phone.objects n JOIN phone.objects c ON (c.account_id,c.sub_account_id)=(n.account_id,n.sub_account_id)
             AND c.kind='own-carrier' AND c.key=n.data->>'ownProviderId'
           JOIN platform_objects p ON (p.account_id,p.sub_account_id)=(n.account_id,n.sub_account_id) AND p.id::text=c.key AND p.kind='own-provider'
          WHERE n.account_id=$1 AND n.sub_account_id=$2 AND n.kind='number' AND n.key=$3 AND c.key=$4 AND n.id=$5
            AND n.deleted_at IS NULL AND n.data->>'status'='active' AND n.data->>'source'='own-provider' AND n.data->'abilities' ? 'voice'
            AND c.deleted_at IS NULL AND c.data->>'status'='connected' AND p.deleted_at IS NULL AND p.data->>'status'='healthy'
            AND p.data->>'kind'='phone' AND p.data->>'provider'='telnyx'`, [accountId, subAccountId, row.number, row.own_id, row.number_id],
      );
      const current = result.rows[0];
      if (!current?.secret_id || !current.account_secret || !current.application_id) return null;
      const raw = await secrets.get(client, current.secret_id, 'platform.own-provider-keys');
      const organization = await secrets.get(client, current.account_secret, 'phone.own-carrier-account');
      const credentials = raw ? JSON.parse(raw) as Record<string, unknown> : {};
      if (!organization || credentials['voiceApplicationId'] !== current.application_id || typeof credentials['apiKey'] !== 'string' || typeof credentials['publicKey'] !== 'string') return null;
      return { accountId, subAccountId, number: row.number, numberId: row.number_id, ringSeconds: current.ring_seconds ?? 20, applicationId: current.application_id, organization, apiKey: credentials['apiKey'], publicKey: credentials['publicKey'] };
    });
  }

  async function locate(rows: Row[]): Promise<{ own: boolean; line: VoiceLine | null }> {
    const row = rows[0];
    return row && rows.length === 1 ? { own: true, line: await key(row) } : { own: rows.length > 0, line: null };
  }

  async function commandReceipt(scope: Scope, id: string) {
    const result = await system.query<{ outcome: 'pending' | 'sent' | 'refused'; provider_ref: string | null; guest_recording_armed: boolean | null }>(
      'SELECT outcome,provider_ref,guest_recording_armed FROM phone.telnyx_commands WHERE account_id=$1 AND sub_account_id=$2 AND id=$3', [scope.accountId, scope.subAccountId, id],
    );
    return result.rows[0] ?? null;
  }

  return {
    async byCall(callId: string) {
      if (!isUuid(callId)) return { own: false, line: null };
      const result = await system.query<Row>(
        `${LINE} JOIN phone.objects m ON (m.account_id,m.sub_account_id)=(n.account_id,n.sub_account_id)
                  AND m.kind='call' AND m.data->>'channelAccountId'=n.id::text
          WHERE n.kind='number' AND m.id=$1 AND m.deleted_at IS NULL LIMIT 2`, [callId],
      );
      return locate(result.rows);
    },
    async byNumber(number: string, applicationId?: string): Promise<{ own: boolean; line: VoiceLine | null }> {
      const result = await system.query<Row>(
        `${LINE} WHERE n.kind='number' AND n.key=$1 AND n.deleted_at IS NULL
            AND ($2::text IS NULL OR (n.data->>'voiceConnectionId'=$2 AND n.data->>'status'='active'))
          ORDER BY (n.data->>'status'='active') DESC LIMIT 2`, [number, applicationId ?? null],
      );
      return locate(result.rows);
    },
    async byRef(ref: string) {
      const result = await system.query<Row>(
        `${LINE} JOIN phone.objects m ON (m.account_id,m.sub_account_id)=(n.account_id,n.sub_account_id)
                  AND m.kind='call' AND m.data->>'channelAccountId'=n.id::text
          WHERE n.kind='number' AND m.deleted_at IS NULL AND $1 IN (m.data->>'carrierRef', m.data->>'personRef', m.data->>'contactRef') LIMIT 2`, [ref],
      );
      return (await locate(result.rows)).line;
    },
    async byLeg(applicationId: string, legId: string) {
      const result = await system.query<Row & { control_ref: string; call_id: string | null; answered_at: Date | null; voicemail: boolean }>(
        `SELECT l.control_ref,l.call_id,l.answered_at,l.voicemail,x.* FROM phone.telnyx_call_legs l JOIN LATERAL
          (${LINE} WHERE n.kind='number' AND n.account_id=l.account_id AND n.sub_account_id=l.sub_account_id AND n.id=l.number_id) x ON true
          WHERE l.application_id=$1 AND l.leg_id=$2`, [applicationId, legId],
      );
      const row = result.rows[0];
      const line = row ? await key(row) : null;
      return row && line && line.applicationId === applicationId ? { line, ref: row.control_ref, callId: row.call_id, answeredAt: row.answered_at, voicemail: row.voicemail } : null;
    },
    async originalLeg(line: VoiceLine, callId: string, ref: string) {
      const result = await system.query<{ leg_id: string }>(
        `SELECT l.leg_id FROM phone.telnyx_call_legs l JOIN phone.objects c
           ON (c.account_id,c.sub_account_id,c.id)=(l.account_id,l.sub_account_id,l.call_id)
         WHERE l.account_id=$1 AND l.sub_account_id=$2 AND l.application_id=$3 AND l.number_id=$4
           AND l.call_id=$5 AND l.control_ref=$6 AND c.kind='call' AND c.deleted_at IS NULL
           AND c.data->>'direction'='inbound' AND c.data->>'carrierRef'=$6 AND c.data->>'endedAt' IS NULL LIMIT 2`,
        [line.accountId, line.subAccountId, line.applicationId, line.numberId, callId, ref],
      );
      return result.rows.length === 1 ? result.rows[0]!.leg_id : null;
    },
    async bindLeg(line: VoiceLine, legId: string, ref: string, callId: string | null, answeredAt: string | null, voicemail = false) {
      const result = await system.query(
        `INSERT INTO phone.telnyx_call_legs(account_id,sub_account_id,application_id,leg_id,number_id,control_ref,call_id,answered_at,voicemail)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         ON CONFLICT (application_id,leg_id) DO UPDATE SET call_id=coalesce(phone.telnyx_call_legs.call_id,excluded.call_id),
           answered_at=coalesce(phone.telnyx_call_legs.answered_at,excluded.answered_at),
           voicemail=phone.telnyx_call_legs.voicemail OR excluded.voicemail
         WHERE (phone.telnyx_call_legs.account_id,phone.telnyx_call_legs.sub_account_id,phone.telnyx_call_legs.number_id,phone.telnyx_call_legs.control_ref)
             =(excluded.account_id,excluded.sub_account_id,excluded.number_id,excluded.control_ref)
           AND (excluded.call_id IS NULL OR phone.telnyx_call_legs.call_id IS NULL OR phone.telnyx_call_legs.call_id=excluded.call_id)`,
        [line.accountId, line.subAccountId, line.applicationId, legId, line.numberId, ref, callId, answeredAt, voicemail],
      );
      return result.rowCount === 1;
    },
    async callState(line: VoiceLine, callId: string) {
      if (!isUuid(callId)) return null;
      const result = await system.query<{ data: {
        to: string; from: string; callerId: string; answeredAt: string | null; endedAt: string | null; carrierRef: string | null; direction: string; roomFirst?: boolean; menuRevision?: number;
        callType?: string; aiAgentId?: string | null; recordingFileId?: string | null; voicemail?: { seconds: number } | null;
        nativeTranscript?: { recordingId?: string; recordingEnd?: string; stoppedAt?: string };
        transcription?: { state: string }; recording?: { state: string };
        instruction?: { action: string; legs: string[]; greeting: string | null; greetingRecording?: string | null; notice: boolean; record?: boolean } | null;
      } }>(
        `SELECT data FROM phone.objects WHERE account_id=$1 AND sub_account_id=$2 AND id=$3 AND kind='call'
           AND data->>'channelAccountId'=$4 AND deleted_at IS NULL`, [line.accountId, line.subAccountId, callId, line.numberId],
      );
      return result.rows[0]?.data ?? null;
    },
    async pendingRedirect(line: VoiceLine, ref: string, instructions: string) {
      const result = await system.query<{ call_id: string; leg_id: string; caller: string; menu_revision: number; routing: { action: string; legs: string[]; greeting: string | null; greetingRecording?: string | null; notice: boolean; record?: boolean } }>(
        `SELECT c.id AS call_id, l.leg_id, c.data->>'from' AS caller, (c.data->>'menuRevision')::int AS menu_revision, c.data->'instruction' AS routing
           FROM phone.objects c JOIN phone.telnyx_call_legs l ON (l.account_id,l.sub_account_id,l.call_id)=(c.account_id,c.sub_account_id,c.id)
          WHERE c.account_id=$1 AND c.sub_account_id=$2 AND c.kind='call' AND c.deleted_at IS NULL
            AND c.data->>'direction'='inbound' AND c.data->>'endedAt' IS NULL AND c.data->>'redirect'=$3
            AND c.data->>'redirectFromMenu'='true'
            AND c.data->>'carrierRef'=$4 AND l.control_ref=$4 AND c.data->>'channelAccountId'=$5 AND l.number_id=$5::uuid
            AND l.application_id=$6 LIMIT 2`, [line.accountId, line.subAccountId, instructions, ref, line.numberId, line.applicationId],
      );
      const row = result.rows.length === 1 ? result.rows[0] : null;
      return row ? { callId: row.call_id, legId: row.leg_id, from: row.caller, revision: row.menu_revision, routing: row.routing } : null;
    },
    async requestInboundRecordingStop(line: VoiceLine, ref: string) {
      const result = await system.query<{ call_id: string; voicemail: boolean }>(
        `UPDATE phone.telnyx_call_legs l SET recording_stop_requested=true FROM phone.objects c
          WHERE l.account_id=$1 AND l.sub_account_id=$2 AND l.application_id=$3 AND l.number_id=$4 AND l.control_ref=$5
            AND (c.account_id,c.sub_account_id,c.id)=(l.account_id,l.sub_account_id,l.call_id)
            AND c.kind='call' AND c.deleted_at IS NULL AND c.data->>'direction'='inbound' AND c.data->>'carrierRef'=$5
          RETURNING c.id AS call_id, l.voicemail`,
        [line.accountId, line.subAccountId, line.applicationId, line.numberId, ref],
      );
      return result.rows[0] ?? null;
    },
    async legAllowsRecording(line: VoiceLine, ref: string, legId: string, callId: string) {
      const result = await system.query(
        `SELECT 1 FROM phone.telnyx_call_legs l JOIN phone.objects c
                ON (c.account_id,c.sub_account_id,c.id)=(l.account_id,l.sub_account_id,l.call_id)
          WHERE l.account_id=$1 AND l.sub_account_id=$2 AND l.application_id=$3 AND l.number_id=$4
            AND l.control_ref=$5 AND l.leg_id=$6 AND l.call_id=$7 AND NOT l.recording_stop_requested AND NOT l.voicemail
            AND c.kind='call' AND c.deleted_at IS NULL AND c.data->>'recordingStoppedAt' IS NULL`,
        [line.accountId,line.subAccountId,line.applicationId,line.numberId,ref,legId,callId],
      );
      return result.rowCount === 1;
    },
    async armGuestRecording(line: VoiceLine, roomRef: string): Promise<boolean> {
      const result = await system.query(
        `UPDATE phone.telnyx_commands SET guest_recording_armed=true
          WHERE account_id=$1 AND sub_account_id=$2 AND provider_ref=$3 AND outcome='sent' AND NOT recording_stop_requested`,
        [line.accountId, line.subAccountId, roomRef],
      );
      return result.rowCount === 1;
    },
    async requestRoomRecordingStop(line: VoiceLine, roomRef: string) {
      const result = await system.query<{ call_id: string; person_ref: string | null; armed: boolean }>(
        `UPDATE phone.telnyx_commands r SET recording_stop_requested=true FROM phone.objects c
          WHERE r.account_id=$1 AND r.sub_account_id=$2 AND r.provider_ref=$3 AND r.outcome='sent'
            AND (c.account_id,c.sub_account_id)=(r.account_id,r.sub_account_id)
            AND c.kind='call' AND c.deleted_at IS NULL AND c.data->>'carrierRef'=$3
            AND c.data->>'channelAccountId'=$4 AND c.data->>'roomFirst'='true'
          RETURNING c.id AS call_id, c.data->>'personRef' AS person_ref, (r.guest_recording_armed IS TRUE) AS armed`,
        [line.accountId, line.subAccountId, roomRef, line.numberId],
      );
      return result.rows[0] ?? null;
    },
    async roomRecordingStopRequested(line: VoiceLine, roomRef: string): Promise<boolean> {
      const result = await system.query(
        `SELECT 1 FROM phone.telnyx_commands WHERE account_id=$1 AND sub_account_id=$2 AND provider_ref=$3 AND recording_stop_requested`,
        [line.accountId, line.subAccountId, roomRef],
      );
      return result.rowCount === 1;
    },
    commandReceipt,
    async claim(scope: Scope, id: string, guestRecording?: boolean): Promise<CommandClaim> {
      const result = await system.query(
        'INSERT INTO phone.telnyx_commands(account_id,sub_account_id,id,guest_recording_armed) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING id',
        [scope.accountId, scope.subAccountId, id, guestRecording ?? null],
      );
      if (result.rowCount) return { claimed: true };
      const old = await commandReceipt(scope, id);
      return { claimed: false, outcome: old?.outcome ?? 'pending', ref: old?.provider_ref ?? null };
    },
    async settled(scope: Scope, id: string, outcome: 'sent' | 'refused', ref: string | null) {
      await system.query("UPDATE phone.telnyx_commands SET outcome=$4, provider_ref=$5 WHERE account_id=$1 AND sub_account_id=$2 AND id=$3 AND outcome='pending'", [scope.accountId, scope.subAccountId, id, outcome, ref]);
    },
    async notWritten(scope: Scope, id: string) {
      await system.query("DELETE FROM phone.telnyx_commands WHERE account_id=$1 AND sub_account_id=$2 AND id=$3 AND outcome='pending'", [scope.accountId, scope.subAccountId, id]);
    },
  };
}
