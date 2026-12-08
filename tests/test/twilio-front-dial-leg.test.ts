// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { VOICE_PATH, VoiceParams, twilioSignature, verifiedPost } from '@mados/twilio';
import { describe, expect, it } from 'vitest';

const HOOK_BASE = 'https://hooks.mados.test';
const ACCOUNT = `AC${'0123456789abcdef'.repeat(2)}`;
const TOKEN = 'the-account-auth-token';
const QUERY = '?step=answer&ref=r_1&leg=%2B442079460567&call=0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b';

const LEG: Record<string, string> = {
  AccountSid: ACCOUNT,
  ApiVersion: '2010-04-01',
  CallSid: 'CA0123456789abcdef0123456789abcdef',
  CallStatus: 'in-progress',
  Called: 'client:u_1',
  CalledCity: '',
  CalledCountry: '',
  CalledState: '',
  CalledVia: '+442079460567',
  CalledZip: '',
  Caller: '+15005550006',
  CallerCity: 'London',
  CallerCountry: 'GB',
  CallerState: '',
  CallerZip: '',
  Direction: 'outbound-dial',
  ForwardedFrom: '+442079460567',
  From: '+15005550006',
  FromCity: 'London',
  FromCountry: 'GB',
  FromState: '',
  FromZip: '',
  ParentCallSid: 'CAfedcba9876543210fedcba9876543210',
  To: 'client:u_1',
  ToCity: '',
  ToCountry: '',
  ToState: '',
  ToZip: '',
};

async function post(form: Record<string, string>, signWith = TOKEN): Promise<{ verified: boolean; logged: string[] }> {
  const logged: string[] = [];
  const url = `${HOOK_BASE}${VOICE_PATH}${QUERY}`;
  const request = new Request(`https://internal.example${VOICE_PATH}${QUERY}`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-twilio-signature': twilioSignature(signWith, url, form) },
    body: new URLSearchParams(form).toString(),
  });
  const verified = await verifiedPost(
    {
      hookBase: HOOK_BASE,
      findConnection: (_provider, ref) => Promise.resolve(ref === ACCOUNT ? ({ secrets: [TOKEN] } as never) : null),
      onError: (error) => logged.push(error instanceof Error ? error.message : String(error)),
    },
    request,
    VOICE_PATH,
    VoiceParams,
  );
  return { verified: verified !== null, logged };
}

describe("Twilio's post on a <Dial>'s leg", () => {
  it('regression: the form Twilio sends on a dialled leg, CalledVia among it, verifies with the account token', async () => {
    expect(await post(LEG)).toEqual({ verified: true, logged: [] });
  });

  it('a post signed with another token is refused and the log says why with no value in it; one naming a parameter Twilio added since, signed, verifies', async () => {
    const wrong = await post({ ...LEG, NotATwilioParameter: 'secret-value-123' }, 'another-token');
    const added = await post({ ...LEG, NotATwilioParameter: 'secret-value-123' });
    expect({ wrong: wrong.verified, added: added.verified }).toEqual({ wrong: false, added: true });
    expect(wrong.logged.join('\n')).toMatch(/refused: its signature does not match/);
    expect([...wrong.logged, ...added.logged].join('\n')).not.toContain('secret-value-123');
  });
});
