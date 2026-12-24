-- Run in Supabase SQL Editor. Safe to run repeatedly on a new project.
-- Rows are isolated to the signed-in account. A database primary key prevents
-- duplicate invoice numbers even when two devices import simultaneously.
create table if not exists public.stock_invoices (
  owner_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  invoice_no text not null check (invoice_no = upper(trim(invoice_no)) and length(invoice_no) between 5 and 100),
  payload jsonb not null check (jsonb_typeof(payload) = 'object' and (payload ->> 'id') is not distinct from invoice_no),
  revision integer not null default 1 check (revision > 0),
  updated_at timestamptz not null default now(),
  primary key (owner_id, invoice_no)
);
alter table public.stock_invoices enable row level security;
revoke all on public.stock_invoices from anon, authenticated;
grant select, insert, update, delete on public.stock_invoices to authenticated;
drop policy if exists stock_read on public.stock_invoices;
create policy stock_read on public.stock_invoices for select to authenticated using ((select auth.uid()) = owner_id);
drop policy if exists stock_insert on public.stock_invoices;
create policy stock_insert on public.stock_invoices for insert to authenticated with check ((select auth.uid()) = owner_id);
drop policy if exists stock_update on public.stock_invoices;
create policy stock_update on public.stock_invoices for update to authenticated using ((select auth.uid()) = owner_id) with check ((select auth.uid()) = owner_id);
create or replace function public.stock_invoice_touch() returns trigger language plpgsql set search_path = '' as $$
begin
  if new.owner_id is distinct from old.owner_id or new.invoice_no is distinct from old.invoice_no then
    raise exception 'Invoice identity cannot be changed';
  end if;
  if new.revision <> old.revision + 1 then
    raise exception 'Revision must advance by one';
  end if;
  new.updated_at := now();
  return new;
end;
$$;
drop trigger if exists stock_invoice_touch on public.stock_invoices;
create trigger stock_invoice_touch before update on public.stock_invoices for each row execute function public.stock_invoice_touch();

drop policy if exists stock_delete_trashed on public.stock_invoices;
create policy stock_delete_trashed on public.stock_invoices for delete to authenticated using ((select auth.uid()) = owner_id and jsonb_typeof(payload->'deletedAt') = 'string' and length(payload->>'deletedAt') > 0);
