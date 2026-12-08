// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { BrowserPage } from '../../tests/src/browser.ts';
import { W, addTag, chain, draft, key, trigger } from '../_support/workflows.ts';
import { openCanvas } from '../workflows/canvas-support.ts';

const LONG = 'Spring open day follow-up for new implant patients who asked about financing at Bayside Dental, Harb'.padEnd(100, 'x').slice(0, 100);

const checks: AttackChecks = {
  async "a trigger card's title: its kind and tag for a name of spaces, a 100-character name whole and inside the card"({ h, expect }) {
    const tagName = `implant-consult-${key('g')}`.toLowerCase();
    const blank = trigger(W.TRIGGERS.tagAdded, { tag: tagName }, { name: '      ' });
    const long = trigger(W.TRIGGERS.tagAdded, { tag: `open-day-${key('g')}`.toLowerCase() }, { name: LONG });
    const wf = await draft(h, expect, `Implant consults ${key('w')}`, chain([blank, long], [addTag('consult-booked')]));
    let page: BrowserPage | undefined;
    try {
      page = await openCanvas(h, wf.id);
      const card = (id: string) => page?.getByTestId(`trigger-${id}`);
      const blankText = ((await card(blank.id)?.innerText()) ?? '').replace(/\s+/g, ' ').trim();
      const longText = ((await card(long.id)?.innerText()) ?? '').replace(/\s+/g, ' ').trim();
      const inside = await card(long.id)?.evaluate((el) => {
        type Box = { getBoundingClientRect(): { left: number; right: number } };
        const at = el as unknown as { closest(selector: string): Box | null; querySelector(selector: string): Box | null };
        const node = at.closest('.react-flow__node');
        const title = at.querySelector('.truncate');
        if (!node || !title) return 'no node or title';
        const box = node.getBoundingClientRect();
        const t = title.getBoundingClientRect();
        return t.right <= box.right + 1 && t.left >= box.left - 1 ? 'inside' : `title ${Math.round(t.left)}-${Math.round(t.right)} past the card ${Math.round(box.left)}-${Math.round(box.right)}`;
      });
      expect.equal(
        { blankNamesTag: blankText.includes(tagName), blankTitle: blankText.replace(/^Trigger\s*/, '').length > 0, longWhole: longText.includes(LONG), inside },
        { blankNamesTag: true, blankTitle: true, longWhole: true, inside: 'inside' },
        `the cards read ${JSON.stringify(blankText)} and ${JSON.stringify(longText)}`,
      );
    } finally {
      await page?.context().close().catch(() => undefined);
    }
  },
};

export default checks;
