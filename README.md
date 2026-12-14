# JK2M Repuestos — tienda online

## Qué hace

**Para el cliente:** catálogo por páginas con búsqueda sin tildes y por varias
palabras (escribir un código exacto abre la ficha), fichas de categoría,
productos destacados primero, ficha de cada producto con enlace propio para
compartir y productos relacionados, carrito que revisa precio y disponibilidad
antes de pedir, pedido con tipo de entrega (recoger, domicilio o envío
nacional), forma de pago y nota, botón para enviar el pedido por WhatsApp a la
tienda, página de estado del pedido y "Mis pedidos". Se puede instalar en el
celular como app.

**Para el administrador:** pedidos con estados (pendiente, confirmado,
entregado, cancelado); confirmar descuenta el stock y cancelar lo devuelve; los
pendientes apartan las unidades durante las horas que se configuren. Exportar
pedidos a Excel, configuración de la tienda (nombre, WhatsApp, medios de pago,
domicilio/envío, abrir o cerrar la tienda), destacados, filtro de productos
sin foto, mover las fotos a Storage, y **carga masiva** (pestaña "Carga masiva",
igual que en Moto Speed): una fila por producto con Código, Nombre, Categoría,
Marca, Compatible con, Descripción, Precio, Existencias, Destacado y En tienda.
Cada fila se acepta o se rechaza con su motivo (con Excel de rechazadas), lo que
va vacío no se toca, se aceptan .csv, el Excel de Stocka y el formato anterior, y
las fotos se suben en bloque con un ZIP (cada foto con el código del producto).

**Base de datos:** el servidor valida el stock, calcula los precios con el
descuento del cliente, limita pedidos seguidos y rechaza robots. Una tarea de
GitHub (`.github/workflows/supabase-activo.yml`) consulta Supabase cada 3 días
para que el plan gratuito no pause el proyecto.

## Actualizar una tienda que ya está funcionando

En Supabase, **SQL Editor → New query**, pega `supabase/migracion_tienda_v2.sql`
y dale **Run** (se puede correr más de una vez); después haz lo mismo con
`supabase/migracion_productos_v3.sql` luego `supabase/migracion_vendedores_v4.sql` `supabase/migracion_usuarios_v5.sql` `supabase/migracion_precios_v6.sql` `supabase/migracion_credito_v7.sql` `supabase/migracion_vendedor_v8.sql` `supabase/migracion_vendedor_v8b.sql` y `supabase/migracion_vendedor_v8c.sql`. Luego publica el sitio en
Render. Después, en el panel: **Configuración** (pon el WhatsApp y los medios
de pago) y en **Productos** el botón **Mover fotos a Storage**.

---


Sitio estático (HTML/CSS/JS, sin build) + Supabase como base de datos,
autenticación y almacenamiento de imágenes. Desplegable gratis en Render.

Incluye el catálogo real de JK2M: 54 categorías y ~900 productos con sus
precios de octubre, y ~390 con foto ya emparejada desde el catálogo en PDF.

## 1. Crear el proyecto en Supabase

1. Entra a https://supabase.com, crea una cuenta y un proyecto nuevo (gratis).
2. Ve a **Project Settings → API** y copia:
   - `Project URL`
   - `anon public` key
3. Ve a **SQL Editor → New query**, pega el contenido de `supabase/schema.sql`
   y ejecútalo. Crea las tablas, la seguridad (RLS) y el bucket de imágenes.
   Luego corre, en este orden, `supabase/migracion_pedidos.sql`,
   `supabase/migracion_seguridad_perfiles.sql`, `supabase/migracion_tienda_v2.sql` y
   `supabase/migracion_productos_v3.sql` luego `supabase/migracion_vendedores_v4.sql` `supabase/migracion_usuarios_v5.sql` `supabase/migracion_precios_v6.sql` `supabase/migracion_credito_v7.sql` `supabase/migracion_vendedor_v8.sql` `supabase/migracion_vendedor_v8b.sql` y `supabase/migracion_vendedor_v8c.sql`.
4. En una nueva consulta, pega y ejecuta `supabase/seed.sql`. Esto carga los
   ~900 productos reales con sus precios y fotos. El archivo pesa ~1.5 MB:
   si el editor web se siente lento, también puedes correrlo con:
   ```
   psql "postgresql://postgres:TU-PASSWORD@db.TU-PROYECTO.supabase.co:5432/postgres" -f supabase/seed.sql
   ```
   (la cadena de conexión está en Project Settings → Database).
