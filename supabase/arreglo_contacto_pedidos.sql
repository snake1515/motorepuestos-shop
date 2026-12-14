alter table orders drop constraint if exists orders_contact_check;
alter table orders add constraint orders_contact_check check (user_email is not null or whatsapp is not null or nit_cc is not null);
select pg_get_constraintdef(oid) as regla from pg_constraint where conname = 'orders_contact_check';
