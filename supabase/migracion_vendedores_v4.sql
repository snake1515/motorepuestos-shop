-- ════════════════════════════════════════════════════════════════════════
-- JK2M — Migración v4: vendedores, clientes, escalas de descuento y purga
-- Correr en Supabase → SQL Editor DESPUÉS de migracion_productos_v3.sql.
-- Solo agrega: no quita columnas, tablas ni datos. Se puede correr más de una vez.
--
--  · Vendedores: entran con su cédula y una clave (sin correo). El admin los crea.
--  · Clientes: ficha por NIT/CC, se alimenta sola con cada pedido.
--  · Pedido del vendedor: % de descuento por pedido y por producto (el precio de
--    catálogo nunca cambia); la escala de compra es solo una sugerencia.
--  · Purga del catálogo (como en Stocka), conservando las categorías que se elijan.
-- ════════════════════════════════════════════════════════════════════════

create extension if not exists pgcrypto with schema extensions;

-- ───────────────────────────── Perfiles: rol vendedor ────────────────────
alter table profiles add column if not exists rol text not null default 'cliente';
alter table profiles add column if not exists nombre text;
alter table profiles add column if not exists cedula text;
alter table profiles add column if not exists activo boolean not null default true;
alter table profiles drop constraint if exists profiles_rol_check;
alter table profiles add constraint profiles_rol_check check (rol in ('cliente', 'vendedor'));

-- Vendedor activo o administrador
create or replace function public.es_vendedor()
returns boolean
language sql
security definer
stable
set search_path = public
as $$
  select coalesce((select p.is_admin or (p.rol = 'vendedor' and p.activo) from public.profiles p where p.id = auth.uid()), false);
$$;

-- ───────────────────────────── Configuración ─────────────────────────────
alter table settings add column if not exists escalas jsonb not null default
  '[{"desde":1000000,"pct":5},{"desde":3000000,"pct":8},{"desde":5000000,"pct":12},{"desde":10000000,"pct":15},{"desde":15000000,"pct":18},{"desde":18000000,"pct":20}]'::jsonb;
alter table settings add column if not exists desc_max numeric not null default 30;
alter table settings add column if not exists pronto_pago_pct numeric not null default 5;
alter table settings add column if not exists pronto_pago_dias int not null default 5;
alter table settings drop constraint if exists settings_desc_max_check;
alter table settings add constraint settings_desc_max_check check (desc_max between 0 and 90);

