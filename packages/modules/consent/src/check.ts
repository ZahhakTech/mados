// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Business } from './businesses.ts';
import { channelOf } from './channels.ts';
import type { ContactInfo } from './contacts.ts';
import { carrierBlock, standingWithdrawal, type EntryRow } from './ledger.ts';
import type { ConsentRefusal, Decision, Destination } from './schemas.ts';

export interface Planned {
  channel: string;
  purpose: string;
  at: number;
}

export interface Facts {
  business: Business;
  contact: ContactInfo | null;
  holdersDnd: readonly string[];
  destination: Destination | null;
  hash: string | null;
  entries: readonly EntryRow[];
  informationalSpan: boolean;
}

interface Refused {
  refusal: ConsentRefusal;
  rule: string;
  message: string;
  fix: string | null;
}

export function decide(facts: Facts, planned: Planned): Decision {
  const base = { sendingBusinessId: facts.business.id, at: new Date(planned.at).toISOString() };
  const refused = refusalOf(facts, planned);
  if (refused) return { ...base, allowed: false, ...refused };
  return { ...base, allowed: true, refusal: null, rule: null, message: 'Allowed: no opt-out or Do Not Disturb stands against it.', fix: null };
}

function refusalOf(facts: Facts, planned: Planned): Refused | null {
  const { destination, hash, entries } = facts;
  const channel = channelOf(planned.channel);
  if (!destination || !hash) {
    const what = channel.reach === 'email' ? 'email address' : channel.reach === 'phone' ? 'phone number' : `${planned.channel} handle, phone number or email address`;
    return { refusal: 'no-destination', rule: 'no-destination', message: `The Contact has no ${what} to reach.`, fix: 'Add one to the Contact first.' };
  }
  if (planned.channel === 'sms' || planned.channel === 'mms') {
    const block = carrierBlock(entries, hash);
    if (block) {
      return {
        refusal: 'withdrawn',
        rule: 'carrier-opt-out',
        message: `The person opted out by replying STOP (${block.at.toISOString()}), so the carrier blocks texts to this number until they text START.`,
        fix: 'Only the person can lift it, by texting START to your number. Consent given again on a form does not.',
      };
    }
  }
  const withdrawal = standingWithdrawal(entries, { channel: planned.channel, purpose: planned.purpose, informationalSpan: facts.informationalSpan });
  if (withdrawal) {
    const how = withdrawal.words ? ` ("${withdrawal.words}")` : '';
    const what = planned.purpose === 'marketing' ? 'marketing' : planned.purpose.replace('informational:', '');
    return {
      refusal: 'withdrawn',
      rule: 'opt-out',
      message: `The person opted out of ${what} on ${withdrawal.at.toISOString().slice(0, 10)} by ${withdrawal.source}${how}.`,
      fix: "Only the person's own act lifts it: a form they fill in or sign, or a keyword reply.",
    };
  }
  if (facts.contact?.dnd.includes(channel.dnd)) {
    return { refusal: 'dnd', rule: 'dnd', message: `Do Not Disturb (DND) is on for ${channel.dnd} on this Contact.`, fix: 'A User can turn Do Not Disturb off on the Contact; it never lifts an opt-out.' };
  }
  if (facts.contact === null && facts.holdersDnd.includes(channel.dnd)) {
    const what = channel.reach === 'email' ? 'email address' : 'number';
    return { refusal: 'dnd', rule: 'dnd', message: `Do Not Disturb (DND) is on for ${channel.dnd} on a Contact who holds this ${what}.`, fix: 'A User can turn Do Not Disturb off on that Contact; it never lifts an opt-out.' };
  }
  return null;
}
