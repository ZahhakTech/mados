-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

create table wallet.refund_request (
  op_key             text primary key references wallet.transfer (op_key),
  account_id         uuid not null,
  payment_ref        text not null,
  amount             bigint not null check (amount > 0),
  state              text not null default 'requested' check (state in ('requested', 'paid', 'failed')),
  provider_refund_id text,
  ask_key            text,
  asks               integer not null default 0,
  asked_at           timestamptz,
  alerted_at         timestamptz,
  created_at         timestamptz not null,
  answered_at        timestamptz
);
create index refund_request_open on wallet.refund_request (created_at) where state = 'requested';
create unique index refund_request_provider on wallet.refund_request (provider_refund_id) where provider_refund_id is not null;

alter table wallet.refund_request enable row level security;
alter table wallet.refund_request force row level security;
create policy migrator_all on wallet.refund_request to mados_migrator using (true) with check (true);

INSERT INTO tenancy.purge_keeps (relation, rows, why) VALUES
  ('wallet.refund_request', NULL, 'The Wallet''s ledger: what each legal refund asked the provider for, and its answer.')
ON CONFLICT DO NOTHING;

insert into wallet.refund_request (op_key, account_id, payment_ref, amount, state, ask_key, created_at, answered_at)
select t.op_key, t.account_id, t.payment_ref, t.amount,
       case when exists (select 1 from wallet.transfer p where p.op_key = t.op_key || ':paid') then 'paid'
            when exists (select 1 from wallet.transfer f where f.op_key = t.op_key || ':failed') then 'failed'
            else 'requested' end,
       null, t.created_at,
       case when exists (select 1 from wallet.transfer r where r.op_key in (t.op_key || ':paid', t.op_key || ':failed')) then t.created_at end
  from wallet.transfer t
 where t.kind = 'refund-request' and t.account_id is not null and t.payment_ref is not null;
