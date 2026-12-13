-- ════════════════════════════════════════════════════════════════════════
-- JK2M — Migración v8f: seguimiento de pedidos por pasos, novedades y rótulo de envío
-- Correr DESPUÉS de migracion_mostrador_v8e.sql. Se puede correr más de una vez.
--  · Pasos: Recibido → Facturado → En alistamiento → Empacado → Despachado → Entregado (o Cancelado)
--  · El inventario se descuenta al FACTURAR (antes era al confirmar). Los "Confirmados" pasan a "Facturado".
--  · Novedades por producto: lo que no salió y por qué (agotado, error en existencias, cliente no lo quiso).
--  · Rótulo de envío: transportadora, factura, paquetes y observaciones guardados en el pedido.
-- ════════════════════════════════════════════════════════════════════════

alter table orders add column if not exists facturado_at   timestamptz;
alter table orders add column if not exists alistamiento_at timestamptz;
alter table orders add column if not exists empacado_at    timestamptz;
alter table orders add column if not exists despachado_at  timestamptz;
alter table orders add column if not exists historial      jsonb not null default '[]'::jsonb;
alter table orders add column if not exists total_novedad  numeric not null default 0;
alter table orders add column if not exists transportadora text;
alter table orders add column if not exists factura_num    text;
alter table orders add column if not exists paquetes       int not null default 1;
alter table orders add column if not exists obs_envio      text;

alter table order_items add column if not exists novedad_qty    int not null default 0;
alter table order_items add column if not exists novedad_motivo text;
alter table order_items add column if not exists novedad_nota   text;
alter table order_items add column if not exists qty_descontada int not null default 0;

alter table settings add column if not exists envia jsonb not null default jsonb_build_object(
  'nombre', 'TIGER MOTORCYCLE COMERCIALIZADORA SAS', 'nit', '901755391-3', 'tel', '3007419053',
  'dir', 'CALLE 7 #1-10 B. LATINO - CUCUTA / NORTE DE SANTANDER', 'sede', 'SEDE CÚCUTA');

-- Pedidos que ya habían descontado inventario: se anota cuánto descontó cada línea
update order_items i set qty_descontada = i.qty
from orders o where o.id = i.order_id and o.stock_descontado and i.qty_descontada = 0 and i.product_id is not null;

alter table orders drop constraint if exists orders_status_check;
update orders set status = 'facturado', facturado_at = coalesce(facturado_at, confirmed_at, created_at) where status = 'confirmado';
alter table orders add constraint orders_status_check
  check (status in ('pendiente', 'facturado', 'alistamiento', 'empacado', 'despachado', 'entregado', 'cancelado'));

-- Lo que vuelve al inventario por una novedad: solo cuando el cliente no lo quiso
create or replace function public.novedad_devuelve(p_motivo text, p_qty int)
returns int language sql immutable as $$
  select case when p_motivo = 'cliente' then coalesce(p_qty, 0) else 0 end;
$$;

create or replace function public.quien_soy()
returns text language sql stable security definer set search_path = public as $$
  select coalesce(nullif(trim(nombre), ''), split_part(email, '@', 1), 'admin') from profiles where id = auth.uid();
$$;

create or replace function public.reserved_qty()
returns table(product_id bigint, qty bigint)
language sql stable security definer set search_path = public as $$
  select oi.product_id, sum(greatest(oi.qty - oi.novedad_qty, 0))::bigint
  from order_items oi
  join orders o on o.id = oi.order_id
  cross join settings s
  where s.id = 1 and o.status = 'pendiente' and oi.product_id is not null
    and o.created_at >= now() - make_interval(hours => s.reserva_horas)
  group by oi.product_id;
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
    from (select product_id, sum(greatest(qty_descontada - case when novedad_motivo in ('agotado', 'existencias') then novedad_qty else 0 end, 0)) as qty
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

-- Novedad de un producto del pedido: cuántas unidades no salieron y por qué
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
  if v_qty > 0 and coalesce(v_mot, '') not in ('agotado', 'existencias', 'cliente') then raise exception 'Elija el motivo de la novedad.'; end if;

  if o.stock_descontado and i.product_id is not null then
    v_new := i.qty - novedad_devuelve(v_mot, v_qty);
    update products set stock = greatest(stock + (i.qty_descontada - v_new), 0) where id = i.product_id;
    i.qty_descontada := v_new;
  end if;

  update order_items set novedad_qty = v_qty, novedad_motivo = v_mot,
         novedad_nota = case when v_qty = 0 then null else nullif(left(trim(coalesce(p_nota, '')), 200), '') end,
         qty_descontada = i.qty_descontada
  where id = i.id;
  update orders set
    total_novedad = (select coalesce(sum(novedad_qty * price), 0) from order_items where order_id = o.id),
    historial = historial || jsonb_build_array(jsonb_build_object('e', 'novedad', 'at', now(), 'por', quien_soy(),
                 'txt', case when v_qty = 0 then 'Sin novedad: ' || i.name else v_qty || ' × ' || i.name || ' (' ||
                   case v_mot when 'agotado' then 'Agotado' when 'existencias' then 'Error en existencias' else 'Cliente no lo quiso' end || ')' end))
  where id = o.id;
  return jsonb_build_object('total_novedad', (select total_novedad from orders where id = o.id));
end;
$$;

-- Datos del rótulo de envío
create or replace function public.set_order_envio(p_id bigint, p_transportadora text, p_factura text, p_paquetes int, p_obs text)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if not is_admin() then raise exception 'Solo el administrador puede imprimir rótulos.'; end if;
  update orders set transportadora = nullif(left(trim(coalesce(p_transportadora, '')), 60), ''),
         factura_num = nullif(left(trim(coalesce(p_factura, '')), 40), ''),
         paquetes = least(greatest(coalesce(p_paquetes, 1), 1), 50),
         obs_envio = nullif(left(trim(coalesce(p_obs, '')), 120), '')
  where id = p_id;
  if not found then raise exception 'El pedido no existe.'; end if;
end;
$$;

-- Lo que ve el cliente en su seguimiento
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
                'novedad_qty', i.novedad_qty, 'novedad_motivo', i.novedad_motivo) order by i.id), '[]'::jsonb)
              from order_items i where i.order_id = o.id))
  from orders o cross join settings s
  where s.id = 1 and length(coalesce(p_token, '')) >= 16 and o.token = p_token;
$$;

grant execute on function set_order_novedad(bigint, int, text, text) to authenticated;
grant execute on function set_order_envio(bigint, text, text, int, text) to authenticated;
revoke execute on function set_order_novedad(bigint, int, text, text) from public, anon;
revoke execute on function set_order_envio(bigint, text, text, int, text) from public, anon;
