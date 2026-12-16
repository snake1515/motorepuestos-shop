-- ═══════════════════════════════════════════════════════════════════════
-- JK2M · v8h · Novedad "Cambio de referencia" con reemplazo en el mismo pedido
-- Correr completo en Supabase → SQL Editor. Se puede correr más de una vez.
--
-- • Nuevo motivo de novedad: 'cambio' (Cambio de referencia). Lo que no salió
--   queda como novedad (no despachado) y no vuelve al inventario, igual que
--   "Agotado".
-- • El reemplazo se agrega al mismo pedido como un producto más, marcado con
--   la referencia que reemplaza (order_items.reemplaza_item). Suma al total.
-- • Si el pedido ya descontó inventario (facturado en adelante), el reemplazo
--   se descuenta de una vez; si no, se descuenta al facturar, como los demás.
-- • Si se quita la novedad o se cambia el motivo, el reemplazo sale del pedido
--   y lo descontado vuelve al inventario.
-- ═══════════════════════════════════════════════════════════════════════

alter table order_items add column if not exists reemplaza_item bigint references order_items(id) on delete set null;
create index if not exists order_items_reemplaza_idx on order_items(reemplaza_item);

-- Totales del pedido a partir de sus líneas
create or replace function public.recalcular_pedido(p_order bigint)
returns void language plpgsql security definer set search_path = public as $$
declare v_total numeric; v_cat numeric; v_nov numeric;
begin
  select coalesce(sum(qty * price), 0), coalesce(sum(qty * coalesce(precio_catalogo, price)), 0), coalesce(sum(novedad_qty * price), 0)
    into v_total, v_cat, v_nov from order_items where order_id = p_order;
  update orders set total = v_total, subtotal_catalogo = v_cat, descuento = v_cat - v_total, total_novedad = v_nov where id = p_order;
end;
$$;

-- Saca del pedido los reemplazos de una línea (devuelve lo descontado)
create or replace function public.quitar_reemplazos(p_item bigint)
returns void language plpgsql security definer set search_path = public as $$
declare r record;
begin
  for r in select id, product_id, qty_descontada from order_items where reemplaza_item = p_item for update loop
    if r.product_id is not null and r.qty_descontada > 0 then
      update products set stock = stock + r.qty_descontada where id = r.product_id;
    end if;
    delete from order_items where id = r.id;
  end loop;
end;
$$;

