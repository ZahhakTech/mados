// @ts-check
// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: MIT

export const title = 'Sam adds a note in Acme through the CLI';

/** @param {import('../lib.mjs').Verify} v */
export default async function notes(v) {
  const sam = v.user('Sam');
  const acme = v.subAccount('Acme');
  const body = 'Called back about the quote.';

  const added = await v.cli({ as: 'Sam', in: 'Acme' }, ['notes', 'add', '--body', body, '--tags', 'follow-up', '--json']);
  /** @type {{ id: string, body: string, tags: string[] } | null} */
  const note = added.json;
  v.check('The CLI adds the note as Sam in Acme (exit 0)', added.code === 0 && note?.body === body, note ? `note ${note.id}` : added.stderr);
  if (!note) return;

  const [row] = await v.table('notes', { id: note.id });
  v.check(
    'The notes table holds the row in Acme, created by Sam, at version 1',
    row?.['sub_account_id'] === acme.id && row['created_by_kind'] === 'user' && row['created_by_id'] === sam.id && row['body'] === body && String(row['version']) === '1',
    row ? { sub_account_id: row['sub_account_id'], created_by_id: row['created_by_id'], version: row['version'] } : 'no row',
  );

  const entries = await v.activity({ recordId: note.id });
  const entry = entries[0];
  v.check(
    'One Activity log entry records notes.add by Sam in Acme, with the new note as its line',
    entries.length === 1 && entry?.action === 'notes.add' && entry.principalId === sam.id && entry.subAccount === 'Acme' && entry.lines.length === 1 && entry.lines[0]?.before === null,
    entry ? `${entry.principal} ${entry.action} in ${entry.subAccount ?? 'Account'}` : 'no entry',
  );

  const read = await v.cli({ as: 'Sam', in: 'Acme' }, ['notes', 'get', '--id', note.id, '--json']);
  v.check('notes.get reads it back for Sam', read.code === 0 && read.json?.id === note.id);

  const other = await v.cli({ as: 'Lee', in: 'Birch' }, ['notes', 'get', '--id', note.id, '--json']);
  v.check('Lee, in Birch, cannot read it (refused as not found)', other.code === 1 && /not.?found/i.test(`${other.stdout}${other.stderr}`), other.stderr || other.stdout);

  const reads = await v.activity({ action: 'notes.get' });
  v.check('Reads write no Activity log entry', reads.length === 0);

  const captured = await v.captured();
  v.check('Nothing was sent: no SMS, email or charge captured', captured.sms.length + captured.email.length + captured.charges.length + captured.refunds.length === 0);

  await v.screens('acme-home', `/s/${acme.id}/home`, { as: 'Sam', waitFor: '[data-testid="module-home"]' });
  v.note('The web app has no screen for these sample notes. The screenshots show Acme as Sam sees it in this run; the row and the Activity log entry are the proof.');
}
