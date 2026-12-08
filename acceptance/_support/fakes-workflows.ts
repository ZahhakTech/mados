// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';

export interface HttpRequestSeen {
  at: string;
  method: string;
  url: string;
  address: string;
  headers: Record<string, string>;
  body: string;
}

export type HttpAnswer =
  | { status: number; body?: unknown; headers?: Record<string, string> }
  | { timeout: true }
  | { refuse: true };

export interface HttpFake {
  readonly requests: HttpRequestSeen[];
  route(host: string, answers: HttpAnswer[]): void;
  resolve(host: string, address: string): void;
  rebind(host: string, addresses: string[]): void;
}

export interface ModelCall {
  at: string;
  model: string;
  prompt: string;
  key: 'platform' | 'own';
  apiKey: string | null;
  tools: string[];
  result: 'answered' | 'unavailable' | 'timeout' | 'invalid_key';
}

export interface AiFake {
  readonly calls: ModelCall[];
  answer(answers: ({ text: string } | { tool: string; input: unknown } | { fail: true })[]): void;
}

export interface OutsideEvent {
  id: string;
  calendarId: string;
  title: string;
  start: string;
  end: string;
  busy: boolean;
  ourId: string | null;
}

export interface CalendarFake {
  signIn(userId: string, calendars?: { id: string; name: string }[]): { code: string };
  readonly events: OutsideEvent[];
  readonly writes: { eventId: string; ourId: string | null; at: string }[];
  addEvent(userId: string, event: Omit<OutsideEvent, 'id' | 'ourId' | 'calendarId'> & { calendarId?: string }, options?: { lose?: boolean }): Promise<OutsideEvent>;
  moveEvent(eventId: string, start: string, end: string, options?: { lose?: boolean }): Promise<void>;
  reconcile(): Promise<void>;
  revoke(userId: string): Promise<void>;
}

export interface VideoFake {
  signIn(userId: string): { code: string };
  readonly meetings: { id: string; userId: string; url: string; bookingId: string | null }[];
  revoke(userId: string): Promise<void>;
}

export interface WorkflowFakes {
  http: HttpFake;
  ai: AiFake;
  calendar: CalendarFake;
  video: VideoFake;
}

export const FAKE_CALENDAR = 'fake-calendar';
export const FAKE_VIDEO = 'fake-video';

export function fakeOf<K extends keyof WorkflowFakes>(h: Harness, key: K): WorkflowFakes[K] {
  const target = (h.fakes as unknown as Record<string, object | undefined>)[key as string];
  return new Proxy(target ?? {}, {
    get(object, property) {
      const value: unknown = Reflect.get(object, property, object);
      if (value === undefined && typeof property === 'string') {
        throw new Error(`the harness's fake ${String(key)} provider has no "${property}" yet; acceptance/_support/fakes-workflows.ts says what it must do`);
      }
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(object) : value;
    },
  }) as WorkflowFakes[K];
}
