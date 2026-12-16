// JK2M Repuestos — lógica de la tienda contra Supabase (DB + Auth + Storage).
// El carrito y "Mis pedidos" viven en localStorage (son de este dispositivo);
// catálogo, cuentas, pedidos y configuración viven en Supabase.

const sb = window.supabase.createClient(window.SUPABASE_CONFIG.url, window.SUPABASE_CONFIG.anonKey);

const CART_KEY = 'eshop_cart';
const MY_ORDERS_KEY = 'jk2m_mis_pedidos';
const PAGE_SIZE = 24;
function lsGet(k, d){ try{ const v = JSON.parse(localStorage.getItem(k)); return v == null ? d : v; }catch(e){ return d; } }
function lsSet(k, v){ try{ localStorage.setItem(k, JSON.stringify(v)); }catch(e){} }
// Cada línea del carrito guarda una copia del producto (nombre, código, precio, foto)
// para poder mostrarlo sin tener todo el catálogo cargado.
function loadCart(){ const c = lsGet(CART_KEY, []); return Array.isArray(c) ? c.filter(x => x && x.id && x.qty > 0) : []; }
function saveCart(c){ lsSet(CART_KEY, c); }

const DEFAULT_SETTINGS = {
  store_name: 'JK2M Repuestos', whatsapp: '', mensaje: '', tienda_abierta: true,
  mensaje_cerrada: 'La tienda en línea está cerrada en este momento. Escríbenos por WhatsApp.',
  mostrar_agotados: true, reserva_horas: 48, domicilio: true, envio_nacional: true, medios_pago: [],
  escalas: [], desc_max: 30, pronto_pago_pct: 5, pronto_pago_dias: 5, precios_privados: true,
};

let state = {
  settings: { ...DEFAULT_SETTINGS },
  categories: [],      // tabla categories (panel)
  chipCats: [],        // categorías con productos (fichas de la tienda)
  profile: null,       // perfil del usuario logueado (tipo, pct, is_admin)
  curCat: 'Todos',
  search: '',
  sort: 'default',
  items: [], total: 0, page: 1, loading: false, loadError: null,
  cache: new Map(),    // id → producto visto (catálogo, ficha, carrito)
  view: 'shop',
  adminTab: 'prod',
  adminProducts: [], adminLoaded: false, adminSearch: '', adminFilter: 'todos',
  orders: [], ordersFilter: 'pendiente', ordersCounts: {}, ordersMore: false,
  editId: null, imgFile: null,
  qtyId: null, qty: 1,
};

function fmt(n){ return '$' + Math.round(Number(n) || 0).toLocaleString('es-CO'); }
// Escapa texto que viene de la base de datos antes de meterlo en innerHTML (evita XSS)
function esc(s){ return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
function norm(s){ return String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, ''); }
function toTitle(s){
  const small=['de','del','la','las','el','los','y','en','a','con'];
  return (s||'').toString().trim().split(/\s+/).map((w,i)=>{
    const lw=w.toLowerCase();
    return (i>0 && small.includes(lw)) ? lw : (lw.charAt(0).toUpperCase()+lw.slice(1));
  }).join(' ');
}
// El catálogo muestra siempre el precio de catálogo (los descuentos los pone el vendedor)
function priceFor(base){ return Number(base) || 0; }
// Precios solo con cuenta (Configuración → "Precios solo para clientes con cuenta")
function canSeePrices(){ return !state.settings.precios_privados || !!(state.profile && (state.profile.is_admin || state.profile.activo !== false)); }
const LOCK_TXT = '🔒 Ingresa para ver precio y existencias';
function openLogin(texto){
  switchAuth('login'); openModal('authModal');
  document.getElementById('authMsg').innerHTML = `<div class="msg warn">${esc(texto || 'Ingresa o crea tu cuenta para ver los precios y hacer pedidos.')}</div>`;
}
function isAdmin(){ return !!(state.profile && state.profile.is_admin); }
// Mostrador: solo consulta, ve el precio de catálogo ÷ 0,7 (lo calcula la base de datos)
function isMostrador(){ return !!(state.profile && state.profile.rol === 'mostrador' && !state.profile.is_admin); }
function storeName(){ return state.settings.store_name || 'JK2M Repuestos'; }
function storeOpen(){ return state.settings.tienda_abierta !== false; }
function remember(p){ if(p && p.id) state.cache.set(p.id, p); return p; }
function siteUrl(){ return location.origin + location.pathname; }
// Número del negocio en formato internacional (57 + celular)
function waNumber(n){
  const d = String(n || '').replace(/\D/g, '');
  if(!d) return '';
  return d.length === 10 ? '57' + d : d;
}
function waLink(num, text){ const n = waNumber(num); return n ? 'https://wa.me/' + n + '?text=' + encodeURIComponent(text) : ''; }
const ENTREGAS = { recoger: 'Recojo en el local', domicilio: 'Domicilio', envio: 'Envío nacional' };
function entregaTexto(o){
  const base = ENTREGAS[o.entrega] || 'Recojo en el local';
  return o.entrega && o.entrega !== 'recoger' ? base + ' — ' + [o.direccion, o.ciudad].filter(Boolean).join(', ') : base;
}
function mediosPago(){ return Array.isArray(state.settings.medios_pago) ? state.settings.medios_pago.filter(m => m && m.nombre) : []; }
function payBoxHtml(){
  const ms = mediosPago();
  if(!ms.length) return '';
  return `<div class="paybox"><b>Medios de pago</b>${ms.map(m => `<div><span>${esc(m.nombre)}</span>${m.detalle ? `<span class="pd">${esc(m.detalle)}</span>` : ''}</div>`).join('')}<small>Paga cuando te confirmemos la disponibilidad por WhatsApp.</small></div>`;
}

function closeModal(id){
  document.getElementById(id).classList.remove('show');
  if((id === 'qtyModal' && location.hash.startsWith('#p-')) || (id === 'orderModal' && location.hash.startsWith('#pedido-'))){
    history.replaceState(null, '', location.pathname + location.search);
  }
}
function openModal(id){ document.getElementById(id).classList.add('show'); }

// ───────────────────────────── Carga de datos ─────────────────────────
function friendlyError(err){
  const m = (err && (err.message || err.details || String(err))) || 'Error desconocido';
  if(/Could not find the function|PGRST202|schema cache/i.test(m)) return 'La tienda se está actualizando. Vuelve a intentarlo en unos minutos.';
  if(/Failed to fetch|NetworkError|fetch/i.test(m)) return 'No hay conexión con el servidor. Revisa tu internet y recarga la página.';
  return m;
}

async function loadSettings(){
  try{
    const { data, error } = await sb.from('settings').select('*').eq('id', 1).maybeSingle();
    if(!error && data) state.settings = { ...DEFAULT_SETTINGS, ...data };
  }catch(e){ /* sin configuración: valores por defecto */ }
}

async function loadCategories(){
  try{
    const [{ data: cats }, { data: chips }] = await Promise.all([
      sb.from('categories').select('name').order('name'),
      sb.rpc('category_list'),
    ]);
    state.categories = (cats || []).map(c => c.name);
    state.chipCats = Array.isArray(chips) ? chips : state.categories;
  }catch(e){ /* las fichas quedan vacías */ }
}

let catSeq = 0;
async function loadPage(append, fromSearch){
  const seq = ++catSeq;
  const page = append ? state.page + 1 : 1;
  state.loading = true; renderMore();
  let res;
  try{
    res = await sb.rpc('catalog_page', {
      p_q: state.search, p_cat: state.curCat === 'Todos' ? null : state.curCat,
      p_sort: state.sort === 'default' ? '' : state.sort, p_page: page, p_size: PAGE_SIZE,
    });
  }catch(err){ res = { data: null, error: err }; }
  if(seq !== catSeq) return;               // llegó una búsqueda más nueva
  state.loading = false;
  if(res.error || !res.data){
    state.loadError = friendlyError(res.error);
    if(!append){ state.items = []; state.total = 0; }
    renderGrid(); return;
  }
  state.loadError = null;
  const items = (res.data.items || []).map(remember);
  state.items = append ? state.items.concat(items) : items;
  state.total = res.data.total || 0;
  state.page = page;
  renderGrid();
  // Código exacto (ej. JKM210333): abre directo la ficha del producto
  const q = state.search.trim().toLowerCase();
  if(fromSearch && !append && q && items.length === 1 && items[0].code && items[0].code.toLowerCase() === q) openProduct(items[0].id);
}

async function fetchProducts(ids){
  ids = [...new Set(ids)].filter(Boolean);
  if(!ids.length) return [];
  const { data, error } = await sb.rpc('products_by_ids', { p_ids: ids });
  if(error) throw error;
  return (data || []).map(remember);
}

async function loadProfile(){
  const { data:{ session } } = await sb.auth.getSession();
  if(!session){ state.profile = null; return; }
  const { data, error } = await sb.from('profiles').select('*').eq('id', session.user.id).single();
  state.profile = error ? null : data;
  if(state.profile && !state.profile.is_admin && state.profile.activo === false){ await sb.auth.signOut(); state.profile = null; }
}

// ───────────────────────────── Render ──────────────────────────────────
function renderCatSelect(){
  const cats = ['Todos', ...state.chipCats];
  document.getElementById('catChips').innerHTML = cats.map((c,i)=>
    `<button class="chip ${c===state.curCat?'active':''}" onclick="setCatIdx(${i})" aria-pressed="${c===state.curCat}">${esc(c)}</button>`).join('');
  const act = document.querySelector('#catChips .chip.active');
  if(act && act.scrollIntoView) act.scrollIntoView({ block: 'nearest', inline: 'center' });
  document.getElementById('catTitle').textContent = state.search ? 'Resultados' : (state.curCat==='Todos' ? 'Catálogo' : state.curCat);
}
function setCat(c){ state.curCat = c; state.view = 'shop'; render(); loadPage(false); }
function setCatIdx(i){ setCat(['Todos', ...state.chipCats][i] || 'Todos'); window.scrollTo({ top: 0, behavior: 'smooth' }); }
let searchTimer = null;
function onSearch(v){
  state.search = v.trim();
  clearTimeout(searchTimer);
  searchTimer = setTimeout(()=>{ render(); loadPage(false, true); }, 280);
}
function onSortChange(v){ state.sort = v; loadPage(false); }

const NO_IMG = '<span class="noimg"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" aria-hidden="true"><path d="M4 8h3l1.5-2h7L17 8h3v11H4z"/><circle cx="12" cy="13.5" r="3.5"/></svg>Sin foto</span>';

function cardHtml(p){
  const fp = priceFor(p.price);
  const showBase = state.profile && fp !== Number(p.price);
  const out = (p.disponible || 0) < 1;
  const enCarro = inCartQty(p.id);
  return `<article class="card${enCarro ? ' added' : ''}">
    <button class="thumb" onclick="openProduct(${p.id})" aria-label="Ver ${esc(p.name)}">${p.featured ? '<span class="feat">Destacado</span>' : ''}${p.image_url ? `<img src="${esc(p.image_url)}" loading="lazy" alt="">` : NO_IMG}${enCarro ? `<span class="added-band">✓ En el carro · ${enCarro} und</span>` : ''}</button>
    <div class="card-body">
      ${p.code ? `<span class="code">${esc(p.code)}</span>` : ''}
      <h3 class="pname" onclick="openProduct(${p.id})">${esc(p.name)}</h3>
      <div class="cat-tag">${esc(p.category)}${p.marca ? ' · ' + esc(p.marca) : ''}</div>
      ${canSeePrices() ? `<div class="price-row"><span class="price">${fmt(fp)}</span>${showBase && !isMostrador() ? `<span class="price-base">${fmt(p.price)}</span>` : ''}${isMostrador() ? '<span class="mos-tag">Mostrador</span>' : ''}</div>`
        : `<button class="price-lock" onclick="openLogin()">${LOCK_TXT}</button>`}
      ${canSeePrices() ? `<div class="stock ${out?'out':''}">${out ? 'Agotado' : p.disponible + (p.disponible===1 ? ' disponible' : ' disponibles')}</div>` : ''}
      ${isMostrador() ? `<button class="btn-outline btn-sm" onclick="openProduct(${p.id})">Ver detalle</button>`
        : enCarro ? `<button class="btn-outline btn-sm in-cart" onclick="openProduct(${p.id})">Cambiar cantidad</button>`
        : !canSeePrices() ? `<button class="btn-outline btn-sm" onclick="openLogin()">Ingresar o crear cuenta</button>`
        : `<button class="btn btn-sm" ${out || !storeOpen() ? 'disabled' : ''} onclick="openProduct(${p.id})">${out ? 'Agotado' : 'Agregar'}</button>`}
    </div></article>`;
}

function renderGrid(){
  const cnt = document.getElementById('resultCount');
  if(cnt) cnt.textContent = state.loadError ? '' : (state.total === 1 ? '1 producto' : state.total.toLocaleString('es-CO') + ' productos');
  const grid = document.getElementById('grid');
  if(state.loadError){
    grid.innerHTML = `<div class="empty">No se pudo cargar el catálogo.<br><small style="opacity:.75">${esc(state.loadError)}</small></div>`;
  } else if(!state.items.length){
    grid.innerHTML = state.loading ? '' : `<div class="empty">No encontramos productos${state.search ? ' para “' + esc(state.search) + '”' : ''}. Prueba con otra palabra o con el código.</div>`;
  } else {
    grid.innerHTML = state.items.map(cardHtml).join('');
  }
  renderMore();
}
function renderMore(){
  const el = document.getElementById('moreWrap');
  if(!el) return;
  const left = state.total - state.items.length;
  if(state.view === 'admin' && isAdmin()){ el.innerHTML = ''; return; }
  if(state.loading && !state.items.length){ el.innerHTML = '<div class="empty">Cargando productos…</div>'; return; }
  el.innerHTML = left > 0 && !state.loadError
    ? `<button class="btn-outline" onclick="loadPage(true)" ${state.loading ? 'disabled' : ''}>${state.loading ? 'Cargando…' : `Ver más productos (${left.toLocaleString('es-CO')} más)`}</button>`
    : '';
}

function renderAcct(){
  const btn = document.getElementById('acctBtn');
  btn.innerHTML = `<span class="acct-label">${state.profile ? esc((isVend() && !isAdmin()) || isMostrador() ? vendName() : state.profile.email.split('@')[0]) + ' · salir' : 'Ingresar'}</span>`;
  document.getElementById('passBtn').style.display = state.profile ? '' : 'none';
  document.getElementById('passBtn').textContent = isAdmin() ? 'Mi cuenta' : 'Contraseña';
  document.querySelectorAll('.cart-btn').forEach(b => b.style.display = isMostrador() ? 'none' : '');
}
async function onAcctClick(){
  if(state.profile){
    await sb.auth.signOut(); state.profile=null; state.view='shop'; state.cache.clear();
    // El pedido en curso es de quien estaba conectado: no se le pasa al siguiente usuario del equipo
    lsSet(VEND_KEY, {}); state.vend = null; state.vendList = null; saveCart([]);
    render(); loadPage(false);
  }
  else openModal('authModal');
}

function renderAdminBar(){
  const bar = document.getElementById('adminBar');
  if(!isVend()){ bar.innerHTML=''; return; }
  const n = loadCart().length;
  // El vendedor solo ve catálogo y hace pedidos; el historial de pedidos es del administrador
  const vend = `${isAdmin() ? '<button class="btn-outline btn-sm" onclick="openMisVentas()">Pedidos de vendedores</button>' : ''}
    <button class="btn btn-sm" onclick="openVendor()">Pedido en curso${n ? ' (' + n + ')' : ''}</button>`;
  bar.innerHTML = isAdmin()
    ? `<div class="row vbar"><span class="badge">Modo administrador</span>
      <button class="btn btn-sm" onclick="toggleAdmin()">${state.view==='admin'?'Volver a la tienda':'Abrir panel de administración'}</button>${state.view==='admin' ? '' : vend}</div>`
    : `<div class="row vbar"><span class="badge">Vendedor · ${esc(vendName())}</span>${vend}</div>`;
}
function toggleAdmin(){
  state.view = state.view==='admin' ? 'shop' : 'admin';
  if(state.view === 'admin' && !state.adminLoaded) loadAdminProducts();
  if(state.view === 'shop') loadPage(false);
  render();
}

function renderClosed(){
  const el = document.getElementById('closedBanner');
  if(storeOpen() || (state.view === 'admin' && isAdmin())){ el.style.display = 'none'; return; }
  const wa = waLink(state.settings.whatsapp, 'Hola ' + storeName() + ', quiero hacer un pedido.');
  el.innerHTML = `<b>Tienda cerrada</b><span>${esc(state.settings.mensaje_cerrada)}</span>${wa ? `<a class="btn btn-sm btn-wa" href="${wa}" target="_blank" rel="noopener">Escribir por WhatsApp</a>` : ''}`;
  el.style.display = '';
}

function render(){
  const admin = state.view==='admin' && isAdmin();
  document.getElementById('grid').style.display = admin ? 'none' : '';
  document.getElementById('toolbar').style.display = admin ? 'none' : '';
  document.getElementById('catChips').style.display = admin ? 'none' : '';
  // La presentación solo se muestra al entrar (sin búsqueda ni categoría elegida)
  document.getElementById('intro').style.display = (admin || state.search || state.curCat!=='Todos') ? 'none' : '';
  document.getElementById('introMsg').textContent = state.settings.mensaje || 'Busca por nombre o por código, arma tu pedido y te confirmamos disponibilidad y pago por WhatsApp.';
  document.getElementById('lockBand').style.display = (!admin && !canSeePrices()) ? '' : 'none';
  document.getElementById('adminPanel').style.display = admin ? 'block' : 'none';
  document.getElementById('moreWrap').style.display = admin ? 'none' : '';
  renderCatSelect(); renderAcct(); renderAdminBar(); renderClosed();
  if(admin) renderAdminPanel(); else renderGrid();
  document.getElementById('cartCount').textContent = loadCart().reduce((s,it)=>s+it.qty,0);
}

// ───────────────────────────── Autenticación ───────────────────────────
function switchAuth(mode){
  document.getElementById('tabLogin').classList.toggle('active', mode==='login');
  document.getElementById('tabReg').classList.toggle('active', mode==='reg');
  document.getElementById('authSubmit').textContent = mode==='login' ? 'Ingresar' : 'Crear cuenta';
  document.getElementById('authSubmit').dataset.mode = mode;
  document.getElementById('authMsg').innerHTML = '';
}

async function submitAuth(){
  let email = document.getElementById('authEmail').value.trim().toLowerCase();
  // Vendedores: entran con la cédula (sin correo)
  // Mostrador: entra con un usuario sin @ (ej. tiger)
  const ced = /^[\d.\s-]+$/.test(email) ? email.replace(/\D/g, '') : !email.includes('@') ? email.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]/g, '') : '';
  const pass = document.getElementById('authPass').value;
  const mode = document.getElementById('authSubmit').dataset.mode || 'login';
  const msg = document.getElementById('authMsg');
  if(!email || !pass){ msg.innerHTML='<div class="msg err">Completa correo (o cédula) y contraseña.</div>'; return; }
  if(ced){
    if(mode === 'reg'){ msg.innerHTML = '<div class="msg err">Las cuentas de vendedor las crea el administrador. Para crear una cuenta de cliente usa un correo.</div>'; return; }
    email = ced + VEND_DOMAIN;
  }
  msg.innerHTML = '<div class="msg" style="background:var(--panel2);color:var(--muted)">Un momento...</div>';
  if(mode==='reg'){
    const { data, error } = await sb.auth.signUp({ email, password: pass });
    if(error){ msg.innerHTML = `<div class="msg err">${esc(error.message)}</div>`; return; }
    if(data.user && !data.session){
      msg.innerHTML = '<div class="msg ok">Cuenta creada. Revisa tu correo para confirmarla y luego ingresa.</div>';
      switchAuth('login');
      return;
    }
    // El perfil lo crea la base de datos (trigger de migracion_seguridad_perfiles.sql).
    msg.innerHTML = '<div class="msg ok">Cuenta creada. El precio que verás depende del tipo de cliente que te asigne la tienda.</div>';
  } else {
    const { error } = await sb.auth.signInWithPassword({ email, password: pass });
    if(error){ msg.innerHTML = `<div class="msg err">${esc(/invalid login|credentials/i.test(error.message) ? (ced ? 'Cédula o clave incorrecta.' : 'Correo o contraseña incorrectos.') : /banned/i.test(error.message) ? 'Esta cuenta está desactivada. Habla con el administrador.' : error.message)}</div>`; return; }
  }
  await loadProfile();
  setTimeout(()=>{ closeModal('authModal'); render(); loadPage(false); }, 500);
}

// Mi cuenta: cambiar clave (todos) y correo de entrada (solo administrador)
function changePass(){
  ['mcPass1','mcPass2','mcClave','mcCorreo'].forEach(id => { const el = document.getElementById(id); el.value = ''; if(el.type === 'text' && id !== 'mcCorreo') el.type = 'password'; });
  document.querySelectorAll('#cuentaModal .eye').forEach(b => { b.innerHTML = OJO; b.setAttribute('aria-label', 'Ver contraseña'); });
  document.getElementById('mcMsg1').innerHTML = ''; document.getElementById('mcMsg2').innerHTML = '';
  document.getElementById('mcCorreoBox').style.display = isAdmin() ? '' : 'none';
  document.getElementById('mcTitle').textContent = isAdmin() ? 'Mi cuenta' : 'Cambiar contraseña';
  document.getElementById('mcActual').textContent = (state.profile && state.profile.email || '').replace(VEND_DOMAIN, ' (cédula)');
  openModal('cuentaModal');
}
const OJO = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>';
const OJO_NO = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 3l18 18M10.6 5.1A10.6 10.6 0 0 1 12 5c6.5 0 10 7 10 7a17 17 0 0 1-3.2 4.2M6.6 6.6C3.9 8.4 2 12 2 12s3.5 7 10 7c1.8 0 3.4-.5 4.8-1.3M9.9 9.9a3 3 0 0 0 4.2 4.2"/></svg>';
function verClave(id, btn){ const el = document.getElementById(id); const ver = el.type === 'password'; el.type = ver ? 'text' : 'password'; btn.innerHTML = ver ? OJO_NO : OJO; btn.setAttribute('aria-label', ver ? 'Ocultar contraseña' : 'Ver contraseña'); }
async function guardarClave(){
  const a = document.getElementById('mcPass1').value, b = document.getElementById('mcPass2').value, msg = document.getElementById('mcMsg1');
  const err = t => msg.innerHTML = `<div class="msg err">${t}</div>`;
  if(a.length < 6) return err('La contraseña debe tener mínimo 6 caracteres.');
  if(a !== b) return err('Las dos contraseñas no coinciden. Escríbalas otra vez.');
  const btn = document.getElementById('mcBtn1'); btn.disabled = true;
  const { error } = await sb.auth.updateUser({ password: a });
  btn.disabled = false;
  if(error) return err('No se pudo cambiar: ' + esc(/same|different/i.test(error.message) ? 'la nueva clave es igual a la actual.' : error.message));
  document.getElementById('mcPass1').value = ''; document.getElementById('mcPass2').value = '';
  msg.innerHTML = '<div class="msg ok">Contraseña cambiada. Úsela la próxima vez que ingrese.</div>';
}
async function guardarCorreo(){
  const correo = document.getElementById('mcCorreo').value.trim(), clave = document.getElementById('mcClave').value, msg = document.getElementById('mcMsg2');
  const err = t => msg.innerHTML = `<div class="msg err">${esc(t)}</div>`;
  if(!/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(correo)) return err('Escriba un correo válido.');
  if(!clave) return err('Escriba su clave actual para confirmar.');
  const btn = document.getElementById('mcBtn2'); btn.disabled = true;
  let r; try{ r = await sb.rpc('admin_cambiar_correo', { p_clave: clave, p_correo: correo }); }catch(e){ r = { error: e }; }
  btn.disabled = false;
  if(r.error) return err(friendlyError(r.error));
  try{ await sb.auth.refreshSession(); }catch(e){}
  if(state.profile) state.profile.email = r.data;
  document.getElementById('mcActual').textContent = r.data;
  document.getElementById('mcClave').value = ''; document.getElementById('mcCorreo').value = '';
  msg.innerHTML = `<div class="msg ok">Listo. Desde ahora ingresa con <b>${esc(r.data)}</b> y la misma clave.</div>`;
  render();
}

// ───────────────────────────── Admin: panel ────────────────────────────
function adminProduct(id){ return state.adminProducts.find(p => p.id === id) || null; }

async function loadAdminProducts(){
  const all = [];
  for(let from = 0; ; from += 1000){
    const cols = state.needsV3 ? 'id,name,code,category,price,stock,featured,image_url'
      : 'id,name,code,category,price,stock,featured,image_url,marca,compatibilidad,descripcion,en_tienda';
    const { data, error } = await sb.from('products').select(cols).order('name').order('id').range(from, from + 999);
    // Si aún no se corrió migracion_productos_v3.sql, se cargan las columnas de antes
    if(error && !state.needsV3 && /column|marca|en_tienda|does not exist/i.test(error.message || '')){ state.needsV3 = true; from -= 1000; all.length = 0; continue; }
    if(error){ state.adminError = friendlyError(error); break; }
    all.push(...data);
    if(data.length < 1000) break;
  }
  state.adminProducts = all; state.adminLoaded = true;
  if(state.view === 'admin') renderAdminPanel();
}
async function refreshAfterProductChange(){
  await Promise.all([loadAdminProducts(), loadCategories()]);
  render();
}

function renderAdminPanel(){
  const el = document.getElementById('adminPanel');
  const t = state.adminTab;
  const tabs = `<div class="tabs">
    <button class="${t==='prod'?'active':''}" onclick="setAdminTab('prod')">Productos (${state.adminProducts.length})</button>
    <button class="${t==='orders'?'active':''}" onclick="setAdminTab('orders')">Pedidos${state.ordersCounts.pendiente ? ` (${state.ordersCounts.pendiente} pendientes)` : ''}</button>
    <button class="${t==='bulk'?'active':''}" onclick="setAdminTab('bulk')">Carga masiva</button>
    <button class="${t==='cat'?'active':''}" onclick="setAdminTab('cat')">Categorías</button>
    <button class="${t==='config'?'active':''}" onclick="setAdminTab('config')">Configuración</button>
    <button onclick="openUsersAdmin()">Clientes</button>
    <button onclick="openVendedoresAdmin()">Vendedores</button></div>`;
  let body = '';
  if(t === 'prod') body = adminProductsHtml();
  else if(t === 'cat') body = adminCategoriesHtml();
  else if(t === 'orders') body = adminOrdersHtml();
  else if(t === 'bulk') body = adminBulkHtml();
  else body = adminConfigHtml();
  el.innerHTML = tabs + body;
}
function setAdminTab(t){
  state.adminTab = t;
  if(t === 'orders') loadOrders(false);
  renderAdminPanel();
}

