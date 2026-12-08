// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { claimsPart } from '@mados/tools';
import { randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { bootEmail, carried, clock, readyToSend, sent, suppressionsOf, tokenIn } from './attack-email.ts';

const DAY = 86_400_000;

let h: Harness;
let from = '';
let n = 0;

beforeAll(async () => {
  h = await bootEmail();
  from = await readyToSend(h);
}, 10 * 60_000);
afterEach(() => {
  clock.shift = 0;
});
afterAll(async () => {
  await h?.close();
});

async function mailed(): Promise<{ to: string; id: string; unsubscribe: string; preferences: string; headers: Record<string, string> }> {
  const to = `more${++n}.${Date.now().toString(36)}@example.com`;
  const email = await sent(h, { to, from });
  const mail = await carried(h, email.id);
  const header = mail.headers['List-Unsubscribe'] ?? '';
  const unsubscribe = /<(https:[^>]+\/email\/unsubscribe\?token=[^>]+)>/.exec(header)?.[1] ?? '';
  const preferences = /(https:\/\/[^\s"'<>]+\/email\/preferences\?token=[^\s"'<>]+)/.exec(`${mail.html ?? ''} ${mail.text ?? ''}`)?.[1]?.replace(/&amp;/g, '&') ?? '';
  if (unsubscribe === '' || preferences === '') throw new Error(`no links in the email to ${to}: ${header} ${(mail.text ?? '').slice(0, 300)}`);
  tokenIn(unsubscribe, 'unsubscribe');
  return { to, id: email.id, unsubscribe, preferences, headers: mail.headers };
}

const open = (url: string) => h.fetch(url, { method: 'GET', headers: { accept: 'text/html' } });
const post = (url: string, body: string) => h.fetch(url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body });

async function held(to: string): Promise<boolean> {
  return (await suppressionsOf(h, to)).some((s) => s.clearedAt === null && !s.expired);
}

function form(html: string): { action: string; choices: string[] } {
  const action = /<form method="post" action="([^"]+)"/.exec(html)?.[1]?.replace(/&#38;/g, '&') ?? '';
  return { action, choices: [...html.matchAll(/name="choice" value="([^"]+)"/g)].map((m) => m[1] ?? '') };
}

const tokenOf = (url: string) => new URL(url).searchParams.get('token') ?? '';
function withToken(url: string, token: string): string {
  const u = new URL(url);
  u.searchParams.set('token', token);
  return u.toString();
}

async function confirmation(): Promise<{ to: string; confirm: string }> {
  const mail = await mailed();
  expect((await post(mail.unsubscribe, 'List-Unsubscribe=One-Click')).status).toBe(200);
  const again = await post(mail.preferences, 'choice=all');
  expect(again.status, await again.text()).toBe(200);
  const { rows } = await h.pools.admin.query<{ text: string | null; html: string | null }>(
    "SELECT text, html FROM email_messages WHERE $1 = ANY (to_addresses) AND coalesce(text, html) LIKE '%/email/confirm?token=%' ORDER BY created_at DESC LIMIT 1",
    [mail.to],
  );
  const body = `${rows[0]?.text ?? ''} ${rows[0]?.html ?? ''}`;
  const confirm = /(https:\/\/[^\s"'<>]+\/email\/confirm\?token=[^\s"'<>]+)/.exec(body)?.[1]?.replace(/&amp;/g, '&') ?? '';
  if (confirm === '') throw new Error(`no confirmation link was sent to ${mail.to}`);
  return { to: mail.to, confirm };
}

async function timePasses(link: string, ms: number): Promise<void> {
  clock.shift += ms;
  await h.pools.admin.query(
    "UPDATE tenancy.public_tokens SET expires_at = expires_at - make_interval(secs => $2) WHERE kind = 'email.link' AND token_sha256 = tenancy.public_token_sha256($1) AND expires_at IS NOT NULL",
    [claimsPart(tokenOf(link)), ms / 1000],
  );
}

const unknownToken = () => `${randomBytes(120).toString('base64url')}.${randomBytes(32).toString('base64url')}`;

describe('RFC 8058: what the emails carry, and what the one-click link takes', () => {
  it('a marketing email carries List-Unsubscribe with one https link to the unsubscribe page on the link host, and List-Unsubscribe-Post "List-Unsubscribe=One-Click"', async () => {
    const mail = await mailed();
    const header = mail.headers['List-Unsubscribe'] ?? '';
    const links = [...header.matchAll(/<([^>]+)>/g)].map((m) => m[1] ?? '');
    expect({
      links: links.length,
      https: links.every((l) => new URL(l).protocol === 'https:'),
      path: links.map((l) => new URL(l).pathname),
      sameHost: links.every((l) => new URL(l).host === new URL(mail.preferences).host),
      post: mail.headers['List-Unsubscribe-Post'] ?? null,
    }).toEqual({ links: 1, https: true, path: ['/email/unsubscribe'], sameHost: true, post: 'List-Unsubscribe=One-Click' });
  });

  it('a transactional email carries neither List-Unsubscribe nor List-Unsubscribe-Post, nor an unsubscribe link', async () => {
    const to = `notice${++n}.${Date.now().toString(36)}@example.com`;
    const email = await sent(h, { to, from, purpose: 'informational:notice' });
    const mail = await carried(h, email.id);
    const names = Object.keys(mail.headers).map((k) => k.toLowerCase());
    expect({
      listUnsubscribe: names.includes('list-unsubscribe'),
      post: names.includes('list-unsubscribe-post'),
      link: /\/email\/(unsubscribe|preferences)\?token=/.test(`${mail.text ?? ''} ${mail.html ?? ''}`),
    }).toEqual({ listUnsubscribe: false, post: false, link: false });
  });

  it('a POST to the unsubscribe link without the one-click body (empty, another value, other fields), and a GET carrying it in the query, unsubscribe nothing', async () => {
    const mail = await mailed();
    const empty = await post(mail.unsubscribe, '');
    const otherValue = await post(mail.unsubscribe, 'List-Unsubscribe=Yes');
    const otherField = await post(mail.unsubscribe, 'unsubscribe=1');
    const query = new URL(mail.unsubscribe);
    query.searchParams.set('List-Unsubscribe', 'One-Click');
    const viaGet = await open(query.toString());
    const asked = form(await viaGet.text());
    expect({ empty: empty.status, otherValue: otherValue.status, otherField: otherField.status, get: viaGet.status, asks: asked.choices, held: await held(mail.to) }).toEqual({
      empty: 400,
      otherValue: 400,
      otherField: 400,
      get: 200,
      asks: ['unsubscribe'],
      held: false,
    });
  });
});

describe('a token used twice, or given beside another', () => {
  it('the one-click POST twice and then the button each answer done, and the address holds one unsubscribe and one unsubscribed event', async () => {
    const mail = await mailed();
    const first = await post(mail.unsubscribe, 'List-Unsubscribe=One-Click');
    const second = await post(mail.unsubscribe, 'List-Unsubscribe=One-Click');
    const pressed = await post(mail.unsubscribe, 'choice=unsubscribe');
    const said = await pressed.text();
    const suppressions = (await suppressionsOf(h, mail.to)).filter((s) => s.reason === 'unsubscribe' && s.clearedAt === null);
    const { rows } = await h.pools.admin.query<{ n: string }>("SELECT count(*) AS n FROM email_events WHERE email_id = $1 AND type = 'unsubscribed'", [mail.id]);
    expect({ first: first.status, second: second.status, pressed: pressed.status, said: /unsubscribed/i.test(said), suppressions: suppressions.length, events: Number(rows[0]?.n ?? -1) }, said.slice(0, 300)).toEqual({
      first: 200,
      second: 200,
      pressed: 200,
      said: true,
      suppressions: 1,
      events: 1,
    });
  });

  it("a token posted beside the link's own, or a second token in its query, acts for the link's first token alone: the other address stays subscribed", async () => {
    const [a, b, c, d] = [await mailed(), await mailed(), await mailed(), await mailed()];
    const posted = await post(a.unsubscribe, `choice=unsubscribe&token=${encodeURIComponent(tokenOf(b.unsubscribe))}`);
    const twice = new URL(c.unsubscribe);
    twice.searchParams.append('token', tokenOf(d.unsubscribe));
    const oneClick = await post(twice.toString(), `List-Unsubscribe=One-Click&token=${encodeURIComponent(tokenOf(d.unsubscribe))}`);
    expect({ posted: posted.status, oneClick: oneClick.status, a: await held(a.to), b: await held(b.to), c: await held(c.to), d: await held(d.to) }).toEqual({
      posted: 200,
      oneClick: 200,
      a: true,
      b: false,
      c: true,
      d: false,
    });
  });
});

describe('a confirmation link past its 7 days', () => {
  it('7 days and a minute after it was sent, its page still only asks, and its button subscribes nothing: the address stays unsubscribed', async () => {
    const { to, confirm } = await confirmation();
    await timePasses(confirm, 7 * DAY + 60_000);
    const page = await open(confirm);
    const asked = form(await page.text());
    const pressed = await post(new URL(asked.action, confirm).toString(), 'choice=confirm');
    expect({ page: page.status, choices: asked.choices, pressed: pressed.status, held: await held(to) }).toEqual({ page: 200, choices: ['confirm'], pressed: 400, held: true });
  });

  it('an expired confirmation and a token never given out get the same pages: the same page when opened, and the same answer to the button', async () => {
    const { confirm } = await confirmation();
    await timePasses(confirm, 7 * DAY + 60_000);
    const unknown = withToken(confirm, unknownToken());
    const answer = async (link: string) => {
      const page = await open(link);
      const html = (await page.text()).split(encodeURIComponent(tokenOf(link))).join('TOKEN');
      const pressed = await post(link, 'choice=confirm');
      return { page: page.status, html, pressed: pressed.status, said: await pressed.text() };
    };
    const expired = await answer(confirm);
    const never = await answer(unknown);
    expect(expired, 'the expired link is refused').toMatchObject({ page: 200, pressed: 400 });
    expect(expired).toEqual(never);
  });
});

describe("the front's pages: no cookie, and no frame", () => {
  it('opening a link, pressing its button, a one-click POST and a refused POST set no cookie', async () => {
    const mail = await mailed();
    const answers = [
      await open(mail.preferences),
      await post(mail.preferences, 'choice=none'),
      await post(mail.unsubscribe, 'List-Unsubscribe=One-Click'),
      await post(withToken(mail.unsubscribe, unknownToken()), 'choice=unsubscribe'),
    ];
    expect(answers.map((a) => ({ status: a.status, cookie: a.headers.get('set-cookie') }))).toEqual([
      { status: 200, cookie: null },
      { status: 200, cookie: null },
      { status: 200, cookie: null },
      { status: 400, cookie: null },
    ]);
  });

  it('every page refuses to be framed, sends no referrer and is kept by no cache', async () => {
    const mail = await mailed();
    const pages = [await open(mail.unsubscribe), await open(mail.preferences), await post(mail.preferences, 'choice=none'), await post(withToken(mail.unsubscribe, unknownToken()), 'choice=unsubscribe')];
    const framing = (a: Response) => {
      const xfo = (a.headers.get('x-frame-options') ?? '').toUpperCase();
      const csp = a.headers.get('content-security-policy') ?? '';
      return xfo === 'DENY' || xfo === 'SAMEORIGIN' || /frame-ancestors\s+'none'/.test(csp);
    };
    expect(pages.map((a) => ({ status: a.status, framed: !framing(a), referrer: a.headers.get('referrer-policy'), cache: a.headers.get('cache-control') }))).toEqual([
      { status: 200, framed: false, referrer: 'no-referrer', cache: 'no-store' },
      { status: 200, framed: false, referrer: 'no-referrer', cache: 'no-store' },
      { status: 200, framed: false, referrer: 'no-referrer', cache: 'no-store' },
      { status: 400, framed: false, referrer: 'no-referrer', cache: 'no-store' },
    ]);
  });
});
