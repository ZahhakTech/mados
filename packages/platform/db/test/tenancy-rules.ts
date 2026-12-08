// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { APP_ROLE, MIGRATOR_ROLE } from '../src/urls.ts';

interface Queryable {
  query<R extends object>(text: string, values?: unknown[]): Promise<{ rows: R[] }>;
}

interface TableRow {
  oid: number;
  name: string;
  owner: string;
  enabled: boolean;
  forced: boolean;
  public_grants: string[];
  app_grants: string[];
  account_id: boolean | null;
  sub_account_id: boolean | null;
}

interface PolicyRow {
  table_oid: number;
  name: string;
  roles: string[];
  cmd: string;
  qual: string | null;
  with_check: string | null;
}

interface ConstraintRow {
  table_oid: number;
  type: 'p' | 'u' | 'f';
  name: string;
  columns: string[];
}

const SUB_ACCOUNT_TESTS: readonly RegExp[] = [/\bsub_account_ids?\b/, /\bactivity_entry_writable\(/, /\bactivity_line_writable\(/, /\bactivity_entry_here\(/, /\btool_operation_in_scope\(/];

export const ACCOUNT_WIDE_POLICIES: Readonly<Record<string, string>> = {
  'public.user_reach': "which Sub-accounts each of the Account's Users reaches: every session of the Account reads it to know who works where, and only the staff definers write it (db migration 0046)",
};

const PRIVILEGES = ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'];
const CMD: Record<string, string> = { r: 'SELECT', a: 'INSERT', w: 'UPDATE', d: 'DELETE', '*': 'ALL' };

export async function tenancyRuleBreaks(db: Queryable): Promise<string[]> {
  const scanned = `n.nspname = 'public' OR (pg_get_userbyid(n.nspowner) = '${MIGRATOR_ROLE}' AND n.nspname <> 'drizzle')`;
  const { rows: tables } = await db.query<TableRow>(
    `SELECT c.oid::int AS oid, quote_ident(n.nspname) || '.' || quote_ident(c.relname) AS name,
            pg_get_userbyid(c.relowner) AS owner, c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced,
            ARRAY(SELECT a.privilege_type FROM aclexplode(c.relacl) a WHERE a.grantee = 0 ORDER BY 1) AS public_grants,
            ARRAY(SELECT p FROM unnest($1::text[]) p WHERE has_table_privilege($2, c.oid, p) ORDER BY 1) AS app_grants,
            (SELECT attnotnull FROM pg_attribute WHERE attrelid = c.oid AND attname = 'account_id' AND NOT attisdropped) AS account_id,
            (SELECT attnotnull FROM pg_attribute WHERE attrelid = c.oid AND attname = 'sub_account_id' AND NOT attisdropped) AS sub_account_id
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relkind IN ('r', 'p') AND (${scanned})`,
    [PRIVILEGES, APP_ROLE],
  );
  const oids = tables.map((t) => t.oid);
  const { rows: policies } = await db.query<PolicyRow>(
    `SELECT p.polrelid::int AS table_oid, p.polname AS name, p.polcmd::text AS cmd,
            ARRAY(SELECT CASE WHEN r = 0 THEN 'public' ELSE pg_get_userbyid(r)::text END FROM unnest(p.polroles) r ORDER BY 1) AS roles,
            pg_get_expr(p.polqual, p.polrelid) AS qual, pg_get_expr(p.polwithcheck, p.polrelid) AS with_check
     FROM pg_policy p WHERE p.polrelid = ANY ($1::oid[])`,
    [oids],
  );
  const { rows: constraints } = await db.query<ConstraintRow>(
    `SELECT k.conrelid::int AS table_oid, k.contype::text AS type, k.conname AS name,
            ARRAY(SELECT a.attname::text FROM unnest(k.conkey) col JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = col) AS columns
     FROM pg_constraint k WHERE k.conrelid = ANY ($1::oid[]) AND k.contype IN ('p', 'u', 'f')`,
    [oids],
  );
  const { rows: defaults } = await db.query<{ grants: string }>(
    `SELECT d.defaclacl::text AS grants FROM pg_default_acl d
     WHERE EXISTS (SELECT 1 FROM aclexplode(d.defaclacl) a WHERE a.grantee = 0 OR a.grantee = (SELECT oid FROM pg_roles WHERE rolname = $1))`,
    [APP_ROLE],
  );

  const breaks: string[] = defaults.map((d) => `default privileges hand out ${d.grants}; grant each table explicitly`);
  for (const table of tables) {
    const say = (what: string) => breaks.push(`${table.name}: ${what}`);
    const own = policies.filter((p) => p.table_oid === table.oid);
    const keys = constraints.filter((k) => k.table_oid === table.oid);

    if (table.owner !== MIGRATOR_ROLE) say(`owned by ${table.owner}, not ${MIGRATOR_ROLE}`);
    if (!table.enabled) say('row-level security is not enabled');
    if (!table.forced) say('row-level security is not forced');
    if (!own.some((p) => p.roles.join() === MIGRATOR_ROLE && p.cmd === '*' && p.qual === 'true' && p.with_check === 'true')) {
      say(`no migrator_all policy for ${MIGRATOR_ROLE}`);
    }
    for (const p of own.filter((p) => p.roles.includes('public'))) say(`policy ${p.name} applies to everyone`);
    if (table.public_grants.length) say(`grants ${table.public_grants.join(', ')} to PUBLIC`);

    if (!table.app_grants.length) continue;
    const app = own.filter((p) => p.roles.includes(APP_ROLE));
    const extra = table.app_grants.filter((g) => !['SELECT', 'INSERT', 'UPDATE', 'DELETE'].includes(g));
    if (extra.length) say(`grants ${extra.join(', ')} to ${APP_ROLE}`);
    if (!app.length) say(`${APP_ROLE} has privileges but no policy`);
    for (const grant of table.app_grants.filter((g) => !extra.includes(g))) {
      if (app.length && !app.some((p) => CMD[p.cmd] === 'ALL' || CMD[p.cmd] === grant)) say(`no app policy covers ${grant}`);
    }
    for (const p of app) {
      if (p.qual === 'true' || p.with_check === 'true') say(`app policy ${p.name} passes with a constant true`);
      for (const expr of [p.qual, p.with_check]) {
        if (expr !== null && !expr.includes('tenancy.account_id()')) say(`app policy ${p.name} does not test tenancy.account_id(): ${expr}`);
        else if (expr !== null && table.sub_account_id !== null && !(table.name in ACCOUNT_WIDE_POLICIES) && !SUB_ACCOUNT_TESTS.some((re) => re.test(expr))) {
          say(`app policy ${p.name} tests the Account but not the Sub-account: ${expr}`);
        }
      }
    }
    const root = table.name === 'public.accounts';
    if (!root) {
      if (table.account_id !== true) say('app-reachable without a NOT NULL account_id');
      const tenant = table.sub_account_id === true ? ['sub_account_id', 'account_id'] : ['account_id'];
      if (!keys.some((k) => k.type !== 'f' && tenant.every((c) => k.columns.includes(c)))) {
        say(`no primary or unique key holds ${tenant.join(' and ')}`);
      }
      for (const fk of keys.filter((k) => k.type === 'f' && !k.columns.includes('account_id'))) {
        say(`foreign key ${fk.name} (${fk.columns.join(', ')}) leaves out account_id`);
      }
    }
  }
  return breaks.sort();
}
