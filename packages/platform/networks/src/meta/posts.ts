// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { obj, str } from '../http.ts';
import { graphError, isRateLimit, said, type Graph } from './graph.ts';

export interface MetaPost {
  text: string | null;
  imageUrl: string | null;
  video: boolean;
  url: string | null;
  commentUrl?: string | null;
}

const POST_ID = /^[A-Za-z0-9_]{1,80}$/;
const PICTURE_HOSTS = [/(^|\.)fbcdn\.net$/, /(^|\.)cdninstagram\.com$/, /(^|\.)fbsbx\.com$/];
const POST_HOSTS = [/(^|\.)facebook\.com$/, /(^|\.)instagram\.com$/, /^fb\.watch$/];
const MAX_TEXT = 500;

function address(value: unknown, hosts: readonly RegExp[], base?: string): string | null {
  const text = str(value)?.trim();
  if (text === undefined || text === '') return null;
  let url: URL;
  try {
    url = new URL(text, base);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') return null;
  const host = url.hostname.toLowerCase();
  return hosts.some((pattern) => pattern.test(host)) ? url.href : null;
}

function textOf(value: unknown): string | null {
  const text = str(value)?.trim();
  if (text === undefined || text === '') return null;
  const chars = Array.from(text);
  return chars.length > MAX_TEXT ? `${chars.slice(0, MAX_TEXT).join('').trimEnd()}…` : text;
}

export async function readPost(graph: Graph, channel: 'facebook' | 'instagram', request: { postId: string; key?: string; commentId?: string }): Promise<MetaPost | null> {
  if (request.key === undefined || request.key === '' || !POST_ID.test(request.postId)) return null;
  const fields = channel === 'facebook' ? 'message,full_picture,permalink_url,created_time' : 'caption,media_type,media_url,thumbnail_url,permalink,timestamp';
  const comment = channel === 'facebook' && request.commentId !== undefined && POST_ID.test(request.commentId) ? request.commentId : null;
  const [answer, commented] = await Promise.all([
    graph.request({ method: 'GET', path: `/${request.postId}`, token: request.key, query: { fields }, timeoutMs: 10_000 }),
    comment === null ? Promise.resolve(null) : graph.request({ method: 'GET', path: `/${comment}`, token: request.key, query: { fields: 'permalink_url' }, timeoutMs: 10_000 }).catch(() => null),
  ]);
  const commentUrl = commented === null || graphError(commented) !== null ? null : address(obj(commented.json())['permalink_url'], POST_HOSTS, 'https://www.facebook.com');
  const failed = graphError(answer);
  if (failed !== null) {
    if (answer.status >= 500 || isRateLimit(failed)) throw Object.assign(new Error(said(failed)), { code: String(failed.code ?? answer.status) });
    return null;
  }
  const got = obj(answer.json());
  if (channel === 'facebook') {
    return { text: textOf(got['message']), imageUrl: address(got['full_picture'], PICTURE_HOSTS), video: false, url: address(got['permalink_url'], POST_HOSTS, 'https://www.facebook.com'), ...(comment === null ? {} : { commentUrl }) };
  }
  const kind = (str(got['media_type']) ?? '').toUpperCase();
  const video = kind === 'VIDEO' || kind === 'REELS';
  const imageUrl = video ? address(got['thumbnail_url'], PICTURE_HOSTS) : (address(got['media_url'], PICTURE_HOSTS) ?? address(got['thumbnail_url'], PICTURE_HOSTS));
  return { text: textOf(got['caption']), imageUrl, video, url: address(got['permalink'], POST_HOSTS) };
}