5. En **Authentication → Providers → Email**, si quieres que los clientes
   puedan entrar inmediatamente después de registrarse (sin confirmar
   correo), desactiva "Confirm email". Si lo dejas activado, el cliente
   deberá confirmar su correo antes de poder iniciar sesión.

## 2. Configurar el frontend con tu proyecto

1. Dentro de `public/`, copia `config.example.js` como `config.js`.
2. Edita `public/config.js` y pon tu `Project URL` y tu `anon key`.
   (La anon key es pública por diseño — lo que la protege es la seguridad
   a nivel de fila que ya quedó configurada en `schema.sql`.)
3. `config.js` está en `.gitignore` para que no subas credenciales por
   accidente a un repo público; si tu repo es privado puedes quitarlo del
   `.gitignore` y commitearlo para que Render lo sirva tal cual.

## 3. Volverte administrador

1. Despliega el sitio (paso 4) o ábrelo localmente (`index.html` con
   Live Server, por ejemplo).
2. Crea tu cuenta normal desde el botón **Ingresar → Crear cuenta**.
3. En Supabase, **SQL Editor**, corre (cambia el correo):
   ```sql
   update profiles set is_admin = true where email = 'tu-correo@ejemplo.com';
   ```
4. Vuelve a entrar en el sitio con esa cuenta: ahora verás el panel de
   administración (productos, categorías, clientes, pedidos e importar
   lista de precios en Excel).

## 4. Desplegar en Render

1. Sube esta carpeta a un repositorio de GitHub (ver sección siguiente).
2. En https://render.com, **New → Static Site**, conecta el repositorio.
3. Configuración:
   - **Build command:** (déjalo vacío, o `echo "no build"`)
   - **Publish directory:** `public`
4. Despliega. Render te da una URL (`https://tu-sitio.onrender.com`).
5. Si no commiteaste `public/config.js`, edítalo directo desde GitHub (o
   quítalo del `.gitignore` y haz commit) antes de desplegar, para que la
   tienda apunte a tu proyecto de Supabase.

También incluyo `render.yaml` por si prefieres usar un "Blueprint" de Render
para crear el servicio automáticamente.

## 5. Subir esto a un repositorio

Desde esta misma carpeta:
```bash
git init
git add .
git commit -m "Tienda MotoRepuestos: frontend + esquema Supabase"
git branch -M main
git remote add origin https://github.com/TU-USUARIO/TU-REPO.git
git push -u origin main
```

## Estructura del proyecto

```
supabase/
  schema.sql   → tablas, seguridad (RLS) y bucket de imágenes
  seed.sql     → catálogo real (categorías + ~900 productos + ~390 fotos)
public/
  index.html   → estructura de la tienda
  styles.css   → estilos
  app.js       → toda la lógica (catálogo, cuentas, precios, carrito, admin)
  config.example.js → plantilla de credenciales (copiar como config.js)
render.yaml    → definición opcional para desplegar en Render
```

## Cómo funciona el precio por cliente

Cada cliente tiene un perfil con `tipo` (texto libre, ej. "Mayorista") y
`pct` (% de descuento sobre el precio base). Ambos son editables a mano por
el administrador desde **Panel de administración → Clientes** — no hay
topes automáticos por monto de compra, tal como se definió. Un visitante
sin cuenta siempre ve el precio base.

## Actualizar precios cada mes

Desde **Panel de administración → Productos → Importar lista de precios
(Excel)**, sube el archivo con las columnas `Producto, Código, Precio`
(mismo formato que la lista de octubre). El sistema:
- Actualiza el precio de los productos que coincidan por código.
- Crea como nuevos los códigos que no existan todavía.
- Si aparece una categoría nueva, la crea.

## Límites conocidos de este primer corte

- Cerca del 43% de los productos no trae foto todavía (el PDF del catálogo
  no cubre el 100% de los códigos de la lista de precios); se suben una por
  una desde "Editar producto".
- "Eliminar" a un cliente en el panel de administración borra su perfil de
  precios, no su cuenta de acceso (eso se hace desde el dashboard de
  Supabase, en Authentication → Users, si además quieres revocarle el
  acceso por completo).
- El carrito vive en el navegador de cada visitante (no se guarda en la
  base de datos hasta que confirma el pedido).


## Vendedores, descuentos y totalizador (v4)

- **Vendedores**: el admin los crea en Panel → Vendedores (cédula, nombre y clave). El vendedor entra en
  «Ingresar» con su cédula, ve los precios de catálogo y registra pedidos a nombre del cliente.
