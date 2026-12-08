// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Refused, internetNetwork, reachOut, type Network } from '@mados/code-runtime';
import { convert } from 'html-to-text';
import { parseFeed } from 'htmlparser2';

export interface FeedItem {
  key: string;
  title: string;
  link: string | null;
  summary: string;
  html: string;
  image: string | null;
  publishedAt: string | null;
}

export type FeedRead =
  | { ok: true; title: string; items: FeedItem[] }
  | { ok: false; kind: 'refused' | 'not-feed' | 'unreadable'; reason: string };

export interface FeedReader {
  read(url: string): Promise<FeedRead>;
}

const MAX_BYTES = 5 * 1024 * 1024;
const TIME_LIMIT_MS = 15_000;

function plain(html: string): string {
  return convert(html, { wordwrap: false, selectors: [{ selector: 'a', options: { ignoreHref: true } }, { selector: 'img', format: 'skip' }] })
    .replace(/\s+/g, ' ')
    .trim();
}

export function webFeeds(network: Network = internetNetwork): FeedReader {
  return {
    async read(url) {
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        return { ok: false, kind: 'refused', reason: 'That is not a web address.' };
      }
      if (parsed.protocol !== 'https:') return { ok: false, kind: 'refused', reason: "Feeds are read over https; use the feed's https address." };
      const signal = AbortSignal.timeout(TIME_LIMIT_MS);
      let body: Uint8Array;
      let status: number;
      try {
        const answer = await reachOut(
          { network, allowHosts: new Set([parsed.hostname]), blocked: [], maxResponseBytes: MAX_BYTES, signal },
          { url: parsed.href, method: 'GET', headers: [['accept', 'application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.1']], body: null },
        );
        body = answer.body;
        status = answer.status;
      } catch (error) {
        if (error instanceof Refused) {
          const why = /private|loopback|link-local/.test(error.message)
            ? `${parsed.hostname} points at a private or internal address; feeds are read only from public ones.`
            : /redirect/.test(error.message)
              ? `${parsed.hostname} answered with a redirect; use the address it points to.`
              : /does not resolve/.test(error.message)
                ? `${parsed.hostname} does not resolve.`
                : `The feed could not be read: ${error.message.replace(/\b(?:a )?code steps?\b/g, 'feeds')}`;
          return { ok: false, kind: 'refused', reason: why };
        }
        return { ok: false, kind: 'unreadable', reason: `The feed could not be read: ${error instanceof Error ? error.message : String(error)}` };
      }
      if (status < 200 || status >= 300) return { ok: false, kind: 'unreadable', reason: `The feed's address answered ${status}.` };
      const text = Buffer.from(body).toString('utf8');
      const feed = /<(rss|feed|rdf:RDF)[\s>]/i.test(text) ? parseFeed(text, { xmlMode: true }) : null;
      if (!feed) return { ok: false, kind: 'not-feed', reason: 'That address answers with a web page, not an RSS or Atom feed.' };
      const items: FeedItem[] = [];
      for (const item of feed.items) {
        const link = item.link?.trim() || null;
        const key = item.id?.trim() || link;
        if (!key) continue;
        const image = item.media.find((m) => m.medium === 'image' || (m.type ?? '').startsWith('image/') || (m.medium === undefined && /\.(jpe?g|png|gif|webp)(\?|$)/i.test(m.url ?? '')))?.url ?? null;
        items.push({
          key,
          title: plain(item.title ?? ''),
          link,
          summary: plain(item.description ?? '').slice(0, 500),
          html: (item.description ?? '').slice(0, 100_000),
          image: image !== null && /^https:\/\//.test(image) ? image : null,
          publishedAt: item.pubDate instanceof Date && !Number.isNaN(item.pubDate.getTime()) ? item.pubDate.toISOString() : null,
        });
      }
      return { ok: true, title: plain(feed.title ?? ''), items };
    },
  };
}