function adminFiltered(){
  let ps = state.adminProducts;
  const f = state.adminFilter;
  if(f === 'sinfoto') ps = ps.filter(p => !p.image_url);
  else if(f === 'destacados') ps = ps.filter(p => p.featured);
  else if(f === 'agotados') ps = ps.filter(p => p.stock < 1);
  else if(f === 'ocultos') ps = ps.filter(p => p.en_tienda === false);
  const words = norm(state.adminSearch).split(/\s+/).filter(Boolean);
  if(words.length) ps = ps.filter(p => { const h = norm(p.name + ' ' + (p.code||'') + ' ' + p.category + ' ' + (p.marca||'') + ' ' + (p.compatibilidad||'')); return words.every(w => h.includes(w)); });
  return ps;
}
function adminProductsHtml(){
  if(!state.adminLoaded) return `<div class="empty">${state.adminError ? esc(state.adminError) : 'Cargando productos…'}</div>`;
  const ps = adminFiltered();
  const enDb = state.adminProducts.filter(p => (p.image_url||'').startsWith('data:')).length;
  const opt = (v, l) => `<option value="${v}" ${state.adminFilter===v?'selected':''}>${l}</option>`;
  return `${enDb ? `<div class="notice"><div><b>${enDb} fotos</b> están guardadas dentro de la base de datos y hacen más lenta la tienda. Muévelas a Storage (se reducen solas, sin perder calidad visible).</div>
      <button class="btn btn-sm" id="migBtn" onclick="migratePhotos()">${state.migrating ? 'Moviendo…' : 'Mover fotos a Storage'}</button><div id="migMsg" class="img-info">${state.migMsg||''}</div></div>` : ''}
    <div class="row" style="margin-bottom:12px;flex-wrap:wrap">
      <button class="btn btn-sm" onclick="openProdModal(null)">+ Nuevo producto</button>
      <button class="btn-outline btn-sm" onclick="setAdminTab('bulk')">Carga masiva (Excel y fotos)</button>
      <button class="btn-outline btn-sm" onclick="exportCatalog()">Descargar catálogo (Excel)</button>
      <select onchange="state.adminFilter=this.value;renderAdminPanel()" aria-label="Filtrar">${opt('todos','Todos')}${opt('sinfoto','Sin foto')}${opt('destacados','Destacados')}${opt('agotados','Agotados')}${opt('ocultos','Ocultos en la tienda')}</select>
      <input id="adminSearchBox" placeholder="Buscar producto o código..." value="${esc(state.adminSearch)}" oninput="state.adminSearch=this.value;renderAdminTable()" style="flex:1;min-width:180px">
    </div>
    <div id="adminTable">${adminTableHtml(ps)}</div>`;
}
function adminTableHtml(ps){
  return `<div style="overflow-x:auto;max-height:65vh;overflow-y:auto"><table><tr><th></th><th>Producto</th><th>Código</th><th>Categoría</th><th>Precio base</th><th>Stock</th><th title="Destacado">★</th><th></th></tr>`
    + ps.slice(0,300).map(p=>`<tr><td style="width:52px"><div class="thumb" style="width:44px;height:44px">${p.image_url?`<img src="${esc(p.image_url)}" loading="lazy" alt="">`:''}</div></td><td>${esc(p.name)}${p.en_tienda === false ? ' <span class="st st-cancelado">Oculto</span>' : ''}${p.marca ? `<div style="color:var(--muted);font-size:12px">${esc(p.marca)}</div>` : ''}</td><td style="color:var(--muted);font-size:12px">${esc(p.code||'')}</td><td>${esc(p.category)}</td><td>${fmt(p.price)}</td><td>${p.stock}</td>
      <td><button class="star ${p.featured?'on':''}" onclick="toggleFeatured(${p.id})" aria-label="Destacado" aria-pressed="${!!p.featured}">★</button></td>
      <td style="white-space:nowrap"><button class="btn btn-sm" onclick="openProdModal(${p.id})">Editar</button> <button class="btn-outline btn-sm" onclick="deleteProduct(${p.id})">Eliminar</button></td></tr>`).join('')
    + `</table></div>`
    + `<div style="color:var(--muted);font-size:13px;margin-top:8px">${ps.length > 300 ? `Mostrando 300 de ${ps.length}. Usa el buscador para acotar.` : `${ps.length} productos`}</div>`;
}
function renderAdminTable(){ const el = document.getElementById('adminTable'); if(el) el.innerHTML = adminTableHtml(adminFiltered()); }

async function toggleFeatured(id){
  const p = adminProduct(id); if(!p) return;
  const { error } = await sb.from('products').update({ featured: !p.featured }).eq('id', id);
  if(error){ alert('Error: ' + error.message); return; }
  p.featured = !p.featured; renderAdminTable();
}

function adminCategoriesHtml(){
  const ps = state.adminProducts;
  return `<div style="margin-bottom:12px"><button class="btn btn-sm" onclick="promptCategory()">+ Nueva categoría</button></div><div style="overflow-x:auto;max-height:65vh;overflow-y:auto"><table><tr><th>Categoría</th><th>Productos</th><th></th></tr>`
    + state.categories.map((c,i)=>`<tr><td>${esc(c)}</td><td>${ps.filter(p=>p.category===c).length}</td><td style="white-space:nowrap"><button class="btn btn-sm" onclick="renameCategory(${i})">Renombrar</button> <button class="btn-outline btn-sm" onclick="deleteCategory(${i})">Eliminar</button></td></tr>`).join('')
    + `</table></div>`;
}

// ───────────────────────────── Admin: configuración ────────────────────
function adminConfigHtml(){
  const s = state.settings;
  const chk = (id, v, l) => `<label class="check"><input type="checkbox" id="${id}" ${v ? 'checked' : ''}> ${l}</label>`;
  const medios = mediosPago().map(m => m.nombre + (m.detalle ? ': ' + m.detalle : '')).join('\n');
  return `<div class="cfg">
    <div class="field"><label for="cfName">Nombre de la tienda</label><input id="cfName" value="${esc(s.store_name)}"></div>
    <div class="field"><label for="cfWa">WhatsApp de la tienda (recibe los pedidos)</label><input id="cfWa" type="tel" value="${esc(s.whatsapp||'')}" placeholder="Ej: 3001234567"></div>
    <div class="field"><label for="cfMsg">Mensaje de bienvenida (opcional)</label><input id="cfMsg" value="${esc(s.mensaje||'')}" placeholder="Busca por nombre o por código, arma tu pedido…"></div>
    <div class="field"><label for="cfPay">Medios de pago (uno por línea, "Nombre: datos")</label><textarea id="cfPay" rows="4" placeholder="Nequi: 300 123 4567&#10;Bancolombia ahorros: 123-456789-00&#10;Efectivo en el local">${esc(medios)}</textarea></div>
    ${chk('cfDom', s.domicilio, 'Ofrecer domicilio')}
    ${chk('cfEnv', s.envio_nacional, 'Ofrecer envío nacional')}
    ${chk('cfAgo', s.mostrar_agotados, 'Mostrar productos agotados en la tienda')}
    <div class="field"><label for="cfRes">Horas que un pedido pendiente aparta las unidades</label><input id="cfRes" type="number" min="1" max="720" value="${s.reserva_horas}"></div>
    ${chk('cfOpen', s.tienda_abierta, 'Tienda abierta (recibe pedidos)')}
    ${chk('cfPriv', s.precios_privados !== false, 'Precios solo para clientes con cuenta (sin cuenta se ve el catálogo sin precios)')}
    <div class="field"><label for="cfClosed">Mensaje cuando la tienda está cerrada</label><input id="cfClosed" value="${esc(s.mensaje_cerrada||'')}"></div>
    ${escalasEditorHtml()}
    <div class="cfg-box"><h3>Rótulo de envío · quién envía</h3>
      <div class="field"><label for="cfEnvNom">Empresa que envía</label><input id="cfEnvNom" value="${esc((s.envia || {}).nombre || '')}"></div>
      <div class="row" style="gap:10px;flex-wrap:wrap"><div class="field" style="flex:1;min-width:150px"><label for="cfEnvNit">NIT</label><input id="cfEnvNit" value="${esc((s.envia || {}).nit || '')}"></div>
      <div class="field" style="flex:1;min-width:150px"><label for="cfEnvTel">Teléfono</label><input id="cfEnvTel" value="${esc((s.envia || {}).tel || '')}"></div>
      <div class="field" style="flex:1;min-width:150px"><label for="cfEnvSede">Sede</label><input id="cfEnvSede" value="${esc((s.envia || {}).sede || '')}" placeholder="SEDE CÚCUTA"></div></div>
      <div class="field"><label for="cfEnvDir">Dirección</label><input id="cfEnvDir" value="${esc((s.envia || {}).dir || '')}"></div>
    </div>
    <div id="cfMsgBox"></div>
    <button class="btn" onclick="saveSettings()" id="cfSave">Guardar configuración</button>
    ${dangerZoneHtml()}</div>`;
}
async function saveSettings(){
  const v = id => document.getElementById(id).value.trim();
  const c = id => document.getElementById(id).checked;
  const box = document.getElementById('cfMsgBox');
  const wa = v('cfWa').replace(/\D/g, '');
  if(wa && (wa.length < 10 || wa.length > 15)){ box.innerHTML = '<div class="msg err">El WhatsApp debe tener 10 dígitos (ej. 3001234567).</div>'; return; }
  const medios = v('cfPay').split('\n').map(l => l.trim()).filter(Boolean).slice(0, 10).map(l => {
    const i = l.indexOf(':');
    return i > 0 ? { nombre: l.slice(0, i).trim(), detalle: l.slice(i + 1).trim() } : { nombre: l, detalle: '' };
  });
  const payload = {
    store_name: v('cfName') || 'JK2M Repuestos', whatsapp: wa || null, mensaje: v('cfMsg') || null,
    medios_pago: medios, domicilio: c('cfDom'), envio_nacional: c('cfEnv'), mostrar_agotados: c('cfAgo'),
    reserva_horas: Math.min(720, Math.max(1, parseInt(v('cfRes'), 10) || 48)),
    tienda_abierta: c('cfOpen'), precios_privados: c('cfPriv'), mensaje_cerrada: v('cfClosed') || DEFAULT_SETTINGS.mensaje_cerrada,
    updated_at: new Date().toISOString(),
  };
  if(document.getElementById('cfEnvNom')) payload.envia = { nombre: v('cfEnvNom'), nit: v('cfEnvNit'), tel: v('cfEnvTel'), dir: v('cfEnvDir'), sede: v('cfEnvSede') };
  if(document.getElementById('escRows')){
    const dmax = Number(v('cfDmax')), ppp = Number(v('cfPpPct')), ppd = parseInt(v('cfPpDias'), 10);
    if(!(dmax >= 0 && dmax <= 90)){ box.innerHTML = '<div class="msg err">El descuento máximo debe estar entre 0 y 90.</div>'; return; }
    Object.assign(payload, { escalas: readEscalas(), desc_max: dmax, pronto_pago_pct: ppp >= 0 && ppp <= 50 ? ppp : 0, pronto_pago_dias: ppd >= 0 && ppd <= 90 ? ppd : 0 });
  }
  const btn = document.getElementById('cfSave'); btn.disabled = true;
  const { error } = await sb.from('settings').update(payload).eq('id', 1);
  btn.disabled = false;
  if(error){ box.innerHTML = `<div class="msg err">No se pudo guardar: ${esc(friendlyError(error))}</div>`; return; }
  await loadSettings();
  render();
  document.getElementById('cfMsgBox').innerHTML = '<div class="msg ok">Configuración guardada.</div>';
}

// ───────────────────────────── Admin: clientes ─────────────────────────
async function openUsersAdmin(){
  const { data: us, error } = await sb.from('profiles').select('*').order('email');
  if(error){ alert('No se pudo cargar la lista de clientes: '+error.message); return; }
  // Solo cuentas de clientes: los vendedores tienen su propia pestaña y el admin no se lista
  const cli = us.filter(u => !u.is_admin && u.rol !== 'vendedor');
  let html = `<h2>Cuentas de clientes</h2>
  <p class="note">Son las personas que crearon cuenta en la tienda. Ven siempre el <b>precio de catálogo</b>.
  El <b>% sugerido</b> no se aplica solo: le aparece al vendedor como referencia cuando registra un pedido de ese cliente
  (para eso escribe aquí su cédula o NIT). Una cuenta desactivada no puede entrar.</p>
  <div id="usMsg"></div>
  ${cli.length ? `<div class="tbl-wrap"><table><tr><th>Correo</th><th>Cédula / NIT</th><th>Tipo</th><th>% sugerido</th><th>Estado</th><th></th></tr>
  ${cli.map(u => `<tr class="${u.activo === false ? 'off' : ''}"><td>${esc(u.email)}</td>
      <td><input id="ced_${u.id}" value="${esc(u.cedula || '')}" inputmode="numeric" style="width:120px"></td>
      <td><input id="tipo_${u.id}" value="${esc(u.tipo)}" style="width:110px"></td>
      <td><input id="pct_${u.id}" type="number" min="0" max="90" value="${u.pct}" style="width:70px"></td>
      <td>${u.activo === false ? '<span class="st st-cancelado">Desactivada</span>' : '<span class="st st-entregado">Activa</span>'}</td>
      <td style="white-space:nowrap"><button class="btn-sm btn" onclick="saveUser('${u.id}')">Guardar</button>
        <button class="btn-sm btn-outline" onclick="activarUser('${u.id}',${u.activo === false})">${u.activo === false ? 'Activar' : 'Desactivar'}</button></td></tr>`).join('')}
  </table></div>` : '<div class="empty">Todavía no hay cuentas de clientes.</div>'}`;
  const old = document.getElementById('usersModal'); if(old) old.remove();
  const wrap = document.createElement('div');
  wrap.className='modal-bg show'; wrap.id='usersModal';
  wrap.innerHTML = `<div class="modal wide"><button class="close-x" onclick="document.getElementById('usersModal').remove()" aria-label="Cerrar">✕</button>${html}</div>`;
  document.body.appendChild(wrap);
}
async function saveUser(id){
  const tipo = document.getElementById('tipo_'+id).value.trim() || 'Detalle';
  const pct = parseFloat(document.getElementById('pct_'+id).value) || 0;
  const cedula = document.getElementById('ced_'+id).value.replace(/[^0-9-]/g, '') || null;
  const box = document.getElementById('usMsg');
  if(pct < 0 || pct > 90){ box.innerHTML = '<div class="msg err">El % sugerido debe estar entre 0 y 90.</div>'; return; }
  const { error } = await sb.from('profiles').update({ tipo, pct, cedula }).eq('id', id);
  box.innerHTML = error ? `<div class="msg err">${esc(friendlyError(error))}</div>` : '<div class="msg ok">Cuenta actualizada.</div>';
}
async function activarUser(id, activo){
  const { error } = await sb.rpc('activar_usuario', { p_id: id, p_activo: activo });
  if(error){ document.getElementById('usMsg').innerHTML = `<div class="msg err">${esc(friendlyError(error))}. ¿Ya corriste migracion_usuarios_v5.sql?</div>`; return; }
  openUsersAdmin();
}

