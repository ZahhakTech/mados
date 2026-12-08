// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { openSealedSecret } from '@mados/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { boot, type Harness } from '../src/index.ts';
import { signInState } from './attack-email.ts';
import { contact, ok, rest, topUp, usd } from './attack-payments.ts';

const SECRET_NAME =
  '(^|_)(tokens?|secrets?|passwords?|passphrase|credentials?|creds)(_|$)|(^|_)(api|private|secret|signing|access|encryption|auth|client|master|webhook|license)_?keys?(_|$)';

const SCANNED = `(n.nspname = 'public' OR (pg_get_userbyid(n.nspowner) = 'mados_migrator' AND n.nspname NOT IN ('drizzle', 'secrets')))`;

async function undeclaredSecretKeys(h: Harness, source: string, params: unknown[] = []): Promise<string[]> {
  const { rows } = await h.pools.admin.query<{ kind: string; relation: string | null; field: string }>(
    `SELECT DISTINCT l.record_kind AS kind, l.relation, k.field
       FROM ${source}
      CROSS JOIN LATERAL (
        SELECT b.key AS field, b.value FROM jsonb_each(CASE WHEN jsonb_typeof(l.before) = 'object' THEN l.before ELSE '{}'::jsonb END) b
        UNION ALL SELECT a.key, a.value FROM jsonb_each(CASE WHEN jsonb_typeof(l.after) = 'object' THEN l.after ELSE '{}'::jsonb END) a
      ) k
      WHERE k.field ~* '(token|secret|password|passphrase|credential|api_?key|private_?key|hash)'
        AND jsonb_typeof(k.value) <> 'null' AND k.value <> '{"$secret": true}'::jsonb
        AND NOT EXISTS (SELECT 1 FROM activity_secret_fields s WHERE s.record_kind = l.record_kind AND s.field = k.field)
        AND NOT EXISTS (
          SELECT 1 FROM secrets.plain_columns p
           WHERE p.relation = l.relation AND NOT p.bearer AND k.field IN (p.column_name, activity_camel_key(p.column_name)))
      ORDER BY 1, 2, 3`,
    params,
  );
  return rows.map((r) => `${r.kind}.${r.field} (${r.relation ?? 'no relation'}): mask it (rowSnapshot naming its table, whose bearer column it is, or activity_secret_fields), declare its column plain and no bearer value, or keep it out of the snapshot`);
}

async function nestedSecretKeys(h: Harness, source: string, params: unknown[] = []): Promise<string[]> {
  const name = `$${params.length + 1}`;
  const { rows } = await h.pools.admin.query<{ label: string; path: string }>(
    `WITH RECURSIVE walk(label, relation, field, path, key, value) AS (
       SELECT s.label, s.relation, s.field, s.field, NULL::text, s.value FROM ${source}
       UNION ALL
       SELECT w.label, w.relation, w.field, w.path || c.step, c.key, c.value
         FROM walk w CROSS JOIN LATERAL (
           SELECT '.' || CASE WHEN e.key ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN '<id>' ELSE e.key END AS step, e.key, e.value
             FROM jsonb_each(CASE WHEN jsonb_typeof(w.value) = 'object' THEN w.value ELSE '{}'::jsonb END) e
           UNION ALL
           SELECT '[]', NULL, a.value FROM jsonb_array_elements(CASE WHEN jsonb_typeof(w.value) = 'array' THEN w.value ELSE '[]'::jsonb END) a
         ) c
     )
     SELECT DISTINCT w.label, w.path FROM walk w
      WHERE w.key IS NOT NULL
        AND lower(regexp_replace(w.key, '([a-z0-9])([A-Z])', '\\1_\\2', 'g')) ~ ${name}
        AND jsonb_typeof(w.value) IN ('string', 'array', 'object')
        AND w.value NOT IN ('""'::jsonb, '[]'::jsonb, '{}'::jsonb, '{"$secret": true}'::jsonb)
        AND NOT EXISTS (
          SELECT 1 FROM secrets.plain_columns p
           WHERE p.relation = w.relation
             AND ((NOT p.bearer AND w.key IN (p.column_name, activity_camel_key(p.column_name))) OR w.field IN (p.column_name, activity_camel_key(p.column_name))))
      ORDER BY 1, 2`,
    [...params, SECRET_NAME],
  );
  return rows.map((r) => `${r.label}: ${r.path}`);
}

