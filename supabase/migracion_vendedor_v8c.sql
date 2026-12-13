-- ════════════════════════════════════════════════════════════════════════
-- JK2M — Migración v8c: el administrador cambia el vendedor de un pedido ya registrado
-- Correr DESPUÉS de migracion_vendedor_v8b.sql. Se puede correr más de una vez.
-- ════════════════════════════════════════════════════════════════════════

create or replace function public.set_order_vendedor(p_id bigint, p_vendedor uuid default null, p_nombre text default null)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_p    profiles%rowtype;
  v_id   uuid;
  v_nom  text;
begin
  if not is_admin() then raise exception 'Solo el administrador puede cambiar el vendedor del pedido.'; end if;
  perform 1 from orders where id = p_id;
  if not found then raise exception 'El pedido no existe.'; end if;
  if p_vendedor is not null then
    select * into v_p from profiles where id = p_vendedor and (is_admin or (rol = 'vendedor' and activo));
    if v_p.id is null then raise exception 'El vendedor elegido no existe o está desactivado.'; end if;
    v_id := v_p.id;
    v_nom := coalesce(v_p.nombre, split_part(v_p.email, '@', 1));
  else
    -- Vendedor que no usa la app: nombre escrito a mano
    if length(trim(coalesce(p_nombre, ''))) < 3 then raise exception 'Escribe el nombre del vendedor.'; end if;
    v_id := auth.uid();
    v_nom := left(trim(p_nombre), 80);
  end if;
  update orders set vendedor_id = v_id, vendedor_nombre = v_nom where id = p_id;
  return v_nom;
end;
$$;

grant execute on function set_order_vendedor(bigint, uuid, text) to authenticated;
revoke execute on function set_order_vendedor(bigint, uuid, text) from public, anon;