// ───────────────────────────── Admin: pedidos ──────────────────────────
// Seguimiento del pedido, paso a paso
const ESTADOS = { pendiente: 'Recibido', facturado: 'Facturado', alistamiento: 'En alistamiento', empacado: 'Empacado', despachado: 'Despachado', entregado: 'Entregado', cancelado: 'Cancelado' };
const PASOS_PEDIDO = ['pendiente', 'facturado', 'alistamiento', 'empacado', 'despachado', 'entregado'];
function estadoTxt(o, s){ s = s || o.status; return s === 'despachado' && o.entrega === 'recoger' ? 'Listo para recoger' : ESTADOS[s] || s; }
async function loadOrdersCounts(){
  const res = await Promise.all(Object.keys(ESTADOS).map(s =>
    sb.from('orders').select('id', { count: 'exact', head: true }).eq('status', s)).concat([
    sb.from('orders').select('id', { count: 'exact', head: true }).gt('total_novedad', 0).neq('status', 'cancelado')]));
  const counts = {};
  Object.keys(ESTADOS).forEach((s, i) => { counts[s] = res[i].count || 0; });
  counts.novedades = res[res.length - 1].count || 0;
  state.ordersCounts = counts;
}
async function loadOrders(append){
  const from = append ? state.orders.length : 0;
  let q = sb.from('orders').select('*, order_items(*)').order('created_at', { ascending: false }).order('id', { ascending: false }).range(from, from + 29);
  q = filtroPedidos(q);
  const [{ data, error }] = await Promise.all([q, loadOrdersCounts()]);
  if(error){ state.ordersError = friendlyError(error); }
  else { state.ordersError = null; state.orders = append ? state.orders.concat(data) : data; state.ordersMore = data.length === 30; }
  state.ordersLoaded = true;
  if(state.view === 'admin' && state.adminTab === 'orders') renderAdminPanel();
}
function filtroPedidos(q){
  if(state.ordersFilter === 'novedades') return q.gt('total_novedad', 0).neq('status', 'cancelado');
  return state.ordersFilter !== 'todos' ? q.eq('status', state.ordersFilter) : q;
}
function setOrdersFilter(f){ state.ordersFilter = f; state.ordersLoaded = false; renderAdminPanel(); loadOrders(false); }
function orderVencido(o){
  return o.status === 'pendiente' && (Date.now() - new Date(o.created_at).getTime()) > (state.settings.reserva_horas || 48) * 3600e3;
}
function adminOrdersHtml(){
  const c = state.ordersCounts;
  const chip = (f, l) => `<button class="chip ${state.ordersFilter===f?'active':''}" onclick="setOrdersFilter('${f}')">${l}${f!=='todos' && c[f] != null ? ' (' + c[f] + ')' : ''}</button>`;
  const head = `<div class="row" style="flex-wrap:wrap;margin-bottom:12px">${chip('pendiente','Recibidos')}${chip('facturado','Facturados')}${chip('alistamiento','En alistamiento')}${chip('empacado','Empacados')}${chip('despachado','Despachados')}${chip('entregado','Entregados')}${chip('cancelado','Cancelados')}${chip('novedades','⚠ Con novedades')}${chip('todos','Todos')}
    <button class="btn-outline btn-sm" style="margin-left:auto" onclick="exportOrders()">Exportar a Excel</button></div>`;
  if(!state.ordersLoaded) return head + '<div class="empty">Cargando pedidos…</div>';
  if(state.ordersError) return head + `<div class="empty">${esc(state.ordersError)}</div>`;
  if(!state.orders.length) return head + '<div class="empty">No hay pedidos en esta lista.</div>';
  return head + state.orders.map(orderCardHtml).join('')
    + (state.ordersMore ? '<div class="more"><button class="btn-outline" onclick="loadOrders(true)">Ver más pedidos</button></div>' : '');
}
const SIGUIENTE = {
  pendiente: ['facturado', 'Facturar (descuenta inventario)'], facturado: ['alistamiento', 'Pasar a alistamiento'],
  alistamiento: ['empacado', 'Empacado – listo para despacho'], empacado: ['despachado', 'Despachar'], despachado: ['entregado', 'Marcar entregado'],
};
const MOTIVOS = { agotado: 'Agotado', existencias: 'Error en existencias', cliente: 'Cliente no lo quiso', cambio: 'Cambio de referencia' };
// Líneas que entraron como reemplazo de otra (novedad «Cambio de referencia»)
function reemplazoDe(o, i){ const r = i.reemplaza_item ? (o.order_items || []).find(x => x.id === i.reemplaza_item) : null; return r ? r.name : (i.reemplaza || ''); }
function reemplazosDe(o, i){ return (o.order_items || []).filter(x => x.reemplaza_item === i.id); }
function totalReemplazos(o){ return (o.order_items || []).filter(x => x.reemplaza_item).reduce((s, x) => s + x.qty * Number(x.price), 0); }
function fechaCorta(d){ return d ? new Date(d).toLocaleString('es-CO', { day: '2-digit', month: 'short', hour: 'numeric', minute: '2-digit' }) : ''; }
function fechasPedido(o){ return { pendiente: o.created_at, facturado: o.facturado_at, alistamiento: o.alistamiento_at, empacado: o.empacado_at, despachado: o.despachado_at, entregado: o.delivered_at }; }
function pasosHtml(o, fechas){
  if(o.status === 'cancelado') return '';
  const idx = PASOS_PEDIDO.indexOf(o.status);
  return `<ol class="psteps">${PASOS_PEDIDO.map((s, k) => `<li class="${k < idx ? 'done' : k === idx ? 'done now' : ''}"><b>${esc(estadoTxt(o, s))}</b>${k <= idx && fechas[s] ? `<small>${esc(fechaCorta(fechas[s]))}</small>` : ''}</li>`).join('')}</ol>`;
}
function novedadTag(i){ return Number(i.novedad_qty) ? `<span class="nov-tag">⚠ No ${Number(i.novedad_qty) === 1 ? 'salió 1' : 'salieron ' + Number(i.novedad_qty)} · ${esc(MOTIVOS[i.novedad_motivo] || '')}</span>${i.novedad_nota ? ` <em class="nov-nota">${esc(i.novedad_nota)}</em>` : ''}` : ''; }
function orderCardHtml(o){
  const items = (o.order_items || []).slice().sort((a,b) => a.id - b.id);
  const waCli = waLink(o.whatsapp, `Hola ${o.customer_name || ''}, te escribimos de ${storeName()} por tu pedido #${o.id}.`);
  const btn = (s, l, cls) => `<button class="${cls||'btn-outline'} btn-sm" onclick="changeOrderStatus(${o.id},'${s}')">${l}</button>`;
  const idx = PASOS_PEDIDO.indexOf(o.status);
  let acts = '';
  if(o.status === 'cancelado') acts = btn('pendiente', 'Reabrir como recibido');
  else {
    const sig = SIGUIENTE[o.status];
    if(sig) acts += btn(sig[0], o.status === 'empacado' && o.entrega === 'recoger' ? 'Listo para recoger' : sig[1], 'btn');
    if(o.status !== 'entregado') acts += `<button class="btn-outline btn-sm" onclick="openNovedad(${o.id})">⚠ Novedad</button>`;
    if(idx >= 3) acts += `<button class="btn-outline btn-sm" onclick="openRotulo(${o.id})">🏷 Rótulo</button>`;
    if(idx > 0) acts += btn(PASOS_PEDIDO[idx - 1], '← Paso anterior');
    acts += btn('cancelado', o.stock_descontado ? 'Cancelar (devuelve inventario)' : 'Cancelar');
  }
  const nov = Number(o.total_novedad) > 0;
  const hist = Array.isArray(o.historial) ? o.historial : [];
  return `<div class="ocard st-${o.status}${nov ? ' con-nov' : ''}">
    <div class="row" style="justify-content:space-between;flex-wrap:wrap;gap:6px">
      <b>Pedido #${o.id} · ${esc(o.customer_name || 'Sin nombre')}</b>
      <span class="row" style="gap:6px">${nov ? '<span class="st st-nov">⚠ Novedad</span>' : ''}<span class="st st-${o.status}">${esc(estadoTxt(o))}</span>${orderVencido(o) ? '<span class="st st-vencido">Reserva vencida</span>' : ''}</span>
    </div>
    ${pasosHtml(o, fechasPedido(o))}
    <div class="ometa">${new Date(o.created_at).toLocaleString('es-CO')}${o.nit_cc ? ' · NIT/CC ' + esc(o.nit_cc) : ''}${o.whatsapp ? ' · WhatsApp ' + esc(o.whatsapp) : ''}${o.user_email ? ' · ' + esc(o.user_email) : ''}</div>
    <div class="ometa"><b>${esc(entregaTexto(o))}</b>${o.medio_pago ? ' · Pago: ' + esc(o.medio_pago) : ''}${o.transportadora ? ' · Transportadora: <b>' + esc(o.transportadora) + '</b>' : ''}${o.factura_num ? ' · Factura ' + esc(o.factura_num) : ''}</div>
    ${o.nota ? `<div class="ometa">Nota: ${esc(o.nota)}</div>` : ''}
    ${o.vendedor_nombre ? `<div class="ometa">Vendedor: <b>${esc(o.vendedor_nombre)}</b> · ${plazoTexto(o.plazo_dias)}${Number(o.descuento) ? ` · Precio de catálogo ${fmt(o.subtotal_catalogo)} · Descuento −${fmt(o.descuento)}` : ''}</div>` : ''}
    <ul class="olines">${items.map(i => `<li class="${Number(i.novedad_qty) ? 'nov' : ''}"><span>${i.qty} × ${esc(i.name)}${i.code ? ` <em>${esc(i.code)}</em>` : ''}${Number(i.desc_pct) ? ` <em class="odsc">−${Number(i.desc_pct)}%</em>` : ''} ${novedadTag(i)}${i.reemplaza_item ? ` <span class="rep-tag">↺ Reemplaza a ${esc(reemplazoDe(o, i))}</span>` : ''}</span><span>${fmt(i.qty * i.price)}</span></li>`).join('')}</ul>
    ${nov ? `<div class="nov-tot"><span>Pedido original ${fmt(Number(o.total) - totalReemplazos(o))}</span><span>No despachado −${fmt(o.total_novedad)}</span>${totalReemplazos(o) ? `<span>Cambios de referencia +${fmt(totalReemplazos(o))}</span>` : ''}<b>Total despachado ${fmt(Number(o.total) - Number(o.total_novedad))}</b></div>` : ''}
    ${hist.length ? `<details class="ohist"><summary>Historial (${hist.length})</summary><ul>${hist.slice().reverse().map(h => `<li><span>${esc(fechaCorta(h.at))}</span> <b>${esc(h.e === 'novedad' ? 'Novedad' : estadoTxt(o, h.e))}</b>${h.txt ? ' · ' + esc(h.txt) : ''}${h.por ? ` <em>· ${esc(h.por)}</em>` : ''}</li>`).join('')}</ul></details>` : ''}
    <div class="row" style="justify-content:space-between;flex-wrap:wrap;gap:8px">
      <b class="ototal">${nov ? 'Despachado ' + fmt(Number(o.total) - Number(o.total_novedad)) : 'Total ' + fmt(o.total)}</b>${o.vendedor_nombre ? `<button class="btn-outline btn-sm" onclick='openTotalizador(orderToTot(${o.id}))'>Totalizador</button>` : ''}${isAdmin() && o.status !== 'cancelado' ? `<button class="btn-outline btn-sm" onclick="openCambiarVendedor(${o.id})">${o.vendedor_nombre ? 'Cambiar vendedor' : 'Asignar vendedor'}</button>` : ''}
      <span class="row" style="flex-wrap:wrap;gap:6px">${acts}${waCli ? `<a class="btn-outline btn-sm" href="${waCli}" target="_blank" rel="noopener">WhatsApp al cliente</a>` : ''}</span>
    </div></div>`;
}
// Pedido del panel → formato del totalizador
function orderToTot(id){
  const o = state.orders.find(x => x.id === id) || {};
  return orderToTotNov(orderToTotBase(o), o);
}
function orderToTotBase(o){
  return { id: o.id, created_at: o.created_at, name: o.customer_name, nit_cc: o.nit_cc, whatsapp: o.whatsapp, ciudad: o.ciudad,
    entrega: o.entrega, direccion: o.direccion, medio_pago: o.medio_pago, nota: o.nota, total: o.total, vendedor: o.vendedor_nombre, plazo_dias: o.plazo_dias,
    subtotal_catalogo: o.subtotal_catalogo, descuento: o.descuento,
    items: (o.order_items || []).slice().sort((a, b) => a.id - b.id).map(i => ({ code: i.code, name: i.name, qty: i.qty, price: i.price, precio_catalogo: i.precio_catalogo, desc_pct: i.desc_pct, reemplaza: reemplazoDe(o, i) })) };
}
// Con novedades el totalizador muestra lo que realmente se despachó y aparte lo que no salió
function orderToTotNov(t, o){
  const its = (o.order_items || []).slice().sort((a, b) => a.id - b.id);
  if(!its.some(i => Number(i.novedad_qty))) return t;
  t.novedades = its.filter(i => Number(i.novedad_qty)).map(i => ({ code: i.code, name: i.name, qty: Number(i.novedad_qty), motivo: MOTIVOS[i.novedad_motivo] || '', nota: i.novedad_nota, sub: Number(i.novedad_qty) * Number(i.price),
    cambio: reemplazosDe(o, i).map(r => r.qty + ' × ' + r.name).join(', ') }));
  t.items = its.map(i => ({ code: i.code, name: i.name, qty: i.qty - Number(i.novedad_qty), price: i.price, precio_catalogo: i.precio_catalogo, desc_pct: i.desc_pct, reemplaza: reemplazoDe(o, i) })).filter(i => i.qty > 0);
  t.total = t.items.reduce((s, i) => s + i.qty * Number(i.price), 0);
  t.subtotal_catalogo = t.items.reduce((s, i) => s + i.qty * Number(i.precio_catalogo != null ? i.precio_catalogo : i.price), 0);
  t.descuento = t.subtotal_catalogo - t.total; t.total_pedido = Number(o.total) - totalReemplazos(o); t.total_cambios = totalReemplazos(o);
  return t;
}
async function changeOrderStatus(id, status){
  const o = state.orders.find(x => x.id === id) || {};
  const atras = PASOS_PEDIDO.indexOf(status) >= 0 && PASOS_PEDIDO.indexOf(status) < PASOS_PEDIDO.indexOf(o.status);
  const msgs = { cancelado: '¿Cancelar este pedido?' + (o.stock_descontado ? ' Lo descontado vuelve al inventario.' : '') };
  if(atras) msgs[status] = `¿Devolver el pedido a "${estadoTxt(o, status)}"?` + (status === 'pendiente' && o.stock_descontado ? ' Lo descontado vuelve al inventario.' : '');
  if(o.status === 'cancelado') msgs[status] = '¿Reabrir este pedido como recibido?';
  if(msgs[status] && !confirm(msgs[status])) return;
  const { error } = await sb.rpc('set_order_status', { p_id: id, p_status: status });
  if(error){ alert(friendlyError(error)); return; }
  showToast('Pedido #' + id + ': ' + estadoTxt(o, status));
  await loadOrders(false);
  loadAdminProducts();
}
async function exportOrders(){
  const rows = [['Pedido', 'Fecha', 'Estado', 'Vendedor', 'Forma de pago (vendedor)', 'Cliente', 'NIT/CC', 'WhatsApp', 'Correo', 'Entrega', 'Dirección', 'Ciudad', 'Pago', 'Nota', 'Código', 'Producto', 'Cantidad', 'No despachado', 'Motivo novedad', 'Precio catálogo', '% Desc.', 'Precio unitario', 'Subtotal', 'Subtotal despachado', 'Transportadora', 'Factura']];
  for(let from = 0; from < 5000; from += 500){
    let q = sb.from('orders').select('*, order_items(*)').order('created_at', { ascending: false }).order('id', { ascending: false }).range(from, from + 499);
    q = filtroPedidos(q);
    const { data, error } = await q;
    if(error){ alert(friendlyError(error)); return; }
    data.forEach(o => (o.order_items || []).sort((a,b) => a.id - b.id).forEach(i => rows.push([
      o.id, new Date(o.created_at).toLocaleString('es-CO'), estadoTxt(o), o.vendedor_nombre || '', o.vendedor_nombre ? plazoTexto(o.plazo_dias) : '', o.customer_name || '', o.nit_cc || '',
      o.whatsapp || '', o.user_email || '', ENTREGAS[o.entrega] || '', o.direccion || '', o.ciudad || '', o.medio_pago || '', o.nota || '',
      i.code || '', i.name, i.qty, Number(i.novedad_qty) || 0, MOTIVOS[i.novedad_motivo] || '', Number(i.precio_catalogo != null ? i.precio_catalogo : i.price), Number(i.desc_pct) || 0, Number(i.price), i.qty * Number(i.price), (i.qty - (Number(i.novedad_qty) || 0)) * Number(i.price), o.transportadora || '', o.factura_num || ''])));
    if(data.length < 500) break;
  }
  const ws = XLSX.utils.aoa_to_sheet(rows);
  ws['!cols'] = [8, 18, 16, 22, 16, 26, 14, 14, 24, 18, 30, 16, 14, 24, 12, 40, 9, 13, 20, 13, 8, 13, 13, 16, 16, 12].map(w => ({ wch: w }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Pedidos');
  XLSX.writeFile(wb, `pedidos-${state.ordersFilter}-${new Date().toISOString().slice(0,10)}.xlsx`);
}

// ───────────────────────────── Admin: categorías ───────────────────────
async function promptCategory(){
  const c = (prompt('Nombre de la nueva categoría:')||'').trim();
  if(!c) return;
  const { error } = await sb.from('categories').insert({ name: toTitle(c) });
  if(error){ alert('Error: '+error.message); return; }
  await refreshAfterProductChange();
}
async function renameCategory(i){
  const old = state.categories[i];
  const n = (prompt('Nuevo nombre:', old)||'').trim();
  if(!n || n===old) return;
  await sb.from('categories').update({ name:n }).eq('name', old);
  await sb.from('products').update({ category:n }).eq('category', old);
  if(state.curCat===old) state.curCat=n;
  await refreshAfterProductChange();
}
async function deleteCategory(i){
  const c = state.categories[i];
  if(state.adminProducts.some(p=>p.category===c)){ alert('Esta categoría tiene productos. Muévelos o elimínalos primero.'); return; }
  if(!confirm('¿Eliminar la categoría '+c+'?')) return;
  await sb.from('categories').delete().eq('name', c);
  if(state.curCat===c) state.curCat='Todos';
  await refreshAfterProductChange();
}

// ───────────────────────────── Admin: productos ────────────────────────
document.addEventListener('DOMContentLoaded', ()=>{
  document.getElementById('pImg').addEventListener('change', onImageChosen);
});
function openProdModal(id){
  state.editId = id; state.imgFile = null;
  document.getElementById('pCat').innerHTML = state.categories.map(c=>`<option>${esc(c)}</option>`).join('');
  const p = id ? adminProduct(id) : null;
  document.getElementById('pTitle').textContent = p ? 'Editar producto' : 'Nuevo producto';
  document.getElementById('pName').value = p ? p.name : '';
  document.getElementById('pCode').value = p ? (p.code||'') : '';
  document.getElementById('pPrice').value = p ? p.price : '';
  document.getElementById('pStock').value = p ? p.stock : 10;
  document.getElementById('pFeatured').checked = !!(p && p.featured);
  document.getElementById('pMarca').value = p ? (p.marca||'') : '';
  document.getElementById('pCompat').value = p ? (p.compatibilidad||'') : '';
  document.getElementById('pDesc').value = p ? (p.descripcion||'') : '';
  document.getElementById('pTienda').checked = !(p && p.en_tienda === false);
  document.getElementById('pExtra').style.display = state.needsV3 ? 'none' : '';
  document.getElementById('pImg').value = '';
  document.getElementById('pMsg').innerHTML = '';
  resetImagePreview(p);
  if(p) document.getElementById('pCat').value = p.category;
  openModal('prodModal');
}
// ───────────────────────────── Optimización de imágenes ─────────────────
// Antes de subir una foto a Storage se reduce aquí, en el navegador:
//  1) se limita el lado mayor (la tarjeta del catálogo mide ~220 px; 1200 px cubre
//     pantallas retina y el modal de producto),
//  2) se reduce por pasos (mitades) para conservar la nitidez,
//  3) se busca la MAYOR calidad que quepa en el peso objetivo (WebP; JPEG si el
//     navegador no puede codificar WebP).
// Si la foto ya es liviana y pequeña, se sube tal cual (no se recomprime para nada).
const IMG_MAX_SIDE  = 1200;          // px del lado mayor
const IMG_MAX_BYTES = 300 * 1024;    // peso objetivo por foto
const IMG_Q_MAX = 0.95, IMG_Q_MIN = 0.55;   // 0.95 = casi sin pérdida visible; por encima el peso se dispara sin mejora notable

function fmtBytes(n){
  return n >= 1048576 ? (n/1048576).toFixed(1).replace('.', ',') + ' MB' : Math.max(1, Math.round(n/1024)) + ' KB';
}
function loadImage(file){
  // <img> aplica la orientación EXIF (fotos de celular), así no salen giradas
  return new Promise((resolve, reject)=>{
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = ()=>{ URL.revokeObjectURL(url); resolve(img); };
    img.onerror = ()=>{ URL.revokeObjectURL(url); reject(new Error('No se pudo leer la imagen')); };
    img.src = url;
  });
}
function canvasToBlob(canvas, type, q){ return new Promise(res => canvas.toBlob(res, type, q)); }
function scaledCanvas(img, w, h, opaque){
  let src = img, cw = img.naturalWidth, ch = img.naturalHeight;
  while(cw / 2 >= w && ch / 2 >= h){            // reducción por pasos: más nítida que un solo salto
    const c = document.createElement('canvas');
    c.width = Math.round(cw / 2); c.height = Math.round(ch / 2);
    const x = c.getContext('2d'); x.imageSmoothingQuality = 'high'; x.drawImage(src, 0, 0, c.width, c.height);
    src = c; cw = c.width; ch = c.height;
  }
  const out = document.createElement('canvas'); out.width = w; out.height = h;
  const x = out.getContext('2d');
  if(opaque){ x.fillStyle = '#fff'; x.fillRect(0, 0, w, h); }   // JPEG no tiene transparencia
  x.imageSmoothingQuality = 'high'; x.drawImage(src, 0, 0, w, h);
  return out;
}
async function optimizeImage(file){
  const img = await loadImage(file);
  const W0 = img.naturalWidth, H0 = img.naturalHeight;
  const webFormat = /^image\/(jpeg|png|webp)$/.test(file.type);
  if(webFormat && Math.max(W0, H0) <= IMG_MAX_SIDE && file.size <= IMG_MAX_BYTES){
    return { file, width: W0, height: H0, original: file.size, changed: false };
  }
  let scale = Math.min(1, IMG_MAX_SIDE / Math.max(W0, H0));
  let type = 'image/webp';
  let last = null;
  for(let attempt = 0; attempt < 6; attempt++){
    const w = Math.max(1, Math.round(W0 * scale)), h = Math.max(1, Math.round(H0 * scale));
    let canvas = scaledCanvas(img, w, h, type === 'image/jpeg');
    let blob = await canvasToBlob(canvas, type, IMG_Q_MAX);
    if(blob && blob.type !== type && type === 'image/webp'){   // este navegador no codifica WebP
      type = 'image/jpeg';
      canvas = scaledCanvas(img, w, h, true);
      blob = await canvasToBlob(canvas, type, IMG_Q_MAX);
    }
    if(!blob) throw new Error('No se pudo procesar la imagen');
    last = { blob, w, h };
    if(blob.size > IMG_MAX_BYTES){
      // búsqueda binaria: la mayor calidad que cabe en el peso objetivo
      let lo = IMG_Q_MIN, hi = IMG_Q_MAX, best = null;
      for(let i = 0; i < 6; i++){
        const q = (lo + hi) / 2;
        const b = await canvasToBlob(canvas, type, q);
        if(b && b.size <= IMG_MAX_BYTES){ best = b; lo = q; } else { hi = q; }
      }
      if(!best){ scale *= 0.85; continue; }          // ni con calidad mínima cabe: se achica un poco más
      last = { blob: best, w, h };
    }
    break;
  }
  const { blob, w, h } = last;
  // nunca devolver un archivo más pesado que el original si no hubo reducción de tamaño
  if(webFormat && w === W0 && h === H0 && blob.size >= file.size){
    return { file, width: W0, height: H0, original: file.size, changed: false };
  }
  const base = (file.name || 'foto').replace(/\.[^.]+$/, '');
  const ext = blob.type === 'image/webp' ? '.webp' : '.jpg';
  return { file: new File([blob], base + ext, { type: blob.type }), width: w, height: h, original: file.size, changed: true };
}

// Selección de foto en el formulario de producto: se optimiza al elegirla y se muestra
// vista previa + peso antes/después. Al guardar solo se sube el archivo ya optimizado.
let imgToken = 0, previewUrl = null;
function resetImagePreview(p){
  imgToken++;                                        // cancela cualquier optimización pendiente
  if(previewUrl){ URL.revokeObjectURL(previewUrl); previewUrl = null; }
  const box = document.getElementById('pImgBox'), img = document.getElementById('pImgPreview'), info = document.getElementById('pImgInfo');
  document.getElementById('pSaveBtn').disabled = false;
  info.textContent = ''; info.className = 'img-info';
  if(p && p.image_url){ img.src = p.image_url; info.textContent = 'Imagen actual'; box.classList.add('show'); }
  else { img.removeAttribute('src'); box.classList.remove('show'); }
}
async function onImageChosen(e){
  const input = e.target, f = input.files[0] || null;
  const token = ++imgToken;
  const box = document.getElementById('pImgBox'), img = document.getElementById('pImgPreview'), info = document.getElementById('pImgInfo');
  const btn = document.getElementById('pSaveBtn');
  state.imgFile = null;
  if(!f){
    const p = state.editId ? adminProduct(state.editId) : null;
    resetImagePreview(p); return;
  }
  btn.disabled = true;
  box.classList.add('show'); info.className = 'img-info'; info.textContent = 'Optimizando imagen...';
  try{
    const r = await optimizeImage(f);
    if(token !== imgToken) return;                   // eligió otra foto mientras tanto
    state.imgFile = r.file;
    if(previewUrl) URL.revokeObjectURL(previewUrl);
    previewUrl = URL.createObjectURL(r.file); img.src = previewUrl;
    info.className = 'img-info ok';
    info.textContent = r.changed
      ? `Optimizada: ${fmtBytes(r.original)} → ${fmtBytes(r.file.size)} · ${r.width}×${r.height} px`
      : `La foto ya es liviana (${fmtBytes(r.file.size)} · ${r.width}×${r.height} px): se sube sin cambios.`;
  }catch(err){
    if(token !== imgToken) return;
    input.value = ''; state.imgFile = null;
    img.removeAttribute('src');
    info.className = 'img-info err';
    info.textContent = 'No se pudo leer esta imagen. Usa una foto JPG, PNG o WebP.';
  }finally{
    if(token === imgToken) btn.disabled = false;
  }
}


// ───────────────────────────── Fotos en Storage ────────────────────────
const BUCKET = 'product-images';
function storagePath(url){
  const m = String(url || '').match(/\/storage\/v1\/object\/public\/product-images\/(.+)$/);
  return m ? decodeURIComponent(m[1]) : null;
}
async function uploadToStorage(file, id){
  const ext = file.type === 'image/webp' ? '.webp' : file.type === 'image/png' ? '.png' : '.jpg';
  const path = `p/${id || 'nuevo'}-${Date.now()}${ext}`;
  const { error } = await sb.storage.from(BUCKET).upload(path, file, { upsert: true, contentType: file.type, cacheControl: '31536000' });
  if(error) throw error;
  return sb.storage.from(BUCKET).getPublicUrl(path).data.publicUrl;
}
// Al cambiar o borrar la foto de un producto se elimina el archivo viejo (si estaba en Storage)
async function removeStorageFile(url){
  const path = storagePath(url);
  if(path) try{ await sb.storage.from(BUCKET).remove([path]); }catch(e){ /* no es grave */ }
}

async function saveProduct(){
  const name = document.getElementById('pName').value.trim().replace(/\s+/g, ' ').toUpperCase();   // nombres en mayúscula sostenida
  const code = document.getElementById('pCode').value.trim() || null;
  const category = document.getElementById('pCat').value;
  const price = parseFloat(document.getElementById('pPrice').value) || 0;
  const stock = parseInt(document.getElementById('pStock').value) || 0;
  const featured = document.getElementById('pFeatured').checked;
  const extra = state.needsV3 ? {} : {
    marca: document.getElementById('pMarca').value.trim() || null,
    compatibilidad: document.getElementById('pCompat').value.trim() || null,
    descripcion: document.getElementById('pDesc').value.trim().toUpperCase() || null,
    en_tienda: document.getElementById('pTienda').checked,
  };
  const msg = document.getElementById('pMsg');
  if(!name || !price){ msg.innerHTML = '<div class="msg err">Completa nombre y precio.</div>'; return; }
  const btn = document.getElementById('pSaveBtn'); btn.disabled = true; btn.textContent = 'Guardando...';
  const old = state.editId ? adminProduct(state.editId) : null;
  try{
    const payload = { name, code, category, price, stock, featured, ...extra };
    if(state.imgFile) payload.image_url = await uploadToStorage(state.imgFile, state.editId);
    let error;
    if(state.editId) ({ error } = await sb.from('products').update(payload).eq('id', state.editId));
    else ({ error } = await sb.from('products').insert(payload));
    if(error) throw error;
    if(old && payload.image_url && old.image_url !== payload.image_url) removeStorageFile(old.image_url);
    state.editId = null; state.imgFile = null;
    closeModal('prodModal');
    await refreshAfterProductChange();
  }catch(err){
    msg.innerHTML = `<div class="msg err">${esc(friendlyError(err))}</div>`;
  }finally{
    btn.disabled = false; btn.textContent = 'Guardar producto';
  }
}
async function deleteProduct(id){
  if(!confirm('¿Eliminar este producto?')) return;
  const p = adminProduct(id);
  const { error } = await sb.from('products').delete().eq('id', id);
  if(error){ alert('Error: '+error.message); return; }
  if(p) removeStorageFile(p.image_url);
  await refreshAfterProductChange();
}

// Mueve las fotos guardadas como texto (data:) dentro de la base a Storage,
// reduciéndolas con el mismo optimizador. Se puede detener y retomar.
async function migratePhotos(){
  if(state.migrating){ state.migrating = false; return; }
  state.migrating = true;
  const failed = new Set();
  let done = 0;
  const say = t => { state.migMsg = t; const el = document.getElementById('migMsg'); if(el) el.textContent = t; };
  const btn = () => document.getElementById('migBtn');
  if(btn()) btn().textContent = 'Detener';
  try{
    while(state.migrating){
      let q = sb.from('products').select('id,image_url').like('image_url', 'data:%').order('id').limit(5);
      if(failed.size) q = q.not('id', 'in', '(' + [...failed].join(',') + ')');
      const { data, error } = await q;
      if(error) throw error;
      if(!data.length) break;
      for(const p of data){
        if(!state.migrating) break;
        try{
          const blob = await (await fetch(p.image_url)).blob();
          const r = await optimizeImage(new File([blob], 'p' + p.id, { type: blob.type || 'image/jpeg' }));
          const url = await uploadToStorage(r.file, p.id);
          const { error: e2 } = await sb.from('products').update({ image_url: url }).eq('id', p.id);
          if(e2) throw e2;
          const ap = adminProduct(p.id); if(ap) ap.image_url = url;
          done++;
        }catch(e){ failed.add(p.id); }
        say(`${done} fotos movidas${failed.size ? `, ${failed.size} con error` : ''}…`);
      }
    }
    say(state.migrating ? `Listo: ${done} fotos movidas a Storage${failed.size ? `. ${failed.size} no se pudieron mover (revisa esos productos y súbeles la foto de nuevo).` : '.'}` : `Detenido: ${done} fotos movidas. Puedes continuar cuando quieras.`);
  }catch(err){
    say('Se detuvo por un error: ' + friendlyError(err));
  }finally{
    state.migrating = false;
    await loadAdminProducts();
  }
}


// ───────────────────────────── Carga masiva (como Moto Speed) ──────────
// Una fila por producto. Los títulos de columna se reconocen aunque cambien un poco
// (sin tildes, mayúsculas ni asteriscos) y también se aceptan los archivos que
// exporta Stocka y Moto Speed. Cada fila se acepta o se rechaza con su motivo; las
// buenas se guardan aunque otras fallen. El formato anterior (filas de categoría sin
// código) sigue funcionando.

const BULK_COLS = [
  ['codigo', 'Código *', 'Código único del producto (ej. JKM210333). Con él se reconoce el producto.'],
  ['nombre', 'Nombre *', 'Nombre del producto. Obligatorio en productos nuevos.'],
  ['categoria', 'Categoría', 'Se crea si no existe. Vacía en un producto nuevo = "Sin categoría".'],
  ['marca', 'Marca', 'Marca del repuesto.'],
  ['compatibilidad', 'Compatible con', 'Motos donde sirve, separadas por coma. La tienda también busca por aquí.'],
  ['descripcion', 'Descripción', 'Texto que se ve en la ficha del producto.'],
  ['precio', 'Precio *', 'Precio base en pesos, sin descuentos de cliente. Obligatorio en productos nuevos.'],
  ['stock', 'Existencias', 'Si trae un número, ese queda como stock. Vacía = no se toca (los nuevos entran con 15).'],
  ['destacado', 'Destacado (SI/NO)', 'SI = sale primero en la tienda.'],
  ['en_tienda', 'En tienda (SI/NO)', 'NO = se oculta de la tienda sin borrarlo.'],
];
const BULK_ALIAS = {
  codigo: ['codigo', 'cod', 'codigo_proveedor', 'codigo_de_proveedor', 'sku', 'procodigo', 'referencia_jk2m'],
  nombre: ['nombre', 'producto', 'nombre_del_producto', 'repuesto'],
  categoria: ['categoria', 'grupo', 'linea'],
  marca: ['marca'],
  compatibilidad: ['compatibilidad', 'compatible_con', 'aplica_para', 'motos', 'compatibilidad_medida'],
  descripcion: ['descripcion', 'descripcion_tienda', 'detalle'],
  precio: ['precio', 'precio_detal', 'precio_venta', 'precio_base', 'precio_base_cop', 'pvp', 'proprecio'],
  stock: ['existencias', 'stock', 'stock_inicial', 'cantidad', 'inventario', 'disponible'],
  destacado: ['destacado', 'destacado_si_no', 'destacar'],
  en_tienda: ['en_tienda', 'en_tienda_si_no', 'tienda', 'publicar', 'publicado', 'en_tienda_web'],
};
const BULK_MAP = Object.fromEntries(Object.entries(BULK_ALIAS).flatMap(([k, l]) => l.map(a => [a, k])));
const BULK_SUMA_STOCK = ['existencias_bodega', 'existencias_almacen'];   // formato Stocka
function colKey(t){
  return norm(String(t == null ? '' : t)).replace(/[*%]/g, '').replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}
// Número desde una celda: si ya es número se usa tal cual; si es texto se limpia
// el formato colombiano ("$3.500", "1.200,50", "129.000").
function numCell(v){
  if(typeof v === 'number') return v;
  let s = String(v == null ? '' : v).replace(/[$\s]/g, '');
  if(!s) return NaN;
  if(s.includes(',') && s.includes('.')) s = s.lastIndexOf(',') > s.lastIndexOf('.') ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '');
  else if((s.match(/\./g) || []).length > 1 || (s.match(/,/g) || []).length > 1) s = s.replace(/[.,]/g, '');
  else if(/[.,]/.test(s)){ const [e, d] = s.split(/[.,]/); s = (d.length === 3 && !['', '0', '-0'].includes(e)) ? e + d : e + '.' + d; }
  return /^-?\d+(\.\d+)?$/.test(s) ? parseFloat(s) : NaN;
}
function siNo(v){
  const t = norm(String(v == null ? '' : v)).trim();
  if(t === '') return null;
  if(['si', 's', 'x', '1', 'true', 'verdadero', 'yes'].includes(t)) return true;
  if(['no', 'n', '0', 'false', 'falso'].includes(t)) return false;
  return undefined;   // no válido
}

// Lee la primera hoja (o la hoja "Catálogo"/"Inventario" si existe) de un .xlsx o un .csv
async function bulkReadFile(file){
  let wb;
  if(/\.csv$/i.test(file.name)){
    let text = await file.text();
    text = text.replace(/^﻿/, '');
    const first = text.split(/\r?\n/)[0] || '';
    const fs = (first.match(/;/g) || []).length > (first.match(/,/g) || []).length ? ';' : ',';
    wb = XLSX.read(text, { type: 'string', FS: fs, raw: true });
  } else {
    wb = XLSX.read(new Uint8Array(await file.arrayBuffer()), { type: 'array' });
  }
  const name = wb.SheetNames.find(n => ['catalogo', 'inventario', 'repuestos', 'productos'].includes(colKey(n))) || wb.SheetNames[0];
  return XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, defval: '', raw: true });
}

