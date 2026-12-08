// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { CONFIGURATION, PRINCIPALS, UNDO_TOOL, forbidden, invalid, kept } from '@mados/record-core';
import { defineTool, sameValue, wholeNumber, type AnyTool } from '@mados/tools';
import * as z from 'zod';
import { ConsentSettings, settingInput } from '../schemas.ts';
import { dbOf, logObject, one, scopeOf } from '../scope.ts';
import { FLOOR, SETTINGS_KIND, loadScope, settingsOut, writeSettings, type SettingName, type Stored } from '../settings.ts';

const Input = z.object({
  doubleOptIn: z.object({ sms: settingInput(z.boolean()), email: settingInput(z.boolean()), whatsapp: settingInput(z.boolean()) }).partial().optional(),
  informationalOptOutsSpanChannels: settingInput(z.boolean()).optional(),
  recordingNotice: settingInput(z.string().trim().max(500)).optional(),
  aiDisclosure: settingInput(z.string().trim().max(500)).optional(),
  confirmationRequest: settingInput(z.string().trim().min(1)).optional(),
  evidenceRetentionYears: settingInput(wholeNumber()).optional(),
});

export function settingsTools(): AnyTool[] {
  const get = defineTool({
    name: 'consent-settings.get',
    title: 'Read the consent defaults',
    description:
      'The consent defaults: double opt-in per Channel, whether informational opt-outs cover every Channel, the double opt-in request sent for confirmation ({business} is the Sending business), the business’s own recording notice and AI disclosure (empty, the default, is off), and how long evidence is kept. At Account scope the Account’s defaults; in a Sub-account what applies there, with who set each and whether the Account locked it.',
    input: z.object({}),
    output: ConsentSettings,
    scope: 'either',
    tables: [],
    actionClass: 'read',
    undo: { none: 'Reads change nothing.' },
    caps: {},
    spends: false,
    permission: { module: 'conversations', action: 'view' },
    principals: PRINCIPALS,
    sensitive: false,
    consent: false,
    exposure: 'all',
    copy: CONFIGURATION,
    examples: [{}],
    handler: async (_input, context) => settingsOut(await loadScope(dbOf(context), scopeOf(context.tenant))),
  });

  const update = defineTool({
    name: 'consent-settings.update',
    title: 'Change the consent defaults',
    description:
      'Changes consent defaults above the legal floor. At Account scope they apply to every Sub-account, and `locked` stops Sub-accounts changing them; in a Sub-account they tighten what the Account did not lock. Evidence is kept at least 6 years; the recording notice and the AI disclosure are the business’s own, and empty turns each off. It can be undone.',
    input: Input,
    output: ConsentSettings,
    scope: 'either',
    tables: ['consent_settings'],
    actionClass: 'reversible',
    undo: { tool: UNDO_TOOL },
    caps: {},
    spends: false,
    permission: { module: 'conversations', action: 'manage-settings' },
    principals: PRINCIPALS,
    sensitive: false,
    consent: false,
    exposure: 'all',
    copy: CONFIGURATION,
    examples: [
      { doubleOptIn: { email: { value: true } } },
      { doubleOptIn: { email: { value: false } } },
      { evidenceRetentionYears: { value: 7 } },
      { evidenceRetentionYears: { value: 8 } },
      { informationalOptOutsSpanChannels: { value: true } },
    ],
    handler: async (input, context) => {
      const db = dbOf(context);
      const scope = scopeOf(context.tenant);
      const given: [SettingName, string, { value: unknown; locked?: boolean | undefined }][] = [];
      for (const channel of ['sms', 'email', 'whatsapp'] as const) {
        const s = input.doubleOptIn?.[channel];
        if (s) given.push([`doubleOptIn.${channel}`, `doubleOptIn.${channel}`, s]);
      }
      if (input.informationalOptOutsSpanChannels) given.push(['informationalOptOutsSpanChannels', 'informationalOptOutsSpanChannels', input.informationalOptOutsSpanChannels]);
      if (input.recordingNotice) given.push(['recordingNotice', 'recordingNotice', input.recordingNotice]);
      if (input.aiDisclosure) given.push(['aiDisclosure', 'aiDisclosure', input.aiDisclosure]);
      if (input.confirmationRequest) given.push(['confirmationRequest', 'confirmationRequest', input.confirmationRequest]);
      if (input.evidenceRetentionYears) given.push(['evidenceRetentionYears', 'evidenceRetentionYears', input.evidenceRetentionYears]);
      if (given.length === 0) throw invalid('doubleOptIn', 'Name a setting to change.');

      for (const [name, path, s] of given) {
        if (name === 'evidenceRetentionYears' && Number(s.value) < FLOOR.evidenceRetentionYears) {
          throw invalid(path, `Consent evidence is kept at least ${FLOOR.evidenceRetentionYears} years after its last use or withdrawal; that is the legal floor.`);
        }
        if (scope.subAccountId !== null && s.locked !== undefined) throw invalid(`${path}.locked`, 'Only the Account locks a setting, at Account scope.');
      }

      const loaded = await loadScope(db, scope, true);
      if (scope.subAccountId !== null) {
        const lockedHere = given.filter(([name]) => loaded.account.settings[name]?.locked === true);
        if (lockedHere.length) {
          const account = await one<{ name: string }>(db, 'SELECT name FROM accounts WHERE id = $1', [scope.accountId]);
          throw forbidden(`${account?.name ?? 'The Account'} manages ${lockedHere.map(([, path]) => path).join(', ')} and locked it; ask ${account?.name ?? 'the Account'} to change it.`);
        }
      }
      const own = loaded.sub ?? loaded.account;
      const next: Stored = { ...own.settings };
      for (const [name, , s] of given) {
        const locked = scope.subAccountId === null ? (s.locked ?? own.settings[name]?.locked ?? false) : undefined;
        next[name] = locked === undefined ? { value: s.value } : { value: s.value, locked };
      }
      if (sameValue(next, own.settings)) return kept(context, settingsOut(loaded));
      const version = await writeSettings(db, scope.accountId, scope.subAccountId, next);
      logObject(context, SETTINGS_KIND, own.id, own.stored ? { value: { settings: own.settings }, version: own.version } : null, { value: { settings: next }, version }, scope.subAccountId);
      const after = await loadScope(db, scope);
      return settingsOut(after);
    },
  });

  return [get, update];
}
