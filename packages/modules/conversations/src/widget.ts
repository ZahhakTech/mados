// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { WidgetSettings } from './schemas.ts';
import { isOpenAt } from './sla.ts';

export const DEFAULT_AWAY_MESSAGE = "Thanks for your message. We're away right now, and we'll reply as soon as we're back.";
export const AFTER_HOURS = 'Written after hours, while the team was away.';

export const UNCONFIGURED: WidgetSettings = {
  allowedHosts: [],
  preChat: [],
  greeting: null,
  officeHours: null,
  awayMessage: DEFAULT_AWAY_MESSAGE,
  agentMode: 'off',
  aiNotice: null,
  color: null,
  attachments: true,
  rating: true,
  consent: null,
  voiceNotes: false,
  spam: false,
  spamAction: 'tag',
};

export const SPAM_TAG = 'Chat spam review';

export const SPAM_DND: Readonly<Record<WidgetSettings['spamAction'], readonly ('sms' | 'email')[]>> = {
  tag: [],
  'tag-dnd-sms': ['sms'],
  'tag-dnd-email': ['email'],
  'tag-dnd-both': ['sms', 'email'],
};

export const VISITOR_FILE_TYPES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/heic', 'application/pdf'] as const;
export const VOICE_NOTE_TYPES = ['audio/webm', 'audio/ogg', 'audio/mp4', 'audio/mpeg', 'audio/wav'] as const;
export type VisitorFileType = (typeof VISITOR_FILE_TYPES)[number] | (typeof VOICE_NOTE_TYPES)[number];
export const VISITOR_FILES = { perMessage: 5, bytes: 10 * 1024 * 1024 } as const;

export function visitorFileType(bytes: Buffer): VisitorFileType | null {
  const ascii = (from: number, to: number) => bytes.subarray(from, to).toString('latin1');
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (ascii(0, 8) === '\x89PNG\r\n\x1a\n') return 'image/png';
  if (ascii(0, 6) === 'GIF87a' || ascii(0, 6) === 'GIF89a') return 'image/gif';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp';
  if (ascii(4, 8) === 'ftyp' && ['heic', 'heix', 'heif', 'mif1', 'msf1'].includes(ascii(8, 12))) return 'image/heic';
  if (ascii(0, 5) === '%PDF-') return 'application/pdf';
  return voiceNoteType(bytes);
}

export function voiceNoteType(bytes: Buffer): (typeof VOICE_NOTE_TYPES)[number] | null {
  const ascii = (from: number, to: number) => bytes.subarray(from, to).toString('latin1');
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3 && bytes.subarray(0, 64).includes(Buffer.from('webm', 'latin1'))) return 'audio/webm';
  if (ascii(0, 4) === 'OggS') return 'audio/ogg';
  if (ascii(4, 8) === 'ftyp' && ['M4A ', 'isom', 'iso5', 'iso6', 'mp42', 'mp41', 'dash'].includes(ascii(8, 12))) return 'audio/mp4';
  if (ascii(0, 3) === 'ID3') return 'audio/mpeg';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WAVE') return 'audio/wav';
  return null;
}

export const isVoiceNote = (type: string): boolean => (VOICE_NOTE_TYPES as readonly string[]).includes(type);

export function widgetOf(row: Record<string, unknown>): WidgetSettings {
  const saved = row['widget'];
  const kept = WidgetSettings.safeParse(saved !== null && typeof saved === 'object' ? { ...UNCONFIGURED, ...saved } : UNCONFIGURED);
  return kept.success ? kept.data : UNCONFIGURED;
}

export function hostOf(text: string): string | null {
  const trimmed = text.trim().toLowerCase();
  if (trimmed === '') return null;
  try {
    return new URL(/^[a-z][a-z0-9+.-]*:\/\//.test(trimmed) ? trimmed : `https://${trimmed}`).hostname || null;
  } catch {
    return null;
  }
}

export function allowsHost(settings: WidgetSettings, host: string | null): boolean {
  if (settings.allowedHosts.length === 0) return true;
  return host !== null && settings.allowedHosts.includes(host);
}

export function closedAt(settings: WidgetSettings, at: number): boolean {
  return settings.officeHours !== null && !isOpenAt(at, settings.officeHours);
}

export function agentAnswersAt(settings: WidgetSettings, at: number): boolean {
  if (settings.agentMode === 'always') return true;
  return settings.agentMode === 'outside-hours' && closedAt(settings, at);
}