// Convierte las filas del archivo en registros {fila, datos...}
function bulkParse(rows){
  let hi = -1, map = null;
  for(let i = 0; i < Math.min(rows.length, 10); i++){
    const keys = (rows[i] || []).map(colKey);
    const m = {};
    keys.forEach((k, j) => {
      const f = BULK_MAP[k];
      if(f && m[f] == null) m[f] = j;
      if(BULK_SUMA_STOCK.includes(k)) (m._suma = m._suma || []).push(j);
    });
    if(m.codigo != null || m.nombre != null){ hi = i; map = m; break; }
  }
  if(hi < 0) throw new Error('No encuentro las columnas «Código» o «Nombre». Revisa los títulos de la primera fila o usa la plantilla.');
  // Stocka trae «Descripción» como nombre cuando no hay columna Nombre
  if(map.nombre == null && map.descripcion != null){ map.nombre = map.descripcion; delete map.descripcion; }
  const legacy = map.categoria == null;   // formato anterior: filas sin código = categoría
  const out = [];
  let cat = null;
  for(let i = hi + 1; i < rows.length; i++){
    const r = rows[i] || [];
    const cell = f => map[f] == null ? '' : String(r[map[f]] == null ? '' : r[map[f]]).trim();
    const raw = f => map[f] == null ? '' : r[map[f]];
    if(!r.some(c => String(c).trim() !== '')) continue;
    if(/^totales/i.test(String(r[0] || ''))) continue;
    const codigo = cell('codigo'), nombre = cell('nombre');
    if(legacy && !codigo){ if(nombre){ cat = toTitle(nombre); } continue; }
    const rec = { fila: i + 1, codigo, nombre, categoria: legacy ? (cat || '') : cell('categoria'),
      marca: cell('marca'), compatibilidad: cell('compatibilidad'), descripcion: cell('descripcion'),
      precio: raw('precio'), stock: raw('stock'), destacado: cell('destacado'), en_tienda: cell('en_tienda'), orig: r };
    if(map._suma && String(rec.stock).trim() === ''){
      const t = map._suma.reduce((s, j) => s + (isNaN(numCell(r[j])) ? 0 : numCell(r[j])), 0);
      rec.stock = map._suma.some(j => String(r[j]).trim() !== '') ? t : '';
    }
    out.push(rec);
  }
  return { header: rows[hi], records: out, legacy, cols: Object.keys(map).filter(k => !k.startsWith('_')) };
}

// Valida cada registro contra lo que ya existe. Devuelve {ok:[...], bad:[...]}
function bulkValidate(records){
  const byCode = new Map(state.adminProducts.filter(p => p.code).map(p => [p.code.toUpperCase(), p]));
  const seen = new Map();
  const ok = [], bad = [];
  for(const r of records){
    const reject = motivo => bad.push({ ...r, motivo });
    if(!r.codigo){ reject('Falta el código'); continue; }
    const key = r.codigo.toUpperCase();
    if(seen.has(key)){ reject(`Código repetido en el archivo (ya está en la fila ${seen.get(key)})`); continue; }
    seen.set(key, r.fila);
    if(r.codigo.length > 40){ reject('El código es muy largo (máximo 40 caracteres)'); continue; }
    const ex = byCode.get(key);
    const precioTxt = String(r.precio == null ? '' : r.precio).trim();
    const precio = precioTxt === '' ? null : numCell(r.precio);
    if(precio !== null && (isNaN(precio) || precio <= 0)){ reject(`Precio no válido: «${precioTxt}»`); continue; }
    const stockTxt = String(r.stock == null ? '' : r.stock).trim();
    const stock = stockTxt === '' ? null : numCell(r.stock);
    if(stock !== null && (isNaN(stock) || stock < 0 || !Number.isInteger(Math.round(stock * 1000) / 1000))){ reject(`Existencias no válidas: «${stockTxt}»`); continue; }
    const dest = siNo(r.destacado), tienda = siNo(r.en_tienda);
    if(dest === undefined){ reject(`En «Destacado» escribe SI o NO (dice «${r.destacado}»)`); continue; }
    if(tienda === undefined){ reject(`En «En tienda» escribe SI o NO (dice «${r.en_tienda}»)`); continue; }
    if(!ex){
      if(!r.nombre){ reject('Producto nuevo sin nombre'); continue; }
      if(precio === null){ reject('Producto nuevo sin precio'); continue; }
    }
    // Lo que no viene en el archivo se deja como está (o con el valor por defecto si es nuevo)
    const row = {
      code: ex ? ex.code : r.codigo,
      name: r.nombre ? String(r.nombre).trim().replace(/\s+/g, ' ').toUpperCase().slice(0, 200) : ex.name,   // mayúscula sostenida
      category: r.categoria ? toTitle(r.categoria).slice(0, 80) : (ex ? ex.category : 'Sin categoría'),
      price: precio !== null ? Math.round(precio) : Number(ex.price),
      marca: r.marca ? r.marca.slice(0, 60) : (ex ? ex.marca || null : null),
      compatibilidad: r.compatibilidad ? r.compatibilidad.slice(0, 300) : (ex ? ex.compatibilidad || null : null),
      descripcion: r.descripcion ? String(r.descripcion).trim().toUpperCase().slice(0, 1000) : (ex ? ex.descripcion || null : null),
      featured: dest !== null ? dest : (ex ? !!ex.featured : false),
      en_tienda: tienda !== null ? tienda : (ex ? ex.en_tienda !== false : true),
    };
    if(stock !== null) row.stock = Math.round(stock);
    else if(!ex) row.stock = 15;
    ok.push({ ...r, row, nuevo: !ex, conStock: stock !== null });
  }
  return { ok, bad };
}

function setBulkProgress(pct, text){
  const bar = document.getElementById('bulkBar'), t = document.getElementById('bulkStatus');
  if(bar){ bar.style.display = ''; bar.firstElementChild.style.width = Math.round(pct) + '%'; }
  if(t) t.textContent = text;
}

async function bulkImport(file){
  if(!file) return;
  if(state.needsV3){ state.bulkResult = { error: 'Primero corre en Supabase el archivo supabase/migracion_productos_v3.sql.' }; renderAdminPanel(); return; }
  state.bulkResult = null; state.bulkBusy = true; renderAdminPanel();
  try{
    setBulkProgress(3, 'Leyendo el archivo…');
    const rows = await bulkReadFile(file);
    const { records, legacy } = bulkParse(rows);
    if(!records.length) throw new Error('El archivo no tiene filas de productos.');
    const { ok, bad } = bulkValidate(records);
    // Categorías nuevas
    const nuevas = [...new Set(ok.map(x => x.row.category))].filter(c => !state.categories.includes(c));
    if(nuevas.length){
      const { error } = await sb.from('categories').upsert(nuevas.map(name => ({ name })), { onConflict: 'name', ignoreDuplicates: true });
      if(error) throw error;
    }
    // Se guarda por lotes de 200; con y sin existencias por separado (sin existencias el stock no se toca)
    const grupos = [ok.filter(x => x.conStock || x.nuevo), ok.filter(x => !x.conStock && !x.nuevo)];
    const total = ok.length;
    let hechos = 0, creados = 0, actualizados = 0;
    for(const g of grupos){
      for(let i = 0; i < g.length; i += 200){
        const lote = g.slice(i, i + 200);
        const { error } = await sb.from('products').upsert(lote.map(x => x.row), { onConflict: 'code' });
        if(error){ lote.forEach(x => bad.push({ ...x, motivo: 'No se pudo guardar: ' + friendlyError(error) })); }
        else lote.forEach(x => x.nuevo ? creados++ : actualizados++);
        hechos += lote.length;
        setBulkProgress(5 + 90 * hechos / Math.max(total, 1), `Guardando… ${hechos} de ${total}`);
      }
    }
    bad.sort((a, b) => a.fila - b.fila);
    state.bulkResult = { archivo: file.name, filas: records.length, creados, actualizados, bad, legacy,
      conStock: ok.filter(x => x.conStock).length, sinStock: ok.filter(x => !x.conStock && !x.nuevo).length };
    await refreshAfterProductChange();
  }catch(err){
    state.bulkResult = { error: friendlyError(err) };
  }finally{
    state.bulkBusy = false;
    renderAdminPanel();
  }
}

function bulkResultHtml(){
  const r = state.bulkResult;
  if(!r) return '';
  if(r.error) return `<div class="msg err">${esc(r.error)}</div>`;
  const ok = r.creados + r.actualizados;
  const partes = [`<b>${r.actualizados}</b> actualizados`, `<b>${r.creados}</b> nuevos`];
  if(r.conStock) partes.push(`${r.conStock} con existencias del archivo`);
  if(r.sinStock) partes.push(`${r.sinStock} sin existencias (stock sin cambios)`);
  return `<div class="msg ${r.bad.length ? (ok ? 'warn' : 'err') : 'ok'}">«${esc(r.archivo)}»: ${r.filas} filas · ${partes.join(' · ')}${r.bad.length ? ` · <b>${r.bad.length} rechazadas</b>` : ''}.${r.legacy ? '<br><small>Se leyó en el formato anterior (filas de categoría sin código).</small>' : ''}</div>
    ${r.bad.length ? `<div class="bulk-bad"><div class="row" style="justify-content:space-between;flex-wrap:wrap;gap:8px"><b>Filas rechazadas</b><button class="btn-outline btn-sm" onclick="downloadRejected()">Descargar rechazadas (Excel)</button></div>
      <div style="overflow-x:auto;max-height:40vh;overflow-y:auto"><table><tr><th>Fila</th><th>Código</th><th>Nombre</th><th>Motivo</th></tr>${r.bad.slice(0, 200).map(b =>
        `<tr><td>${b.fila}</td><td>${esc(b.codigo)}</td><td>${esc(b.nombre)}</td><td class="mot">${esc(b.motivo)}</td></tr>`).join('')}</table></div>
      ${r.bad.length > 200 ? `<small>Se muestran 200 de ${r.bad.length}; el Excel trae todas.</small>` : ''}</div>` : ''}`;
}
function downloadRejected(){
  const r = state.bulkResult; if(!r || !r.bad.length) return;
  const rows = [['Fila', 'Motivo', ...BULK_COLS.map(c => c[1])]];
  r.bad.forEach(b => rows.push([b.fila, b.motivo, b.codigo, b.nombre, b.categoria, b.marca, b.compatibilidad, b.descripcion, b.precio, b.stock, b.destacado, b.en_tienda]));
  const ws = XLSX.utils.aoa_to_sheet(rows);
  ws['!cols'] = [{ wch: 6 }, { wch: 46 }, { wch: 14 }, { wch: 44 }, { wch: 22 }, { wch: 14 }, { wch: 26 }, { wch: 30 }, { wch: 11 }, { wch: 11 }, { wch: 10 }, { wch: 10 }];
  const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, 'Rechazadas');
  XLSX.writeFile(wb, 'filas-rechazadas.xlsx');
}

function bulkInstructionsSheet(){
  const l = [
    ['Cómo llenar el archivo (la tienda lee la primera hoja)'], [''],
    ['Una fila por producto. Los títulos de la primera fila se pueden escribir con o sin tildes.'], [''],
    ...BULK_COLS.map(c => [`${c[1]}: ${c[2]}`]), [''],
    ['Si el código ya existe, el producto se actualiza: lo que dejes vacío se queda como está.'],
    ['Si el código no existe, se crea un producto nuevo (necesita Nombre y Precio).'],
    ['Borrar una fila no elimina el producto. Para ocultarlo de la tienda pon NO en "En tienda".'],
    ['Las fotos no van en el Excel: súbelas en bloque con un ZIP (Carga masiva → Fotos en bloque) o una por una en Editar.'],
    ['También se aceptan archivos .csv (separados por coma o punto y coma) y los Excel que exporta Stocka.'],
  ];
  const ws = XLSX.utils.aoa_to_sheet(l); ws['!cols'] = [{ wch: 130 }]; return ws;
}
function bulkSheet(rows){
  const ws = XLSX.utils.aoa_to_sheet(rows);
  ws['!cols'] = [{ wch: 14 }, { wch: 46 }, { wch: 24 }, { wch: 14 }, { wch: 30 }, { wch: 36 }, { wch: 11 }, { wch: 12 }, { wch: 17 }, { wch: 17 }];
  BULK_COLS.forEach((c, i) => { const ref = XLSX.utils.encode_cell({ r: 0, c: i }); if(ws[ref]){ ws[ref].c = [{ a: 'JK2M', t: c[2] }]; ws[ref].c.hidden = true; } });
  ws['!autofilter'] = { ref: XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: Math.max(rows.length - 1, 1), c: BULK_COLS.length - 1 } }) };
  return ws;
}
function downloadTemplate(){
  const rows = [BULK_COLS.map(c => c[1]),
    ['EJEMPLO-001', 'Kit Arrastre 428 Boxer Ct 100 (borrar esta fila)', 'Kit Arrastre', 'Riffel', 'Boxer CT 100, Platino 100', 'Piñón, corona y cadena 428', 129000, 3, 'NO', 'SI']];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, bulkSheet(rows), 'Catálogo');
  XLSX.utils.book_append_sheet(wb, bulkInstructionsSheet(), 'Instrucciones');
  XLSX.writeFile(wb, 'plantilla-productos-jk2m.xlsx');
}
// Catálogo completo en el mismo formato: se edita en Excel y se vuelve a subir.
function exportCatalog(){
  if(!state.adminLoaded){ showToast('Espera a que carguen los productos'); return; }
  const ps = state.adminProducts.slice().sort((a, b) => a.category.localeCompare(b.category, 'es') || a.name.localeCompare(b.name, 'es'));
  const rows = [BULK_COLS.map(c => c[1])], sin = [['Nombre', 'Categoría', 'Precio', 'Existencias']];
  for(const p of ps){
    if(!p.code){ sin.push([p.name, p.category, Number(p.price), p.stock]); continue; }
    rows.push([p.code, p.name, p.category, p.marca || '', p.compatibilidad || '', p.descripcion || '', Number(p.price), p.stock, p.featured ? 'SI' : 'NO', p.en_tienda === false ? 'NO' : 'SI']);
  }
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, bulkSheet(rows), 'Catálogo');
  if(sin.length > 1){ const w = XLSX.utils.aoa_to_sheet(sin); w['!cols'] = [{ wch: 46 }, { wch: 24 }, { wch: 11 }, { wch: 12 }]; XLSX.utils.book_append_sheet(wb, w, 'Sin código'); }
  XLSX.utils.book_append_sheet(wb, bulkInstructionsSheet(), 'Instrucciones');
  XLSX.writeFile(wb, `catalogo-jk2m-${new Date().toISOString().slice(0, 10)}.xlsx`);
  showToast(`Catálogo descargado: ${rows.length - 1} productos`);
}
// Compatibilidad con el botón anterior
function importPriceList(file){ return bulkImport(file); }

// ── Fotos en bloque (ZIP): cada foto se llama como el código del producto ──
function imgKey(s){ return String(s || '').toUpperCase().replace(/\.[A-Z0-9]+$/, '').replace(/[^A-Z0-9]/g, ''); }
let jszipReady = null;
function loadJSZip(){
  if(window.JSZip) return Promise.resolve();
  if(!jszipReady) jszipReady = new Promise((res, rej) => {
    const s = document.createElement('script');
    s.src = 'https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js';
    s.onload = res; s.onerror = () => { jszipReady = null; rej(new Error('No se pudo cargar el lector de ZIP. Revisa la conexión.')); };
    document.head.appendChild(s);
  });
  return jszipReady;
}
async function bulkPhotos(file){
  if(!file) return;
  const soloSin = document.getElementById('zipSoloSin') && document.getElementById('zipSoloSin').checked;
  state.zipResult = null; state.bulkBusy = true; renderAdminPanel();
  const res = { asignadas: 0, sinCoincidencia: [], conError: [], omitidas: 0 };
  try{
    if(file.size > 200 * 1024 * 1024) throw new Error('El ZIP pesa más de 200 MB. Divídelo en varios.');
    setBulkProgress(2, 'Abriendo el ZIP…');
    await loadJSZip();
    const zip = await JSZip.loadAsync(file);
    const fotos = Object.values(zip.files).filter(f => !f.dir && /\.(jpe?g|png|webp)$/i.test(f.name) && !/(^|\/)(__MACOSX|\.)/.test(f.name));
    if(!fotos.length) throw new Error('El ZIP no tiene fotos JPG, PNG o WEBP.');
    const byKey = new Map();
    state.adminProducts.forEach(p => { if(p.code) byKey.set(imgKey(p.code), p); });
    for(let i = 0; i < fotos.length; i++){
      const f = fotos[i], nombre = f.name.split('/').pop();
      setBulkProgress(5 + 92 * i / fotos.length, `Foto ${i + 1} de ${fotos.length}: ${nombre}`);
      const p = byKey.get(imgKey(nombre));
      if(!p){ res.sinCoincidencia.push(nombre); continue; }
      if(soloSin && p.image_url){ res.omitidas++; continue; }
      try{
        const blob = await f.async('blob');
        if(blob.size > 15 * 1024 * 1024) throw new Error('más de 15 MB');
        const type = /\.png$/i.test(nombre) ? 'image/png' : /\.webp$/i.test(nombre) ? 'image/webp' : 'image/jpeg';
        const r = await optimizeImage(new File([blob], nombre, { type }));
        const url = await uploadToStorage(r.file, p.id);
        const { error } = await sb.from('products').update({ image_url: url }).eq('id', p.id);
        if(error) throw error;
        if(p.image_url && p.image_url !== url) removeStorageFile(p.image_url);
        p.image_url = url;
        res.asignadas++;
      }catch(e){ res.conError.push(nombre + ' (' + friendlyError(e) + ')'); }
    }
    state.zipResult = { archivo: file.name, total: fotos.length, ...res };
  }catch(err){
    state.zipResult = { error: friendlyError(err) };
  }finally{
    state.bulkBusy = false;
    renderAdminPanel();
  }
}
function zipResultHtml(){
  const r = state.zipResult;
  if(!r) return '';
  if(r.error) return `<div class="msg err">${esc(r.error)}</div>`;
  const list = (t, a) => a.length ? `<details><summary>${t} (${a.length})</summary><div class="ziplist">${a.slice(0, 300).map(esc).join('<br>')}</div></details>` : '';
  return `<div class="msg ${r.sinCoincidencia.length || r.conError.length ? 'warn' : 'ok'}">«${esc(r.archivo)}»: ${r.total} fotos · <b>${r.asignadas}</b> asignadas${r.omitidas ? ` · ${r.omitidas} omitidas (ya tenían foto)` : ''}${r.sinCoincidencia.length ? ` · ${r.sinCoincidencia.length} sin producto con ese código` : ''}${r.conError.length ? ` · ${r.conError.length} con error` : ''}.</div>
    ${list('Fotos sin producto con ese código', r.sinCoincidencia)}${list('Fotos con error', r.conError)}`;
}

// Pestaña del panel
function adminBulkHtml(){
  const busy = state.bulkBusy;
  return `<div class="bulk">
    ${state.needsV3 ? '<div class="msg err">Para usar la carga masiva nueva, corre en Supabase el archivo <b>supabase/migracion_productos_v3.sql</b>.</div>' : ''}
    <section class="bulk-step"><h3>1. Prepara el Excel</h3>
      <p><b>Para editar lo que ya tienes:</b> descarga el catálogo, cambia lo que necesites (precios, existencias, nombres, marca, compatibilidad…) y súbelo abajo.</p>
      <p><b>Para crear productos nuevos:</b> agrega filas (o usa la plantilla) con Código, Nombre y Precio.</p>
      <div class="row" style="flex-wrap:wrap;margin:10px 0">
        <button class="btn btn-sm" onclick="exportCatalog()">Descargar catálogo actual</button>
        <button class="btn-outline btn-sm" onclick="downloadTemplate()">Plantilla vacía</button>
      </div>
      <ul class="bulk-rules">
        <li>Una fila por producto. El <b>código</b> es lo que reconoce cada producto: si existe, se actualiza; si no, se crea.</li>
        <li>Lo que dejes vacío en un producto que ya existe se queda como está. <b>Existencias</b> vacía = el stock no se toca.</li>
        <li><b>En tienda = NO</b> oculta el producto sin borrarlo. Borrar una fila del Excel no elimina nada.</li>
        <li>Las categorías nuevas se crean solas. También sirven archivos .csv y el Excel que exporta Stocka.</li>
      </ul></section>
    <section class="bulk-step"><h3>2. Sube el archivo</h3>
      <label class="drop ${busy ? 'dis' : ''}"><input type="file" accept=".xlsx,.xls,.csv" ${busy ? 'disabled' : ''} onchange="bulkImport(this.files[0]);this.value=''">
        <b>Toca para elegir el Excel</b><span>.xlsx o .csv · cada fila se acepta o se rechaza con su motivo</span></label>
      ${bulkResultHtml()}</section>
    <section class="bulk-step"><h3>3. Fotos en bloque (ZIP)</h3>
      <p>Comprime las fotos en un .zip. Cada foto se debe llamar como el código del producto (<b>JKM210333.jpg</b>). Se ignoran mayúsculas, espacios y guiones. Cada foto se reduce sola antes de subirla.</p>
      <label class="check"><input type="checkbox" id="zipSoloSin" checked> Solo a los productos que no tienen foto</label>
      <label class="drop ${busy ? 'dis' : ''}"><input type="file" accept=".zip" ${busy ? 'disabled' : ''} onchange="bulkPhotos(this.files[0]);this.value=''">
        <b>Toca para elegir el ZIP</b><span>JPG, PNG o WEBP · no cierres la página hasta que termine</span></label>
      ${zipResultHtml()}</section>
    <div class="bulkbar" id="bulkBar" style="${busy ? '' : 'display:none'}"><span></span></div><div class="img-info" id="bulkStatus"></div>
  </div>`;
}
// ───────────────────────────── Avisos (toast) ───────────────────────────
let toastTimer = null;
function showToast(msg){
  let el = document.getElementById('toast');
  if(!el){ el = document.createElement('div'); el.id = 'toast'; document.body.appendChild(el); }
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(()=> el.classList.remove('show'), 2200);
}

// ───────────────────────────── Carrito ─────────────────────────────────
function cartLine(p, qty){
  return { id: p.id, qty, name: p.name, code: p.code, price: Number(p.price), disp: p.disponible,
           img: /^(https?:|\/fotos\/)/.test(p.image_url || '') ? p.image_url : '' };
}
function addToCart(id, qty){
  if(!storeOpen()){ showToast('La tienda está cerrada en este momento'); return; }
  if(!canSeePrices()){ openLogin(); return false; }
  if(isMostrador()){ showToast('Usuario de mostrador: solo consulta'); return false; }
  qty = Math.max(1, parseInt(qty, 10) || 1);
  const p = state.cache.get(id);
  if(!p) return;
  const c = loadCart();
  const it = c.find(x=>x.id===id);
  // Ya se echó: no se suma a escondidas; se avisa y la cantidad se cambia en la ficha o en el carrito
  if(it){ showToast(`Ya hay ${it.qty} ${it.qty === 1 ? 'unidad' : 'unidades'} de «${p.name}» en el carro. Cambia la cantidad desde la ficha o el carro.`); return false; }
  const add = Math.min(qty, p.disponible || 0);   // no pasar de lo disponible
  if(add < 1){ showToast('Este producto está agotado'); return false; }
  c.push(cartLine(p, add));
  saveCart(c); render();
  showToast(add + ' × ' + p.name + ' agregado al carrito ✓');
  return true;
}
// Deja la cantidad exacta de un producto que ya está en el carrito
function setCartQty(id, qty){
  const p = state.cache.get(id); const c = loadCart(); const it = c.find(x => x.id === id);
  if(!p || !it) return;
  const q = Math.min(Math.max(1, parseInt(qty, 10) || 1), p.disponible || it.qty);
  if(q === it.qty){ showToast('La cantidad no cambió: siguen ' + q + ' en el carrito'); return; }
  Object.assign(it, cartLine(p, q), it.d != null ? { d: it.d } : {});
  saveCart(c); render();
  showToast(p.name + ': ahora ' + q + (q === 1 ? ' unidad' : ' unidades') + ' en el carrito ✓');
}
function removeFromCart(id){ saveCart(loadCart().filter(x=>x.id!==id)); render(); renderCartModal(); }
// Quitar un producto pide confirmación (evita borrar por error)
let delTimer = null;
function reRenderLines(){ if(document.getElementById('vendModal').classList.contains('show')) renderVendLines(); else renderCartModal(); }
function askQuitar(id){ state.delAsk = id; reRenderLines(); clearTimeout(delTimer); delTimer = setTimeout(() => { if(state.delAsk === id){ state.delAsk = null; reRenderLines(); } }, 8000); }
function noQuitar(){ state.delAsk = null; clearTimeout(delTimer); reRenderLines(); }
function siQuitar(id){ state.delAsk = null; clearTimeout(delTimer); removeFromCart(id); reRenderLines(); }
function delAskHtml(it){ return state.delAsk === it.id ? `<div class="del-ask" role="alert"><span>¿Quitar <b>${esc(it.name)}</b> del pedido?</span><span class="row" style="gap:6px"><button class="btn-danger btn-sm" onclick="siQuitar(${it.id})">Sí, quitar</button><button class="btn-outline btn-sm" onclick="noQuitar()">No</button></span></div>` : ''; }

// Precio y disponibilidad actuales antes de mostrar el total o enviar el pedido
async function refreshCart(){
  const c = loadCart();
  if(!c.length) return [];
  let fresh;
  try{ fresh = await fetchProducts(c.map(x => x.id)); }catch(e){ return []; }
  const byId = new Map(fresh.map(p => [p.id, p]));
  const notes = [];
  const out = [];
  for(const it of c){
    const p = byId.get(it.id);
    if(!p || !(Number(p.price) > 0)){ notes.push(`«${it.name}» ya no está disponible y se quitó del carrito.`); continue; }
    const disp = p.disponible || 0;
    if(disp < 1){ notes.push(`«${p.name}» se agotó y se quitó del carrito.`); continue; }
    let qty = it.qty;
    if(qty > disp){ notes.push(`De «${p.name}» solo quedan ${disp}: ajustamos la cantidad.`); qty = disp; }
    if(Number(p.price) !== Number(it.price)) notes.push(`El precio de «${p.name}» cambió a ${fmt(priceFor(p.price))}.`);
    out.push(Object.assign(cartLine(p, qty), it.d != null ? { d: it.d } : {}));   // conserva el % del vendedor
  }
  saveCart(out);
  return notes;
}

