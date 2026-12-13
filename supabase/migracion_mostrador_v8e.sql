-- ════════════════════════════════════════════════════════════════════════
-- JK2M — Migración v8e: usuario de MOSTRADOR (solo consulta)
-- Correr DESPUÉS de migracion_cuenta_v8d.sql. Se puede correr más de una vez.
--  · El administrador lo crea en Panel → Vendedores → Tipo "Mostrador".
--  · Entra con un usuario (ej. tiger) o una cédula, y la clave.
--  · Ve el catálogo con el precio de catálogo + 30 % (redondeado a la centena). No puede hacer pedidos.
-- ════════════════════════════════════════════════════════════════════════

alter table profiles drop constraint if exists profiles_rol_check;
alter table profiles add constraint profiles_rol_check check (rol in ('cliente', 'vendedor', 'mostrador'));

create or replace function public.es_mostrador()
returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce((select p.rol = 'mostrador' and not p.is_admin from public.profiles p where p.id = auth.uid()), false);
$$;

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
  v_mos boolean := es_mostrador();
begin
  select mostrar_agotados into v_agotados from settings where id = 1;
  v_agotados := coalesce(v_agotados, true);
  v_words := array_remove(regexp_split_to_array(norm_text(trim(coalesce(p_q, ''))), '\s+'), '');
  v_words := v_words[1:6];

  with r as (select * from reserved_qty()),
  vis as (
    select p.id, p.name, p.code, p.category, case when v_ver then (case when v_mos then round(p.price * 1.3, -2) else p.price end) end as price, p.image_url, p.featured, p.marca, p.compatibilidad,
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
      'id', p.id, 'name', p.name, 'code', p.code, 'category', p.category, 'price', case when puede_ver_precios() then (case when es_mostrador() then round(p.price * 1.3, -2) else p.price end) end,
      'image_url', p.image_url, 'featured', p.featured,
      'marca', p.marca, 'compatibilidad', p.compatibilidad, 'descripcion', p.descripcion,
      'disponible', case when puede_ver_precios() then greatest(p.stock - coalesce(r.qty, 0), 0)::int end)), '[]'::jsonb)
  from products p left join reserved_qty() r on r.product_id = p.id
  where p.id = any (p_ids[1:100]) and p.en_tienda;
$$;


-- El mostrador solo consulta: ningún pedido puede salir de esa cuenta
create or replace function public.orders_no_mostrador()
returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if es_mostrador() then raise exception 'El usuario de mostrador es solo de consulta: no puede hacer pedidos.'; end if;
  return new;
end;
$$;
drop trigger if exists orders_no_mostrador on orders;
create trigger orders_no_mostrador before insert on orders for each row execute function orders_no_mostrador();

drop function if exists public.crear_vendedor(text, text, text, boolean);
create or replace function public.crear_vendedor(p_cedula text, p_nombre text, p_clave text, p_admin boolean default false, p_tipo text default null)
returns uuid
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_tipo  text := case when coalesce(p_tipo, '') in ('vendedor', 'admin', 'mostrador') then p_tipo when p_admin then 'admin' else 'vendedor' end;
  v_ced   text;
  v_email text;
  v_id    uuid;
begin
  if not is_admin() then raise exception 'Solo el administrador puede crear usuarios.'; end if;
  if v_tipo = 'mostrador' then
    v_ced := lower(regexp_replace(translate(coalesce(p_cedula, ''), 'ÁÉÍÓÚÜÑáéíóúüñ', 'AEIOUUNaeiouun'), '[^A-Za-z0-9]', '', 'g'));
    if length(v_ced) < 3 or length(v_ced) > 20 then raise exception 'El usuario debe tener entre 3 y 20 letras o números (ej. tiger).'; end if;
  else
    v_ced := regexp_replace(coalesce(p_cedula, ''), '[^0-9]', '', 'g');
    if length(v_ced) < 5 or length(v_ced) > 15 then raise exception 'La cédula debe tener entre 5 y 15 dígitos.'; end if;
  end if;
  if length(trim(coalesce(p_nombre, ''))) < 3 then raise exception 'Escribe el nombre.'; end if;
  if length(coalesce(p_clave, '')) < 6 then raise exception 'La clave debe tener mínimo 6 caracteres.'; end if;
  v_email := v_ced || '@vendedores.jk2m.com';
  if exists (select 1 from auth.users where lower(email) = v_email) then
    raise exception 'Ya existe un usuario con %.', v_ced;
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
  update profiles set rol = case when v_tipo = 'mostrador' then 'mostrador' else 'vendedor' end,
         nombre = trim(p_nombre), cedula = v_ced, activo = true,
         tipo = case v_tipo when 'admin' then 'Administrador' when 'mostrador' then 'Mostrador' else 'Vendedor' end,
         pct = 0, is_admin = (v_tipo = 'admin')
  where id = v_id;
  return v_id;
end;
$$;
grant execute on function crear_vendedor(text, text, text, boolean, text) to authenticated;
revoke execute on function crear_vendedor(text, text, text, boolean, text) from public, anon;

create or replace function public.clave_vendedor(p_id uuid, p_clave text)
returns void
language plpgsql
security definer
set search_path = public, extensions
as $$
begin
  if not is_admin() then raise exception 'Solo el administrador puede cambiar claves.'; end if;
  if length(coalesce(p_clave, '')) < 6 then raise exception 'La clave debe tener mínimo 6 caracteres.'; end if;
  if not exists (select 1 from profiles where id = p_id and rol in ('vendedor', 'mostrador')) then raise exception 'Ese usuario no existe.'; end if;
  update auth.users set encrypted_password = extensions.crypt(p_clave, extensions.gen_salt('bf')), updated_at = now()
  where id = p_id;
end;
$$;

create or replace function public.activar_vendedor(p_id uuid, p_activo boolean)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if not is_admin() then raise exception 'Solo el administrador puede hacer esto.'; end if;
  update profiles set activo = p_activo where id = p_id and rol in ('vendedor', 'mostrador');
  update auth.users set banned_until = case when p_activo then null else 'infinity'::timestamptz end
  where id = p_id and exists (select 1 from profiles where id = p_id and rol in ('vendedor', 'mostrador'));
end;
$$;
