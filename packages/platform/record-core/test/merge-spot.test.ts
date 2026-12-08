// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { describe, expect, it } from 'vitest';
import { fillMergeFields, inLink, type MergeSpot } from '../src/index.ts';

const NATIONAL = '(202) 555-0143';
const DIALLED = '+12025550143';

const PLACES: readonly { text: string; link: boolean }[] = [
  { text: 'Call {{business.phone}} today.', link: false },
  { text: 'Tel: {{business.phone}}', link: false },
  { text: 'Phone:{{business.phone}}', link: false },
  { text: 'Ring tel:{{business.phone}}.', link: true },
  { text: 'TEL:{{business.phone}}', link: true },
  { text: '<a href="sms:{{business.phone}}">Text us</a>', link: true },
  { text: '[Text us](sms:{{business.phone}})', link: true },
  { text: '<a href="https://wa.me/{{business.phone}}">WhatsApp</a>', link: true },
  { text: 'WhatsApp https://wa.me/{{business.phone}} now', link: true },
  { text: "<a href='https://book.example.com/visit?phone={{business.phone}}&ref=email'>Book</a>", link: true },
  { text: '[Book](https://book.example.com/?phone={{business.phone}})', link: true },
];

describe('a value function is asked each field by its own name', () => {
  it('one that reads only the name is asked "business.phone" alone, everywhere, and its words fill links too', () => {
    for (const { text } of PLACES) {
      const asked: string[] = [];
      const out = fillMergeFields(text, (field) => {
        asked.push(field);
        return NATIONAL;
      });
      expect({ text, asked, out }).toEqual({ text, asked: ['business.phone'], out: text.replace('{{business.phone}}', NATIONAL) });
    }
  });

  it('one that reads where the field sits is told inLink in a phone or web link and nothing in words', () => {
    for (const { text, link } of PLACES) {
      const spots: MergeSpot[] = [];
      const out = fillMergeFields(text, (field, spot) => {
        spots.push(spot ?? {});
        return field === 'business.phone' && spot?.inLink === true ? DIALLED : NATIONAL;
      });
      expect({ text, inLink: spots.map((s) => s.inLink === true), out }).toEqual({ text, inLink: [link], out: text.replace('{{business.phone}}', link ? DIALLED : NATIONAL) });
    }
  });

  it('inLink answers for the field at its offset: in one text, the field in the link and the field in the words differ', () => {
    const text = 'Call {{business.phone}} or tap https://wa.me/{{business.phone}}, Tel: {{business.phone}}';
    const offsets = [...text.matchAll(/\{\{business\.phone\}\}/g)].map((m) => m.index);
    expect(offsets.map((at) => inLink(text, at))).toEqual([false, true, false]);
    expect(fillMergeFields(text, (_field, spot) => (spot?.inLink === true ? DIALLED : NATIONAL))).toBe(`Call ${NATIONAL} or tap https://wa.me/${DIALLED}, Tel: ${NATIONAL}`);
  });

  it('a whole text filled as data tells every field asData, in words as in a link', () => {
    const spots: MergeSpot[] = [];
    fillMergeFields('{{business.phone}} and tel:{{business.phone}}', (_field, spot) => {
      spots.push(spot ?? {});
      return DIALLED;
    }, { asData: true });
    expect(spots).toEqual([{ asData: true }, { asData: true, inLink: true }]);
  });

  it('a fallback still fills a field with no value, in a link as in words', () => {
    expect(fillMergeFields('Call {{business.phone|the front desk}} or tel:{{business.phone|the front desk}}', () => undefined)).toBe('Call the front desk or tel:the front desk');
  });
});