function openCart(){
  if(isMostrador()) return showToast('Usuario de mostrador: solo consulta');
  if(isVend()) return openVendor();
  if(!canSeePrices()) return openLogin('Ingresa o crea tu cuenta para ver los precios y hacer tu pedido.');
  renderCartModal();
  document.getElementById('cartNotice').innerHTML = '';
  openModal('cartModal');
  refreshCart().then(notes => {
    renderCartModal(); render();
    if(notes.length) document.getElementById('cartNotice').innerHTML = `<div class="msg err">${notes.map(esc).join('<br>')}</div>`;
  });
}
function cartStep(id, d){
  const c = loadCart();
  const it = c.find(x=>x.id===id);
  if(!it) return;
  const n = it.qty + d;
  if(n < 1) return;
  if(it.disp != null && n > it.disp){ showToast('Máximo disponible: ' + it.disp); return; }
  it.qty = n;
  saveCart(c); render(); renderCartModal();
}
function renderCartModal(){
  const c = loadCart();
  document.getElementById('cartItems').innerHTML = c.length ? c.map(it=>{
    const fp = priceFor(it.price);
    return `<div class="cart-line">
      <div class="cart-head"><div class="cart-name">${esc(it.name)}</div><div class="cart-total">${fmt(fp*it.qty)}</div></div>
      <div class="cart-sub">${it.code ? esc(it.code)+' · ' : ''}${fmt(fp)} c/u</div>
      <div class="cart-actions">
        <div class="stepper sm">
          <button onclick="cartStep(${it.id},-1)" ${it.qty<=1?'disabled':''} aria-label="Menos">−</button>
          <span>${it.qty}</span>
          <button onclick="cartStep(${it.id},1)" ${it.disp != null && it.qty>=it.disp?'disabled':''} aria-label="Más">+</button>
        </div>
        <button class="btn-outline btn-sm" onclick="askQuitar(${it.id})">Quitar</button>
      </div>${delAskHtml(it)}</div>`;
  }).join('') : '<div class="empty">Carrito vacío.</div>';
  document.getElementById('cartTotal').textContent = fmt(c.reduce((s,it)=> s + priceFor(it.price)*it.qty, 0));
}

// ───────────────────────────── Ficha del producto ──────────────────────
// Cada producto tiene su enlace (#p-123) que se puede compartir.
function inCartQty(id){ const it = loadCart().find(x=>x.id===id); return it ? it.qty : 0; }
async function openProduct(id){
  let p = state.cache.get(id);
  if(!p){
    try{ [p] = await fetchProducts([id]); }catch(e){ p = null; }
    if(!p){ showToast('Ese producto ya no está disponible'); history.replaceState(null, '', location.pathname); return; }
  }
  state.qtyId = id; state.qty = inCartQty(id) || 1;   // si ya está en el carro, arranca con lo que tiene
  if(location.hash !== '#p-' + id) history.replaceState(null, '', '#p-' + id);
  renderQtyModal();
  document.getElementById('qtyRelated').innerHTML = '';
  openModal('qtyModal');
  // El catálogo no trae la descripción: se pide al abrir la ficha
  if(!('descripcion' in p)) fetchProducts([id]).then(() => { if(state.qtyId === id) renderQtyModal(); }).catch(() => {});
  loadRelated(p);
}
// Compatibilidad con llamadas anteriores
function openQty(id){ return openProduct(id); }
async function loadRelated(p){
  if(!p.category) return;
  let data = null;
  try{ ({ data } = await sb.rpc('catalog_page', { p_q: '', p_cat: p.category, p_sort: '', p_page: 1, p_size: 9 })); }catch(e){ return; }
  if(!data || state.qtyId !== p.id) return;
  const rel = (data.items || []).map(remember).filter(x => x.id !== p.id && x.disponible > 0).slice(0, 8);
  if(!rel.length) return;
  document.getElementById('qtyRelated').innerHTML = `<h3 class="rel-title">También en ${esc(p.category)}</h3><div class="rel">${rel.map(r =>
    `<button class="rel-card" onclick="openProduct(${r.id})"><span class="rel-img">${r.image_url ? `<img src="${esc(r.image_url)}" loading="lazy" alt="">` : NO_IMG}</span><span class="rel-name">${esc(r.name)}</span><b>${canSeePrices() ? fmt(priceFor(r.price)) : '🔒'}</b></button>`).join('')}</div>`;
}
function renderQtyModal(){
  const p = state.cache.get(state.qtyId);
  if(!p) return;
  const disp = p.disponible || 0;
  const have = inCartQty(p.id);
  const max = Math.max(0, disp);             // ya en el carrito: se elige la cantidad total, no se suma
  state.qty = Math.min(Math.max(1, state.qty || 1), Math.max(max, 1));
  const inc = document.getElementById('qtyInCart');
  inc.style.display = have ? '' : 'none';
  if(have) inc.innerHTML = `<b>⚠ Ya hay ${have} ${have === 1 ? 'unidad' : 'unidades'} de este producto en el carro.</b> Elige la cantidad total que quieres y toca «Actualizar». <button class="linklike" onclick="removeFromCart(${p.id});closeModal('qtyModal')">Quitarlo del carro</button>`;
  const fp = priceFor(p.price);
  const ver = canSeePrices();
  document.getElementById('qtyThumb').innerHTML = p.image_url ? `<img src="${esc(p.image_url)}" alt="">` : NO_IMG;
  document.getElementById('qtyCat').textContent = p.category + (p.code ? ' · ' + p.code : '');
  const info = [p.marca ? `<div><span>Marca</span><b>${esc(p.marca)}</b></div>` : '',
    p.compatibilidad ? `<div><span>Compatible con</span><b>${esc(p.compatibilidad)}</b></div>` : '',
    p.descripcion ? `<p>${esc(p.descripcion)}</p>` : ''].join('');
  const qi = document.getElementById('qtyInfo'); qi.innerHTML = info; qi.style.display = info ? '' : 'none';
  document.getElementById('qtyName').textContent = p.name;
  document.getElementById('qtyPrice').textContent = ver ? fmt(fp) : LOCK_TXT;
  document.getElementById('qtyStock').textContent = !ver ? '' : disp < 1 ? 'Agotado' : (disp + (disp === 1 ? ' disponible' : ' disponibles'));
  document.getElementById('qtyStock').className = 'stock' + (disp < 1 ? ' out' : '');
  document.getElementById('qtyInput').value = max > 0 ? state.qty : 0;
  document.getElementById('qtySub').textContent = ver ? fmt(fp * (max > 0 ? state.qty : 0)) : '—';
  const mos = isMostrador();
  document.querySelector('#qtyModal .qty-row').style.display = mos ? 'none' : '';
  document.querySelector('#qtyModal .qty-sub').style.display = mos ? 'none' : '';
  document.getElementById('qtyPrice').innerHTML = ver ? fmt(fp) + (mos ? ' <span class="mos-tag">Precio mostrador</span>' : '') : esc(LOCK_TXT);
  const btn = document.getElementById('qtyAddBtn');
  btn.style.display = mos ? 'none' : '';
  btn.disabled = ver && (max < 1 || !storeOpen() || (have && state.qty === have));
  btn.textContent = !ver ? 'Ingresar o crear cuenta para ver el precio' : !storeOpen() ? 'Tienda cerrada' : disp < 1 ? 'Agotado'
    : have ? (state.qty === have ? 'Ya tienes ' + have + ' en el carrito' : 'Actualizar a ' + state.qty + (state.qty === 1 ? ' unidad' : ' unidades'))
    : 'Agregar ' + state.qty + (state.qty === 1 ? ' unidad' : ' unidades') + ' al carrito';
  const ask = document.getElementById('qtyAsk');
  const wa = waLink(state.settings.whatsapp, `Hola ${storeName()}, ¿tienen disponible ${p.name}${p.code ? ' (código ' + p.code + ')' : ''}? ${siteUrl()}#p-${p.id}`);
  ask.style.display = wa ? '' : 'none';
  if(wa) ask.href = wa;
}
function qtyStep(d){ state.qty = (state.qty || 1) + d; renderQtyModal(); }
function qtyType(v){
  const n = parseInt(v, 10);
  if(isNaN(n)) return;                           // deja borrar el campo para escribir otro número
  state.qty = n;
  renderQtyModal();
}
function confirmAdd(){
  if(!canSeePrices()){ closeModal('qtyModal'); return openLogin(); }
  if(inCartQty(state.qtyId)) setCartQty(state.qtyId, state.qty); else addToCart(state.qtyId, state.qty);
  closeModal('qtyModal');
}
async function shareProduct(){
  const p = state.cache.get(state.qtyId); if(!p) return;
  const url = siteUrl() + '#p-' + p.id;
  const text = canSeePrices() ? `${p.name} — ${fmt(priceFor(p.price))} en ${storeName()}` : `${p.name} en ${storeName()}`;
  if(navigator.share){ try{ await navigator.share({ title: p.name, text, url }); return; }catch(e){ /* canceló */ } }
  window.open('https://wa.me/?text=' + encodeURIComponent(text + '\n' + url), '_blank');
}

// ───────────────────────────── Checkout ────────────────────────────────
function onEntregaChange(){
  const v = (document.querySelector('input[name="coEntrega"]:checked') || {}).value || 'recoger';
  document.getElementById('coDirBox').style.display = v === 'recoger' ? 'none' : '';
  document.getElementById('coCiudadBox').style.display = v === 'envio' ? '' : 'none';
}
async function openCheckout(){
  if(!storeOpen()){ alert(state.settings.mensaje_cerrada); return; }
  if(loadCart().length===0){ alert('Tu carrito está vacío.'); return; }
  const s = state.settings;
  document.getElementById('coEmail').value = state.profile ? state.profile.email : '';
  ['coWhatsapp','coNit','coDir','coCiudad','coNota','coWeb'].forEach(id => { document.getElementById(id).value = ''; });
  document.getElementById('optDomicilio').style.display = s.domicilio ? '' : 'none';
  document.getElementById('optEnvio').style.display = s.envio_nacional ? '' : 'none';
  document.getElementById('coEntregaBox').style.display = (s.domicilio || s.envio_nacional) ? '' : 'none';
  document.querySelector('input[name="coEntrega"][value="recoger"]').checked = true;
  onEntregaChange();
  const ms = mediosPago();
  document.getElementById('coMedioBox').style.display = ms.length ? '' : 'none';
  document.getElementById('coMedio').innerHTML = '<option value="">Lo defino después</option>' + ms.map(m => `<option>${esc(m.nombre)}</option>`).join('');
  document.getElementById('coMsg').innerHTML = '';
  closeModal('cartModal');
  openModal('checkoutModal');
}
async function confirmOrder(){
  const email = document.getElementById('coEmail').value.trim();
  // WhatsApp: solo dígitos (se aceptan espacios, guiones y +57 al escribirlo)
  const whatsapp = document.getElementById('coWhatsapp').value.replace(/\D/g, '');
  // NIT/CC: solo dígitos y guion (ej. 900123456-7); los puntos y espacios se quitan
  const nit = document.getElementById('coNit').value.replace(/[^0-9-]/g, '').slice(0, 20);
  const name = document.getElementById('coName').value.trim();
  const entrega = (document.querySelector('input[name="coEntrega"]:checked') || {}).value || 'recoger';
  const direccion = document.getElementById('coDir').value.trim();
  const ciudad = document.getElementById('coCiudad').value.trim();
  const medio = document.getElementById('coMedio').value;
  const nota = document.getElementById('coNota').value.trim();
  const msg = document.getElementById('coMsg');
  const err = t => { msg.innerHTML = `<div class="msg err">${esc(t)}</div>`; };
  if(!whatsapp) return err('Ingresa tu número de WhatsApp para poder contactarte.');
  if(whatsapp.length < 10 || whatsapp.length > 15) return err('Revisa tu WhatsApp: debe tener 10 dígitos (ej. 3001234567).');
  if(name.length < 3) return err('Escribe tu nombre.');
  const nitDigits = nit.replace(/-/g, '').length;
  if(!nit) return err('Ingresa tu NIT o CC para poder facturar tu pedido.');
  if(nitDigits < 5 || nitDigits > 15) return err('Revisa tu NIT o CC: debe tener entre 5 y 15 dígitos.');
  if(entrega !== 'recoger' && direccion.length < 5) return err('Escribe la dirección de entrega.');
  if(entrega === 'envio' && ciudad.length < 3) return err('Escribe la ciudad de envío.');
  const btn = document.getElementById('coSubmitBtn'); btn.disabled = true; btn.textContent = 'Enviando...';
  const notes = await refreshCart();
  if(notes.length){
    btn.disabled = false; btn.textContent = 'Enviar pedido';
    render();
    return err(notes.join(' ') + ' Revisa tu carrito y vuelve a enviar.');
  }
  // Solo mandamos id y cantidad: el servidor calcula precios, valida stock y total.
  const lines = loadCart().map(it => ({ product_id: it.id, qty: it.qty }));
  if(!lines.length){ btn.disabled = false; btn.textContent = 'Enviar pedido'; return err('Tu carrito está vacío.'); }
  let res;
  try{
    res = await sb.rpc('create_order', {
      p_name: name, p_email: email, p_whatsapp: whatsapp, p_items: lines, p_nit_cc: nit,
      p_entrega: entrega, p_direccion: direccion, p_ciudad: ciudad, p_nota: nota, p_medio: medio,
      p_trap: document.getElementById('coWeb').value,
    });
  }catch(e){ res = { error: e }; }
  btn.disabled = false; btn.textContent = 'Enviar pedido';
  if(res.error) return err('No se pudo enviar el pedido: ' + friendlyError(res.error));
  const order = res.data;
  saveCart([]);
  saveMyOrder(order);
  closeModal('checkoutModal');
  showOrderReceipt(order, email);
  render(); loadPage(false);
}

function orderWaText(o){
  const lines = [`Hola ${storeName()}, acabo de hacer el pedido *#${o.id}* en la tienda online:`, ''];
  (o.items || []).forEach(i => lines.push(`${i.qty} × ${i.name}${i.code ? ' (' + i.code + ')' : ''}`));
  lines.push('', `*Total: ${fmt(o.total)}*`, `Entrega: ${entregaTexto(o)}`);
  if(o.medio_pago) lines.push(`Pago: ${o.medio_pago}`);
  lines.push(`Nombre: ${o.name}`, `NIT/CC: ${o.nit_cc}`);
  if(o.token) lines.push('', `Estado del pedido: ${siteUrl()}#pedido-${o.token}`);
  return lines.join('\n');
}
function showOrderReceipt(order, email){
  renderReceipt({ id: order.id, token: order.token, items: order.items, total: order.total, name: order.name,
    nit: order.nit_cc, email, whatsapp: order.whatsapp, date: order.created_at,
    entrega: order.entrega, direccion: order.direccion, ciudad: order.ciudad, medio: order.medio_pago });
  const wa = waLink(state.settings.whatsapp, orderWaText(order));
  const a = document.getElementById('rcWa');
  a.style.display = wa ? '' : 'none';
  if(wa) a.href = wa;
  document.getElementById('rcNote').textContent = wa
    ? 'Envíanos tu pedido por WhatsApp para atenderlo más rápido. Te confirmamos disponibilidad y datos de pago.'
    : 'Te escribimos pronto por WhatsApp con los datos de pago.';
  document.getElementById('rcPay').innerHTML = payBoxHtml();
  openModal('receiptModal');
}

// ───────────────────────────── Mis pedidos / estado ────────────────────
function saveMyOrder(o){
  const list = lsGet(MY_ORDERS_KEY, []).filter(x => x && x.token !== o.token);
  list.unshift({ token: o.token, id: o.id, total: o.total, date: o.created_at });
  lsSet(MY_ORDERS_KEY, list.slice(0, 15));
}
function openMyOrders(){
  const list = lsGet(MY_ORDERS_KEY, []);
  document.getElementById('myOrdersList').innerHTML = list.length ? list.map(o =>
    `<button class="my-order" onclick="closeModal('myOrdersModal');openOrderStatus('${esc(o.token)}')"><b>Pedido #${o.id}</b><span>${new Date(o.date).toLocaleDateString('es-CO')}</span><span>${fmt(o.total)}</span></button>`).join('')
    : '<div class="empty">Aún no has hecho pedidos desde este dispositivo.</div>';
  openModal('myOrdersModal');
}
async function openOrderStatus(token){
  if(!token) return;
  closeModal('receiptModal');
  const body = document.getElementById('orderBody');
  body.innerHTML = '<div class="empty">Cargando pedido…</div>';
  if(location.hash !== '#pedido-' + token) history.replaceState(null, '', '#pedido-' + token);
  openModal('orderModal');
  let o = null;
  try{ const { data, error } = await sb.rpc('get_order', { p_token: token }); if(error) throw error; o = data; }
  catch(e){ body.innerHTML = `<div class="empty">${esc(friendlyError(e))}</div>`; return; }
  if(!o){ body.innerHTML = '<div class="empty">No encontramos ese pedido. Revisa el enlace.</div>'; return; }
  const idx = PASOS_PEDIDO.indexOf(o.status), fechas = o.fechas || {};
  const steps = o.status === 'cancelado'
    ? '<div class="msg err">Este pedido fue cancelado. Si tienes dudas, escríbenos por WhatsApp.</div>'
    : `<ol class="osteps">${PASOS_PEDIDO.map((s, i) => `<li class="${i <= idx ? 'done' : ''}">${esc(estadoTxt(o, s))}${i <= idx && fechas[s] ? `<small>${esc(fechaCorta(fechas[s]))}</small>` : ''}</li>`).join('')}</ol>`;
  const nov = Number(o.total_novedad) > 0;
  const wa = waLink(state.settings.whatsapp, orderWaText({ ...o, token }));
  body.innerHTML = `<h2>Pedido #${o.id}</h2>
    <p class="note">${new Date(o.created_at).toLocaleString('es-CO')} · ${esc(o.name || '')}</p>
    ${steps}
    ${o.status === 'pendiente' ? `<p class="note">Apartamos tus productos hasta el ${new Date(o.vence).toLocaleString('es-CO', { dateStyle: 'medium', timeStyle: 'short' })}. Te escribimos por WhatsApp para confirmar.</p>` : ''}
    <ul class="olines">${(o.items || []).map(i => `<li><span>${i.qty} × ${esc(i.name)}${i.code ? ` <em>${esc(i.code)}</em>` : ''} ${novedadTag(i)}${i.reemplaza ? ` <span class="rep-tag">↺ Reemplaza a ${esc(i.reemplaza)}</span>` : ''}</span><span>${fmt(i.qty * i.price)}</span></li>`).join('')}</ul>
    ${nov ? `<div class="nov-tot"><span>Total del pedido ${fmt(o.total)}</span><span>No despachado −${fmt(o.total_novedad)}</span></div><div class="total-row"><b>Total despachado</b><b>${fmt(Number(o.total) - Number(o.total_novedad))}</b></div>` : `<div class="total-row"><b>Total</b><b>${fmt(o.total)}</b></div>`}
    <div class="ometa"><b>Entrega:</b> ${esc(entregaTexto(o))}${o.medio_pago ? ` · <b>Pago:</b> ${esc(o.medio_pago)}` : ''}${o.transportadora && ['despachado', 'entregado'].includes(o.status) ? ` · <b>Transportadora:</b> ${esc(o.transportadora)}` : ''}</div>
    ${o.status === 'pendiente' ? payBoxHtml() : ''}
    ${wa ? `<a class="btn btn-wa" style="width:100%;margin-top:14px" href="${wa}" target="_blank" rel="noopener">Escribir a la tienda por WhatsApp</a>` : ''}`;
}

// ───────────────────────────── Vendedores ──────────────────────────────
// El vendedor entra con su cédula. Arma el pedido con los precios de catálogo
// y pone el % de descuento del pedido y, si hace falta, de cada producto.
// La escala de compra solo SUGIERE el %; el vendedor decide.
const VEND_DOMAIN = '@vendedores.jk2m.com';
const VEND_KEY = 'jk2m_vendedor';
function isVend(){ return !!(state.profile && (state.profile.is_admin || (state.profile.rol === 'vendedor' && state.profile.activo !== false))); }
function vendName(){ const p = state.profile || {}; return p.nombre || (p.email || '').split('@')[0]; }
function vendState(){
  if(!state.vend) state.vend = Object.assign({ cliente: null, resumen: null, desc: '', entrega: 'recoger', dir: '', medio: '', nota: '', plazo: 0, vendedor: '', vendMan: '', q: '', found: [] },
    lsGet(VEND_KEY, {}));
  return state.vend;
}
function saveVend(){ const v = vendState(); lsSet(VEND_KEY, { cliente: v.cliente, desc: v.desc, entrega: v.entrega, dir: v.dir, nota: v.nota, plazo: v.plazo, vendedor: v.vendedor, vendMan: v.vendMan }); }
// Vendedor del pedido: el vendedor queda fijo; el administrador elige a quién se le carga
async function renderVendedorSel(){
  const v = vendState(), sel = document.getElementById('vdVendedor');
  if(!isAdmin()){ sel.innerHTML = `<option>${esc(vendName())}</option>`; sel.disabled = true; return; }
  sel.disabled = false;
  if(!state.vendList){
    const { data } = await sb.from('profiles').select('id,nombre').eq('rol', 'vendedor').eq('activo', true).order('nombre');
    state.vendList = data || [];
  }
  sel.innerHTML = `<option value="">${esc(vendName())} (yo)</option>` + state.vendList.filter(x => x.id !== state.profile.id)
    .map(x => `<option value="${x.id}" ${v.vendedor === x.id ? 'selected' : ''}>${esc(x.nombre || 'Sin nombre')}</option>`).join('')
    + `<option value="${VEND_MANUAL}" ${v.vendedor === VEND_MANUAL ? 'selected' : ''}>✏ Escribir nombre…</option>`;
  // Nombres escritos a mano antes, para no tener que escribirlos otra vez
  document.getElementById('vdVendManList').innerHTML = vendManuales().map(n => `<option value="${esc(n)}">`).join('');
  document.getElementById('vdVendMan').value = v.vendMan || '';
  vendManBox();
}
// Vendedores que no usan la app: el administrador escribe el nombre a mano
const VEND_MANUAL = '__manual', VEND_MAN_KEY = 'jk2m_vend_manual';
function vendManuales(){ const l = lsGet(VEND_MAN_KEY, []); return Array.isArray(l) ? l : []; }
function recordarVendManual(n){ n = (n || '').trim(); if(!n) return; lsSet(VEND_MAN_KEY, [n, ...vendManuales().filter(x => x.toLowerCase() !== n.toLowerCase())].slice(0, 20)); }
function vendManBox(){ const v = vendState(), on = isAdmin() && v.vendedor === VEND_MANUAL; document.getElementById('vdVendManBox').style.display = on ? '' : 'none'; return on; }
// Cambiar el vendedor de un pedido ya registrado (solo administrador)
let cvOrder = null;
async function openCambiarVendedor(id){
  if(!isAdmin()) return;
  const o = (state.orders || []).find(x => x.id === id); if(!o) return;
  cvOrder = id;
  if(!state.vendList){
    const { data } = await sb.from('profiles').select('id,nombre').eq('rol', 'vendedor').eq('activo', true).order('nombre');
    state.vendList = data || [];
  }
  const lista = [{ id: state.profile.id, nombre: vendName() + ' (yo)' }, ...state.vendList.filter(x => x.id !== state.profile.id)];
  const actual = lista.find(x => x.id === o.vendedor_id && (x.nombre || '').replace(' (yo)', '') === (o.vendedor_nombre || ''));
  document.getElementById('cvTitle').textContent = 'Vendedor del pedido #' + id;
  document.getElementById('cvActual').innerHTML = o.vendedor_nombre ? `Ahora: <b>${esc(o.vendedor_nombre)}</b>` : 'Este pedido no tiene vendedor.';
  const sel = document.getElementById('cvSel');
  sel.innerHTML = lista.map(x => `<option value="${x.id}" ${actual && actual.id === x.id ? 'selected' : ''}>${esc(x.nombre || 'Sin nombre')}</option>`).join('')
    + `<option value="${VEND_MANUAL}" ${o.vendedor_nombre && !actual ? 'selected' : ''}>✏ Escribir nombre…</option>`;
  document.getElementById('cvManList').innerHTML = vendManuales().map(n => `<option value="${esc(n)}">`).join('');
  document.getElementById('cvMan').value = o.vendedor_nombre && !actual ? o.vendedor_nombre : '';
  document.getElementById('cvMsg').innerHTML = '';
  cvSelChange(); openModal('cvModal');
}
function cvSelChange(){ const on = document.getElementById('cvSel').value === VEND_MANUAL; document.getElementById('cvManBox').style.display = on ? '' : 'none'; if(on) document.getElementById('cvMan').focus(); }
async function guardarCambioVendedor(){
  const sel = document.getElementById('cvSel').value, man = document.getElementById('cvMan').value.trim(), msg = document.getElementById('cvMsg');
  if(sel === VEND_MANUAL && man.length < 3){ msg.innerHTML = '<div class="msg err">Escribe el nombre del vendedor.</div>'; return; }
  const btn = document.getElementById('cvBtn'); btn.disabled = true;
  let res; try{ res = await sb.rpc('set_order_vendedor', { p_id: cvOrder, p_vendedor: sel === VEND_MANUAL ? null : sel, p_nombre: sel === VEND_MANUAL ? man : null }); }catch(e){ res = { error: e }; }
  btn.disabled = false;
  if(res.error){ msg.innerHTML = `<div class="msg err">${esc(friendlyError(res.error))}</div>`; return; }
  if(sel === VEND_MANUAL) recordarVendManual(man);
  const o = state.orders.find(x => x.id === cvOrder);
  if(o){ o.vendedor_nombre = res.data; o.vendedor_id = sel === VEND_MANUAL ? state.profile.id : sel; }
  closeModal('cvModal'); showToast('Pedido #' + cvOrder + ': vendedor ' + res.data);
  if(state.view === 'admin' && state.adminTab === 'orders') renderAdminPanel();
}
// Condición de pago: contado o crédito
const PLAZOS = [[0, 'Contado'], [15, 'Crédito 15 días'], [30, 'Crédito 30 días'], [45, 'Crédito 45 días']];
function plazoTexto(d){ d = Number(d) || 0; return d ? 'Crédito ' + d + ' días' : 'Contado'; }
function plazoVence(o){ const d = Number(o.plazo_dias) || 0; if(!d) return ''; const f = new Date(o.created_at || Date.now()); f.setDate(f.getDate() + d); return f.toLocaleDateString('es-CO', { day: 'numeric', month: 'long', year: 'numeric' }); }
function pctNum(v){ const n = parseFloat(String(v == null ? '' : v).replace(',', '.')); return isNaN(n) ? null : Math.round(n * 100) / 100; }
function descMax(){ return Number(state.settings.desc_max) || 30; }
function escalas(){
  const e = Array.isArray(state.settings.escalas) ? state.settings.escalas : [];
  return e.map(x => ({ desde: Number(x.desde) || 0, pct: Number(x.pct) || 0 })).filter(x => x.desde > 0).sort((a, b) => a.desde - b.desde);
}
// % que sugiere la escala para un subtotal, y el siguiente escalón
function escalaPara(sub){
  const e = escalas();
  let cur = null, next = null;
  for(const x of e){ if(sub >= x.desde) cur = x; else { next = x; break; } }
  return { pct: cur ? cur.pct : 0, next };
}
// % efectivo de una línea: el suyo si lo tiene, si no el del pedido
function lineDesc(it){ const d = pctNum(it.d); return d != null ? d : (pctNum(vendState().desc) || 0); }
function netPrice(price, d){ return Math.round(Number(price) * (1 - d / 100)); }
function vendTotals(c){
  let cat = 0, tot = 0;
  c.forEach(it => { cat += Number(it.price) * it.qty; tot += netPrice(it.price, lineDesc(it)) * it.qty; });
  return { cat, tot, desc: cat - tot };
}

