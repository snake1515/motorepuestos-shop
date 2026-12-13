-- ════════════════════════════════════════════════════════════════════════
-- JK2M — Migración v8d: "Mi cuenta" del administrador
-- Cambia el correo de entrada al instante, pidiendo la clave actual. Se puede correr más de una vez.
-- ════════════════════════════════════════════════════════════════════════

create or replace function public.admin_cambiar_correo(p_clave text, p_correo text)
returns text
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_uid   uuid := auth.uid();
  v_hash  text;
  v_nuevo text := lower(trim(coalesce(p_correo, '')));
begin
  if v_uid is null or not is_admin() then raise exception 'Solo el administrador puede cambiar su correo aquí.'; end if;
  if v_nuevo !~ '^[^@\s]+@[^@\s]+\.[a-z]{2,}$' then raise exception 'Escribe un correo válido.'; end if;
  if v_nuevo like '%@vendedores.jk2m.com' then raise exception 'Ese tipo de correo es solo para vendedores.'; end if;
  select encrypted_password into v_hash from auth.users where id = v_uid;
  if v_hash is null or v_hash = '' or extensions.crypt(coalesce(p_clave, ''), v_hash) <> v_hash then
    raise exception 'La clave actual no es correcta.';
  end if;
  if exists (select 1 from auth.users where lower(email) = v_nuevo and id <> v_uid) then
    raise exception 'Ese correo ya lo usa otra cuenta.';
  end if;
  update auth.users set email = v_nuevo, email_change = '', email_change_token_new = '', email_change_token_current = '', updated_at = now() where id = v_uid;
  update auth.identities set identity_data = identity_data || jsonb_build_object('email', v_nuevo), updated_at = now() where user_id = v_uid and provider = 'email';
  update profiles set email = v_nuevo where id = v_uid;
  return v_nuevo;
end;
$$;

grant execute on function admin_cambiar_correo(text, text) to authenticated;
revoke execute on function admin_cambiar_correo(text, text) from public, anon;
