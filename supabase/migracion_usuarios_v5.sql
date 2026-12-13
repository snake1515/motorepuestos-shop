-- ════════════════════════════════════════════════════════════════════════
-- JK2M — Migración v5: ajustes de usuarios
-- Correr en Supabase → SQL Editor DESPUÉS de migracion_vendedores_v4.sql.
--  · El catálogo y los pedidos de la tienda van siempre a precio de catálogo.
--    El % de un cliente registrado queda como SUGERENCIA para el vendedor.
--  · El guardián de perfiles también protege rol, activo y cédula.
--  · Las cuentas de clientes se desactivan (ya no se borra el perfil suelto).
-- Se puede correr más de una vez.
-- ════════════════════════════════════════════════════════════════════════

-- 1) Guardián de perfiles: un no-admin no puede cambiar ningún campo de permisos
create or replace function public.profiles_guard()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if auth.uid() is null then
    return new;
  end if;
  if not public.is_admin() and (
       new.is_admin is distinct from old.is_admin
    or new.pct      is distinct from old.pct
    or new.tipo     is distinct from old.tipo
    or new.rol      is distinct from old.rol
    or new.activo   is distinct from old.activo
    or new.cedula   is distinct from old.cedula
    or new.id       is distinct from old.id) then
    raise exception 'Solo el administrador puede cambiar el tipo, el descuento, el rol o el estado de una cuenta';
  end if;
  return new;
end;
$$;

-- 2) Activar / desactivar cualquier cuenta que no sea de administrador
create or replace function public.activar_usuario(p_id uuid, p_activo boolean)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if not is_admin() then raise exception 'Solo el administrador puede hacer esto.'; end if;
  if exists (select 1 from profiles where id = p_id and is_admin) then
    raise exception 'No se puede desactivar una cuenta de administrador.';
  end if;
  update profiles set activo = p_activo where id = p_id;
  update auth.users set banned_until = case when p_activo then null else 'infinity'::timestamptz end where id = p_id;
end;
$$;
grant execute on function activar_usuario(uuid, boolean) to authenticated;
revoke execute on function activar_usuario(uuid, boolean) from public, anon;

