update products set name = upper(regexp_replace(trim(name), '\s+', ' ', 'g')), descripcion = upper(descripcion);

select count(*) as productos, count(*) filter (where name <> upper(name)) as sin_mayuscula from products;
