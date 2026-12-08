// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { withDetails } from '@mados/shared';
import { TwilioError } from './client.ts';

const PLAIN: Readonly<Record<string, string>> = {
  '21421': 'The carrier does not take this number as written. Search again and pick one it offers.',
  '21422': 'This number was just taken by someone else, so it cannot be bought. Search again and pick another.',
  '21452': 'The carrier has no numbers in that area code right now. Try another area code, or search without one.',
  '21615': 'Numbers here need an address in the same country first. Give a local address, then try again.',
  '21631': "The carrier needs the business's address before it sells numbers here. Add the address, then try again.",
  '21649': 'Numbers here need an approved regulatory bundle first. Start one in Texting registration, then buy the number.',
  '21628': 'The carrier could not find this address. Check the street, city and postal code (and, in the US, the state as its two-letter code), then save it again.',
  '21714': 'This campaign holds as many numbers as the carrier allows. Register another campaign for this number.',
  '20003': 'The carrier did not accept the sign-in for this account. Contact support.',
  '20429': 'The carrier is busy right now. Wait a minute, then try again.',
};

export function carrierWords(error: unknown, lead?: string): string {
  const start = lead === undefined ? '' : `${lead} `;
  if (!(error instanceof TwilioError)) return `${start}The carrier could not be reached; try again.`;
  const plain = (error.code === null ? undefined : PLAIN[error.code]) ?? (error.status >= 500 ? 'The carrier could not do it just now; try again in a few minutes.' : 'The carrier refused it. Check the details, then try again, or contact support if it happens again.');
  return withDetails(`${start}${plain}`, error.code === null ? error.message : `${error.code}: ${error.message}`);
}

export function registrationWords(what: string, code: string | undefined): string {
  return withDetails(`The carriers did not ${what}. Add it to the campaign again, or contact support if it fails again.`, code === undefined ? null : `Error ${code}`);
}