-- 3) Pedido de la tienda: siempre a precio de catálogo
create or replace function create_order(
  p_name text,
  p_email text,
  p_whatsapp text,
  p_items jsonb,
  p_nit_cc text default null,
  p_entrega text default 'recoger',
  p_direccion text default null,
  p_ciudad text default null,
  p_nota text default null,
  p_medio text default null,
  p_trap text default null
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_s        settings%rowtype;
  v_pct      numeric := 0;
  v_order_id bigint;
  v_token    text;
  v_created  timestamptz;
  v_total    numeric := 0;
  v_nit      text;
  v_wa       text;
  v_name     text;
  v_entrega  text;
  v_ip       text;
  v_items    jsonb;
  v_err      text[] := '{}';
  rec        record;
begin
  select * into v_s from settings where id = 1;
  if v_s.id is not null and not v_s.tienda_abierta then
    raise exception '%', coalesce(nullif(v_s.mensaje_cerrada, ''), 'La tienda está cerrada en este momento.');
  end if;

  -- Campo trampa: las personas no lo ven; los robots lo llenan
  if coalesce(p_trap, '') <> '' then
    raise exception 'No se pudo procesar el pedido.';
  end if;

  v_name := left(trim(coalesce(p_name, '')), 120);
  if length(v_name) < 3 then
    raise exception 'Escribe tu nombre.';
  end if;

  v_wa := regexp_replace(coalesce(p_whatsapp, ''), '[^0-9]', '', 'g');
  if v_wa = '' then
    raise exception 'Falta el número de WhatsApp';
  end if;
  if length(v_wa) < 10 or length(v_wa) > 15 then
    raise exception 'El WhatsApp debe tener entre 10 y 15 dígitos';
  end if;

  v_nit := nullif(left(regexp_replace(coalesce(p_nit_cc, ''), '[^0-9-]', '', 'g'), 20), '');
  if v_nit is null then
    raise exception 'Falta el NIT o CC';
  end if;
  if length(replace(v_nit, '-', '')) < 5 or length(replace(v_nit, '-', '')) > 15 then
    raise exception 'El NIT o CC debe tener entre 5 y 15 dígitos';
  end if;

  v_entrega := case when p_entrega in ('recoger', 'domicilio', 'envio') then p_entrega else 'recoger' end;
  if v_entrega = 'domicilio' and not coalesce(v_s.domicilio, true) then v_entrega := 'recoger'; end if;
  if v_entrega = 'envio' and not coalesce(v_s.envio_nacional, true) then v_entrega := 'recoger'; end if;
  if v_entrega <> 'recoger' and length(trim(coalesce(p_direccion, ''))) < 5 then
    raise exception 'Escribe la dirección de entrega.';
  end if;
  if v_entrega = 'envio' and length(trim(coalesce(p_ciudad, ''))) < 3 then
    raise exception 'Escribe la ciudad de envío.';
  end if;

  if p_items is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then
    raise exception 'El carrito está vacío';
  end if;
  if jsonb_array_length(p_items) > 100 then
    raise exception 'Demasiados artículos en un solo pedido';
  end if;

  -- Límite de pedidos seguidos (por número de WhatsApp y por conexión)
  begin
    v_ip := split_part(nullif(current_setting('request.headers', true), '')::jsonb ->> 'x-forwarded-for', ',', 1);
  exception when others then v_ip := null;
  end;
  v_ip := nullif(trim(coalesce(v_ip, '')), '');
  if (select count(*) from orders where whatsapp = v_wa and created_at > now() - interval '1 hour') >= 6
     or (v_ip is not null and (select count(*) from orders where client_ip = v_ip and created_at > now() - interval '1 hour') >= 8) then
    raise exception 'Hiciste muchos pedidos seguidos. Escríbenos por WhatsApp.';
  end if;

  -- Precio de catálogo siempre: el % del cliente es solo sugerencia para el vendedor
  v_pct := 0;

  -- Se bloquean los productos pedidos (en orden) para que dos pedidos a la vez
  -- no se lleven la misma unidad; luego se compara con lo disponible.
  perform 1 from products p
    where p.id in (select (e->>'product_id')::bigint from jsonb_array_elements(p_items) e)
    order by p.id for update;
  for rec in
    with i as (
      select (e->>'product_id')::bigint as product_id, sum((e->>'qty')::int) as qty
      from jsonb_array_elements(p_items) e group by 1
    )
    select i.product_id, i.qty, p.name, p.stock, coalesce(r.qty, 0) as reservado
    from i left join products p on p.id = i.product_id and p.en_tienda
    left join reserved_qty() r on r.product_id = i.product_id
  loop
    if rec.name is null then
      v_err := v_err || 'Un producto del carrito ya no existe. Actualiza la página.';
    elsif rec.qty < 1 or rec.qty > 999 then
      v_err := v_err || format('Cantidad no válida para «%s».', rec.name);
    elsif rec.qty > greatest(rec.stock - rec.reservado, 0) then
      v_err := v_err || format('De «%s» solo hay %s disponibles.', rec.name, greatest(rec.stock - rec.reservado, 0));
    end if;
  end loop;
  if cardinality(v_err) > 0 then
    raise exception '%', array_to_string(v_err, ' ');
  end if;

  insert into orders (user_email, whatsapp, nit_cc, customer_name, total, status, entrega,
                      direccion, ciudad, nota, medio_pago, client_ip)
  values (
    nullif(left(trim(coalesce(p_email, '')), 200), ''), v_wa, v_nit, v_name, 0, 'pendiente', v_entrega,
    case when v_entrega <> 'recoger' then nullif(left(trim(coalesce(p_direccion, '')), 200), '') end,
    case when v_entrega <> 'recoger' then nullif(left(trim(coalesce(p_ciudad, '')), 80), '') end,
    nullif(left(trim(coalesce(p_nota, '')), 400), ''),
    nullif(left(trim(coalesce(p_medio, '')), 60), ''),
    v_ip
  )
  returning id, token, created_at into v_order_id, v_token, v_created;

  insert into order_items (order_id, product_id, code, name, qty, price)
  select v_order_id, p.id, p.code, p.name, i.qty, round(p.price * (1 - v_pct / 100))
  from (
    select (e->>'product_id')::bigint as product_id, sum((e->>'qty')::int) as qty
    from jsonb_array_elements(p_items) e group by 1
  ) i
  join products p on p.id = i.product_id;

  select coalesce(sum(qty * price), 0) into v_total from order_items where order_id = v_order_id;
  if v_total <= 0 then
    raise exception 'Ningún artículo válido en el pedido';
  end if;
  update orders set total = v_total where id = v_order_id;

  select jsonb_agg(jsonb_build_object('code', code, 'name', name, 'qty', qty, 'price', price) order by id)
  into v_items from order_items where order_id = v_order_id;

  return jsonb_build_object(
    'id', v_order_id, 'token', v_token, 'total', v_total, 'created_at', v_created,
    'nit_cc', v_nit, 'whatsapp', v_wa, 'name', v_name, 'entrega', v_entrega,
    'direccion', case when v_entrega <> 'recoger' then nullif(trim(coalesce(p_direccion, '')), '') end,
    'ciudad', case when v_entrega <> 'recoger' then nullif(trim(coalesce(p_ciudad, '')), '') end,
    'medio_pago', nullif(trim(coalesce(p_medio, '')), ''),
    'items', v_items
  );
end;
$$;

-- 4) Ficha del cliente para el vendedor: incluye el % sugerido de su cuenta (si tiene)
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
    'pct_sugerido', (select max(pf.pct) from profiles pf
                     where pf.rol = 'cliente' and pf.pct > 0
                       and (replace(coalesce(pf.cedula, ''), '-', '') = replace(p_nit, '-', '')
                            or lower(pf.email) = (select lower(c.email) from clientes c where c.nit = p_nit))),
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

grant execute on function create_order(text, text, text, jsonb, text, text, text, text, text, text, text) to anon, authenticated;
grant execute on function cliente_resumen(text) to authenticated;