-- ───────────────────────────── Clientes ──────────────────────────────────
create table if not exists clientes (
  nit text primary key,
  nombre text not null,
  whatsapp text,
  email text,
  ciudad text,
  direccion text,
  creado_por uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists clientes_whatsapp on clientes (whatsapp);
alter table clientes enable row level security;
drop policy if exists clientes_select on clientes;
create policy clientes_select on clientes for select using (es_vendedor());
drop policy if exists clientes_insert on clientes;
create policy clientes_insert on clientes for insert with check (es_vendedor());
drop policy if exists clientes_update on clientes;
create policy clientes_update on clientes for update using (es_vendedor()) with check (es_vendedor());
drop policy if exists clientes_delete on clientes;
create policy clientes_delete on clientes for delete using (is_admin());

-- ───────────────────────────── Pedidos: vendedor y descuentos ────────────
alter table orders add column if not exists vendedor_id uuid;
alter table orders add column if not exists vendedor_nombre text;
alter table orders add column if not exists subtotal_catalogo numeric;
alter table orders add column if not exists descuento numeric not null default 0;
alter table order_items add column if not exists precio_catalogo numeric;
alter table order_items add column if not exists desc_pct numeric not null default 0;
create index if not exists orders_nit on orders (nit_cc);
create index if not exists orders_vendedor on orders (vendedor_id);

-- Cada pedido (de la tienda o del vendedor) crea o actualiza la ficha del cliente.
-- Lo vacío no borra lo que ya estaba.
create or replace function public.orders_cliente()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if coalesce(new.nit_cc, '') = '' then return new; end if;
  insert into clientes (nit, nombre, whatsapp, email, ciudad, direccion, creado_por)
  values (new.nit_cc, coalesce(nullif(new.customer_name, ''), 'Sin nombre'), nullif(new.whatsapp, ''),
          nullif(new.user_email, ''), nullif(new.ciudad, ''), nullif(new.direccion, ''), new.vendedor_id)
  on conflict (nit) do update set
    nombre = coalesce(nullif(excluded.nombre, 'Sin nombre'), clientes.nombre),
    whatsapp = coalesce(excluded.whatsapp, clientes.whatsapp),
    email = coalesce(excluded.email, clientes.email),
    ciudad = coalesce(excluded.ciudad, clientes.ciudad),
    direccion = coalesce(excluded.direccion, clientes.direccion),
    updated_at = now();
  return new;
end;
$$;
drop trigger if exists orders_cliente on orders;
create trigger orders_cliente after insert on orders for each row execute function orders_cliente();

-- Clientes de los pedidos que ya existían (el dato más reciente de cada NIT)
insert into clientes (nit, nombre, whatsapp, email, ciudad, direccion, created_at)
select distinct on (o.nit_cc) o.nit_cc, coalesce(nullif(o.customer_name, ''), 'Sin nombre'), nullif(o.whatsapp, ''),
       nullif(o.user_email, ''), nullif(o.ciudad, ''), nullif(o.direccion, ''), o.created_at
from orders o
where coalesce(o.nit_cc, '') <> ''
order by o.nit_cc, o.created_at desc
on conflict (nit) do nothing;

-- ───────────────────────────── Vendedores (los crea el admin) ────────────
-- La cuenta de acceso usa un correo interno armado con la cédula: el vendedor
-- solo escribe su cédula y su clave.
create or replace function public.vendedor_email(p_cedula text)
returns text
language sql
immutable
as $$
  select regexp_replace(coalesce(p_cedula, ''), '[^0-9]', '', 'g') || '@vendedores.jk2m.com';
$$;

create or replace function public.crear_vendedor(p_cedula text, p_nombre text, p_clave text)
returns uuid
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_ced   text := regexp_replace(coalesce(p_cedula, ''), '[^0-9]', '', 'g');
  v_email text;
  v_id    uuid;
begin
  if not is_admin() then raise exception 'Solo el administrador puede crear vendedores.'; end if;
  if length(v_ced) < 5 or length(v_ced) > 15 then raise exception 'La cédula debe tener entre 5 y 15 dígitos.'; end if;
  if length(trim(coalesce(p_nombre, ''))) < 3 then raise exception 'Escribe el nombre del vendedor.'; end if;
  if length(coalesce(p_clave, '')) < 6 then raise exception 'La clave debe tener mínimo 6 caracteres.'; end if;
  v_email := vendedor_email(v_ced);
  if exists (select 1 from auth.users where lower(email) = v_email) then
    raise exception 'Ya existe un vendedor con la cédula %.', v_ced;
  end if;
  v_id := gen_random_uuid();
  insert into auth.users (instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
                          raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
                          confirmation_token, recovery_token, email_change_token_new, email_change,
                          email_change_token_current, phone_change, phone_change_token, reauthentication_token)
  values ('00000000-0000-0000-0000-000000000000', v_id, 'authenticated', 'authenticated', v_email,
          extensions.crypt(p_clave, extensions.gen_salt('bf')), now(),
          '{"provider":"email","providers":["email"]}'::jsonb, jsonb_build_object('nombre', trim(p_nombre)), now(), now(),
          '', '', '', '', '', '', '', '');
  insert into auth.identities (id, user_id, provider_id, provider, identity_data, last_sign_in_at, created_at, updated_at)
  values (gen_random_uuid(), v_id, v_id::text, 'email',
          jsonb_build_object('sub', v_id::text, 'email', v_email, 'email_verified', true), now(), now(), now());
  insert into profiles (id, email) values (v_id, v_email) on conflict (id) do nothing;
  update profiles set rol = 'vendedor', nombre = trim(p_nombre), cedula = v_ced, activo = true, tipo = 'Vendedor', pct = 0
  where id = v_id;
  return v_id;
end;
$$;

create or replace function public.clave_vendedor(p_id uuid, p_clave text)
returns void
language plpgsql
security definer
set search_path = public, extensions
as $$
begin
  if not is_admin() then raise exception 'Solo el administrador puede cambiar claves.'; end if;
  if length(coalesce(p_clave, '')) < 6 then raise exception 'La clave debe tener mínimo 6 caracteres.'; end if;
  if not exists (select 1 from profiles where id = p_id and rol = 'vendedor') then raise exception 'Ese vendedor no existe.'; end if;
  update auth.users set encrypted_password = extensions.crypt(p_clave, extensions.gen_salt('bf')), updated_at = now()
  where id = p_id;
end;
$$;

-- Activar / desactivar: el desactivado no puede entrar ni hacer pedidos
create or replace function public.activar_vendedor(p_id uuid, p_activo boolean)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if not is_admin() then raise exception 'Solo el administrador puede hacer esto.'; end if;
  update profiles set activo = p_activo where id = p_id and rol = 'vendedor';
  update auth.users set banned_until = case when p_activo then null else 'infinity'::timestamptz end
  where id = p_id and exists (select 1 from profiles where id = p_id and rol = 'vendedor');
end;
$$;

-- ───────────────────────────── Búsqueda de clientes ──────────────────────
-- Por cédula/NIT, teléfono o nombre. Solo vendedores y admin.
create or replace function public.buscar_clientes(p_q text)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_q   text := trim(coalesce(p_q, ''));
  v_dig text := regexp_replace(coalesce(p_q, ''), '[^0-9]', '', 'g');
begin
  if not es_vendedor() then raise exception 'Solo para vendedores.'; end if;
  if length(v_q) < 3 then return '[]'::jsonb; end if;
  return coalesce((
    select jsonb_agg(x order by x.ord, x.nombre)
    from (
      select c.nit, c.nombre, c.whatsapp, c.email, c.ciudad, c.direccion,
             case when replace(c.nit, '-', '') = v_dig then 0 when right(c.whatsapp, 10) = right(v_dig, 10) then 1 else 2 end as ord
      from clientes c
      where (length(v_dig) >= 5 and (replace(c.nit, '-', '') like v_dig || '%' or c.whatsapp like '%' || v_dig || '%'))
         or (v_dig = '' and norm_text(c.nombre) like '%' || norm_text(v_q) || '%')
      order by 7, c.nombre
      limit 10
    ) x), '[]'::jsonb);
end;
$$;

-- Ficha del cliente para el vendedor: totales y lo que suele comprar
create or replace function public.cliente_resumen(p_nit text)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_out jsonb;
begin
  if not es_vendedor() then raise exception 'Solo para vendedores.'; end if;
  with o as (select * from orders where nit_cc = p_nit and status <> 'cancelado'),
  fr as (
    select oi.product_id, sum(oi.qty)::int as unidades, count(distinct oi.order_id)::int as veces, max(o.created_at) as ultima
    from order_items oi join o on o.id = oi.order_id
    where oi.product_id is not null
    group by oi.product_id
  )
  select jsonb_build_object(
    'cliente', (select to_jsonb(c) from clientes c where c.nit = p_nit),
    'pedidos', (select count(*) from o),
    'total', (select coalesce(sum(total), 0) from o),
    'ultima', (select max(created_at) from o),
    'frecuentes', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', p.id, 'name', p.name, 'code', p.code, 'category', p.category, 'price', p.price, 'image_url', p.image_url,
        'disponible', greatest(p.stock - coalesce(r.qty, 0), 0)::int,
        'unidades', fr.unidades, 'veces', fr.veces, 'ultima', fr.ultima) order by fr.veces desc, fr.unidades desc)
      from (select * from fr order by veces desc, unidades desc limit 12) fr
      join products p on p.id = fr.product_id and p.en_tienda and p.price > 0
      left join reserved_qty() r on r.product_id = p.id), '[]'::jsonb))
  into v_out;
  return v_out;
