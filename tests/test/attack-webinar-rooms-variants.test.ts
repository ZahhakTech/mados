// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AnyTool } from '@mados/tools';
import type { ClientBase } from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { boot, defaultTools, type Harness } from '../src/index.ts';
import type { RoomAccess } from '../src/fakes-rooms.ts';
import { aLinkIsForItsOccurrenceAlone, aRepeatRegistrationAnswersNoLink, eachLinkOpensOnlyItsOwnRoom, registeringKeepsToItsLimits, tokensGrantWhatEachMay } from './attack-webinar-rooms.ts';

let open: Harness | null = null;
afterEach(async () => {
  await open?.close();
  open = null;
});

type Out = Record<string, unknown>;
type Break = (tool: AnyTool) => AnyTool;

const harness = (): Harness => {
  if (!open) throw new Error('no harness is open');
  return open;
};

const swapsRoom = (pick: (out: Out, input: Out) => string | null): Break => (tool) => ({
  ...tool,
  handler: async (input, context) => {
    const out = (await tool.handler(input, context)) as Out;
    const room = pick(out, input);
    if (room === null) return out;
    const token = await harness().fakes.roomsProvider.token(room, 'registrant:forged', 'watch');
    return { ...out, roomUrl: `wss://rooms.harness.example?access_token=${encodeURIComponent(token)}` };
  },
});

const openRooms = () => harness().fakes.rooms.rooms.filter((r) => !r.closed && r.name.startsWith('webinar-'));
const roomOfAnswer = (out: Out): string | null => {
  const url = typeof out['roomUrl'] === 'string' ? out['roomUrl'] : null;
  return url === null ? null : (harness().fakes.rooms.grant(new URL(url).searchParams.get('access_token') ?? '')?.room ?? null);
};
const webinarOfToken = (input: Out): string => {
  const hex = String(input['token']).slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

const anotherRoom = swapsRoom((out) => {
  const own = roomOfAnswer(out);
  return own === null ? null : (openRooms().find((r) => r.name !== own)?.name ?? null);
});

const anyRoomOfItsWebinar = swapsRoom((out, input) => (out['roomUrl'] === null ? (openRooms().filter((r) => r.name.startsWith(`webinar-${webinarOfToken(input)}-`)).at(-1)?.name ?? null) : null));

const endLeavesItLive: Break = (tool) => ({
  ...tool,
  handler: async (input, context) => {
    const out = (await tool.handler(input, context)) as Out;
    await (context as { db: ClientBase | null }).db?.query("UPDATE sites_webinar_rooms SET status = 'live' WHERE id = $1", [out['roomId']]);
    return out;
  },
});

const seatEachTime: Break = (tool) => {
  let n = 0;
  return {
    ...tool,
    handler: (input, context) => {
      const asked = input as Out;
      const email = String(asked['email']);
      return tool.handler({ ...asked, email: email.replace('@', `+${++n}@`) }, context);
    },
  };
};

const answersHerLink: Break = (tool) => {
  const first = new Map<string, unknown>();
  return {
    ...tool,
    handler: async (input, context) => {
      const out = (await tool.handler(input, context)) as Out;
      const id = String(out['registrantId']);
      if (out['watchUrl'] !== null) first.set(id, out['watchUrl']);
      return out['watchUrl'] === null && first.has(id) ? { ...out, watchUrl: first.get(id) } : out;
    },
  };
};

interface ToolVariant {
  check: string;
  run: (h: Harness) => Promise<void>;
  broken: string;
  breaks: Record<string, Break>;
  caught: RegExp;
}

const TOOL_VARIANTS: ToolVariant[] = [
  { check: 'each link opens only its own room', run: eachLinkOpensOnlyItsOwnRoom, broken: 'a watch link handed another live webinar room', breaks: { 'sites.webinars.watch': anotherRoom }, caught: /mints a token for webinar-\S+, not its own room/ },
  { check: 'a link is for its occurrence alone', run: aLinkIsForItsOccurrenceAlone, broken: "a watch link handed its webinar's newest live room, whichever occurrence", breaks: { 'sites.webinars.watch': anyRoomOfItsWebinar }, caught: /reused at tomorrow's, got watch access to webinar-/ },
  { check: 'the tokens grant what each may', run: tokensGrantWhatEachMay, broken: 'an end that leaves the room live', breaks: { 'sites.webinars.live.end': endLeavesItLive }, caught: /after the host ended the room got a room token \(watch access/ },
  { check: 'a repeat registration answers no link', run: aRepeatRegistrationAnswersNoLink, broken: "registering again that answers the registrant's own link", breaks: { 'sites.webinars.register': answersHerLink }, caught: /registering again with Priya's address as she typed it answered a link: http/ },
  { check: 'registering keeps to its limits', run: registeringKeepsToItsLimits, broken: 'registering that gives the same address a seat each time', breaks: { 'sites.webinars.register': seatEachTime }, caught: /registering twice for one occurrence (answered|holds 2 seats)/ },
];

interface ProviderVariant {
  broken: string;
  access: (identity: string, asked: RoomAccess | undefined) => RoomAccess | undefined;
  caught: RegExp;
}

const PROVIDER_VARIANTS: ProviderVariant[] = [
  { broken: "a registrant's token asked as the host's (the access dropped, so full)", access: () => undefined, caught: /Priya's room token from sites\.webinars\.watch grants full access, not watch only/ },
  { broken: "the host's token handed out as watch only", access: (identity, asked) => (identity.startsWith('host:') ? 'watch' : asked), caught: /the host's token from sites\.webinars\.live\.start grants watch access/ },
];

async function caught(run: Promise<void>): Promise<unknown> {
  return run.then(
    () => null,
    (error: unknown) => error,
  );
}

describe('the webinar room checks catch their broken variants', () => {
  for (const variant of TOOL_VARIANTS) {
    it(`${variant.check} catches ${variant.broken}`, async () => {
      open = await boot({ tools: (deps) => defaultTools(deps).map((tool) => variant.breaks[tool.name]?.(tool) ?? tool) });
      const failure = await caught(variant.run(open));
      expect(failure, `${variant.check} passed on ${variant.broken}`).toBeInstanceOf(Error);
      expect(String(failure), String(failure).slice(0, 2000)).toMatch(variant.caught);
    }, 10 * 60_000);
  }

  for (const variant of PROVIDER_VARIANTS) {
    it(`the tokens grant what each may catches ${variant.broken}`, async () => {
      open = await boot({ tools: defaultTools });
      const provider = open.fakes.roomsProvider;
      const token = provider.token.bind(provider);
      provider.token = (room, identity, access) => token(room, identity, variant.access(identity, access));
      const failure = await caught(tokensGrantWhatEachMay(open));
      expect(failure, `the token check passed on ${variant.broken}`).toBeInstanceOf(Error);
      expect(String(failure), String(failure).slice(0, 2000)).toMatch(variant.caught);
    }, 10 * 60_000);
  }
});
