// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

export interface ContactSql {
  sub: string;
  account: string;
  id: string;
  createdAt: string;
}

function isTouch(t: string): string {
  return `(${t}.metric IN ('form-submission', 'visit-touch') OR (${t}.metric = 'call' AND ${t}.dims ->> 'direction' = 'inbound' AND coalesce(${t}.dims ->> 'source', '') <> ''))`;
}

function sourceOf(t: string): string {
  return `CASE ${t}.metric WHEN 'call' THEN ${t}.dims ->> 'source'
        WHEN 'form-submission' THEN coalesce(nullif(${t}.dims ->> 'source', ''), 'form')
        ELSE coalesce(nullif(${t}.dims ->> 'source', ''), 'visit') END`;
}

export function touchFactsSql(c: ContactSql): string {
  const mine = (a: string) => `${a}.sub_account_id = ${c.sub} AND ${a}.account_id = ${c.account} AND ${a}.contact_id = ${c.id} AND NOT ${a}.deleted`;
  const making = `coalesce(
      (SELECT m.id FROM metric_facts m WHERE ${mine('m')} AND m.metric = 'form-submission' AND (m.dims ->> 'made') = 'true' ORDER BY m.at, m.id LIMIT 1),
      (SELECT f.id FROM (SELECT m.id, m.at FROM metric_facts m WHERE ${mine('m')} AND m.metric = 'form-submission' ORDER BY m.at, m.id LIMIT 1) f
        WHERE abs(extract(epoch FROM f.at - ${c.createdAt})) <= 60))`;
  return `SELECT t.metric, t.at, t.id, t.dims,
      CASE t.metric WHEN 'form-submission' THEN 1 WHEN 'visit-touch' THEN 2 ELSE 3 END AS rank,
      ${sourceOf('t')} AS source,
      (t.metric = 'form-submission' AND t.id IS NOT DISTINCT FROM ${making}) AS making
    FROM metric_facts t
   WHERE ${mine('t')} AND ${isTouch('t')}`;
}

export const PLACE_TOUCH_SOURCES_SQL = `SELECT DISTINCT ${sourceOf('t')} AS source FROM metric_facts t
  WHERE t.sub_account_id = $1 AND t.account_id = $2 AND t.contact_id IS NOT NULL AND NOT t.deleted AND ${isTouch('t')}`;

export function latestTouchSourceSql(c: ContactSql): string {
  return `(SELECT l.source FROM (${touchFactsSql(c)}) l WHERE NOT l.making AND l.at >= ${c.createdAt} ORDER BY l.at DESC, l.rank DESC, l.id DESC LIMIT 1)`;
}

export const CONTACT_TOUCHES_SQL = `SELECT metric, at, id, dims, rank, source, making FROM (${touchFactsSql({ sub: '$1::uuid', account: '$2::uuid', id: '$3::uuid', createdAt: '$4::timestamptz' })}) x ORDER BY at, rank, id`;

export const LATEST_SOURCES_SQL = `SELECT c.id::text AS id, ${latestTouchSourceSql({ sub: '$1::uuid', account: '$2::uuid', id: 'c.id', createdAt: 'c.created_at' })} AS source
  FROM unnest($3::uuid[], $4::timestamptz[]) AS c(id, created_at)`;

export const MADE_CAMPAIGNS_SQL = `SELECT c.id::text AS id,
    (SELECT nullif(btrim(m.dims ->> 'utmCampaign'), '') FROM (${touchFactsSql({ sub: '$1::uuid', account: '$2::uuid', id: 'c.id', createdAt: 'c.created_at' })}) m WHERE m.making LIMIT 1) AS campaign
  FROM unnest($3::uuid[], $4::timestamptz[]) AS c(id, created_at)`;
