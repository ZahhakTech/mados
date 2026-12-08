// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Trouble, type Caller } from '@mados/networks';

export interface OutsideEvent {
  id: string;
  calendarId: string;
  start: string;
  end: string;
  title?: string | null;
  copy?: 'moved' | 'deleted';
}

export interface Notice {
  account: string;
  userId: string;
  eventId: string | null;
  revoked: boolean;
}

export interface ConnectSign {
  state: string;
  redirectUri: string;
  place: { accountId: string; subAccountId: string };
}

export interface OutsideProvider {
  includesGoogleMeet?: boolean;
  connectMailbox?(mailboxId: string, userId: string, place: { accountId: string; subAccountId: string }): Promise<{ account: string; calendars: { id: string; name: string }[] }>;
  kind: 'calendar' | 'video';
  connect(code: string, userId: string, sign?: ConnectSign): Promise<{ meetAccount?: string; account: string; calendars: { id: string; name: string }[] }>;
  approvalUrl?(state: string, redirectUri: string, userId: string): string;
  busy?(account: string, calendarIds: readonly string[], from: string, to: string): Promise<OutsideEvent[]>;
  push?(account: string, calendarId: string, event: OurEvent, options?: { again?: boolean }): Promise<{ eventId: string }>;
  remove?(account: string, calendarId: string, ourId: string): Promise<void>;
  meeting?(account: string, booking: { bookingId: string; title: string; start: string; end: string }, options?: { again?: boolean }): Promise<{ id: string; url: string }>;
  moveMeeting?(account: string, meeting: BookedMeeting & { title: string; start: string; end: string }): Promise<void>;
  endMeeting?(account: string, meeting: BookedMeeting): Promise<void>;
  onNotice?(listener: (notice: Notice) => void | Promise<void>): () => void;
  release?(account: string): Promise<void>;
}

export interface BookedMeeting {
  bookingId: string;
  url: string;
}

export interface Access {
  header: string;
  until: number;
  rotated?: string;
}

export interface Granted {
  includesGoogleMeet?: boolean;
  sealed: string;
  providerUserId: string;
  access: Access;
}

export interface OurEvent {
  videoUrl?: string;
  private?: boolean;
  ourId: string;
  title: string;
  start: string;
  end: string;
}

export interface Watch {
  id: string;
  resourceId: string | null;
  expiresAt: number;
}

export interface Read {
  busy: OutsideEvent[];
  copies: OutsideEvent[];
}

export interface Driver {
  name: string;
  kind: 'calendar' | 'video';
  approvalUrl(state: string, redirectUri: string, challenge: string): string;
  grant?(code: string, redirectUri: string, verifier: string): Promise<Granted>;
  access(sealed: string): Promise<Access>;
  calendars?(auth: string): Promise<{ id: string; name: string }[]>;
  read?(auth: string, calendarIds: readonly string[], from: string, to: string): Promise<Read>;
  push?(auth: string, calendarId: string, event: OurEvent, again: boolean): Promise<{ eventId: string }>;
  remove?(auth: string, calendarId: string, ourId: string): Promise<void>;
  meeting?(auth: string, booking: { bookingId: string; title: string; start: string; end: string }, again: boolean): Promise<{ id: string; url: string }>;
  moveMeeting?(auth: string, meeting: BookedMeeting & { title: string; start: string; end: string }): Promise<void>;
  endMeeting?(auth: string, meeting: BookedMeeting): Promise<void>;
  watchEach?: 'calendar' | 'sign-in';
  watch?(auth: string, calendarId: string, ref: string, old: Watch | null): Promise<Watch | null>;
  unwatch?(auth: string, watch: Watch): Promise<void>;
  changed?(auth: string, tags: Readonly<Record<string, string>>): Promise<{ changed: boolean; tags: Record<string, string> }>;
}

export type { Caller };
export { Trouble };

export const isUnauthorized = (error: unknown): boolean => error instanceof Trouble && error.kind === 'revoked';
