// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EXAMPLE_ID, Id, dbOf, notFound, placeOf, recordTool, rows } from '@mados/record-core';
import type { AnyTool } from '@mados/tools';
import * as z from 'zod';
import type { Deps } from '../deps.ts';
import { str, type Row } from '../objects.ts';
import { channelProviderFor, type ChannelProfile, type ChannelProvider } from '../providers.ts';
import { ContactProfile } from '../schemas.ts';
import { MODULE, seesContact } from '../store.ts';
import { accountKey } from './channels.ts';

const PROFILE_CHANNELS = ['facebook', 'instagram'] as const;
const PROFILE_KEPT_MS = 10 * 60_000;
const PROFILE_RETRY_MS = 60_000;
const PROFILES_KEPT = 5_000;
const MOST_ASKS = 4;
const PICTURE_HOSTS = [/(^|\.)fbcdn\.net$/, /(^|\.)fbsbx\.com$/, /(^|\.)cdninstagram\.com$/];
const USERNAME = /^[A-Za-z0-9._]{1,30}$/;

type Asked = ChannelProfile | null | 'unasked';
interface KeptProfile {
  until: number;
  answer: Promise<Asked>;
  start: () => void;
}

function picture(url: string | null): string | null {
  if (url === null) return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && PICTURE_HOSTS.some((host) => host.test(parsed.hostname.toLowerCase())) ? parsed.href : null;
  } catch {
    return null;
  }
}

type Profile = z.input<typeof ContactProfile>;

function profileOut(channel: 'facebook' | 'instagram', channelAccountId: string, got: ChannelProfile | null): Profile {
  if (got === null) return { channel, channelAccountId, found: false, name: null, username: null, pictureUrl: null, profileUrl: null, followerCount: null, verified: null, followsYou: null, youFollow: null };
  const name = [got.firstName, got.lastName].filter((part): part is string => part !== null && part.trim() !== '').join(' ').trim();
  const username = channel === 'instagram' && got.username !== undefined && USERNAME.test(got.username) ? got.username : null;
  return {
    channel,
    channelAccountId,
    found: true,
    name: name === '' ? null : name.slice(0, 200),
    username,
    pictureUrl: picture(got.pictureUrl),
    profileUrl: username === null ? null : `https://www.instagram.com/${username}/`,
    followerCount: got.followerCount ?? null,
    verified: got.verified ?? null,
    followsYou: got.followsBusiness ?? null,
    youFollow: got.businessFollows ?? null,
  };
}

export function profileTools(deps: Pick<Deps, 'providers' | 'now'>): AnyTool[] {
  const kept = new Map<string, KeptProfile>();
  const keep = (key: string, ask: () => Promise<ChannelProfile | null>): KeptProfile => {
    let start = (): void => undefined;
    const asked = new Promise<void>((resolve) => {
      start = resolve;
    });
    const entry: KeptProfile = { until: deps.now() + PROFILE_KEPT_MS, answer: asked.then(ask).then((got) => got, () => 'unasked' as const), start };
    void entry.answer.then((got) => {
      if (got === null || got === 'unasked') entry.until = Math.min(entry.until, deps.now() + PROFILE_RETRY_MS);
    });
    kept.delete(key);
    kept.set(key, entry);
    for (const [older, held] of kept) {
      if (kept.size <= PROFILES_KEPT && held.until > deps.now()) break;
      if (older !== key) kept.delete(older);
    }
    return entry;
  };

  const profiles = recordTool({
    name: 'conversations.contact-profiles.get',
    title: "Read who a Contact is on Instagram and Messenger",
    description:
      "Who the Contact is on each Instagram and Messenger account they wrote to, as the network shows them now, read with the Channel account's own token: their name and picture, and on Instagram their username, profile address, follower count, whether they are verified, follow you or are followed by you, where the network gives them. Messenger gives no profile address. A network that refuses or does not know them answers found false. The network's answer is kept for a few minutes; the picture's address expires at the network and is never stored.",
    input: z.object({ contactId: Id }),
    output: z.object({ profiles: z.array(ContactProfile) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ contactId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      if (!(await seesContact(context, db, place, input.contactId))) throw notFound();
      const handles = await rows<Row>(
        db,
        `SELECT a.*, h.handle AS person FROM channel_handles h
           JOIN channel_accounts a ON a.sub_account_id = h.sub_account_id AND a.account_id = h.account_id AND a.id = h.channel_account_id
          WHERE h.sub_account_id = $1 AND h.account_id = $2 AND h.contact_id = $3 AND a.channel = ANY ($4::text[]) AND a.status <> 'disconnected' AND a.deleted_at IS NULL
          ORDER BY a.created_at, a.id, h.created_at DESC LIMIT 10`,
        [place.subAccountId, place.accountId, input.contactId, [...PROFILE_CHANNELS]],
      );
      const asks: { channel: 'facebook' | 'instagram'; channelAccountId: string; entry: KeptProfile }[] = [];
      for (const h of handles) {
        if (asks.length >= MOST_ASKS) break;
        const channel = str(h['channel']) as 'facebook' | 'instagram';
        const provider: ChannelProvider | undefined = channelProviderFor(deps.providers, channel, str(h['sub_account_id']));
        const read = provider?.profile?.bind(provider);
        if (read === undefined) continue;
        const key = `${place.accountId}\u0000${place.subAccountId}\u0000${h.id}\u0000${str(h['person'])}`;
        const held = kept.get(key);
        let entry: KeptProfile;
        if (held !== undefined && held.until > deps.now()) entry = held;
        else {
          const token = await accountKey(db, h);
          const ask = { account: str(h['external_id'] ?? h['name']), person: str(h['person']), ...(token === null ? {} : { key: token }) };
          entry = keep(key, () => read(ask));
        }
        asks.push({ channel, channelAccountId: h.id, entry });
      }
      const answers = await context.outside(
        () =>
          Promise.all(
            asks.map((a) => {
              a.entry.start();
              return a.entry.answer;
            }),
          ),
        { again: 'reads', limitSeconds: 30 },
      );
      const out = new Map<string, Profile>();
      asks.forEach((a, i) => {
        const got = answers[i];
        const shown = profileOut(a.channel, a.channelAccountId, got === undefined || got === 'unasked' ? null : got);
        const before = out.get(a.channelAccountId);
        if (before === undefined || (!before.found && shown.found)) out.set(a.channelAccountId, shown);
      });
      return { profiles: [...out.values()] };
    },
  });
  return [profiles];
}