create or replace function public.set_order_status(p_id bigint, p_status text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  o      orders%rowtype;
  v_err  text[] := '{}';
  rec    record;
  v_desc boolean := p_status in ('facturado', 'alistamiento', 'empacado', 'despachado', 'entregado');
begin
  if not is_admin() then raise exception 'Solo el administrador puede cambiar el estado de un pedido'; end if;
  if p_status not in ('pendiente', 'facturado', 'alistamiento', 'empacado', 'despachado', 'entregado', 'cancelado') then
    raise exception 'Estado no válido';
  end if;
  select * into o from orders where id = p_id for update;
  if o.id is null then raise exception 'El pedido no existe'; end if;
  if o.status = p_status then return jsonb_build_object('id', o.id, 'status', o.status); end if;
  if o.status = 'cancelado' and p_status <> 'pendiente' then
    raise exception 'Un pedido cancelado solo se puede reabrir como recibido';
  end if;

  if v_desc and not o.stock_descontado then
    perform 1 from products where id in (select product_id from order_items where order_id = o.id) order by id for update;
    for rec in
      select p.id, p.name, p.stock, sum(greatest(i.qty - i.novedad_qty, 0)) as qty
      from order_items i join products p on p.id = i.product_id
      where i.order_id = o.id group by p.id, p.name, p.stock order by p.id
    loop
      if rec.qty > rec.stock then
        v_err := array_append(v_err, format('«%s»: el pedido lleva %s y el inventario tiene %s.', rec.name, rec.qty, rec.stock));
      end if;
    end loop;
    if cardinality(v_err) > 0 then
      raise exception 'No alcanza el inventario. % Registre una novedad o ajuste el inventario y vuelva a intentarlo.', array_to_string(v_err, ' ');
    end if;
    update order_items i set qty_descontada = least(i.qty - novedad_devuelve(i.novedad_motivo, i.novedad_qty), greatest(p.stock, 0) + 0)
    from products p where p.id = i.product_id and i.order_id = o.id;
    update products p set stock = greatest(p.stock - x.qty, 0)
    from (select product_id, sum(qty_descontada) as qty from order_items where order_id = o.id and product_id is not null group by 1) x
    where p.id = x.product_id;
    o.stock_descontado := true;
  elsif p_status in ('cancelado', 'pendiente') and o.stock_descontado then
    -- vuelve lo descontado, menos lo que faltó por agotado o error en existencias (esa corrección se mantiene)
    update products p set stock = p.stock + x.qty
    from (select product_id, sum(greatest(qty_descontada - case when novedad_motivo in ('agotado', 'existencias', 'cambio') then novedad_qty else 0 end, 0)) as qty
          from order_items where order_id = o.id and product_id is not null group by 1) x
    where p.id = x.product_id;
    update order_items set qty_descontada = 0 where order_id = o.id;
    o.stock_descontado := false;
  end if;

  update orders set
    status = p_status,
    stock_descontado = o.stock_descontado,
    confirmed_at   = case when v_desc then coalesce(confirmed_at, now()) when p_status = 'pendiente' then null else confirmed_at end,
    facturado_at   = case when v_desc then coalesce(facturado_at, now()) when p_status = 'pendiente' then null else facturado_at end,
    alistamiento_at = case when p_status in ('alistamiento', 'empacado', 'despachado', 'entregado') then coalesce(alistamiento_at, now())
                           when p_status in ('pendiente', 'facturado') then null else alistamiento_at end,
    empacado_at    = case when p_status in ('empacado', 'despachado', 'entregado') then coalesce(empacado_at, now())
                          when p_status in ('pendiente', 'facturado', 'alistamiento') then null else empacado_at end,
    despachado_at  = case when p_status in ('despachado', 'entregado') then coalesce(despachado_at, now())
                          when p_status in ('pendiente', 'facturado', 'alistamiento', 'empacado') then null else despachado_at end,
    delivered_at   = case when p_status = 'entregado' then now() when p_status <> 'cancelado' then null else delivered_at end,
    cancelled_at   = case when p_status = 'cancelado' then now() when p_status = 'pendiente' then null else cancelled_at end,
    created_at     = case when p_status = 'pendiente' and o.status = 'cancelado' then now() else created_at end,
    historial      = historial || jsonb_build_array(jsonb_build_object('e', p_status, 'at', now(), 'por', quien_soy()))
  where id = o.id;
  return jsonb_build_object('id', o.id, 'status', p_status);
end;
$$;

create or replace function public.set_order_novedad(p_item bigint, p_qty int, p_motivo text, p_nota text default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  i      order_items%rowtype;
  o      orders%rowtype;
  v_qty  int := greatest(coalesce(p_qty, 0), 0);
  v_mot  text := case when v_qty = 0 then null else p_motivo end;
  v_new  int;
begin
  if not is_admin() then raise exception 'Solo el administrador puede registrar novedades.'; end if;
  select * into i from order_items where id = p_item for update;
  if i.id is null then raise exception 'Ese producto ya no está en el pedido.'; end if;
  select * into o from orders where id = i.order_id for update;
  if o.status in ('cancelado', 'entregado') then raise exception 'El pedido está %: ya no admite novedades.', case o.status when 'cancelado' then 'cancelado' else 'entregado' end; end if;
  if v_qty > i.qty then raise exception 'No pueden faltar más unidades (%) de las pedidas (%).', v_qty, i.qty; end if;
  if v_qty > 0 and coalesce(v_mot, '') not in ('agotado', 'existencias', 'cliente', 'cambio') then raise exception 'Elija el motivo de la novedad.'; end if;
  if i.reemplaza_item is not null and v_qty > 0 then raise exception 'Este producto es un reemplazo: si no va, quítelo desde la novedad del producto original.'; end if;

  if o.stock_descontado and i.product_id is not null then
    v_new := i.qty - novedad_devuelve(v_mot, v_qty);
    update products set stock = greatest(stock + (i.qty_descontada - v_new), 0) where id = i.product_id;
    i.qty_descontada := v_new;
  end if;

  update order_items set novedad_qty = v_qty, novedad_motivo = v_mot,
         novedad_nota = case when v_qty = 0 then null else nullif(left(trim(coalesce(p_nota, '')), 200), '') end,
         qty_descontada = i.qty_descontada
  where id = i.id;

  -- si ya no es cambio de referencia, el reemplazo sale del pedido
  if coalesce(v_mot, '') <> 'cambio' then perform quitar_reemplazos(i.id); end if;

  perform recalcular_pedido(o.id);
  update orders set
    historial = historial || jsonb_build_array(jsonb_build_object('e', 'novedad', 'at', now(), 'por', quien_soy(),
                 'txt', case when v_qty = 0 then 'Sin novedad: ' || i.name else v_qty || ' × ' || i.name || ' (' ||
                   case v_mot when 'agotado' then 'Agotado' when 'existencias' then 'Error en existencias'
                              when 'cambio' then 'Cambio de referencia' else 'Cliente no lo quiso' end || ')' end))
  where id = o.id;
  return jsonb_build_object('total_novedad', (select total_novedad from orders where id = o.id));
end;
$$;

-- Agrega (o cambia) el reemplazo de una línea con novedad "Cambio de referencia".
-- p_product null = quitar el reemplazo.
create or replace function public.set_order_reemplazo(p_item bigint, p_product bigint, p_qty int)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  i   order_items%rowtype;
  o   orders%rowtype;
  p   products%rowtype;
  v_q int := greatest(coalesce(p_qty, 0), 0);
  v_new bigint;
begin
  if not is_admin() then raise exception 'Solo el administrador puede registrar novedades.'; end if;
  select * into i from order_items where id = p_item for update;
  if i.id is null then raise exception 'Ese producto ya no está en el pedido.'; end if;
  select * into o from orders where id = i.order_id for update;
  if o.status in ('cancelado', 'entregado') then raise exception 'El pedido ya no admite cambios.'; end if;
  if coalesce(i.novedad_motivo, '') <> 'cambio' or i.novedad_qty = 0 then
    raise exception 'Primero marque «%» con novedad «Cambio de referencia».', i.name;
  end if;

  perform quitar_reemplazos(i.id);

  if p_product is not null and v_q > 0 then
    select * into p from products where id = p_product for update;
    if p.id is null then raise exception 'Ese producto no existe.'; end if;
    if p.id = i.product_id then raise exception 'El reemplazo debe ser una referencia distinta.'; end if;
    if o.stock_descontado and v_q > p.stock then
      raise exception '«%»: el inventario tiene % y el reemplazo lleva %.', p.name, p.stock, v_q;
    end if;
    insert into order_items (order_id, product_id, code, name, qty, price, precio_catalogo, desc_pct, reemplaza_item, qty_descontada)
    values (o.id, p.id, p.code, p.name, v_q, round(p.price * (1 - coalesce(i.desc_pct, 0) / 100)), p.price, coalesce(i.desc_pct, 0), i.id,
            case when o.stock_descontado then v_q else 0 end)
    returning id into v_new;
    if o.stock_descontado then update products set stock = stock - v_q where id = p.id; end if;
  end if;

  perform recalcular_pedido(o.id);
  update orders set historial = historial || jsonb_build_array(jsonb_build_object('e', 'novedad', 'at', now(), 'por', quien_soy(),
           'txt', case when v_new is null then 'Sin reemplazo: ' || i.name
                       else 'Cambio de referencia: ' || i.name || ' → ' || v_q || ' × ' || p.name end))
  where id = o.id;
  return jsonb_build_object('id', v_new, 'total', (select total from orders where id = o.id));
end;
$$;

-- Seguimiento del cliente: también dice qué reemplaza cada línea
create or replace function public.get_order(p_token text)
returns jsonb
language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'id', o.id, 'status', o.status, 'created_at', o.created_at, 'total', o.total, 'total_novedad', o.total_novedad,
    'name', o.customer_name, 'nit_cc', o.nit_cc, 'whatsapp', o.whatsapp, 'entrega', o.entrega,
    'direccion', o.direccion, 'ciudad', o.ciudad, 'medio_pago', o.medio_pago, 'nota', o.nota,
    'transportadora', o.transportadora,
    'fechas', jsonb_build_object('pendiente', o.created_at, 'facturado', o.facturado_at, 'alistamiento', o.alistamiento_at,
                                 'empacado', o.empacado_at, 'despachado', o.despachado_at, 'entregado', o.delivered_at),
    'vence', o.created_at + make_interval(hours => s.reserva_horas),
    'items', (select coalesce(jsonb_agg(jsonb_build_object('code', i.code, 'name', i.name, 'qty', i.qty, 'price', i.price,
                'novedad_qty', i.novedad_qty, 'novedad_motivo', i.novedad_motivo,
                'reemplaza', (select r.name from order_items r where r.id = i.reemplaza_item)) order by i.id), '[]'::jsonb)
              from order_items i where i.order_id = o.id))
  from orders o cross join settings s
  where s.id = 1 and length(coalesce(p_token, '')) >= 16 and o.token = p_token;
$$;

revoke execute on function recalcular_pedido(bigint) from public, anon, authenticated;
revoke execute on function quitar_reemplazos(bigint) from public, anon, authenticated;
grant execute on function set_order_reemplazo(bigint, bigint, int) to authenticated;
revoke execute on function set_order_reemplazo(bigint, bigint, int) from public, anon;
grant execute on function set_order_novedad(bigint, int, text, text) to authenticated;
revoke execute on function set_order_novedad(bigint, int, text, text) from public, anon;