// ── Pantalla del pedido del vendedor ──
function openVendor(){
  vendState();
  renderVendor();
  document.getElementById('vdNotice').innerHTML = '';
  openModal('vendModal');
  refreshCart().then(notes => {
    renderVendor(); render();
    if(notes.length) document.getElementById('vdNotice').innerHTML = `<div class="msg err">${notes.map(esc).join('<br>')}</div>`;
  });
}
function renderVendor(){
  const v = vendState();
  document.getElementById('vdCliente').innerHTML = vendClienteHtml();
  renderVendLines();
  const s = state.settings;
  document.getElementById('vdEntrega').innerHTML = [['recoger', 'Recoge en el local'], s.domicilio ? ['domicilio', 'Domicilio'] : null, s.envio_nacional ? ['envio', 'Envío nacional'] : null]
    .filter(Boolean).map(([k, l]) => `<option value="${k}" ${v.entrega === k ? 'selected' : ''}>${l}</option>`).join('');
  document.getElementById('vdDirBox').style.display = v.entrega === 'recoger' ? 'none' : '';
  document.getElementById('vdDir').value = v.dir || '';
  document.getElementById('vdNota').value = v.nota || '';
  document.getElementById('vdPlazo').innerHTML = PLAZOS.map(([d, l]) => `<option value="${d}" ${Number(v.plazo) === d ? 'selected' : ''}>${l}</option>`).join('');
  renderVendedorSel();
  document.getElementById('vdDesc').value = v.desc === '' || v.desc == null ? '' : v.desc;
  document.getElementById('vdMsg').innerHTML = '';
}
function vendClienteHtml(){
  const v = vendState(), c = v.cliente;
  if(!c){
    const list = v.found.length ? `<div class="vd-found">${v.found.map((x, i) => `<button class="vd-hit" onclick="pickCliente(${i})"><b>${esc(x.nombre)}</b><span>CC/NIT ${esc(x.nit)}${x.whatsapp ? ' · ' + esc(x.whatsapp) : ''}${x.ciudad ? ' · ' + esc(x.ciudad) : ''}</span></button>`).join('')}</div>` : '';
    return `<div class="vd-search">
      <input id="vdQ" placeholder="Cédula, NIT, teléfono o nombre del cliente" value="${esc(v.q)}" inputmode="search" autocomplete="off"
        oninput="buscarCliente(this.value)" onkeydown="if(event.key==='Enter')buscarCliente(this.value,true)">
      <button class="btn-outline btn-sm" onclick="nuevoCliente()">Cliente nuevo</button></div>
      <div id="vdFound">${list}${v.q && v.searched && !v.found.length ? `<div class="note" style="margin:8px 0 0">No hay clientes con «${esc(v.q)}». Toca «Cliente nuevo» para crearlo.</div>` : ''}</div>`;
  }
  const r = v.resumen;
  const fr = r && r.frecuentes && r.frecuentes.length ? `<div class="vd-freq"><div class="vd-label">Suele comprar</div>${r.frecuentes.map(p => {
      remember(p);
      return `<button class="vd-fp" onclick="addFrecuente(${p.id})" ${p.disponible < 1 || inCartQty(p.id) ? 'disabled' : ''} title="${esc(p.name)}"><span>${esc(p.name)}</span><small>${p.veces} ${p.veces === 1 ? 'vez' : 'veces'} · ${p.unidades} und · ${fmt(p.price)}</small><b>${p.disponible < 1 ? 'Agotado' : inCartQty(p.id) ? '✓ Ya está en el pedido' : '+ Agregar'}</b></button>`;
    }).join('')}</div>` : '';
  const stats = r && r.pedidos ? `<div class="vd-stats"><span><b>${r.pedidos}</b> ${r.pedidos == 1 ? 'pedido' : 'pedidos'}</span><span><b>${fmt(r.total)}</b> comprado</span>${r.ultima ? `<span>Última compra <b>${new Date(r.ultima).toLocaleDateString('es-CO')}</b></span>` : ''}</div>`
    : (c.nuevo ? '<div class="note" style="margin:0 0 10px">Cliente nuevo: se crea al registrar el pedido.</div>' : '');
  const f = (id, l, val, extra) => `<div class="field"><label for="${id}">${l}</label><input id="${id}" value="${esc(val || '')}" ${extra || ''} oninput="vendClienteField()"></div>`;
  return `<div class="vd-cli">
    <div class="row" style="justify-content:space-between;align-items:center;margin-bottom:8px"><b class="vd-cli-name">${esc(c.nombre || 'Cliente nuevo')}</b><button class="btn-outline btn-sm" onclick="cambiarCliente()">Cambiar cliente</button></div>
    ${stats}
    <div class="vd-grid">
      ${f('vcNit', 'Cédula o NIT *', c.nit, 'inputmode="numeric"' + (c.nuevo ? '' : ' readonly'))}
      ${f('vcNombre', 'Nombre o razón social *', c.nombre)}
      ${f('vcWa', 'WhatsApp', c.whatsapp, 'type="tel" inputmode="tel"')}
      ${f('vcCiudad', 'Ciudad', c.ciudad)}
      ${f('vcDir', 'Dirección', c.direccion, 'placeholder="Calle, número, barrio" autocomplete="street-address"')}
    </div>${fr}</div>`;
}
let cliSeq = 0, cliTimer = null;
function buscarCliente(q, now){
  const v = vendState(); v.q = q; v.searched = false;
  clearTimeout(cliTimer);
  if(q.trim().length < 3){ v.found = []; document.getElementById('vdFound').innerHTML = ''; return; }
  cliTimer = setTimeout(async () => {
    const seq = ++cliSeq;
    let res;
    try{ res = await sb.rpc('buscar_clientes', { p_q: q }); }catch(e){ res = { error: e }; }
    if(seq !== cliSeq) return;
    v.found = res.error ? [] : (res.data || []); v.searched = !res.error;
    // Cédula exacta: se elige sola
    const dig = q.replace(/\D/g, '');
    if(v.found.length === 1 && dig.length >= 5 && (v.found[0].nit.replace(/-/g, '') === dig || (v.found[0].whatsapp || '').endsWith(dig.slice(-10)))) return pickCliente(0);
    const keep = document.getElementById('vdQ'), pos = keep ? keep.selectionStart : null;
    document.getElementById('vdCliente').innerHTML = vendClienteHtml();
    const q2 = document.getElementById('vdQ'); if(q2){ q2.focus(); if(pos != null) q2.setSelectionRange(pos, pos); }
  }, now ? 0 : 300);
}
async function pickCliente(i){
  const v = vendState(); const c = v.found[i]; if(!c) return;
  v.cliente = { ...c }; v.resumen = null; v.found = []; v.q = '';
  saveVend(); document.getElementById('vdCliente').innerHTML = vendClienteHtml();
  try{ const { data } = await sb.rpc('cliente_resumen', { p_nit: c.nit }); if(v.cliente && v.cliente.nit === c.nit){ v.resumen = data; document.getElementById('vdCliente').innerHTML = vendClienteHtml(); renderVendLines(); } }catch(e){}
}
function nuevoCliente(){
  const v = vendState(); const q = v.q.trim(); const dig = q.replace(/\D/g, '');
  v.cliente = { nuevo: true, nit: dig.length >= 5 && dig.length <= 15 && !/[a-z]/i.test(q) ? dig : '', nombre: /[a-z]/i.test(q) ? q : '', whatsapp: '', ciudad: '', direccion: '' };
  v.resumen = null; v.found = []; v.q = '';
  saveVend(); document.getElementById('vdCliente').innerHTML = vendClienteHtml();
  const el = document.getElementById(v.cliente.nit ? 'vcNombre' : 'vcNit'); if(el) el.focus();
  resumenNuevo();
}
// Cliente nuevo en la lista, pero con cuenta en la tienda: trae su % habitual por la cédula
let resTimer = null;
function resumenNuevo(){
  clearTimeout(resTimer);
  resTimer = setTimeout(async () => {
    const v = vendState(), c = v.cliente; if(!c || !c.nuevo) return;
    const nit = (c.nit || '').replace(/\D/g, '');
    if(nit.length < 5){ if(v.resumen){ v.resumen = null; renderVendLines(); } return; }
    try{
      const { data } = await sb.rpc('cliente_resumen', { p_nit: nit });
      if(v.cliente === c && (c.nit || '').replace(/\D/g, '') === nit){ v.resumen = data && Number(data.pct_sugerido) ? data : null; renderVendLines(); }
    }catch(e){}
  }, 400);
}
function cambiarCliente(){ const v = vendState(); v.cliente = null; v.resumen = null; saveVend(); document.getElementById('vdCliente').innerHTML = vendClienteHtml(); const q = document.getElementById('vdQ'); if(q) q.focus(); }
function vendClienteField(){
  const v = vendState(); if(!v.cliente) return;
  const g = id => document.getElementById(id).value;
  const antes = v.cliente.nit;
  Object.assign(v.cliente, { nit: g('vcNit'), nombre: g('vcNombre'), whatsapp: g('vcWa'), ciudad: g('vcCiudad'), direccion: g('vcDir') });
  saveVend();
  if(v.cliente.nuevo && v.cliente.nit !== antes) resumenNuevo();
}
function addFrecuente(id){ if(addToCart(id, 1)){ renderVendLines(); document.getElementById('vdCliente').innerHTML = vendClienteHtml(); } }

function renderVendLines(){
  const c = loadCart();
  const max = descMax();
  document.getElementById('vdItems').innerHTML = c.length ? `<div class="vd-lines">${c.map(it => {
    const d = lineDesc(it), own = pctNum(it.d) != null, np = netPrice(it.price, d);
    return `<div class="vd-line">
      <div class="vd-l1"><div class="vd-name"><b>${esc(it.name)}</b><small>${it.code ? esc(it.code) + ' · ' : ''}catálogo ${fmt(it.price)}</small></div>
        <button class="vd-x" onclick="askQuitar(${it.id})" aria-label="Quitar ${esc(it.name)} del pedido"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6M10 11v6M14 11v6"/></svg>Quitar</button></div>${delAskHtml(it)}
      <div class="vd-l2">
        <div class="stepper sm"><button onclick="cartStep(${it.id},-1);renderVendLines()" ${it.qty <= 1 ? 'disabled' : ''} aria-label="Menos">−</button><span>${it.qty}</span><button onclick="cartStep(${it.id},1);renderVendLines()" ${it.disp != null && it.qty >= it.disp ? 'disabled' : ''} aria-label="Más">+</button></div>
        <label class="vd-pct ${own ? 'own' : ''}" title="% de descuento de este producto (vacío = el del pedido)"><input type="text" inputmode="decimal" value="${own ? esc(it.d) : ''}" placeholder="${d}" onchange="setLineDesc(${it.id},this.value)" aria-label="% de descuento de ${esc(it.name)}"><span>%</span></label>
        <div class="vd-net">${d ? `<s>${fmt(it.price)}</s>` : ''}<b>${fmt(np)}</b><small>c/u</small></div>
        <div class="vd-sub">${fmt(np * it.qty)}</div>
      </div></div>`;
  }).join('')}</div>` : '<div class="empty">Todavía no hay productos. Búscalos en el catálogo y agrégalos.</div>';
  const t = vendTotals(c);
  const e = escalaPara(t.cat);
  const g = pctNum(vendState().desc);
  let sug = '';
  if(c.length && escalas().length){
    sug = e.pct ? `Por <b>${fmt(t.cat)}</b> a precio de catálogo, la escala sugiere <b>${e.pct}%</b>.` : `Aún no alcanza la primera escala.`;
    if(e.next) sug += ` Le faltan <b>${fmt(e.next.desde - t.cat)}</b> para el ${e.next.pct}%.`;
    if(e.pct && g !== e.pct) sug += ` <button class="btn-sm btn" onclick="aplicarEscala(${e.pct})">Aplicar ${e.pct}%</button>`;
  }
  const r = vendState().resumen, cp = r && Number(r.pct_sugerido);
  if(c.length && cp) sug = `Este cliente tiene <b>${cp}%</b> como descuento habitual.${g !== cp ? ` <button class="btn-sm btn" onclick="aplicarEscala(${cp})">Aplicar ${cp}%</button>` : ''}` + (sug ? '<br>' + sug : '');
  document.getElementById('vdSug').innerHTML = sug;
  document.getElementById('vdSug').style.display = sug ? '' : 'none';
  document.getElementById('vdTotals').innerHTML = `<div><span>Subtotal a precio de catálogo</span><b>${fmt(t.cat)}</b></div>
    <div class="vd-dsc"><span>Descuento</span><b>${t.desc ? '−' + fmt(t.desc) : fmt(0)}</b></div>
    <div class="vd-tot"><span>Total a pagar</span><b>${fmt(t.tot)}</b></div>`;
  document.getElementById('vdMaxNote').textContent = `Máximo ${max}%. Si un producto lleva otro %, escríbelo en su casilla.`;
  document.getElementById('cartCount').textContent = c.reduce((s, it) => s + it.qty, 0);
}
function setLineDesc(id, val){
  const c = loadCart(); const it = c.find(x => x.id === id); if(!it) return;
  const d = pctNum(val);
  if(d != null && (d < 0 || d > descMax())){ showToast(`El descuento debe estar entre 0% y ${descMax()}%`); renderVendLines(); return; }
  it.d = d == null ? null : d;
  saveCart(c); renderVendLines();
}
function setVendDesc(val){
  const d = pctNum(val);
  if(d != null && (d < 0 || d > descMax())){ showToast(`El descuento debe estar entre 0% y ${descMax()}%`); document.getElementById('vdDesc').value = vendState().desc; return; }
  vendState().desc = d == null ? '' : d; saveVend(); renderVendLines();
}
function aplicarEscala(p){ document.getElementById('vdDesc').value = p; setVendDesc(p); }
function vendField(){
  const v = vendState();
  v.entrega = document.getElementById('vdEntrega').value;
  v.dir = document.getElementById('vdDir').value;
  v.nota = document.getElementById('vdNota').value;
  v.plazo = Number(document.getElementById('vdPlazo').value) || 0;
  v.vendedor = document.getElementById('vdVendedor').disabled ? '' : document.getElementById('vdVendedor').value;
  v.vendMan = document.getElementById('vdVendMan').value;
  if(vendManBox() && document.activeElement === document.getElementById('vdVendedor')) document.getElementById('vdVendMan').focus();
  document.getElementById('vdDirBox').style.display = v.entrega === 'recoger' ? 'none' : '';
  saveVend();
}
function seguirComprando(){ closeModal('vendModal'); document.getElementById('searchBox').focus(); }

async function confirmVendOrder(){
  const v = vendState();
  if(v.cliente) vendClienteField();
  const msg = document.getElementById('vdMsg');
  const err = t => { msg.innerHTML = `<div class="msg err">${esc(t)}</div>`; msg.scrollIntoView({ block: 'nearest' }); };
  const c = v.cliente;
  if(!c) return err('Busca o crea el cliente del pedido.');
  const nit = String(c.nit || '').replace(/[^0-9-]/g, ''), nd = nit.replace(/-/g, '').length;
  if(nd < 5 || nd > 15) return err('Revisa la cédula o NIT del cliente: debe tener entre 5 y 15 dígitos.');
  if(String(c.nombre || '').trim().length < 3) return err('Escribe el nombre del cliente.');
  const wa = String(c.whatsapp || '').replace(/\D/g, '');
  if(wa && (wa.length < 10 || wa.length > 15)) return err('El WhatsApp del cliente debe tener 10 dígitos.');
  if(v.entrega !== 'recoger' && String(v.dir || c.direccion || '').trim().length < 5) return err('Escribe la dirección del cliente o la de entrega.');
  const manual = isAdmin() && v.vendedor === VEND_MANUAL ? String(v.vendMan || '').trim() : '';
  if(isAdmin() && v.vendedor === VEND_MANUAL && manual.length < 3) return err('Escribe el nombre del vendedor.');
  const btn = document.getElementById('vdSubmit'); btn.disabled = true; btn.textContent = 'Registrando…';
  const notes = await refreshCart();
  if(notes.length){ btn.disabled = false; btn.textContent = 'Registrar pedido'; renderVendLines(); return err(notes.join(' ') + ' Revisa y vuelve a registrar.'); }
  const cart = loadCart();
  if(!cart.length){ btn.disabled = false; btn.textContent = 'Registrar pedido'; return err('El pedido no tiene productos.'); }
  let res;
  try{
    res = await sb.rpc('create_order_vendedor', {
      p_cliente: { nit, nombre: c.nombre.trim(), whatsapp: wa, ciudad: (c.ciudad || '').trim(), direccion: (c.direccion || '').trim() },
      p_items: cart.map(it => ({ product_id: it.id, qty: it.qty, desc: pctNum(it.d) })),
      p_desc: pctNum(v.desc) || 0, p_entrega: v.entrega, p_direccion: (v.dir || '').trim() || (c.direccion || '').trim(), p_ciudad: c.ciudad || '', p_nota: v.nota, p_medio: null, p_plazo: Number(v.plazo) || 0, p_vendedor: isAdmin() && v.vendedor && v.vendedor !== VEND_MANUAL ? v.vendedor : null, p_vendedor_nombre: manual || null,
    });
  }catch(e){ res = { error: e }; }
  btn.disabled = false; btn.textContent = 'Registrar pedido';
  if(res.error) return err('No se pudo registrar: ' + friendlyError(res.error));
  saveCart([]);
  if(manual) recordarVendManual(manual);
  Object.assign(v, { cliente: null, resumen: null, desc: '', entrega: 'recoger', dir: '', medio: '', nota: '', plazo: 0, vendedor: '', vendMan: '', q: '', found: [] });
  saveVend();
  closeModal('vendModal');
  render(); loadPage(false);
  openTotalizador(res.data);
}

