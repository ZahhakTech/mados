// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { addLinks, changed, dbOf, holdRecords, EXAMPLE_ID, Id, invalid, linkSnapshot, one, placeOf, recordTool, requireKindRight, rows, standardLinkLabel, visibleRecord } from '@mados/record-core';
import { kept, type AnyTool } from '@mados/tools';
import * as z from 'zod';
import { KIND, MODULE, visibleOpportunity } from '../store.ts';

const CONTACT = 'contact';

export const MAX_ADDITIONAL = 10;

const STANDARD_LABEL = { name: 'contact', otherName: 'opportunity', fromKind: CONTACT, toKind: KIND } as const;

const Added = z.object({ id: Id.describe('The link, which records.links.remove takes off.'), opportunityId: Id, contactId: Id, labelId: Id });

export function contactTools(): AnyTool[] {
  const add = recordTool({
    name: 'opportunities.contacts.add',
    title: 'Add a Contact to an Opportunity',
    description:
      'Use this to add another Contact to an Opportunity besides the one it is for (contactId), such as a second decision maker, up to 10 of them. They are linked as Records link, so records.links.list shows them and records.links.remove takes one off. A Contact already linked to it is left as it is.',
    input: z.object({ id: Id.describe('The Opportunity.'), contactId: Id.describe('The Contact to add.') }),
    output: Added,
    tables: ['record_links', 'link_labels'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    examples: [{ id: EXAMPLE_ID, contactId: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1c' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      await holdRecords(db, place, [input.contactId]);
      const { row } = await visibleOpportunity(context, place, input.id, { lock: true });
      const contact = await visibleRecord(context, place, input.contactId);
      if (contact.kind !== CONTACT) throw invalid('contactId', 'That Record is no Contact; give the id of a Contact.');
      await requireKindRight(context, place, CONTACT, 'edit', MODULE);
      if (row.contactId === contact.id) throw invalid('contactId', 'This Opportunity is already for that Contact; additional Contacts are others.');
      const linked = await one<{ id: string; label_id: string }>(
        db,
        `SELECT id, label_id FROM record_links WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL
           AND ((from_id = $3 AND to_id = $4) OR (from_id = $4 AND to_id = $3)) ORDER BY created_at, id LIMIT 1`,
        [place.subAccountId, place.accountId, row.id, contact.id],
      );
      if (linked) return kept(context, { id: linked.id, opportunityId: row.id, contactId: contact.id, labelId: linked.label_id });
      const counted = await one<{ n: string }>(
        db,
        `SELECT count(DISTINCT o.id) AS n FROM record_links l
         JOIN records o ON o.sub_account_id = l.sub_account_id AND o.account_id = l.account_id
           AND o.id = CASE WHEN l.from_id = $3 THEN l.to_id ELSE l.from_id END AND o.kind = 'contact' AND o.deleted_at IS NULL
         WHERE l.sub_account_id = $1 AND l.account_id = $2 AND (l.from_id = $3 OR l.to_id = $3) AND l.deleted_at IS NULL
           AND o.id IS DISTINCT FROM $4::uuid`,
        [place.subAccountId, place.accountId, row.id, row.contactId],
      );
      if (Number(counted?.n ?? 0) >= MAX_ADDITIONAL) {
        throw invalid('contactId', `This Opportunity has ${MAX_ADDITIONAL} additional Contacts already, the most it takes. Remove one before adding another.`);
      }
      const label = await standardLinkLabel(context, db, place, STANDARD_LABEL);
      const contactFirst = label.fromKind === CONTACT;
      const contactOne = contactFirst ? !label.fromMany : !label.toMany;
      const opportunityOne = contactFirst ? !label.toMany : !label.fromMany;
      if (contactOne || opportunityOne) {
        const taken = await rows<{ from_id: string; to_id: string }>(
          db,
          `SELECT from_id, to_id FROM record_links WHERE sub_account_id = $1 AND account_id = $2 AND label_id = $3 AND deleted_at IS NULL
             AND (from_id = ANY ($4::uuid[]) OR to_id = ANY ($4::uuid[]))`,
          [place.subAccountId, place.accountId, label.id, [row.id, contact.id]],
        );
        if (contactOne && taken.some((l) => (contactFirst ? l.from_id : l.to_id) === contact.id)) {
          throw invalid('contactId', `The label "${label.name}" links a Contact to one Opportunity, and this Contact has one already. Remove that link first.`);
        }
        if (opportunityOne && taken.some((l) => (contactFirst ? l.to_id : l.from_id) === row.id)) {
          throw invalid('contactId', `The label "${label.name}" links an Opportunity to one Contact, and this Opportunity has one already. Remove that link first.`);
        }
      }
      const ends = contactFirst ? { fromId: contact.id, toId: row.id } : { fromId: row.id, toId: contact.id };
      const [link] = await addLinks(db, place, [{ ...ends, labelId: label.id }]);
      if (!link) throw new Error('a new link came back empty');
      changed(context, 'link', link.id, null, { value: linkSnapshot(link), version: link.version });
      return { id: link.id, opportunityId: row.id, contactId: contact.id, labelId: label.id };
    },
  });

  return [add];
}
