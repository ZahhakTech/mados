// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { Driver, Outcome } from '../../tests/src/drivers.ts';
import * as CH from '../contracts/channels.ts';
import * as V from '../contracts/conversations.ts';
import type { In, Out } from '../contracts/shared.ts';
import type { ChatFake, Visitor } from './fakes-channels.ts';
import type { WebhookResult } from './fakes.ts';
import { BIRCH_ADMIN, OWNER, call, rest } from './steps.ts';

export const VISITOR_TOOLS: readonly string[] = ['live-chat.visitor.open', 'live-chat.visitor.write', 'live-chat.visitor.details', 'live-chat.visitor.read'];

export function visitorDriver(h: Harness): Driver {
  return h.anonymous('Harbor Digital', null).driver('rest');
}

export async function widgetKey(h: Harness, widget: string): Promise<string> {
  const birch = widget.startsWith('Birch');
  const outcome = await call(rest(h, birch ? BIRCH_ADMIN : OWNER, birch ? 'Birch' : 'Acme'), V.ChannelAccountList, { channel: 'live-chat', includeDisconnected: true });
  if (!outcome.ok) throw new Error(`listing the chat widgets to find "${widget}": ${JSON.stringify(outcome.error)}`);
  const accounts = (outcome.data as Out<typeof V.ChannelAccountList>).channelAccounts.filter((a) => a.name === widget);
  const account = accounts.find((a) => a.status !== 'disconnected') ?? accounts[0];
  if (!account?.address) throw new Error(`no chat widget "${widget}" is connected: connect it first`);
  return account.address;
}

const STATUS: Partial<Record<string, number>> = { invalid_input: 400, unauthenticated: 401, forbidden: 403, not_found: 404, quota_exceeded: 429 };
const statusOf = (outcome: Outcome) => (outcome.ok ? 200 : (STATUS[outcome.error.code] ?? 500));

interface Held {
  devices: Map<string, string>;
  keys: Map<string, string>;
}
const held = new WeakMap<Harness, Held>();

function state(h: Harness): Held {
  let found = held.get(h);
  if (!found) {
    found = { devices: new Map(), keys: new Map() };
    held.set(h, found);
  }
  return found;
}

export function keyOf(h: Harness, visitor: Visitor): string {
  const key = state(h).keys.get(visitor.id);
  if (key === undefined) throw new Error('this visitor never opened a widget');
  return key;
}

export function visitorCall<K extends typeof CH.VisitorOpen | typeof CH.VisitorWrite | typeof CH.VisitorDetails | typeof CH.VisitorRead>(h: Harness, tool: K, input: In<K>): Promise<Outcome> {
  return call(visitorDriver(h), tool, input);
}

let devices = 0;

export function visitorChat(h: Harness): ChatFake {
  const s = state(h);
  const must = <T>(outcome: Outcome, what: string): T => {
    if (!outcome.ok) throw new Error(`the widget ${what}: ${JSON.stringify(outcome.error)}`);
    return outcome.data as T;
  };
  return {
    async open(widget, device) {
      const key = await widgetKey(h, widget);
      const where = `${widget}\u0000${device ?? `device-${Date.now().toString(36)}-${++devices}`}`;
      const kept = s.devices.get(where);
      const out = must<Out<typeof CH.VisitorOpen>>(await visitorCall(h, CH.VisitorOpen, { widgetKey: key, ...(kept === undefined ? {} : { visitorToken: kept }) }), `opening ${widget}`);
      s.devices.set(where, out.visitorToken);
      s.keys.set(out.visitorToken, key);
      return { id: out.visitorToken, device: where.split('\u0000')[1] ?? '' };
    },
    async write(visitor, body): Promise<WebhookResult> {
      const outcome = await visitorCall(h, CH.VisitorWrite, { widgetKey: keyOf(h, visitor), visitorToken: visitor.id, body });
      return { status: statusOf(outcome), externalId: outcome.ok ? (outcome.data as Out<typeof CH.VisitorWrite>).messageId : '' };
    },
    async form(visitor, details): Promise<WebhookResult> {
      const outcome = await visitorCall(h, CH.VisitorDetails, { widgetKey: keyOf(h, visitor), visitorToken: visitor.id, ...details });
      must(outcome, `sending the visitor's details ${JSON.stringify(details)}`);
      return { status: statusOf(outcome), externalId: '' };
    },
    async tap(visitor, choice): Promise<WebhookResult> {
      const shown = must<Out<typeof CH.VisitorRead>>(await visitorCall(h, CH.VisitorRead, { widgetKey: keyOf(h, visitor), visitorToken: visitor.id }), 'reading the chat');
      const offering = [...shown.messages].reverse().find((m) => m.buttons.length > 0);
      const button = offering?.buttons.find((b) => b.text === choice);
      if (!button) throw new Error(`the widget shows no button "${choice}" to tap; its newest buttons: ${JSON.stringify(offering?.buttons ?? [])}`);
      const outcome = await visitorCall(h, CH.VisitorWrite, { widgetKey: keyOf(h, visitor), visitorToken: visitor.id, body: button.value });
      return { status: statusOf(outcome), externalId: outcome.ok ? (outcome.data as Out<typeof CH.VisitorWrite>).messageId : '' };
    },
    leave: () => Promise.resolve(),
    async shown(visitor) {
      return must<Out<typeof CH.VisitorRead>>(await visitorCall(h, CH.VisitorRead, { widgetKey: keyOf(h, visitor), visitorToken: visitor.id }), 'reading the chat');
    },
  };
}