// ── Totalizador: carta, tirilla e imagen ──
let lastTot = null;
// Aviso de pronto pago: se puede quitar por cliente con el chulito del totalizador (se recuerda por cédula/NIT)
const PP_NO_KEY = 'jk2m_pronto_pago_no';
function ppClave(o){ const n = String(o.nit_cc || o.nit || '').replace(/\D/g, ''); return n || ('pedido-' + o.id); }
function ppActivo(o){ const l = lsGet(PP_NO_KEY, []); return !(Array.isArray(l) && l.includes(ppClave(o))); }
function ppCambiar(on){
  if(!lastTot) return;
  const k = ppClave(lastTot), l = (lsGet(PP_NO_KEY, []) || []).filter(x => x !== k);
  if(!on) l.push(k);
  lsSet(PP_NO_KEY, l.slice(-500));
  openTotalizador(lastTot);
}
function totDue(o){
  const dias = Number(state.settings.pronto_pago_dias) || 0, pct = Number(state.settings.pronto_pago_pct) || 0;
  if(!dias || !pct || !ppActivo(o)) return null;
  const d = new Date(o.created_at || Date.now()); d.setDate(d.getDate() + dias);
  return { pct, dias, fecha: d.toLocaleDateString('es-CO', { day: 'numeric', month: 'long', year: 'numeric' }) };
}
function totRows(o){
  return (o.items || []).map(i => {
    const pc = Number(i.precio_catalogo != null ? i.precio_catalogo : i.price), d = Number(i.desc_pct) || 0;
    return { code: i.code || '', name: i.name, qty: i.qty, pc, d, net: Number(i.price), sub: Number(i.price) * i.qty, rep: i.reemplaza || '' };
  });
}
function totDoc(o, fmtType){
  const rows = totRows(o), due = totDue(o), novs = o.novedades || [];
  const cat = o.subtotal_catalogo != null ? Number(o.subtotal_catalogo) : rows.reduce((s, r) => s + r.pc * r.qty, 0);
  const dsc = o.descuento != null ? Number(o.descuento) : cat - Number(o.total);
  const fecha = new Date(o.created_at).toLocaleString('es-CO', { dateStyle: 'medium', timeStyle: 'short' });
  const cli = [o.name, o.nit_cc ? 'CC/NIT ' + o.nit_cc : '', o.whatsapp ? 'Tel. ' + o.whatsapp : '', [o.direccion, o.ciudad].filter(Boolean).join(', ')].filter(Boolean);
  const pie = due ? `<p class="pp"><b>${due.pct}% adicional</b> si paga antes del ${due.fecha} (${due.dias} días de la factura).</p>` : '';
  if(fmtType === 'tirilla'){
    return `<div class="tk"><img src="logo-jk2m.png" alt=""><h1>${esc(storeName())}</h1>
      <p class="c">Pedido #${o.id} · ${esc(fecha)}</p>${o.vendedor ? `<p class="c vd"><b>Vendedor: ${esc(o.vendedor)}</b></p>` : ''}
      <p class="c"><b>${esc(plazoTexto(o.plazo_dias))}</b>${plazoVence(o) ? ' · vence ' + esc(plazoVence(o)) : ''}</p>
      <hr><p>${cli.map(esc).join('<br>')}</p><hr>
      ${rows.map(r => `<div class="it"><b>${esc(r.name)}</b>${r.code ? `<small>${esc(r.code)}</small>` : ''}${r.rep ? `<div class="mut">Reemplaza a ${esc(r.rep)}</div>` : ''}
        <div class="ln"><span>${r.qty} × ${fmt(r.pc)}${r.d ? ` −${r.d}%` : ''}</span><span>${fmt(r.sub)}</span></div>${r.d ? `<div class="ln mut"><span>Precio con desc.</span><span>${fmt(r.net)} c/u</span></div>` : ''}</div>`).join('')}
      <hr><div class="ln"><span>Precio de catálogo</span><span>${fmt(cat)}</span></div>
      <div class="ln"><span>Descuento</span><span>${dsc ? '−' + fmt(dsc) : fmt(0)}</span></div>
      <div class="ln tot"><span>TOTAL</span><span>${fmt(o.total)}</span></div>
      ${novs.length ? `<hr><p class="c"><b>NOVEDADES – NO DESPACHADO</b></p>${novs.map(n => `<div class="it"><b>${esc(n.name)}</b><div class="ln"><span>${n.qty} und · ${esc(n.motivo)}</span><span>${fmt(n.sub)}</span></div>${n.cambio ? `<div class="mut">Cambiada por ${esc(n.cambio)}</div>` : ''}${n.nota ? `<div class="mut">${esc(n.nota)}</div>` : ''}</div>`).join('')}<div class="ln mut"><span>Pedido original</span><span>${fmt(o.total_pedido)}</span></div>${o.total_cambios ? `<div class="ln mut"><span>Cambios de referencia</span><span>+${fmt(o.total_cambios)}</span></div>` : ''}` : ''}
      <hr>${pie}<p class="c mut">${esc(entregaTexto(o))}${o.medio_pago ? ' · ' + esc(o.medio_pago) : ''}</p>${o.nota ? `<p class="mut">Nota: ${esc(o.nota)}</p>` : ''}</div>`;
  }
  return `<div class="dc"><div class="hd"><img src="logo-jk2m.png" alt=""><div><h1>Pedido #${o.id}</h1><p>${esc(fecha)}</p></div></div>
    <div class="cl"><div><small>Cliente</small><b>${esc(o.name || '')}</b><span>${cli.slice(1).map(esc).join(' · ')}</span></div>
      <div><small>Vendedor</small><b>${esc(o.vendedor || '—')}</b></div>
      <div><small>Forma de pago</small><b>${esc(plazoTexto(o.plazo_dias))}</b>${plazoVence(o) ? `<span>Vence el ${esc(plazoVence(o))}</span>` : ''}</div>
      <div><small>Entrega</small><b>${esc(entregaTexto(o))}</b>${o.medio_pago ? `<span>Pago: ${esc(o.medio_pago)}</span>` : ''}</div></div>
    <table><thead><tr><th>Código</th><th>Producto</th><th class="n">Cant.</th><th class="n">Precio catálogo</th><th class="n">Desc.</th><th class="n">Precio con desc.</th><th class="n">Subtotal</th></tr></thead>
    <tbody>${rows.map(r => `<tr><td class="cd">${esc(r.code)}</td><td>${esc(r.name)}${r.rep ? `<br><small>Reemplaza a ${esc(r.rep)}</small>` : ''}</td><td class="n">${r.qty}</td><td class="n">${fmt(r.pc)}</td><td class="n">${r.d ? r.d + '%' : '—'}</td><td class="n">${fmt(r.net)}</td><td class="n b">${fmt(r.sub)}</td></tr>`).join('')}</tbody></table>
    ${novs.length ? `<div class="nv"><h3>Novedades – no despachado</h3><table><thead><tr><th>Código</th><th>Producto</th><th class="n">Cant.</th><th>Motivo</th><th class="n">Valor</th></tr></thead>
      <tbody>${novs.map(n => `<tr><td class="cd">${esc(n.code || '')}</td><td>${esc(n.name)}${n.cambio ? `<br><small>Cambiada por ${esc(n.cambio)}</small>` : ''}${n.nota ? `<br><small>${esc(n.nota)}</small>` : ''}</td><td class="n">${n.qty}</td><td>${esc(n.motivo)}</td><td class="n">${fmt(n.sub)}</td></tr>`).join('')}</tbody></table>
      <p>Pedido original ${fmt(o.total_pedido)} · No despachado −${fmt(novs.reduce((a, n) => a + n.sub, 0))}${o.total_cambios ? ` · Cambios de referencia +${fmt(o.total_cambios)}` : ''} · <b>Despachado ${fmt(o.total)}</b></p></div>` : ''}
    <div class="tt"><div><span>Total a precio de catálogo</span><b>${fmt(cat)}</b></div><div><span>Descuento</span><b>${dsc ? '−' + fmt(dsc) : fmt(0)}</b></div><div class="big"><span>Total a pagar</span><b>${fmt(o.total)}</b></div></div>
    ${pie}${o.nota ? `<p class="nt">Nota: ${esc(o.nota)}</p>` : ''}<p class="ft">${esc(storeName())} · Gracias por su compra</p></div>`;
}
const TOT_CSS = {
  carta: `@page{size:letter;margin:14mm}body{font-family:Arial,Helvetica,sans-serif;color:#14181D;margin:0}
    .dc .hd{display:flex;justify-content:space-between;align-items:center;border-bottom:3px solid #84D900;padding-bottom:10px;margin-bottom:14px}
    .dc .hd img{height:58px;background:#1B2026;padding:6px 10px;border-radius:6px}.dc .hd div{text-align:right}.dc h1{margin:0;font-size:22px}.dc .hd p{margin:2px 0;color:#555;font-size:13px}
    .cl{display:flex;gap:24px;margin-bottom:14px}.cl div{flex:1;display:flex;flex-direction:column;font-size:13px}.cl small{color:#777;text-transform:uppercase;font-size:10px;letter-spacing:.06em}.cl b{font-size:15px}
    table{width:100%;border-collapse:collapse;font-size:12px}th{background:#1B2026;color:#fff;text-align:left;padding:7px 6px;font-weight:600}td{padding:6px;border-bottom:1px solid #ddd;vertical-align:top}
    .n{text-align:right;white-space:nowrap}.b{font-weight:700}.cd{font-family:monospace;font-size:11px;white-space:nowrap}tbody tr:nth-child(even) td{background:#f6f7f8}
    .tt{margin:12px 0 0 auto;width:300px;font-size:14px}.tt div{display:flex;justify-content:space-between;padding:4px 0}.tt .big{border-top:2px solid #14181D;margin-top:4px;padding-top:8px;font-size:18px}
    .pp{background:#F3FFE0;border:1px solid #84D900;border-radius:6px;padding:8px 10px;font-size:13px;margin-top:14px}.nt{font-size:13px}
    .nv{margin-top:14px;border:1px solid #F0A020;border-radius:6px;padding:8px 10px;background:#FFF8EA}.nv h3{margin:0 0 6px;font-size:13px;color:#A15C00;text-transform:uppercase;letter-spacing:.04em}.nv th{background:#A15C00}.nv td{background:#fff!important}.nv p{margin:6px 0 0;font-size:12px}.ft{text-align:center;color:#777;font-size:11px;margin-top:20px}`,
  tirilla: `@page{size:80mm auto;margin:0}*{box-sizing:border-box}body{font-family:Arial,Helvetica,sans-serif;color:#000;margin:0 auto;width:64mm;max-width:100%;padding:3mm 0;font-size:11px;overflow-wrap:anywhere}
    .ln span:last-child{white-space:nowrap;text-align:right}
    .tk img{display:block;margin:0 auto 4px;height:34px;filter:grayscale(1) brightness(0)}.tk h1{text-align:center;font-size:14px;margin:0 0 2px}.tk p{margin:2px 0}.c{text-align:center}
    hr{border:0;border-top:1px dashed #000;margin:6px 0}.it{margin:0 0 5px}.it b{display:block;font-size:11px}.it small{font-family:monospace;font-size:10px}
    .ln{display:flex;justify-content:space-between;gap:6px}.tot{font-size:14px;font-weight:700;margin-top:3px}.mut{color:#333;font-size:10px}.pp{font-size:10px;border:1px solid #000;padding:4px;text-align:center}`,
};
function totHtmlDoc(o, fmtType, extra){
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Pedido ${o.id}</title><base href="${location.href.replace(/[#?].*$/, '')}"><style>${TOT_CSS[fmtType]}${extra || ''}</style></head><body>${totDoc(o, fmtType)}</body></html>`;
}
function openTotalizador(o){
  lastTot = o;
  document.getElementById('totTitle').textContent = 'Pedido #' + o.id + ' registrado';
  // Vista previa en un marco aparte para que los estilos de impresión no toquen la tienda
  const fr = document.getElementById('totPreview');
  const wa = o.whatsapp ? waLink(o.whatsapp, totWaText(o)) : '';
  const a = document.getElementById('totWa'); a.style.display = wa ? '' : 'none'; if(wa) a.href = wa;
  const hayPP = Number(state.settings.pronto_pago_dias) && Number(state.settings.pronto_pago_pct);
  document.getElementById('totPPBox').style.display = hayPP ? '' : 'none';
  document.getElementById('totPP').checked = ppActivo(o);
  document.getElementById('totPPTxt').textContent = `Mostrar aviso de pronto pago (${Number(state.settings.pronto_pago_pct) || 0}% si paga en ${Number(state.settings.pronto_pago_dias) || 0} días) para este cliente`;
  openModal('totModal');
  // En el celular la hoja carta se ve completa pero reducida, igual que impresa
  const ANCHO = 760, w = fr.clientWidth || ANCHO, z = w < 700 ? Math.max(.35, (w - 2) / ANCHO) : 1;
  fr.onload = () => { try{ const d = fr.contentDocument; fr.style.height = Math.ceil(d.documentElement.getBoundingClientRect().height * (z < 1 && !CSS.supports('zoom', '1') ? z : 1) + 4) + 'px'; }catch(e){} };
  fr.srcdoc = totHtmlDoc(o, 'carta', 'body{padding:14px;background:#fff}' + (z < 1 ? `html{zoom:${z.toFixed(3)}}body{width:${ANCHO - 28}px}` : ''));
}
function totWaText(o){
  const rows = totRows(o), due = totDue(o);
  const l = [`Hola ${o.name}, este es su pedido *#${o.id}* en ${storeName()}:`, ''];
  rows.forEach(r => l.push(`${r.qty} × ${r.name}${r.code ? ' (' + r.code + ')' : ''}`, r.d ? `   ${fmt(r.pc)} −${r.d}% = ${fmt(r.net)} c/u → ${fmt(r.sub)}` : `   ${fmt(r.pc)} c/u → ${fmt(r.sub)}`));
  const cat = o.subtotal_catalogo != null ? Number(o.subtotal_catalogo) : rows.reduce((s, r) => s + r.pc * r.qty, 0);
  l.push('', `Precio de catálogo: ${fmt(cat)}`, `Descuento: ${fmt(cat - Number(o.total))}`, `*Total a pagar: ${fmt(o.total)}*`);
  if(o.novedades && o.novedades.length){ l.push('', '*Novedades – no despachado:*'); o.novedades.forEach(n => l.push(`${n.qty} × ${n.name} (${n.motivo})${n.cambio ? ' → cambiada por ' + n.cambio : ''}`)); l.push(`Pedido original: ${fmt(o.total_pedido)}`); if(o.total_cambios) l.push(`Cambios de referencia: +${fmt(o.total_cambios)}`); }
  if(due) l.push('', `${due.pct}% adicional si paga antes del ${due.fecha}.`);
  l.push('', `Forma de pago: ${plazoTexto(o.plazo_dias)}${plazoVence(o) ? ' (vence el ' + plazoVence(o) + ')' : ''}`);
  if(o.vendedor) l.push(`Vendedor: ${o.vendedor}`);
  return l.join('\n');
}
function printTot(fmtType){
  if(!lastTot) return;
  let fr = document.getElementById('totFrame');
  if(fr) fr.remove();
  fr = document.createElement('iframe'); fr.id = 'totFrame';
  fr.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0';
  document.body.appendChild(fr);
  const doc = fr.contentWindow.document;
  doc.open();
  doc.write(totHtmlDoc(lastTot, fmtType));
  doc.close();
  const go = () => { try{ fr.contentWindow.focus(); fr.contentWindow.print(); }catch(e){} };
  const img = doc.querySelector('img');
  if(img && !img.complete){ img.onload = img.onerror = () => setTimeout(go, 50); } else setTimeout(go, 50);
}
// Imagen del totalizador (para compartir por WhatsApp)
function totCanvas(o){
  const rows = totRows(o), due = totDue(o);
  const W = 900, pad = 36, rowH = 46;
  const H = 324 + rows.length * rowH + (due ? 50 : 0) + 40;
  const cv = document.createElement('canvas'); cv.width = W; cv.height = H;
  const x = cv.getContext('2d');
  x.fillStyle = '#FFFFFF'; x.fillRect(0, 0, W, H);
  x.fillStyle = '#1B2026'; x.fillRect(0, 0, W, 104);
  if(LOGO_IMG.complete && LOGO_IMG.naturalWidth) x.drawImage(LOGO_IMG, pad, 16, 168, 72);
  x.textAlign = 'right'; x.fillStyle = '#F2F4F6'; x.font = '700 26px Arial'; x.fillText('Pedido #' + o.id, W - pad, 48);
  x.font = '15px Arial'; x.fillStyle = '#B8C0C9'; x.fillText(new Date(o.created_at).toLocaleString('es-CO') + (o.vendedor ? ' · Vendedor: ' + o.vendedor : ''), W - pad, 76);
  x.textAlign = 'left';
  let y = 140;
  x.fillStyle = '#14181D'; x.font = '700 20px Arial'; x.fillText(fitText(x, o.name || '', W - 2 * pad), pad, y);
  x.font = '15px Arial'; x.fillStyle = '#555'; y += 24;
  x.fillText(fitText(x, [o.nit_cc ? 'CC/NIT ' + o.nit_cc : '', o.whatsapp ? 'Tel. ' + o.whatsapp : '', [o.direccion, o.ciudad].filter(Boolean).join(', '), entregaTexto(o)].filter(Boolean).join(' · '), W - 2 * pad), pad, y);
  y += 24; x.font = '700 15px Arial'; x.fillStyle = '#14181D';
  x.fillText(fitText(x, (o.vendedor ? 'Vendedor: ' + o.vendedor + '   ·   ' : '') + plazoTexto(o.plazo_dias) + (plazoVence(o) ? ' (vence el ' + plazoVence(o) + ')' : ''), W - 2 * pad), pad, y);
  y += 30;
  const cols = [[pad, 'PRODUCTO', 'left'], [470, 'CANT.', 'right'], [590, 'CATÁLOGO', 'right'], [660, 'DESC.', 'right'], [770, 'CON DESC.', 'right'], [W - pad, 'SUBTOTAL', 'right']];
  x.fillStyle = '#1B2026'; x.fillRect(pad - 10, y - 20, W - 2 * pad + 20, 30);
  x.font = '700 13px Arial'; x.fillStyle = '#FFFFFF';
  cols.forEach(([cx, t, al]) => { x.textAlign = al; x.fillText(t, cx, y); });
  y += 34;
  rows.forEach((r, i) => {
    if(i % 2){ x.fillStyle = '#F3F4F6'; x.fillRect(pad - 10, y - 22, W - 2 * pad + 20, rowH); }
    x.textAlign = 'left'; x.fillStyle = '#14181D'; x.font = '15px Arial'; x.fillText(fitText(x, r.name, 470 - 60 - pad), pad, y);
    x.font = '600 12px Arial'; x.fillStyle = '#5E8F00'; x.fillText(r.code, pad, y + 17);
    x.font = '15px Arial'; x.fillStyle = '#14181D'; x.textAlign = 'right';
    x.fillText(String(r.qty), 470, y); x.fillText(fmt(r.pc), 590, y); x.fillText(r.d ? r.d + '%' : '—', 660, y); x.fillText(fmt(r.net), 770, y);
    x.font = '700 15px Arial'; x.fillText(fmt(r.sub), W - pad, y);
    y += rowH;
  });
  const cat = o.subtotal_catalogo != null ? Number(o.subtotal_catalogo) : rows.reduce((s, r) => s + r.pc * r.qty, 0);
  y += 6; x.strokeStyle = '#14181D'; x.beginPath(); x.moveTo(W - 360, y); x.lineTo(W - pad, y); x.stroke(); y += 26;
  const tl = (l, v, big) => { x.textAlign = 'left'; x.font = (big ? '700 22px' : '16px') + ' Arial'; x.fillStyle = '#14181D'; x.fillText(l, W - 360, y); x.textAlign = 'right'; x.fillText(v, W - pad, y); y += big ? 34 : 26; };
  tl('Precio de catálogo', fmt(cat)); tl('Descuento', cat - Number(o.total) ? '−' + fmt(cat - Number(o.total)) : fmt(0)); tl('Total a pagar', fmt(o.total), true);
  if(due){ x.textAlign = 'left'; x.fillStyle = '#5E8F00'; x.font = '600 15px Arial'; x.fillText(`${due.pct}% adicional si paga antes del ${due.fecha}.`, pad, y + 6); }
  return cv;
}
function shareTot(){
  if(!lastTot) return;
  const cv = totCanvas(lastTot);
  cv.toBlob(async blob => {
    const file = new File([blob], 'pedido-' + lastTot.id + '.png', { type: 'image/png' });
    if(navigator.canShare && navigator.canShare({ files: [file] })){
      try{ await navigator.share({ files: [file], text: 'Pedido #' + lastTot.id + ' — ' + fmt(lastTot.total) }); return; }catch(e){}
    }
    const a = document.createElement('a'); a.download = file.name; a.href = cv.toDataURL('image/png'); a.click();
  }, 'image/png');
}

// ── Mis ventas ──
async function openMisVentas(){
  const box = document.getElementById('ventasList');
  box.innerHTML = '<div class="empty">Cargando…</div>';
  openModal('ventasModal');
  let res;
  try{ res = await sb.rpc('mis_ventas', { p_limit: 60 }); }catch(e){ res = { error: e }; }
  if(res.error){ box.innerHTML = `<div class="empty">${esc(friendlyError(res.error))}</div>`; return; }
  state.misVentas = res.data || [];
  box.innerHTML = state.misVentas.length ? state.misVentas.map((o, i) => `<button class="my-order vd-venta" onclick="closeModal('ventasModal');openTotalizador(state.misVentas[${i}])">
      <b>#${o.id} · ${esc(o.name || '')}</b><span>${new Date(o.created_at).toLocaleDateString('es-CO')} · ${plazoTexto(o.plazo_dias)} · <span class="st st-${o.status}">${ESTADOS[o.status] || o.status}</span>${isAdmin() && o.vendedor ? ' · ' + esc(o.vendedor) : ''}</span><span>${fmt(o.total)}${Number(o.descuento) ? ` <small>(desc. ${fmt(o.descuento)})</small>` : ''}</span></button>`).join('')
    : '<div class="empty">Todavía no has registrado pedidos.</div>';
}

// ───────────────────────────── Admin: vendedores ───────────────────────
async function openVendedoresAdmin(){
  const box = document.getElementById('vendList');
  document.getElementById('vaMsg').innerHTML = '';
  ['vaCed', 'vaNom', 'vaClave'].forEach(id => { document.getElementById(id).value = ''; });
  document.getElementById('vaTipo').value = 'vendedor'; vaTipoChange();
  box.innerHTML = '<div class="empty">Cargando…</div>';
  openModal('vendedoresModal');
  await loadVendedores();
}
async function loadVendedores(){
  const box = document.getElementById('vendList');
  const { data, error } = await sb.from('profiles').select('id,nombre,cedula,activo,is_admin,rol,created_at').in('rol', ['vendedor', 'mostrador']).order('nombre');
  if(error){ box.innerHTML = `<div class="msg err">${esc(friendlyError(error))}. ¿Ya corriste migracion_vendedores_v4.sql?</div>`; return; }
  box.innerHTML = data.length ? `<div class="va-list">${data.map(u => `<div class="va-row ${u.activo ? '' : 'off'}">
      <div><b>${esc(u.nombre || 'Sin nombre')}${u.is_admin ? ' <span class="badge">Administrador</span>' : u.rol === 'mostrador' ? ' <span class="badge mos">Mostrador · solo consulta</span>' : ''}</b><span>${u.rol === 'mostrador' ? 'Usuario' : 'Cédula'} ${esc(u.cedula || '')}${u.activo ? '' : ' · <em>Desactivado</em>'}</span></div>
      <div class="row" style="gap:6px;flex-wrap:wrap"><button class="btn-outline btn-sm" onclick="claveVendedorUI('${u.id}','${esc(u.nombre || '')}')">Cambiar clave</button>
      ${u.is_admin ? '' : `<button class="btn-outline btn-sm" onclick="activarVendedorUI('${u.id}',${!u.activo})">${u.activo ? 'Desactivar' : 'Activar'}</button>`}</div></div>`).join('')}</div>`
    : '<div class="empty">Todavía no hay vendedores.</div>';
}
async function crearVendedorUI(){
  const tipo = document.getElementById('vaTipo').value, mos = tipo === 'mostrador';
  const raw = document.getElementById('vaCed').value.trim();
  const ced = mos ? raw.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]/g, '') : raw.replace(/\D/g, '');
  const nom = document.getElementById('vaNom').value.trim();
  const cl = document.getElementById('vaClave').value;
  const msg = document.getElementById('vaMsg');
  if(mos && (ced.length < 3 || ced.length > 20)){ msg.innerHTML = '<div class="msg err">El usuario debe tener entre 3 y 20 letras o números (ej. tiger).</div>'; return; }
  if(!mos && (ced.length < 5 || ced.length > 15)){ msg.innerHTML = '<div class="msg err">La cédula debe tener entre 5 y 15 dígitos.</div>'; return; }
  if(nom.length < 3){ msg.innerHTML = '<div class="msg err">Escribe el nombre.</div>'; return; }
  if(cl.length < 6){ msg.innerHTML = '<div class="msg err">La clave debe tener mínimo 6 caracteres.</div>'; return; }
  const btn = document.getElementById('vaBtn'); btn.disabled = true;
  const adm = tipo === 'admin';
  let res; try{ res = await sb.rpc('crear_vendedor', { p_cedula: ced, p_nombre: nom, p_clave: cl, p_admin: adm, p_tipo: tipo }); }catch(e){ res = { error: e }; }
  btn.disabled = false;
  if(res.error){ msg.innerHTML = `<div class="msg err">${esc(friendlyError(res.error))}</div>`; return; }
  msg.innerHTML = `<div class="msg ok">Listo. ${esc(nom)} entra con ${mos ? 'el usuario' : 'la cédula'} <b>${esc(ced)}</b> y la clave que escribiste${adm ? ', con <b>acceso total de administrador</b>' : mos ? '. Solo consulta, con precio de catálogo ÷ 0,7 (con 30 % de descuento vuelve al de catálogo)' : ''}.</div>`;
  document.getElementById('vaTipo').value = 'vendedor'; vaTipoChange();
  ['vaCed', 'vaNom', 'vaClave'].forEach(id => { document.getElementById(id).value = ''; });
  loadVendedores();
}
function vaTipoChange(){
  const mos = document.getElementById('vaTipo').value === 'mostrador';
  document.getElementById('vaCedLbl').textContent = mos ? 'Usuario (ej. tiger)' : 'Cédula';
  document.getElementById('vaCed').setAttribute('inputmode', mos ? 'text' : 'numeric');
}
async function claveVendedorUI(id, nombre){
  const cl = prompt('Nueva clave para ' + nombre + ' (mínimo 6 caracteres):');
  if(!cl) return;
  const { error } = await sb.rpc('clave_vendedor', { p_id: id, p_clave: cl });
  document.getElementById('vaMsg').innerHTML = error ? `<div class="msg err">${esc(friendlyError(error))}</div>` : `<div class="msg ok">Clave de ${esc(nombre)} actualizada.</div>`;
}
async function activarVendedorUI(id, activo){
  const { error } = await sb.rpc('activar_vendedor', { p_id: id, p_activo: activo });
  if(error){ document.getElementById('vaMsg').innerHTML = `<div class="msg err">${esc(friendlyError(error))}</div>`; return; }
  loadVendedores();
}

// ───────────────────────────── Admin: escalas de descuento ─────────────
function escalasEditorHtml(){
  const rows = escalas();
  return `<div class="cfg-box"><h3>Descuentos del vendedor</h3>
    <p class="note">La escala solo <b>sugiere</b> el % según el valor del pedido a precio de catálogo; el vendedor lo puede cambiar. El catálogo siempre muestra el precio de catálogo.</p>
    <div id="escRows">${rows.map((r, i) => escRowHtml(r)).join('')}</div>
    <button class="btn-outline btn-sm" onclick="addEscRow()">+ Agregar escala</button>
    <div class="vd-grid" style="margin-top:14px">
      <div class="field"><label for="cfDmax">Descuento máximo que puede dar un vendedor (%)</label><input id="cfDmax" type="number" min="0" max="90" value="${esc(state.settings.desc_max != null ? state.settings.desc_max : 30)}"></div>
      <div class="field"><label for="cfPpPct">Pronto pago: % adicional</label><input id="cfPpPct" type="number" min="0" max="50" value="${esc(state.settings.pronto_pago_pct != null ? state.settings.pronto_pago_pct : 5)}"></div>
      <div class="field"><label for="cfPpDias">Pronto pago: días después de la factura</label><input id="cfPpDias" type="number" min="0" max="90" value="${esc(state.settings.pronto_pago_dias != null ? state.settings.pronto_pago_dias : 5)}"></div>
    </div></div>`;
}
function escRowHtml(r){
  return `<div class="esc-row"><label>Desde $<input class="esc-desde" inputmode="numeric" value="${r && r.desde ? Math.round(r.desde).toLocaleString('es-CO') : ''}" placeholder="1.000.000"></label>
    <label><input class="esc-pct" inputmode="decimal" value="${r && r.pct != null ? r.pct : ''}" placeholder="5"> %</label>
    <button class="btn-outline btn-sm" onclick="this.parentNode.remove()" aria-label="Quitar escala">✕</button></div>`;
}
function addEscRow(){ document.getElementById('escRows').insertAdjacentHTML('beforeend', escRowHtml(null)); }
function readEscalas(){
  const out = [];
  document.querySelectorAll('#escRows .esc-row').forEach(r => {
    const d = Number(r.querySelector('.esc-desde').value.replace(/\D/g, '')), p = pctNum(r.querySelector('.esc-pct').value);
    if(d > 0 && p != null && p >= 0 && p <= 90) out.push({ desde: d, pct: p });
  });
  return out.sort((a, b) => a.desde - b.desde);
}

