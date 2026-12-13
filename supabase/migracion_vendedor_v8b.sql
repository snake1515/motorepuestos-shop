-- ════════════════════════════════════════════════════════════════════════
-- JK2M — Migración v8b: el administrador puede escribir a mano el nombre del vendedor
-- (vendedores que no usan la app). Correr DESPUÉS de migracion_vendedor_v8.sql. Se puede correr más de una vez.
-- ════════════════════════════════════════════════════════════════════════

drop function if exists public.create_order_vendedor(jsonb, jsonb, numeric, text, text, text, text, text, int, uuid);
create or replace function public.create_order_vendedor(
  p_cliente jsonb,
  p_items jsonb,
  p_desc numeric default 0,
  p_entrega text default 'recoger',
  p_direccion text default null,
  p_ciudad text default null,
  p_nota text default null,
  p_medio text default null,
  p_plazo int default 0,
  p_vendedor uuid default null,
  p_vendedor_nombre text default null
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
  v_vnom     text;
  v_err      text[] := '{}';
  rec        record;
begin
  select * into v_vend from profiles where id = auth.uid();
  if v_vend.id is null or not (v_vend.is_admin or (v_vend.rol = 'vendedor' and v_vend.activo)) then
    raise exception 'Solo los vendedores pueden registrar pedidos con descuento.';
  end if;
  -- El administrador puede cargar el pedido a otro vendedor; el vendedor, solo a sí mismo
  if p_vendedor is not null and p_vendedor <> v_vend.id then
    if not v_vend.is_admin then raise exception 'Solo el administrador puede asignar el pedido a otro vendedor.'; end if;
    select * into v_vend from profiles where id = p_vendedor and rol = 'vendedor' and activo;
    if v_vend.id is null then raise exception 'El vendedor elegido no existe o está desactivado.'; end if;
  end if;
  v_vnom := coalesce(v_vend.nombre, split_part(v_vend.email, '@', 1));
  -- Vendedor que no usa la app: el administrador escribe su nombre
  if length(trim(coalesce(p_vendedor_nombre, ''))) > 0 then
    if not is_admin() then raise exception 'Solo el administrador puede escribir el nombre del vendedor.'; end if;
    if length(trim(p_vendedor_nombre)) < 3 then raise exception 'Escribe el nombre del vendedor.'; end if;
    v_vnom := left(trim(p_vendedor_nombre), 80);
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
          nullif(left(trim(case when v_entrega <> 'recoger' and length(trim(coalesce(p_direccion, ''))) > 0 then p_direccion else coalesce(p_cliente->>'direccion', '') end), 200), ''),
          nullif(left(trim(coalesce(p_ciudad, p_cliente->>'ciudad', '')), 80), ''),
          nullif(left(trim(coalesce(p_nota, '')), 400), ''), nullif(left(trim(coalesce(p_medio, '')), 60), ''),
          v_vend.id, v_vnom, 0, 0,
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
    'direccion', nullif(trim(case when v_entrega <> 'recoger' and length(trim(coalesce(p_direccion, ''))) > 0 then p_direccion else coalesce(p_cliente->>'direccion', '') end), ''),
    'ciudad', nullif(trim(coalesce(p_ciudad, p_cliente->>'ciudad', '')), ''),
    'medio_pago', nullif(trim(coalesce(p_medio, '')), ''), 'nota', nullif(trim(coalesce(p_nota, '')), ''),
    'vendedor', v_vnom,
    'plazo_dias', case when p_plazo in (15, 30, 45) then p_plazo else 0 end,
    'items', v_items
  );
end;
$$;

grant execute on function create_order_vendedor(jsonb, jsonb, numeric, text, text, text, text, text, int, uuid, text) to authenticated;
revoke execute on function create_order_vendedor(jsonb, jsonb, numeric, text, text, text, text, text, int, uuid, text) from public, anon;
