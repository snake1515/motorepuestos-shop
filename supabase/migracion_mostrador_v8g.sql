-- ════════════════════════════════════════════════════════════════════════
-- JK2M — Migración v8g: precio de MOSTRADOR con porcentaje financiero
-- Antes: precio de catálogo × 1,3. Ahora: precio de catálogo ÷ 0,7 (redondeado a la centena),
-- para que al aplicarle un 30 % de descuento vuelva al precio de catálogo.
-- Correr DESPUÉS de migracion_seguimiento_v8f.sql. Se puede correr más de una vez.
-- ════════════════════════════════════════════════════════════════════════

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
    select p.id, p.name, p.code, p.category, case when v_ver then (case when v_mos then round(p.price / 0.7, -2) else p.price end) end as price, p.image_url, p.featured, p.marca, p.compatibilidad,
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
      'id', p.id, 'name', p.name, 'code', p.code, 'category', p.category, 'price', case when puede_ver_precios() then (case when es_mostrador() then round(p.price / 0.7, -2) else p.price end) end,
      'image_url', p.image_url, 'featured', p.featured,
      'marca', p.marca, 'compatibilidad', p.compatibilidad, 'descripcion', p.descripcion,
      'disponible', case when puede_ver_precios() then greatest(p.stock - coalesce(r.qty, 0), 0)::int end)), '[]'::jsonb)
  from products p left join reserved_qty() r on r.product_id = p.id
  where p.id = any (p_ids[1:100]) and p.en_tienda;
$$;