let h: Harness;

beforeAll(async () => {
  h = await boot();
});

afterAll(async () => {
  await h.close();
});

describe('secrets at rest', () => {
  it('keeps every column named like a secret in the secrets store, or lists why it is not one', async () => {
    const { rows } = await h.pools.admin.query<{ relation: string; column: string; type: string }>(
      `SELECT n.nspname || '.' || c.relname AS relation, a.attname AS column, format_type(a.atttypid, a.atttypmod) AS type
       FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE c.relkind IN ('r', 'p') AND a.attnum > 0 AND NOT a.attisdropped AND ${SCANNED}
         AND a.attname ~ $1
         -- Types that hold a value: text, bytes, JSON, uuids and arrays of them; a timestamp or a count holds none.
         AND (a.atttypid IN ('text'::regtype, 'varchar'::regtype, 'bpchar'::regtype, 'bytea'::regtype, 'json'::regtype, 'jsonb'::regtype, 'uuid'::regtype)
              OR a.atttypid IN ('text[]'::regtype, 'varchar[]'::regtype, 'bytea[]'::regtype, 'jsonb[]'::regtype, 'uuid[]'::regtype))
         -- In the store: a uuid that a foreign key holding account_id points at secrets.secrets.
         AND NOT (a.atttypid = 'uuid'::regtype AND EXISTS (
           SELECT 1 FROM pg_constraint k
           WHERE k.conrelid = c.oid AND k.contype = 'f' AND k.confrelid = 'secrets.secrets'::regclass
             AND a.attnum = ANY (k.conkey)
             AND (SELECT attnum FROM pg_attribute WHERE attrelid = c.oid AND attname = 'account_id') = ANY (k.conkey)))
         AND NOT EXISTS (SELECT 1 FROM secrets.plain_columns p WHERE p.relation = n.nspname || '.' || c.relname AND p.column_name = a.attname)
       ORDER BY 1, 2`,
      [SECRET_NAME],
    );
    expect(
      rows.map((r) => `${r.relation}.${r.column} (${r.type}): keep it in the secrets store (a uuid referencing secrets.secrets) or list it in secrets.plain_columns with why`),
    ).toEqual([]);
  });

  it('holds no secret the store keeps in any other table', async () => {
    const owner = h.as('Owner of Harbor', { subAccount: 'Acme' }).driver('rest');
    const slack = await owner.call('slack.connections.create', { code: 'slack-code', channels: ['#sales'] });
    expect(slack.ok, JSON.stringify(slack)).toBe(true);
    const payments = await owner.call('payments.accounts.connect', { provider: 'fake' });
    expect(payments.ok, JSON.stringify(payments)).toBe(true);

    const { rows: sealed } = await h.pools.migrator.query<{
      id: string;
      account_id: string;
      sub_account_id: string | null;
      purpose: string;
      sealed: Buffer;
      key_id: string;
      key_sub_account_id: string | null;
      wraps: Record<string, unknown>;
    }>(
      `SELECT s.id::text, s.account_id::text, s.sub_account_id::text, s.purpose, s.sealed,
              k.id::text AS key_id, k.sub_account_id::text AS key_sub_account_id, k.wraps
       FROM secrets.secrets s JOIN secrets.data_keys k ON k.account_id = s.account_id AND k.id = s.data_key_id`,
    );
    expect(sealed.map((s) => s.purpose)).toEqual(expect.arrayContaining(['integrations.slack-token', 'tenancy.provider-connection']));

    const plaintexts = new Set<string>();
    for (const s of sealed) {
      const value = await openSealedSecret(
        {
          secretId: s.id,
          accountId: s.account_id,
          subAccountId: s.sub_account_id,
          purpose: s.purpose,
          sealed: s.sealed,
          dataKey: { id: s.key_id, subAccountId: s.key_sub_account_id, wraps: s.wraps },
        },
        s.purpose,
      );
      let parts: unknown = value;
      try {
        parts = JSON.parse(value);
      } catch {
      }
      for (const part of Array.isArray(parts) ? parts : [value]) if (typeof part === 'string') plaintexts.add(part);
    }

    const { rows: tables } = await h.pools.admin.query<{ name: string }>(
      `SELECT quote_ident(n.nspname) || '.' || quote_ident(c.relname) AS name
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind IN ('r', 'p') AND ${SCANNED} ORDER BY 1`,
    );
    const found: string[] = [];
    for (const secret of plaintexts) {
      for (const table of tables) {
        const hit = await h.pools.admin.query(`SELECT 1 FROM ${table.name} t WHERE strpos(row_to_json(t)::text, $1) > 0 LIMIT 1`, [secret]);
        if (hit.rows.length) found.push(`${table.name} holds a secret the store keeps (${secret.length} characters)`);
      }
    }
    expect(found).toEqual([]);
  });

  it('keeps every declared secret field out of Activity log lines, and logs no undeclared field named like a secret', async () => {
    const owner = h.as('Owner of Harbor', { subAccount: 'Acme' }).driver('rest');
    const code = h.fakes.mailbox.signIn('gmail', 'secrets-check@harbor.example');
    const mailbox = await owner.call('mailboxes.connect', { provider: 'gmail', credentials: { code, state: await signInState(owner, 'gmail') } });
    expect(mailbox.ok, JSON.stringify(mailbox)).toBe(true);
    expect(JSON.stringify(mailbox)).not.toMatch(/cred_/);

    const { rows: leaked } = await h.pools.admin.query<{ kind: string; field: string; n: string }>(
      `SELECT s.record_kind AS kind, s.field, count(*)::text AS n
       FROM activity_secret_fields s JOIN activity_log_lines l ON l.record_kind = s.record_kind
       CROSS JOIN LATERAL (VALUES (l.before -> s.field), (l.after -> s.field)) v(value)
       WHERE v.value IS NOT NULL AND jsonb_typeof(v.value) <> 'null' AND v.value <> '{"$secret": true}'::jsonb
       GROUP BY 1, 2 ORDER BY 1, 2`,
    );
    expect(leaked.map((r) => `${r.kind}.${r.field} holds its value in ${r.n} snapshot(s)`)).toEqual([]);
    const ref = h.fakes.mailbox.connections.at(-1)?.credentialRef;
    expect(ref).toMatch(/^cred_/);
    const { rows: holding } = await h.pools.admin.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM activity_log_lines l WHERE strpos(coalesce(l.before::text, '') || coalesce(l.after::text, ''), $1) > 0`,
      [ref],
    );
    expect(Number(holding[0]?.n)).toBe(0);

    expect(await undeclaredSecretKeys(h, 'activity_log_lines l')).toEqual([]);
  });

  it('the Activity log check catches a secret in clear that only another table declares plain', async () => {
    const lines = [
      { record_kind: 'document-recipient', relation: null, before: null, after: { token: 'sig-token', status: 'sent' } },
      { record_kind: 'snapshot-purchase', relation: 'public.snapshot_purchases', before: null, after: { linkToken: 'buy-token', status: 'paid' } },
      { record_kind: 'some-object', relation: null, before: { token_sha256: 'ab12' }, after: null },
      { record_kind: 'snapshot-purchase', relation: 'public.snapshot_purchases', before: null, after: { linkToken: { $secret: true } } },
      { record_kind: 'public-token', relation: 'tenancy.public_tokens', before: { tokenSha256: 'ab12' }, after: { token_sha256: 'cd34' } },
    ];
    const source = `jsonb_to_recordset($1::jsonb) AS l(record_kind text, relation text, before jsonb, after jsonb)`;
    expect((await undeclaredSecretKeys(h, source, [JSON.stringify(lines)])).map((line) => line.slice(0, line.indexOf(':')))).toEqual([
      'document-recipient.token (no relation)',
      'snapshot-purchase.linkToken (public.snapshot_purchases)',
      'some-object.token_sha256 (no relation)',
    ]);
  });

  it('regression: holds no value under a key named like a secret at any depth of a stored row or an Activity log line, unless declared', async () => {
    const owner = h.as('Owner of Harbor', { subAccount: 'Acme' }).driver('rest');
    ok(await topUp(h, usd(10), randomUUID()), 'topping up the Wallet, so the estimate goes out by email');
    const contactIds = [(await contact(h)).id, (await contact(h)).id];
    const draft = ok<{ id: string }>(
      await owner.call('payments.estimates.create', { contactIds, lines: [{ description: 'New fence', unitAmount: usd(500), quantity: 1 }], expiresOn: '2099-01-01' }),
      'drafting an estimate for two Contacts',
    );
    ok(await rest(h).call('payments.estimates.send', { id: draft.id, channels: ['email'] }), 'sending it, which gives each recipient their page token');

    const { rows: columns } = await h.pools.admin.query<{ relation: string; name: string; column: string; quoted: string }>(
      `SELECT n.nspname || '.' || c.relname AS relation, quote_ident(n.nspname) || '.' || quote_ident(c.relname) AS name, a.attname AS column, quote_ident(a.attname) AS quoted
       FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE c.relkind IN ('r', 'p') AND NOT c.relispartition AND a.attnum > 0 AND NOT a.attisdropped AND ${SCANNED}
         AND a.atttypid IN ('json'::regtype, 'jsonb'::regtype)
         -- An Activity log line's fields are read below, with the line's own relation.
         AND NOT (n.nspname = 'public' AND c.relname = 'activity_log_lines')
       ORDER BY 1, 2`,
    );
    expect(columns.some((c) => c.relation === 'payments.estimates' && c.column === 'recipients'), 'the scan reads JSON columns').toBe(true);
    const found: string[] = [];
    for (const c of columns) {
      found.push(
        ...(await nestedSecretKeys(
          h,
          `(SELECT $1::text AS label, $1::text AS relation, $2::text AS field, t.${c.quoted}::jsonb AS value FROM ${c.name} t WHERE t.${c.quoted} IS NOT NULL) s`,
          [c.relation, c.column],
        )),
      );
    }
    found.push(
      ...(await nestedSecretKeys(
        h,
        `(SELECT 'activity_log_lines ' || l.record_kind || ' (' || coalesce(l.relation, 'no relation') || ')' AS label, l.relation, k.key AS field, k.value
            FROM activity_log_lines l CROSS JOIN LATERAL (
              SELECT b.key, b.value FROM jsonb_each(CASE WHEN jsonb_typeof(l.before) = 'object' THEN l.before ELSE '{}'::jsonb END) b
              UNION ALL SELECT a.key, a.value FROM jsonb_each(CASE WHEN jsonb_typeof(l.after) = 'object' THEN l.after ELSE '{}'::jsonb END) a
            ) k) s`,
      )),
    );
    expect(found, 'move each into a column of its own (in the secrets store, or declared plain), or mask it').toEqual([]);
  }, 120_000);

  it('the any-depth check catches a value named like a secret inside JSON, and passes what is masked, empty or declared', async () => {
    const rows = [
      { label: 'estimate', relation: 'payments.estimates', field: 'recipients', value: [{ contactId: 'c1', token: 'page-token' }] },
      { label: 'deep', relation: null, field: 'data', value: { provider: { accessToken: 'at-1', name: 'x' } } },
      { label: 'masked', relation: null, field: 'data', value: { token: { $secret: true }, token_count: 3, secret: '' } },
      { label: 'plain key', relation: 'tenancy.public_tokens', field: 'meta', value: { token_sha256: 'ab12' } },
      { label: 'plain column', relation: 'tenancy.public_tokens', field: 'token_sha256', value: { token: 'cd34' } },
    ];
    const source = `(SELECT * FROM jsonb_to_recordset($1::jsonb) AS r(label text, relation text, field text, value jsonb)) s`;
    expect(await nestedSecretKeys(h, source, [JSON.stringify(rows)])).toEqual(['deep: data.provider.accessToken', 'estimate: recipients[].token']);
  });
});
