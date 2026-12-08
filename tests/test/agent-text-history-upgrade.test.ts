// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { migrateDatabase, migrationSets } from '@mados/db';
import pg from 'pg';
import { expect, it } from 'vitest';
import { copyDatabase, databaseTarget, dropDatabase } from '../src/database.ts';
import { seedDatabase } from '../src/seed.ts';

interface Place { account_id: string; id: string }
interface History {
  status?: string; history?: string[]; provider?: string; dispatch?: boolean;
  release?: boolean; receiptStatus?: string; noHeldBody?: boolean; noReleaseTime?: boolean;
  author?: string; tools?: string[]; duplicate?: boolean; wrongContact?: boolean;
}
const key = 'booking-link';
const body = 'The Acme booking link';
const at = '2026-11-01T12:00:00Z';

it('upgrading an existing install annotates only uniquely proven pre-dispatch SMS refusals and preserves the original receipts', async () => {
  const sets = migrationSets();
  const ai = sets.find((set) => set.name === '@mados/ai');
  if (!ai) throw new Error('AI migration set is missing');
  const temp = await mkdtemp(path.join(tmpdir(), 'mados-ai-old-journal-'));
  const target = databaseTarget('ai_text_history_' + randomUUID().replaceAll('-', ''));
  const pool = new pg.Pool({ connectionString: target.migrator });
  try {
    await cp(ai.folder, temp, { recursive: true });
    const journalPath = path.join(temp, 'meta/_journal.json');
    const journal = JSON.parse(await readFile(journalPath, 'utf8')) as { entries: { tag: string }[] };
    journal.entries = journal.entries.filter((entry) => entry.tag < '0042_');
    await writeFile(journalPath, JSON.stringify(journal));
    await copyDatabase(target, 'template0');
    await migrateDatabase(target, sets.map((set) => set === ai ? { ...set, folder: temp } : set));
    await seedDatabase(target.migrator);
    const places = (await pool.query<Place>('SELECT DISTINCT ON (account_id) account_id, id FROM sub_accounts ORDER BY account_id, id')).rows;
    const place = places[0];
    const other = places[1];
    if (!place || !other) throw new Error('Two independent Accounts are needed.');
    const contact = randomUUID();
    const agent = randomUUID();
    const conversation = randomUUID();
    for (const scope of [place, other]) {
      await pool.query("INSERT INTO records(sub_account_id,account_id,id,kind) VALUES ($1,$2,$3,'contact')", [scope.id, scope.account_id, contact]);
      await pool.query("INSERT INTO ai_agents(sub_account_id,account_id,id,name,draft) VALUES ($1,$2,$3,'Acme booking', '{}')", [scope.id, scope.account_id, agent]);
      await pool.query("INSERT INTO conversations(sub_account_id,account_id,id,contact_id,channel) VALUES ($1,$2,$3,$4,'sms')", [scope.id, scope.account_id, conversation, contact]);
    }
    const markers = new Map<string, string>();
    async function action(name: string, scope: Place, messageId: string, spec: History = {}) {
      const id = randomUUID();
      markers.set(id, name);
      await pool.query(
        'INSERT INTO ai_agent_texts(sub_account_id,account_id,id,agent_id,action_key,contact_id,phone,replied,status,body,message_id,created_at,released_at) VALUES ($1,$2,$3,$4,$5,$6,$7,false,$8,$9,$10,$11,$12)',
        [scope.id, scope.account_id, id, agent, key, spec.wrongContact ? randomUUID() : contact, '+14155550199', spec.receiptStatus ?? (spec.release ? 'released' : 'sent'), spec.release && !spec.noHeldBody ? body : null, messageId, at, spec.release && !spec.noReleaseTime ? at : null],
      );
    }
    async function example(name: string, scope: Place, spec: History = {}) {
      const id = randomUUID();
      const status = spec.status ?? 'blocked';
      await pool.query(
        `INSERT INTO messages(sub_account_id,account_id,id,conversation_id,contact_id,kind,direction,channel,body,status,status_history,provider_id,author_kind,author_id,ai_info,at)
         VALUES ($1,$2,$3,$4,$5,'message','outbound','sms',$6,$7,$8,$9,$10,$11,$12,$13)`,
        [scope.id, scope.account_id, id, conversation, contact, body, status, JSON.stringify((spec.history ?? [status]).map((s) => ({ status: s, at }))), spec.provider ?? null, spec.author ?? (spec.release ? 'user' : 'live-ai-agent'), spec.release ? randomUUID() : agent, spec.release ? null : { agent: { id: agent }, tools: spec.tools ?? ['text.' + key] }, at],
      );
      if (spec.dispatch) await pool.query("INSERT INTO message_dispatches(sub_account_id,account_id,message_id,ref,principal_kind,principal_id) VALUES ($1,$2,$3,$4,'user',$5)", [scope.id, scope.account_id, id, randomUUID(), agent]);
      await action(name, scope, id, spec);
      if (spec.duplicate) await action(name + ' duplicate', scope, id, spec);
      return id;
    }
    const direct = await example('blocked direct', place);
    await example('blocked release', place, { release: true });
    await example('second Account legitimate block', other);
    await action('unrelated other Account', other, direct);
    await example('delivered', place, { status: 'delivered', provider: 'synthetic-provider-id' });
    await example('carrier reference exists', place, { provider: 'synthetic-provider-id' });
    await example('dispatcher saw the message', place, { dispatch: true });
    await example('blocked after queuing', place, { history: ['queued', 'blocked'] });
    await example('unrelated assistant action', place, { tools: ['text.business-hours'] });
    await example('ambiguous markers', place, { duplicate: true });
    await example('different Contact', place, { wrongContact: true });
    await example('missing original held body', place, { release: true, noHeldBody: true });
    await example('missing release time', place, { release: true, noReleaseTime: true });
    await example('release by wrong principal', place, { release: true, author: 'live-ai-agent' });
    await action('receipt without a message', place, randomUUID());
    await pool.query(`INSERT INTO tool_operations(account_id,sub_account_id,principal_kind,principal_id,operation_id,tool,input_hash,state,result,created_at,expires_at)
      VALUES ($1,$2,'live-ai-agent',$3,'legacy-text-receipt','live-ai-agents.text.send','legacy-input','done',$4,$5,$5::timestamptz + interval '1 hour')`,
      [place.account_id, place.id, agent, { messageId: direct, conversationId: conversation, held: false, note: null }, at]);
    async function evidence() {
      const texts = (await pool.query("SELECT to_jsonb(t) - 'blocked_before_dispatch' AS row FROM ai_agent_texts t ORDER BY id")).rows;
      const messages = (await pool.query('SELECT to_jsonb(m) AS row FROM messages m WHERE conversation_id = $1 ORDER BY id', [conversation])).rows;
      const operation = (await pool.query("SELECT to_jsonb(o) AS row FROM tool_operations o WHERE operation_id = 'legacy-text-receipt'")).rows;
      return { texts, messages, operation };
    }
    const before = await evidence();
    await migrateDatabase(target);
    const marked = (await pool.query<{ id: string }>('SELECT id FROM ai_agent_texts WHERE blocked_before_dispatch')).rows.map((row) => markers.get(row.id)).sort();
    expect(marked).toEqual(['blocked direct', 'blocked release', 'second Account legitimate block']);
    expect(await evidence()).toEqual(before);
  } finally {
    await pool.end();
    await dropDatabase(target);
    await rm(temp, { recursive: true, force: true });
  }
}, 300_000);
