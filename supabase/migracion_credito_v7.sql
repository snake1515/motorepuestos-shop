-- ════════════════════════════════════════════════════════════════════════
-- JK2M — Migración v7: existencias con cuenta, crédito y administradores con cédula
-- Correr en Supabase → SQL Editor DESPUÉS de migracion_precios_v6.sql. Se puede correr más de una vez.
--  · Sin sesión tampoco se ven las existencias (disponibles).
--  · Pedido del vendedor con condición de pago: contado o crédito a 15, 30 o 45 días.
--  · Desde Panel → Vendedores se puede crear un usuario con acceso total de administrador (entra con cédula).
--  · El vendedor solo ve catálogo y hace pedidos: el historial de pedidos (mis_ventas) es solo del admin.
-- ════════════════════════════════════════════════════════════════════════

alter table orders add column if not exists plazo_dias int not null default 0;

create or replace function catalog_page(
  p_q text default '',
  p_cat text default null,
  p_sort text default '',
  p_page int default 1,
  p_size int default 24
) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  v_words text[];
  v_agotados boolean;
  v_size int := least(greatest(coalesce(p_size, 24), 1), 60);
  v_off int := (greatest(coalesce(p_page, 1), 1) - 1) * least(greatest(coalesce(p_size, 24), 1), 60);
  v_out jsonb;
  v_ver boolean := puede_ver_precios();
begin
  select mostrar_agotados into v_agotados from settings where id = 1;
  v_agotados := coalesce(v_agotados, true);
  v_words := array_remove(regexp_split_to_array(norm_text(trim(coalesce(p_q, ''))), '\s+'), '');
  v_words := v_words[1:6];

  with r as (select * from reserved_qty()),
  vis as (
    select p.id, p.name, p.code, p.category, case when v_ver then p.price end as price, p.image_url, p.featured, p.marca, p.compatibilidad,
           greatest(p.stock - coalesce(r.qty, 0), 0)::int as disponible
    from products p left join r on r.product_id = p.id
    where p.price > 0 and p.en_tienda
      and (coalesce(p_cat, '') = '' or p.category = p_cat)
      and not exists (select 1 from unnest(v_words) w where coalesce(p.busqueda, '') not like '%' || w || '%')
  ),
  vis2 as (select * from vis where v_agotados or disponible > 0),
  numbered as (
    select v.*, row_number() over (order by
        case when p_sort = 'price_asc' then v.price end asc nulls last,
        case when p_sort = 'price_desc' then v.price end desc nulls last,
        v.featured desc, (v.disponible > 0) desc, (v.image_url is not null) desc, v.name, v.id) as rn
    from vis2 v
  )
  select jsonb_build_object(
    'total', (select count(*) from vis2),
    'items', coalesce((select jsonb_agg(case when v_ver then to_jsonb(n) - 'rn' else to_jsonb(n) - 'rn' - 'disponible' end order by n.rn) from numbered n
                       where n.rn > v_off and n.rn <= v_off + v_size), '[]'::jsonb))
  into v_out;
  return v_out;
end;
$$;

create or replace function products_by_ids(p_ids bigint[])
returns jsonb
language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object(
      'id', p.id, 'name', p.name, 'code', p.code, 'category', p.category, 'price', case when puede_ver_precios() then p.price end,
      'image_url', p.image_url, 'featured', p.featured,
      'marca', p.marca, 'compatibilidad', p.compatibilidad, 'descripcion', p.descripcion,
      'disponible', case when puede_ver_precios() then greatest(p.stock - coalesce(r.qty, 0), 0)::int end)), '[]'::jsonb)
  from products p left join reserved_qty() r on r.product_id = p.id
  where p.id = any (p_ids[1:100]) and p.en_tienda;
$$;

drop function if exists public.create_order_vendedor(jsonb, jsonb, numeric, text, text, text, text, text);
create or replace function public.create_order_vendedor(
  p_cliente jsonb,
  p_items jsonb,
  p_desc numeric default 0,
  p_entrega text default 'recoger',
  p_direccion text default null,
  p_ciudad text default null,
  p_nota text default null,
  p_medio text default null,
  p_plazo int default 0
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
                      nota, medio_pago, vendedor_id, vendedor_nombre, descuento, subtotal_catalogo, plazo_dias)
  values (nullif(left(trim(coalesce(p_cliente->>'email', '')), 200), ''), v_wa, v_nit, v_name, 0, 'pendiente', v_entrega,
          case when v_entrega <> 'recoger' then nullif(left(trim(coalesce(p_direccion, '')), 200), '') end,
          nullif(left(trim(coalesce(p_ciudad, p_cliente->>'ciudad', '')), 80), ''),
          nullif(left(trim(coalesce(p_nota, '')), 400), ''), nullif(left(trim(coalesce(p_medio, '')), 60), ''),
          v_vend.id, coalesce(v_vend.nombre, split_part(v_vend.email, '@', 1)), 0, 0,
          case when p_plazo in (15, 30, 45) then p_plazo else 0 end)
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
    'plazo_dias', case when p_plazo in (15, 30, 45) then p_plazo else 0 end,
    'items', v_items
  );
end;
$$;

create or replace function public.mis_ventas(p_limit int default 50)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if not is_admin() then raise exception 'Solo el administrador ve el historial de pedidos.'; end if;
  return coalesce((
    select jsonb_agg(x order by x.created_at desc)
    from (
      select o.id, o.token, o.created_at, o.status, o.customer_name as name, o.nit_cc, o.whatsapp, o.total,
             o.subtotal_catalogo, o.descuento, o.entrega, o.direccion, o.ciudad, o.medio_pago, o.nota,
             o.vendedor_nombre as vendedor, o.plazo_dias,
             (select jsonb_agg(jsonb_build_object('code', i.code, 'name', i.name, 'qty', i.qty, 'price', i.price,
                     'precio_catalogo', coalesce(i.precio_catalogo, i.price), 'desc_pct', i.desc_pct) order by i.id)
              from order_items i where i.order_id = o.id) as items
      from orders o
      where o.vendedor_id is not null
      order by o.created_at desc
      limit least(greatest(coalesce(p_limit, 50), 1), 200)
    ) x), '[]'::jsonb);
end;
$$;

drop function if exists public.crear_vendedor(text, text, text);
create or replace function public.crear_vendedor(p_cedula text, p_nombre text, p_clave text, p_admin boolean default false)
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
  update profiles set rol = 'vendedor', nombre = trim(p_nombre), cedula = v_ced, activo = true,
         tipo = case when p_admin then 'Administrador' else 'Vendedor' end, pct = 0, is_admin = coalesce(p_admin, false)
  where id = v_id;
  return v_id;
end;
$$;

grant execute on function catalog_page(text, text, text, int, int) to anon, authenticated;
grant execute on function products_by_ids(bigint[]) to anon, authenticated;
grant execute on function create_order_vendedor(jsonb, jsonb, numeric, text, text, text, text, text, int) to authenticated;
revoke execute on function create_order_vendedor(jsonb, jsonb, numeric, text, text, text, text, text, int) from public, anon;
grant execute on function mis_ventas(int) to authenticated;
grant execute on function crear_vendedor(text, text, text, boolean) to authenticated;
revoke execute on function crear_vendedor(text, text, text, boolean) from public, anon;