- **Cliente**: se busca por cédula/NIT, teléfono o nombre; si no existe se crea ahí mismo. Muestra sus
  pedidos, lo comprado y «Suele comprar» para volver a ofrecérselo. Cada pedido (tienda o vendedor) alimenta la ficha.
- **Descuentos**: % para todo el pedido y % propio por producto (excepciones), con tope configurable.
  La escala de compra (Configuración) solo sugiere el %; el catálogo siempre muestra el precio de catálogo.
- **Totalizador**: precio de catálogo, % y precio con descuento por producto; se imprime en hoja carta/PDF,
  en tirilla de 80 mm, como imagen o se envía por WhatsApp al cliente. Incluye el aviso de pronto pago.
- **Purgar catálogo** (Configuración → Zona de peligro): borra productos y fotos para recargar desde cero,
  conservando las categorías que se marquen. Pedidos y clientes no se borran.

## Usuarios (v5)

- **Visitante**: compra sin cuenta. **Cliente registrado**: correo y contraseña; ve siempre el precio de catálogo.
  Su % (Panel → Clientes) es solo una **sugerencia** que le aparece al vendedor (se enlaza por la cédula/NIT).
- **Vendedor**: entra con cédula; Panel → Vendedores. **Administrador**: solo por SQL (`is_admin`).
- Las cuentas de clientes y vendedores se **desactivan** (no pueden entrar) en lugar de borrarse.

## Precios solo con cuenta (v6)

- Sin sesión se ve el catálogo (fotos, nombres, disponibles) pero **no los precios** ni se pueden hacer pedidos.
  Se activa o desactiva en Configuración → "Precios solo para clientes con cuenta".
- La tabla `products` solo la lee el admin; la tienda usa `catalog_page` y `products_by_ids`, que ocultan el
  precio a quien no tiene sesión, y `create_order` rechaza pedidos sin cuenta.

## Crédito y roles (v7)

- Sin sesión tampoco se ven las existencias.
- Pedido del vendedor con **condición de pago**: contado o crédito a 15, 30 o 45 días (sale en el totalizador con la fecha de vencimiento, en Pedidos y en el Excel).
- El **vendedor solo ve el catálogo y hace pedidos**; el historial de pedidos de vendedores es del administrador.
- En Panel → Vendedores se puede crear un usuario con **acceso total de administrador** que entra con su cédula.
- `supabase/reiniciar_pedidos.sql` borra todos los pedidos y deja el contador en 1 (para arrancar en limpio).

## Vendedor del pedido y forma de pago (v8)

- En el pedido, **Vendedor**: el vendedor queda fijo; el administrador elige a qué vendedor se le carga.
- **Escribir nombre…** (solo el administrador, v8b): para vendedores que no usan la app, se escribe su nombre a mano; la app recuerda los nombres ya usados. El vendedor no ve esta opción y la base de datos lo rechaza si lo intenta.
- **Cambiar vendedor** (solo el administrador, v8c): en Panel → Pedidos, cada pedido tiene el botón para cambiar o asignar el vendedor después de registrado; el totalizador sale con el nombre nuevo.
- **Mi cuenta** (v8d): el administrador cambia su clave (dos veces, con ojito) y su correo de entrada al instante, confirmando con la clave actual. Los demás usuarios ven "Contraseña" con el cambio de clave.
- **Mostrador** (v8e): en Panel → Vendedores, tipo "Mostrador (solo consulta)". Entra con un usuario (ej. tiger) y clave; ve el catálogo con precio de catálogo + 30 % (redondeado a la centena, calculado en la base de datos) y no puede hacer pedidos.
- **Seguimiento por pasos, novedades y rótulo** (v8f): Recibido → Facturado (descuenta inventario) → En alistamiento → Empacado → Despachado/Listo para recoger → Entregado, con botón "Siguiente paso", "Paso anterior", fechas e historial (quién y cuándo). "⚠ Novedad" marca unidades que no salieron (Agotado / Error en existencias corrigen el inventario; Cliente no lo quiso las devuelve); el totalizador muestra lo despachado y aparte lo no despachado. "🏷 Rótulo" (desde Empacado) imprime la guía de envío, uno por paquete, dos por hoja carta; los datos de quien envía están en Configuración.
- **Mostrador ÷ 0,7** (v8g): el precio de mostrador ya no es catálogo × 1,3 sino catálogo ÷ 0,7 (porcentaje financiero, redondeado a la centena): al aplicarle un 30 % de descuento vuelve al precio de catálogo.
- **Forma de pago** única: Contado, Crédito 15, 30 o 45 días.
- **Dirección** del cliente en el formulario: se guarda en su ficha, sale en el totalizador y se usa para el domicilio.
