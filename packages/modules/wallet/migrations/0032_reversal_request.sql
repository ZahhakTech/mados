-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

create table wallet.reversal_request (
  account_id     uuid not null,
  id             uuid not null,
  sub_account_id uuid,
  usage_ids      uuid[] not null check (cardinality(usage_ids) > 0),
  amount         bigint not null check (amount > 0),
  reason         text not null check (btrim(reason) <> ''),
  state          text not null default 'requested' check (state in ('requested', 'applied', 'failed')),
  failure        text,
  principal_kind text not null,
  principal_id   text not null,
  created_at     timestamptz not null,
  answered_at    timestamptz,
  primary key (account_id, id)
);
create index reversal_request_open on wallet.reversal_request (created_at) where state = 'requested';

create table wallet.reversal_usage (
  usage_id       uuid primary key,
  account_id     uuid not null,
  sub_account_id uuid not null,
  request_id     uuid not null,
  item           text not null,
  amount         bigint not null check (amount > 0),
  foreign key (account_id, request_id) references wallet.reversal_request (account_id, id) on delete cascade
);
create index reversal_usage_request on wallet.reversal_usage (account_id, request_id);

alter table wallet.reversal_request enable row level security;
alter table wallet.reversal_request force row level security;
alter table wallet.reversal_usage enable row level security;
alter table wallet.reversal_usage force row level security;
create policy migrator_all on wallet.reversal_request to mados_migrator using (true) with check (true);
create policy migrator_all on wallet.reversal_usage to mados_migrator using (true) with check (true);

create function wallet.reversal_ask(p_id uuid, p_usage_ids uuid[], p_reason text) returns bigint
  language plpgsql
  security definer
  set search_path = pg_catalog, pg_temp
as $$
declare
  t tenancy.tenant := tenancy.current();
  v_asked uuid[] := array(select distinct x from unnest(p_usage_ids) x where x is not null order by x);
  v_ids uuid[];
  v_subs uuid[];
  v_items text[];
  v_amounts bigint[];
  v_held integer;
begin
  if t.account_id is null or t.principal_kind is distinct from 'operator' then
    raise exception 'only an Operator asks for a service reversal' using errcode = 'insufficient_privilege';
  end if;
  if btrim(coalesce(p_reason, '')) = '' then
    raise exception 'A reversal needs its reason.' using errcode = 'data_exception';
  end if;
  select coalesce(array_agg(c.id order by c.id), '{}'), coalesce(array_agg(c.sub_account_id order by c.id), '{}'),
         coalesce(array_agg(c.item order by c.id), '{}'), coalesce(array_agg(c.charge order by c.id), '{}')
    into v_ids, v_subs, v_items, v_amounts
    from (select u.id, u.sub_account_id, u.item,
                 coalesce((select sum(l.amount) from wallet.line l
                            where l.sub_account_id = u.sub_account_id and l.op_id = u.op_id and l.ledger = 'USD' and l.kind in ('settle', 'charge')), 0)::bigint as charge
            from wallet.usage_event u
           where u.account_id = t.account_id and u.id = any (v_asked)
             and u.sub_account_id = any ((select tenancy.sub_account_ids())::uuid[])
             and not exists (select 1 from wallet.transfer x where x.op_key = 'reversal:' || u.id::text)) c
   where c.charge > 0;
  if cardinality(v_asked) = 0 or cardinality(v_ids) <> cardinality(v_asked) then
    raise exception 'Only % of the % usage events were charged and not reversed yet.', cardinality(v_ids), cardinality(v_asked) using errcode = 'data_exception';
  end if;
  insert into wallet.reversal_request (account_id, id, sub_account_id, usage_ids, amount, reason, principal_kind, principal_id, created_at)
  values (t.account_id, p_id, t.sub_account_id, v_ids, (select sum(a) from unnest(v_amounts) a), p_reason, t.principal_kind, t.principal_id, now());
  insert into wallet.reversal_usage (usage_id, account_id, sub_account_id, request_id, item, amount)
  select x.id, t.account_id, x.sub_account_id, p_id, x.item, x.amount from unnest(v_ids, v_subs, v_items, v_amounts) as x(id, sub_account_id, item, amount)
  on conflict (usage_id) do nothing;
  get diagnostics v_held = row_count;
  if v_held <> cardinality(v_ids) then
    raise exception 'A reversal of these usage events was already asked for.' using errcode = 'unique_violation';
  end if;
  return (select sum(a) from unnest(v_amounts) a);
end
$$;
revoke all on function wallet.reversal_ask(uuid, uuid[], text) from public;
grant execute on function wallet.reversal_ask(uuid, uuid[], text) to mados_app;

insert into tenancy.purge_keeps (relation, rows, why) values
  ('wallet.reversal_request', null, 'The Wallet''s ledger: each service reversal asked for, and what became of it.'),
  ('wallet.reversal_usage', null, 'The Wallet''s ledger: the usage events each service reversal holds.')
on conflict do nothing;
