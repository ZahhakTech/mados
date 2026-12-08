// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import * as z from 'zod';

export type Reach = 'phone' | 'email' | 'handle';
export type DndGroup = 'sms' | 'email' | 'calls' | 'whatsapp' | 'social';

export interface ChannelInfo {
  reach: Reach;
  dnd: DndGroup;
  same: string;
}

type Row = Omit<ChannelInfo, 'same'> & { same?: string };

const MESSAGE = { reach: 'handle', dnd: 'social' } as const;

const TABLE = {
  sms: { reach: 'phone', dnd: 'sms' },
  mms: { reach: 'phone', dnd: 'sms', same: 'sms' },
  whatsapp: { reach: 'phone', dnd: 'whatsapp' },
  call: { reach: 'phone', dnd: 'calls' },
  email: { reach: 'email', dnd: 'email' },
  facebook: MESSAGE,
  instagram: MESSAGE,
  telegram: MESSAGE,
  tiktok: MESSAGE,
  'live-chat': MESSAGE,
  'social-comment': MESSAGE,
} as const satisfies Record<string, Row>;

export type BuiltInChannel = keyof typeof TABLE;
export const BUILT_IN_CHANNELS = Object.keys(TABLE) as [BuiltInChannel, ...BuiltInChannel[]];

const APP_CHANNEL = /^provider:[0-9a-f-]+$/;

export const ChannelKind = z.union([
  z.enum(BUILT_IN_CHANNELS),
  z.string().regex(APP_CHANNEL).max(45),
]);

export function channelOf(channel: string): ChannelInfo {
  const entry: Row = (TABLE as Record<string, Row | undefined>)[channel] ?? MESSAGE;
  return { reach: entry.reach, dnd: entry.dnd, same: entry.same ?? channel };
}

export function sameChannel(a: string, b: string): boolean {
  return channelOf(a).same === channelOf(b).same;
}

export function channelsReaching(reach: Reach): string[] {
  return BUILT_IN_CHANNELS.filter((c) => channelOf(c).reach === reach && channelOf(c).same === c);
}