// ───────────────────────────── Admin: purgar catálogo ──────────────────
function dangerZoneHtml(){
  return `<div class="cfg-box danger"><h3>Zona de peligro</h3>
    <p class="note">Purgar el catálogo borra los productos y sus fotos para volver a cargarlo desde cero con el Excel. <b>No se puede deshacer.</b> Los pedidos y los clientes no se borran.</p>
    <button class="btn-danger" onclick="openPurge()">Purgar catálogo…</button></div>`;
}
async function openPurge(){
  if(!state.adminLoaded) await loadAdminProducts();
  const counts = {};
  state.adminProducts.forEach(p => { counts[p.category] = (counts[p.category] || 0) + 1; });
  const cats = Object.keys(counts).sort((a, b) => a.localeCompare(b, 'es'));
  document.getElementById('pgCats').innerHTML = cats.length ? cats.map((c, i) => `<label class="check"><input type="checkbox" class="pg-keep" value="${esc(c)}" onchange="purgeCount()"> ${esc(c)} <small class="note" style="margin:0">(${counts[c]})</small></label>`).join('')
    : '<div class="empty">El catálogo está vacío.</div>';
  document.getElementById('pgConfirm').value = '';
  document.getElementById('pgMsg').innerHTML = '';
  purgeCount();
  openModal('purgeModal');
}
function purgeKeep(){ return [...document.querySelectorAll('.pg-keep:checked')].map(x => x.value); }
function purgeCount(){
  const keep = purgeKeep();
  const n = state.adminProducts.filter(p => !keep.includes(p.category)).length;
  document.getElementById('pgCount').innerHTML = `Se borrarán <b>${n.toLocaleString('es-CO')}</b> productos${keep.length ? ` y se conservan ${keep.length === 1 ? 'la categoría' : 'las categorías'} ${keep.map(esc).join(', ')}` : ''}.`;
  const ok = document.getElementById('pgConfirm').value.trim().toUpperCase() === 'PURGAR' && n > 0;
  document.getElementById('pgBtn').disabled = !ok;
}
async function runPurge(){
  const keep = purgeKeep();
  const msg = document.getElementById('pgMsg'), btn = document.getElementById('pgBtn');
  btn.disabled = true; btn.textContent = 'Purgando…';
  // 1) Fotos de Storage de los productos que se van (las de /fotos/ son de la página y se quedan)
  const paths = state.adminProducts.filter(p => !keep.includes(p.category)).map(p => storagePath(p.image_url)).filter(Boolean);
  for(let i = 0; i < paths.length; i += 100){
    msg.innerHTML = `<div class="msg warn">Borrando fotos… ${Math.min(i + 100, paths.length)} de ${paths.length}</div>`;
    try{ await sb.storage.from('product-images').remove(paths.slice(i, i + 100)); }catch(e){ /* si una foto no se borra, sigue */ }
  }
  // 2) Productos y categorías vacías
  let res; try{ res = await sb.rpc('purge_catalog', { p_keep: keep }); }catch(e){ res = { error: e }; }
  btn.textContent = 'Purgar';
  if(res.error){ btn.disabled = false; msg.innerHTML = `<div class="msg err">${esc(friendlyError(res.error))}</div>`; return; }
  msg.innerHTML = `<div class="msg ok">Listo: se borraron ${res.data.productos.toLocaleString('es-CO')} productos. Ya puedes cargar el catálogo nuevo en «Carga masiva».</div>`;
  state.adminLoaded = false;
  await Promise.all([loadAdminProducts(), loadCategories()]);
  render();
  setTimeout(() => { closeModal('purgeModal'); setAdminTab('bulk'); }, 1800);
}
// ───────────────────────────── Comprobante (PNG) ───────────────────────
let lastReceipt = null;
// Logo precargado para dibujarlo en el comprobante
const LOGO_IMG = new Image();
LOGO_IMG.src = 'logo-jk2m.png';
function renderReceipt(order){
  lastReceipt = order;
  const canvas = document.getElementById('receiptCanvas');
  const W = 640;
  const pad = 32;
  const lineH = 44;
  // Alto = encabezado + líneas de contacto (nombre, correo, WhatsApp) + filas + total + pie + margen
  const contactLines = 1 + (order.nit ? 1 : 0) + (order.email ? 1 : 0) + (order.whatsapp ? 1 : 0) + (order.entrega ? 1 : 0) + (order.medio ? 1 : 0);
  const H = 294 + contactLines * 22 + order.items.length * lineH;
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext('2d');

  ctx.fillStyle = '#1B2026'; ctx.fillRect(0,0,W,H);
  // Logo (placa JK2M) a la izquierda; número y fecha del pedido a la derecha
  if(LOGO_IMG.complete && LOGO_IMG.naturalWidth){
    ctx.drawImage(LOGO_IMG, pad, 20, 176, 75);
  } else {
    ctx.fillStyle = '#99F903'; ctx.font = '700 30px Arial';
    ctx.fillText('JK2M REPUESTOS', pad, 64);
  }
  ctx.textAlign = 'right';
  ctx.fillStyle = '#F2F4F6'; ctx.font = '700 20px Arial';
  ctx.fillText('Pedido #' + order.id, W - pad, 50);
  ctx.fillStyle = '#9AA4B0'; ctx.font = '14px Arial';
  ctx.fillText(new Date(order.date).toLocaleString('es-CO'), W - pad, 74);
  ctx.fillText('Comprobante de pedido', W - pad, 94);
  ctx.textAlign = 'left';

  ctx.strokeStyle = '#39424E'; ctx.beginPath(); ctx.moveTo(pad,110); ctx.lineTo(W-pad,110); ctx.stroke();

  ctx.fillStyle = '#F2F4F6'; ctx.font = '600 15px Arial';
  let y = 136;
  ctx.fillText('Cliente: ' + (order.name || 'Sin nombre'), pad, y); y += 22;
  if(order.nit) { ctx.fillText('NIT/CC: ' + order.nit, pad, y); y += 22; }
  if(order.email) { ctx.fillText('Correo: ' + order.email, pad, y); y += 22; }
  if(order.whatsapp) { ctx.fillText('WhatsApp: ' + order.whatsapp, pad, y); y += 22; }
  if(order.entrega) { ctx.fillText(fitText(ctx, 'Entrega: ' + entregaTexto(order), W - 2*pad), pad, y); y += 22; }
  if(order.medio) { ctx.fillText('Pago: ' + order.medio, pad, y); y += 22; }
  y += 10;
  ctx.strokeStyle = '#39424E'; ctx.beginPath(); ctx.moveTo(pad,y); ctx.lineTo(W-pad,y); ctx.stroke();
  y += 26;

  ctx.font = '600 13px Arial'; ctx.fillStyle = '#9AA4B0';
  ctx.fillText('PRODUCTO', pad, y);
  ctx.fillText('CANT.', W-220, y);
  ctx.fillText('SUBTOTAL', W-pad-90, y);
  y += 22;

  ctx.font = '14px Arial'; ctx.fillStyle = '#F2F4F6';
  order.items.forEach(it=>{
    const maxW = (W - 220) - pad - 16; // espacio hasta la columna CANT.
    let name = it.name;
    while(name.length > 1 && ctx.measureText(name).width > maxW){
      name = name.slice(0, -2).trimEnd() + '…';
    }
    ctx.fillText(name, pad, y);
    ctx.fillText(String(it.qty), W-220, y);
    ctx.fillText(fmt(it.price*it.qty), W-pad-90, y);
    // Segunda línea: código del producto (resaltado) y precio unitario
    let x = pad;
    ctx.font = '600 12px Arial';
    if(it.code){
      const codeTxt = 'Cód. ' + it.code;
      ctx.fillStyle = '#99F903'; ctx.fillText(codeTxt, x, y + 16);
      x += ctx.measureText(codeTxt).width;
      ctx.font = '12px Arial'; ctx.fillStyle = '#9AA4B0';
      ctx.fillText('  ·  ' + fmt(it.price) + ' c/u', x, y + 16);
    } else {
      ctx.font = '12px Arial'; ctx.fillStyle = '#9AA4B0';
      ctx.fillText(fmt(it.price) + ' c/u', x, y + 16);
    }
    ctx.font = '14px Arial'; ctx.fillStyle = '#F2F4F6';
    y += lineH;
  });

  y += 4;
  ctx.strokeStyle = '#39424E'; ctx.beginPath(); ctx.moveTo(pad,y); ctx.lineTo(W-pad,y); ctx.stroke();
  y += 34;
  ctx.font = '700 22px Arial'; ctx.fillStyle = '#99F903';
  ctx.fillText('TOTAL', pad, y);
  ctx.textAlign = 'right';
  ctx.fillText(fmt(order.total), W-pad, y);
  ctx.textAlign = 'left';
  y += 34;
  ctx.font = '13px Arial'; ctx.fillStyle = '#9AA4B0';
  ctx.fillText('Pendiente de confirmación — te contactaremos para el pago.', pad, y);
}
function downloadReceipt(){
  const canvas = document.getElementById('receiptCanvas');
  const a = document.createElement('a');
  a.download = 'pedido-' + (lastReceipt ? lastReceipt.id : '') + '.png';
  a.href = canvas.toDataURL('image/png');
  a.click();
}
async function shareReceipt(){
  const canvas = document.getElementById('receiptCanvas');
  const text = 'Pedido ' + storeName() + ' #' + (lastReceipt ? lastReceipt.id : '') + ' — Total ' + fmt(lastReceipt ? lastReceipt.total : 0);
  canvas.toBlob(async (blob)=>{
    const file = new File([blob], 'pedido.png', { type:'image/png' });
    if(navigator.canShare && navigator.canShare({ files:[file] })){
      try{ await navigator.share({ files:[file], text }); return; }catch(e){ /* usuario canceló o falló: sigue al fallback */ }
    }
    downloadReceipt();
    window.open('https://wa.me/?text=' + encodeURIComponent(text + ' (adjunta la imagen descargada)'), '_blank');
  }, 'image/png');
}

function fitText(ctx, t, maxW){
  while(t.length > 1 && ctx.measureText(t).width > maxW) t = t.slice(0, -2).trimEnd() + '…';
  return t;
}

// ───────────────────────────── Novedades del pedido ────────────────────
// Lo que no salió y por qué: agotado, error en existencias o cliente no lo quiso
let novOrder = null;
async function openNovedad(id){
  const o = state.orders.find(x => x.id === id); if(!o) return;
  novOrder = id;
  if(!state.adminLoaded) await loadAdminProducts();
  const all = (o.order_items || []).slice().sort((a, b) => a.id - b.id);
  const items = all.filter(i => !i.reemplaza_item);
  document.getElementById('novTitle').textContent = `Novedades del pedido #${id}`;
  document.getElementById('novMsg').innerHTML = '';
  document.getElementById('novProds').innerHTML = state.adminProducts.map(p => `<option value="${esc(novProdTxt(p))}">`).join('');
  document.getElementById('novList').innerHTML = items.map(i => {
    const rep = reemplazosDe(o, i)[0], rp = rep ? state.adminProducts.find(p => p.id === rep.product_id) : null;
    return `<div class="nov-row" data-id="${i.id}" data-qty="${i.qty}">
      <div class="nov-name"><b>${esc(i.name)}</b><small>${i.code ? esc(i.code) + ' · ' : ''}Pedidas: ${i.qty}</small></div>
      <div class="nov-fields">
        <label>No salieron<input type="number" min="0" max="${i.qty}" inputmode="numeric" class="nv-q" value="${Number(i.novedad_qty) || 0}" oninput="novFila(this)"></label>
        <label>Motivo<select class="nv-m" onchange="novFila(this)"><option value="">Elegir…</option>${Object.entries(MOTIVOS).map(([k, l]) => `<option value="${k}" ${i.novedad_motivo === k ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
        <div class="nv-rep" hidden>
          <label>Se cambia por (código o nombre)<input class="nv-rp" list="novProds" autocomplete="off" value="${rep ? esc(rp ? novProdTxt(rp) : rep.name) : ''}" placeholder="Busque la referencia que sí sale" data-orig="${rep ? rep.product_id : ''}" data-oq="${rep ? rep.qty : ''}"></label>
          <label>Cant.<input type="number" min="1" inputmode="numeric" class="nv-rq" value="${rep ? rep.qty : ''}"></label>
        </div>
        <label class="nv-nota-l">Nota (opcional)<input class="nv-n" maxlength="200" value="${esc(i.novedad_nota || '')}" placeholder="Ej: se cambió por TT, existencia agotada"></label>
      </div></div>`;
  }).join('');
  document.querySelectorAll('#novList .nv-q').forEach(novFila);
  openModal('novModal');
}
function novProdTxt(p){ return (p.code ? p.code + ' · ' : '') + p.name; }
function novProdDe(txt){
  const t = String(txt || '').trim().toUpperCase(); if(!t) return null;
  return state.adminProducts.find(p => novProdTxt(p).toUpperCase() === t)
    || state.adminProducts.find(p => p.code && p.code.toUpperCase() === t)
    || state.adminProducts.find(p => p.name.toUpperCase() === t) || null;
}
function novFila(el){
  const r = el.closest('.nov-row'), q = Number(r.querySelector('.nv-q').value) || 0, m = r.querySelector('.nv-m').value;
  r.classList.toggle('activa', q > 0);
  const rep = r.querySelector('.nv-rep'), cambio = q > 0 && m === 'cambio';
  rep.hidden = !cambio;
  const rq = r.querySelector('.nv-rq'); if(cambio && !rq.value) rq.value = q;
}
async function guardarNovedad(){
  const o = state.orders.find(x => x.id === novOrder); if(!o) return;
  const msg = document.getElementById('novMsg');
  const err = t => msg.innerHTML = `<div class="msg err">${esc(t)}</div>`;
  const cambios = [], reps = [];
  for(const r of document.querySelectorAll('#novList .nov-row')){
    const it = o.order_items.find(i => i.id === Number(r.dataset.id));
    const q = parseInt(r.querySelector('.nv-q').value, 10) || 0, m = r.querySelector('.nv-m').value, n = r.querySelector('.nv-n').value.trim();
    if(q < 0 || q > Number(r.dataset.qty)) return err(`«${it.name}»: no pueden faltar más de ${r.dataset.qty}.`);
    if(q > 0 && !m) return err(`«${it.name}»: elija el motivo.`);
    if(q !== (Number(it.novedad_qty) || 0) || (q > 0 && (m !== (it.novedad_motivo || '') || n !== (it.novedad_nota || '')))) cambios.push({ id: it.id, q, m: q ? m : null, n: q ? n : null });
    if(q > 0 && m === 'cambio'){
      const inp = r.querySelector('.nv-rp'), txt = inp.value.trim(), rq = parseInt(r.querySelector('.nv-rq').value, 10) || 0;
      const p = txt ? novProdDe(txt) : null;
      if(txt && !p) return err(`«${it.name}»: no encuentro «${txt}». Elíjalo de la lista.`);
      if(p && rq < 1) return err(`«${it.name}»: diga cuántas unidades del reemplazo salen.`);
      if(p && p.id === it.product_id) return err(`«${it.name}»: el reemplazo debe ser otra referencia.`);
      const pid = p ? p.id : null;
      if(String(pid || '') !== String(inp.dataset.orig || '') || (pid && String(rq) !== String(inp.dataset.oq || ''))) reps.push({ id: it.id, p: pid, q: rq, name: it.name });
    }
  }
  if(!cambios.length && !reps.length){ closeModal('novModal'); return; }
  const btn = document.getElementById('novBtn'); btn.disabled = true;
  for(const c of cambios){
    let r; try{ r = await sb.rpc('set_order_novedad', { p_item: c.id, p_qty: c.q, p_motivo: c.m, p_nota: c.n }); }catch(e){ r = { error: e }; }
    if(r.error){ btn.disabled = false; return err(friendlyError(r.error)); }
  }
  for(const c of reps){
    let r; try{ r = await sb.rpc('set_order_reemplazo', { p_item: c.id, p_product: c.p, p_qty: c.q }); }catch(e){ r = { error: e }; }
    if(r.error){
      btn.disabled = false; await loadOrders(false);
      return err(/set_order_reemplazo|function|schema cache/i.test(r.error.message || '') ? 'Falta correr en Supabase el archivo migracion_cambio_referencia_v8h.sql.' : `«${c.name}»: ${friendlyError(r.error)}`);
    }
  }
  btn.disabled = false;
  closeModal('novModal');
  showToast(`Pedido #${novOrder}: novedad guardada`);
  await loadOrders(false);
  loadAdminProducts();
}

// ───────────────────────────── Rótulo de envío ─────────────────────────
let rotOrder = null;
const TRANSP_KEY = 'jk2m_transportadoras';
function openRotulo(id){
  const o = state.orders.find(x => x.id === id); if(!o) return;
  rotOrder = id;
  const usadas = lsGet(TRANSP_KEY, []);
  document.getElementById('rotTitle').textContent = `Rótulo de envío · pedido #${id}`;
  document.getElementById('rotTransList').innerHTML = [...new Set([...(Array.isArray(usadas) ? usadas : []), 'EXPRECAR', 'SERVIENTREGA', 'COORDINADORA', 'INTERRAPIDISIMO', 'ENVIA', 'TCC'])].map(t => `<option value="${esc(t)}">`).join('');
  document.getElementById('rotTrans').value = o.transportadora || '';
  document.getElementById('rotFact').value = o.factura_num || '';
  document.getElementById('rotPaq').value = o.paquetes || 1;
  document.getElementById('rotObs').value = o.obs_envio || '';
  document.getElementById('rotFmt').value = lsGet(ROT_FMT_KEY, 'carta4') === 'media2' ? 'media2' : 'carta4';
  document.getElementById('rotMsg').innerHTML = '';
  openModal('rotModal');
  rotPreview();
}
function rotDatos(){
  const o = state.orders.find(x => x.id === rotOrder) || {};
  const g = id => document.getElementById(id).value.trim();
  return { o, trans: g('rotTrans').toUpperCase(), fact: g('rotFact').toUpperCase(), paq: Math.min(50, Math.max(1, parseInt(g('rotPaq'), 10) || 1)), obs: g('rotObs').toUpperCase(), fmt: rotFmt() };
}
function rotuloHtml(d, n){
  const o = d.o, e = state.settings.envia || {}, U = t => esc(String(t || '').toUpperCase());
  const hoy = new Date().toLocaleDateString('es-CO', { day: '2-digit', month: '2-digit', year: 'numeric' });
  return `<div class="rt">
    <div class="rt-logos"><img src="logo-jk2m.png" alt="JK2M"><img src="logo-tiger.png" alt="Tiger Motorcycle"></div>
    <div class="rt-band"><span>GUÍA DE ENVÍO${e.sede ? ' · ' + U(e.sede) : ''}</span><span class="f"><b>FECHA</b><span>${hoy}</span></span></div>
    <table>
      <tr class="paq"><th>PAQUETE</th><td class="big">${n}/${d.paq}</td></tr>
      <tr><th>TRANSPORTADORA</th><td>${U(d.trans) || '&nbsp;'}</td></tr>
      <tr><th>DESTINATARIO</th><td class="dest">${U(o.customer_name)}</td></tr>
      <tr><th>CÉDULA / NIT</th><td class="split"><div><span>${U(o.nit_cc)}</span><b>TELÉFONO</b><span>${U(o.whatsapp)}</span></div></td></tr>
      <tr><th>CIUDAD / DEPTO.</th><td>${U(o.ciudad)}</td></tr>
      <tr><th>DIRECCIÓN</th><td>${U(o.direccion)}</td></tr>
      <tr><th>ENVÍA</th><td class="env">${U(e.nombre)}<br>NIT: ${U(e.nit)}${e.tel ? ' &nbsp; TELF: ' + U(e.tel) : ''}<br>${U(e.dir)}</td></tr>
      <tr><th>DOCUMENTO SOPORTE</th><td class="split"><div><span>FACTURA</span><b>NÚMERO</b><span>${U(d.fact) || '&nbsp;'}</span></div></td></tr>
      <tr><th>OBSERVACIONES</th><td>${U(d.obs) || '&nbsp;'}</td></tr>
    </table>
    <div class="rt-foot">JK2M REPUESTOS &nbsp;|&nbsp; TIGER MOTORCYCLE</div>
  </div>`;
}
// Formatos de impresión: 4 guías por hoja carta (2 × 2) o 2 por media carta
const ROT_FMT_KEY = 'jk2m_rotulo_formato';
const ROT_BASE = `*{box-sizing:border-box;-webkit-print-color-adjust:exact;print-color-adjust:exact}body{font-family:Arial,Helvetica,sans-serif;color:#111;margin:0}
  .hoja{display:grid;page-break-after:always;break-after:page}.hoja:last-child{page-break-after:auto;break-after:auto}
  .rt{border:1.6px solid #111;display:flex;flex-direction:column;overflow:hidden;break-inside:avoid}
  .rt-logos{display:flex;justify-content:space-around;align-items:center;padding:2px 6px;flex:0 0 auto}.rt-logos img{object-fit:contain}
  .rt-band{display:flex;justify-content:space-between;align-items:stretch;background:#111;color:#fff;font-weight:700}
  .rt-band>span{padding:3px 6px;display:flex;align-items:center}.rt-band .f{background:#fff;color:#111;gap:10px;border:1px solid #111}
  table{width:100%;border-collapse:collapse;flex:1 1 auto}th,td{border:1px solid #111;padding:2px 5px;vertical-align:middle}
  th{background:#e9ebee;text-align:center;font-weight:700}td{text-align:center;font-weight:600}
  tr.paq th{background:#C8F000}tr.paq td.big{font-weight:800;text-align:right}
  td.dest{font-weight:800;line-height:1.1}td.env{line-height:1.3}
  td.split{padding:0}td.split div{display:flex;justify-content:space-between;align-items:stretch;height:100%}td.split span{flex:1;padding:2px 5px;display:flex;align-items:center;justify-content:center}td.split b{background:#e9ebee;padding:2px 6px;border-left:1px solid #111;border-right:1px solid #111;display:flex;align-items:center}
  .rt-foot{background:#111;color:#fff;text-align:center;font-weight:700;padding:3px;letter-spacing:.04em;flex:0 0 auto}`;
const ROT_FMT = {
  carta4: { porHoja: 4, txt: 'Hoja carta · 4 guías', css: `@page{size:letter;margin:6mm}
    .hoja{grid-template-columns:1fr 1fr;grid-template-rows:1fr 1fr;gap:4mm;height:256mm}
    .rt-logos{height:15mm}.rt-logos img{max-height:13mm;max-width:40mm}.rt-band{font-size:10px}
    table{font-size:10px}th{width:24mm;font-size:8.5px}tr.paq th{font-size:11px}tr.paq td.big{font-size:22px;padding-right:6mm}
    td.dest{font-size:16px}td.env{font-size:7.5px}td.split b{font-size:8.5px}.rt-foot{font-size:9px}` },
  media2: { porHoja: 2, txt: 'Media carta · 2 guías', css: `@page{size:5.5in 8.5in;margin:7mm 6mm}
    .hoja{grid-template-columns:1fr;grid-template-rows:1fr 1fr;gap:3mm;height:186mm}
    .rt-logos{height:11mm}.rt-logos img{max-height:9.5mm;max-width:40mm}.rt-band{font-size:10px}.rt-band>span{padding:2px 6px}
    table{font-size:10.5px}th{width:28mm;font-size:9px}tr.paq th{font-size:12px}tr.paq td.big{font-size:22px;padding-right:8mm}
    td.dest{font-size:18px}td.env{font-size:8px}td.split b{font-size:9px}.rt-foot{font-size:9.5px}` },
};
function rotFmt(){ const f = (document.getElementById('rotFmt') || {}).value || lsGet(ROT_FMT_KEY, 'carta4'); return ROT_FMT[f] ? f : 'carta4'; }
function rotuloDoc(d, solo){
  const f = ROT_FMT[d.fmt] || ROT_FMT.carta4, etiquetas = Array.from({ length: d.paq }, (_, k) => rotuloHtml(d, k + 1));
  const hojas = [];
  for(let k = 0; k < etiquetas.length; k += f.porHoja) hojas.push(`<div class="hoja">${etiquetas.slice(k, k + f.porHoja).join('')}</div>`);
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Rótulo pedido ${d.o.id}</title><base href="${location.href.replace(/[#?].*$/, '')}"><style>${ROT_BASE}${f.css}</style></head><body>${solo ? hojas[0] : hojas.join('')}</body></html>`;
}
function rotPreview(){
  const d = rotDatos(), fr = document.getElementById('rotPreview');
  lsSet(ROT_FMT_KEY, d.fmt);
  const anchoMm = d.fmt === 'media2' ? 128 : 204, ANCHO = anchoMm * 3.78, w = fr.clientWidth || ANCHO, z = Math.min(1.2, Math.max(.3, (w - 16) / ANCHO));
  fr.onload = () => { try{ fr.style.height = Math.ceil(fr.contentDocument.documentElement.getBoundingClientRect().height * (CSS.supports('zoom', '1') ? 1 : z) + 6) + 'px'; }catch(e){} };
  fr.srcdoc = rotuloDoc(d, true).replace('</style>', `body{padding:6px;background:#fff}html{zoom:${z.toFixed(3)}}.hoja{width:${anchoMm}mm;margin:0 auto}</style>`);
}
async function imprimirRotulo(){
  const d = rotDatos(), msg = document.getElementById('rotMsg');
  if(!d.trans) return msg.innerHTML = '<div class="msg err">Escriba la transportadora.</div>';
  const btn = document.getElementById('rotBtn'); btn.disabled = true;
  let r; try{ r = await sb.rpc('set_order_envio', { p_id: d.o.id, p_transportadora: d.trans, p_factura: d.fact, p_paquetes: d.paq, p_obs: d.obs }); }catch(e){ r = { error: e }; }
  btn.disabled = false;
  if(r.error) return msg.innerHTML = `<div class="msg err">${esc(friendlyError(r.error))}</div>`;
  Object.assign(d.o, { transportadora: d.trans, factura_num: d.fact, paquetes: d.paq, obs_envio: d.obs });
  lsSet(TRANSP_KEY, [d.trans, ...(lsGet(TRANSP_KEY, []) || []).filter(t => t !== d.trans)].slice(0, 12));
  let fr = document.getElementById('rotFrame'); if(fr) fr.remove();
  fr = document.createElement('iframe'); fr.id = 'rotFrame'; fr.style.cssText = 'position:fixed;width:0;height:0;border:0;right:0;bottom:0';
  document.body.appendChild(fr);
  fr.onload = () => setTimeout(() => { try{ fr.contentWindow.focus(); fr.contentWindow.print(); }catch(e){} }, 400);
  fr.srcdoc = rotuloDoc(d);
  if(state.view === 'admin' && state.adminTab === 'orders') renderAdminPanel();
}
// ───────────────────────────── Arranque ────────────────────────────────
// Pantalla de carga: se muestra al menos 1,2 s (para que no parpadee) y se quita
// apenas el catálogo está listo, o aunque algo falle.
const SPLASH_MIN_MS = 1200;
function hideSplash(){
  const el = document.getElementById('splash');
  if(!el) return;
  setTimeout(()=>{
    el.classList.add('hide');
    setTimeout(()=> el.remove(), 450);
  }, Math.max(0, SPLASH_MIN_MS - performance.now()));
}
// Enlaces directos: #p-123 abre un producto; #pedido-TOKEN abre el estado de un pedido
function routeHash(){
  const h = location.hash;
  let m = h.match(/^#p-(\d+)$/);
  if(m){ openProduct(parseInt(m[1], 10)); return; }
  m = h.match(/^#pedido-([A-Za-z0-9]{16,64})$/);
  if(m) openOrderStatus(m[1]);
}
async function init(){
  try{
    document.getElementById('authSubmit').dataset.mode = 'login';
    await Promise.all([loadProfile(), loadSettings(), loadCategories()]);
    render();
    await loadPage(false);
    document.getElementById('loadingMsg').style.display = 'none';
    routeHash();
    window.addEventListener('hashchange', routeHash);
    // No se llama a Supabase dentro del aviso de sesión: se deja para después
    // (si no, "salir" se queda colgado esperando a que termine el mismo aviso).
    sb.auth.onAuthStateChange((ev)=>{
      if(ev === 'INITIAL_SESSION' || ev === 'TOKEN_REFRESHED') return;
      setTimeout(async () => { await loadProfile(); state.cache.clear(); render(); loadPage(false); }, 0);   // con o sin sesión cambian los precios
    });
  } finally {
    document.getElementById('loadingMsg').style.display = 'none';
    hideSplash();
  }
}
init();

// App instalable en el celular (y página sin conexión)
if('serviceWorker' in navigator && location.protocol === 'https:'){
  window.addEventListener('load', () => { navigator.serviceWorker.register('sw.js').catch(() => {}); });
}

// Instalar como app (igual que Moto Speed): Android/PC con el aviso del navegador, iPhone con "Agregar a inicio"
let avisoInstalar = null;
const enApp = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone;
function mostrarInstalar(sel, on){ document.querySelectorAll(sel).forEach(el => el.style.display = on ? '' : 'none'); }
window.addEventListener('beforeinstallprompt', e => { e.preventDefault(); avisoInstalar = e; if(!enApp) mostrarInstalar('.install-btn', true); });
window.addEventListener('appinstalled', () => { avisoInstalar = null; mostrarInstalar('.install-btn', false); showToast('App instalada ✓'); });
async function instalarApp(){ if(!avisoInstalar) return; avisoInstalar.prompt(); await avisoInstalar.userChoice; avisoInstalar = null; mostrarInstalar('.install-btn', false); }
if(/iphone|ipad|ipod/i.test(navigator.userAgent) && !enApp) mostrarInstalar('.ios-hint', true);
