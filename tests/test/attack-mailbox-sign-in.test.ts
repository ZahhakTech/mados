// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { boot, type Harness, type Outcome } from '../src/index.ts';
import { BIRCH_ADMIN, ok, rest, said, stamp } from './attack-mail-sync.ts';

let h: Harness;

beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const codeOf = (outcome: Outcome): string => (outcome.ok ? 'ok' : outcome.error.code);

async function linkFor(who: string, provider: 'gmail' | 'outlook', subAccount = 'Acme'): Promise<{ url: URL; state: string }> {
  const link = ok<{ available: boolean; url: string | null }>(await rest(h, who, subAccount).call('mailboxes.sign-in-link', { provider }), `${who} asking for ${provider}'s sign-in link`);
  if (!link.available || link.url === null) throw new Error(`${who} was offered no ${provider} sign-in link: ${JSON.stringify(link)}`);
  const url = new URL(link.url);
  return { url, state: url.searchParams.get('state') ?? '' };
}

async function mailboxesIn(subAccount: string, who: string): Promise<string[]> {
  const listed = ok<{ mailboxes: { provider: string; address: string }[] }>(await rest(h, who, subAccount).call('mailboxes.list', {}), 'listing mailboxes');
  return listed.mailboxes.map((m) => `${m.provider} ${m.address}`);
}

describe("mailboxes.sign-in-link with the server's own apps", () => {
  it("sends Gmail's own page asking to read and send mail and nothing broader, offline, back to our callback, and Outlook's to Microsoft's", async () => {
    const gmail = await linkFor('Kim', 'gmail');
    const outlook = await linkFor('Kim', 'outlook');
    expect({
      host: gmail.url.host,
      scopes: (gmail.url.searchParams.get('scope') ?? '').split(' ').sort(),
      offline: gmail.url.searchParams.get('access_type'),
      back: gmail.url.searchParams.get('redirect_uri'),
      state: gmail.state.length > 20,
      outlookHost: outlook.url.host,
      outlookBack: outlook.url.searchParams.get('redirect_uri'),
      outlookState: outlook.state.length > 20 && outlook.state !== gmail.state,
    }).toEqual({
      host: 'accounts.google.com',
      scopes: ['https://www.googleapis.com/auth/gmail.readonly', 'https://www.googleapis.com/auth/gmail.send'],
      offline: 'offline',
      back: 'https://hooks.harness.example/mailboxes/callback/gmail',
      state: true,
      outlookHost: 'login.microsoftonline.com',
      outlookBack: 'https://hooks.harness.example/mailboxes/callback/outlook',
      outlookState: true,
    });
  });
});

describe('mailboxes.connect with a code from that page', () => {
  it("regression: a User's own Gmail or Outlook, signed in from the link they were given, was refused: each connects with the state its link carried", async () => {
    const got: Record<string, string> = {};
    const want: string[] = [];
    for (const provider of ['gmail', 'outlook'] as const) {
      const { state } = await linkFor('Kim', provider);
      const address = `kim.${stamp()}@${provider}.example`;
      const made = await rest(h, 'Kim').call('mailboxes.connect', { provider, credentials: { code: h.fakes[provider].consent(address), state } });
      got[provider] = made.ok ? 'ok' : said(made);
      want.push(`${provider} ${address}`);
    }
    const listed = await mailboxesIn('Acme', 'Kim');
    expect({ ...got, listed: want.every((m) => listed.includes(m)) }).toEqual({ gmail: 'ok', outlook: 'ok', listed: true });
  });

  it("refuses a code with no state, another User's state, another Sub-account's state, and Gmail's state for Outlook, and connects none of them", async () => {
    const kims = await linkFor('Kim', 'gmail');
    const birchs = await linkFor(BIRCH_ADMIN, 'gmail', 'Birch');
    const kimsGmailForOutlook = kims.state;
    const tries: [string, string, 'gmail' | 'outlook', string | undefined][] = [
      ['no state', 'Kim', 'gmail', undefined],
      ["Kim's state, used by Sam", 'Sam', 'gmail', kims.state],
      ["Birch's Admin's state, used in Acme by Kim", 'Kim', 'gmail', birchs.state],
      ["Kim's Gmail state, for Outlook", 'Kim', 'outlook', kimsGmailForOutlook],
    ];
    const answers: Record<string, string> = {};
    const addresses: string[] = [];
    for (const [what, who, provider, state] of tries) {
      const address = `${who.toLowerCase().replace(/\W+/g, '')}.${stamp()}@${provider}.example`;
      addresses.push(`${provider} ${address}`);
      const code = h.fakes[provider].consent(address);
      answers[what] = codeOf(await rest(h, who).call('mailboxes.connect', { provider, credentials: { code, ...(state === undefined ? {} : { state }) } }));
    }
    expect(answers).toEqual(Object.fromEntries(tries.map(([what]) => [what, 'invalid_input'])));
    const listed = [...(await mailboxesIn('Acme', 'Kim')), ...(await mailboxesIn('Acme', 'Sam'))];
    expect(addresses.filter((a) => listed.includes(a))).toEqual([]);
  });
});