end;
$$;

-- ───────────────────────────── Pedido del vendedor ───────────────────────
-- p_items: [{product_id, qty, desc}] — desc es el % de esa línea (si no viene, se usa p_desc).
-- El precio de catálogo sale de la base de datos; el vendedor solo pone los %.
create or replace function public.create_order_vendedor(
  p_cliente jsonb,
  p_items jsonb,
  p_desc numeric default 0,
  p_entrega text default 'recoger',
  p_direccion text default null,
  p_ciudad text default null,
  p_nota text default null,
  p_medio text default null
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_s        settings%rowtype;
  v_vend     profiles%rowtype;
  v_nit      text;
  v_name     text;
  v_wa       text;
  v_entrega  text;
  v_max      numeric;
  v_order_id bigint;
  v_token    text;
  v_created  timestamptz;
  v_total    numeric;
  v_cat      numeric;
  v_items    jsonb;
  v_err      text[] := '{}';
  rec        record;
begin
  select * into v_vend from profiles where id = auth.uid();
  if v_vend.id is null or not (v_vend.is_admin or (v_vend.rol = 'vendedor' and v_vend.activo)) then
    raise exception 'Solo los vendedores pueden registrar pedidos con descuento.';
  end if;
  select * into v_s from settings where id = 1;
  v_max := coalesce(v_s.desc_max, 30);

  v_nit := nullif(left(regexp_replace(coalesce(p_cliente->>'nit', ''), '[^0-9-]', '', 'g'), 20), '');
  if v_nit is null or length(replace(v_nit, '-', '')) < 5 or length(replace(v_nit, '-', '')) > 15 then
    raise exception 'Escribe la cédula o NIT del cliente (entre 5 y 15 dígitos).';
  end if;
  v_name := left(trim(coalesce(p_cliente->>'nombre', '')), 120);
  if length(v_name) < 3 then raise exception 'Escribe el nombre del cliente.'; end if;
  v_wa := nullif(regexp_replace(coalesce(p_cliente->>'whatsapp', ''), '[^0-9]', '', 'g'), '');
  if v_wa is not null and (length(v_wa) < 10 or length(v_wa) > 15) then
    raise exception 'El WhatsApp del cliente debe tener 10 dígitos.';
  end if;

  v_entrega := case when p_entrega in ('recoger', 'domicilio', 'envio') then p_entrega else 'recoger' end;
  if v_entrega <> 'recoger' and length(trim(coalesce(p_direccion, ''))) < 5 then
    raise exception 'Escribe la dirección de entrega.';
  end if;
  if coalesce(p_desc, 0) < 0 or coalesce(p_desc, 0) > v_max then
    raise exception '%', format('El descuento del pedido debe estar entre 0%% y %s%%.', v_max);
  end if;

  if p_items is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then
    raise exception 'El pedido está vacío';
  end if;
  if jsonb_array_length(p_items) > 200 then raise exception 'Demasiados productos en un solo pedido'; end if;

  perform 1 from products p
    where p.id in (select (e->>'product_id')::bigint from jsonb_array_elements(p_items) e)
    order by p.id for update;
  for rec in
    with i as (
      select (e->>'product_id')::bigint as product_id, sum((e->>'qty')::int) as qty,
             max(coalesce(nullif(e->>'desc', '')::numeric, p_desc, 0)) as d
      from jsonb_array_elements(p_items) e group by 1
    )
    select i.product_id, i.qty, i.d, p.name, p.stock, coalesce(r.qty, 0) as reservado
    from i left join products p on p.id = i.product_id and p.en_tienda
    left join reserved_qty() r on r.product_id = i.product_id
  loop
    if rec.name is null then
      v_err := v_err || 'Un producto del pedido ya no existe. Actualiza la página.';
    elsif rec.qty < 1 or rec.qty > 9999 then
      v_err := v_err || format('Cantidad no válida para «%s».', rec.name);
    elsif rec.qty > greatest(rec.stock - rec.reservado, 0) then
      v_err := v_err || format('De «%s» solo hay %s disponibles.', rec.name, greatest(rec.stock - rec.reservado, 0));
    elsif rec.d < 0 or rec.d > v_max then
      v_err := v_err || format('El descuento de «%s» debe estar entre 0%% y %s%%.', rec.name, v_max);
    end if;
  end loop;
  if cardinality(v_err) > 0 then raise exception '%', array_to_string(v_err, ' '); end if;

  insert into orders (user_email, whatsapp, nit_cc, customer_name, total, status, entrega, direccion, ciudad,
                      nota, medio_pago, vendedor_id, vendedor_nombre, descuento, subtotal_catalogo)
  values (nullif(left(trim(coalesce(p_cliente->>'email', '')), 200), ''), v_wa, v_nit, v_name, 0, 'pendiente', v_entrega,
          case when v_entrega <> 'recoger' then nullif(left(trim(coalesce(p_direccion, '')), 200), '') end,
          nullif(left(trim(coalesce(p_ciudad, p_cliente->>'ciudad', '')), 80), ''),
          nullif(left(trim(coalesce(p_nota, '')), 400), ''), nullif(left(trim(coalesce(p_medio, '')), 60), ''),
          v_vend.id, coalesce(v_vend.nombre, split_part(v_vend.email, '@', 1)), 0, 0)
  returning id, token, created_at into v_order_id, v_token, v_created;

  -- Mismo orden en que el vendedor agregó los productos
  insert into order_items (order_id, product_id, code, name, qty, price, precio_catalogo, desc_pct)
  select v_order_id, p.id, p.code, p.name, i.qty, round(p.price * (1 - i.d / 100)), p.price, i.d
  from (
    select (e->>'product_id')::bigint as product_id, sum((e->>'qty')::int) as qty,
           max(coalesce(nullif(e->>'desc', '')::numeric, p_desc, 0)) as d, min(n) as pos
    from jsonb_array_elements(p_items) with ordinality as t(e, n) group by 1
  ) i
  join products p on p.id = i.product_id
  order by i.pos;

  select coalesce(sum(qty * price), 0), coalesce(sum(qty * precio_catalogo), 0) into v_total, v_cat
  from order_items where order_id = v_order_id;
  update orders set total = v_total, subtotal_catalogo = v_cat, descuento = v_cat - v_total where id = v_order_id;

  -- La ficha del cliente: el vendedor puede corregir nombre, ciudad, dirección y correo
  update clientes set
    nombre = v_name,
    whatsapp = coalesce(v_wa, whatsapp),
    email = coalesce(nullif(trim(coalesce(p_cliente->>'email', '')), ''), email),
    ciudad = coalesce(nullif(trim(coalesce(p_cliente->>'ciudad', '')), ''), ciudad),
    direccion = coalesce(nullif(trim(coalesce(p_cliente->>'direccion', '')), ''), direccion),
    updated_at = now()
  where nit = v_nit;

  select jsonb_agg(jsonb_build_object('code', code, 'name', name, 'qty', qty, 'price', price,
                                      'precio_catalogo', precio_catalogo, 'desc_pct', desc_pct) order by id)
  into v_items from order_items where order_id = v_order_id;

  return jsonb_build_object(
    'id', v_order_id, 'token', v_token, 'total', v_total, 'subtotal_catalogo', v_cat, 'descuento', v_cat - v_total,
    'created_at', v_created, 'nit_cc', v_nit, 'whatsapp', v_wa, 'name', v_name, 'entrega', v_entrega,
    'direccion', case when v_entrega <> 'recoger' then nullif(trim(coalesce(p_direccion, '')), '') end,
    'ciudad', nullif(trim(coalesce(p_ciudad, p_cliente->>'ciudad', '')), ''),
    'medio_pago', nullif(trim(coalesce(p_medio, '')), ''), 'nota', nullif(trim(coalesce(p_nota, '')), ''),
    'vendedor', coalesce(v_vend.nombre, split_part(v_vend.email, '@', 1)),
    'items', v_items
  );
end;
$$;

-- Pedidos del vendedor que está conectado (el admin ve todos los que tengan vendedor)
create or replace function public.mis_ventas(p_limit int default 50)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if not es_vendedor() then raise exception 'Solo para vendedores.'; end if;
  return coalesce((
    select jsonb_agg(x order by x.created_at desc)
    from (
      select o.id, o.token, o.created_at, o.status, o.customer_name as name, o.nit_cc, o.whatsapp, o.total,
             o.subtotal_catalogo, o.descuento, o.entrega, o.direccion, o.ciudad, o.medio_pago, o.nota,
             o.vendedor_nombre as vendedor,
             (select jsonb_agg(jsonb_build_object('code', i.code, 'name', i.name, 'qty', i.qty, 'price', i.price,
                     'precio_catalogo', coalesce(i.precio_catalogo, i.price), 'desc_pct', i.desc_pct) order by i.id)
              from order_items i where i.order_id = o.id) as items
      from orders o
      where o.vendedor_id = auth.uid() or (is_admin() and o.vendedor_id is not null)
      order by o.created_at desc
      limit least(greatest(coalesce(p_limit, 50), 1), 200)
    ) x), '[]'::jsonb);
end;
$$;

-- ───────────────────────────── Purga del catálogo ────────────────────────
-- Borra todos los productos menos los de las categorías que se conserven, y las
-- categorías que queden vacías. Los pedidos y los clientes NO se borran (cada
-- línea de pedido guarda código, nombre y precio). Las fotos de Storage las
-- borra el panel antes de llamar esta función.
create or replace function public.purge_catalog(p_keep text[] default '{}')
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_prod int;
  v_cat  int;
begin
  if not is_admin() then raise exception 'Solo el administrador puede purgar el catálogo.'; end if;
  delete from products where not (category = any (coalesce(p_keep, '{}')));
  get diagnostics v_prod = row_count;
  delete from categories c where not (c.name = any (coalesce(p_keep, '{}')))
    and not exists (select 1 from products p where p.category = c.name);
  get diagnostics v_cat = row_count;
  return jsonb_build_object('productos', v_prod, 'categorias', v_cat);
end;
$$;

grant execute on function es_vendedor() to authenticated;
grant execute on function crear_vendedor(text, text, text) to authenticated;
grant execute on function clave_vendedor(uuid, text) to authenticated;
grant execute on function activar_vendedor(uuid, boolean) to authenticated;
grant execute on function buscar_clientes(text) to authenticated;
grant execute on function cliente_resumen(text) to authenticated;
grant execute on function create_order_vendedor(jsonb, jsonb, numeric, text, text, text, text, text) to authenticated;
grant execute on function mis_ventas(int) to authenticated;
grant execute on function purge_catalog(text[]) to authenticated;
revoke execute on function crear_vendedor(text, text, text) from public, anon;
revoke execute on function clave_vendedor(uuid, text) from public, anon;
revoke execute on function activar_vendedor(uuid, boolean) from public, anon;
revoke execute on function purge_catalog(text[]) from public, anon;
revoke execute on function create_order_vendedor(jsonb, jsonb, numeric, text, text, text, text, text) from public, anon;
