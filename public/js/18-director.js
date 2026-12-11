// 18-director.js — Panel «Director»: lo que necesita tu OK, encargos y estado de las consolas
// Script clásico: comparte scope global con los demás; el orden de carga importa.
// Los datos salen de la orquestación del servidor (lib/orq.js): se piden con
// 'orq-get' y llegan como 'orq-state'; 'orq-update' avisa que algo cambió.
// Aprobar o rechazar un pendiente solo se puede desde aquí.
const dirView = document.getElementById('dir-view');
let dirState = null, dirPoll = null;
const dirAbiertos = new Set();   // encargos desplegados
const dirBorradores = {};        // id de pendiente -> comentario a medio escribir

function dirPedir() { if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'orq-get' })); }
function dirOpen() {
  dirView.classList.add('open');
  dirPedir();
  clearInterval(dirPoll);
  dirPoll = setInterval(dirPedir, 3000); // los estados de consola cambian sin avisar
  dirMontarConsola(true);
}
function dirClose() {
  dirView.classList.remove('open'); clearInterval(dirPoll);
  dirSoltarConsola();
}

// ── Tamaños de las secciones ──────────────────────────────────
// Cada divisor guarda una medida en px (columna izquierda, columna de la consola
// y alto de «Necesita tu OK»); Encargos, a la derecha, se queda con lo que sobre.
const DIR_LAY_KEY = 'claudemgr-dir-layout';
let dirLay = {};
try { dirLay = JSON.parse(localStorage.getItem(DIR_LAY_KEY)) || {}; } catch {}
function dirAplicarLay() {
  for (const k of ['c1', 'c3', 'ok']) {
    if (dirLay[k]) dirView.style.setProperty('--dir-' + k, dirLay[k] + 'px');
    else dirView.style.removeProperty('--dir-' + k);
  }
}
dirAplicarLay();
dirView.querySelectorAll('.dir-split').forEach(sp => {
  const k = sp.dataset.split;
  const el = document.getElementById(k === 'ok' ? 'dir-s-ok' : 'dir-' + k);
  sp.addEventListener('mousedown', e => {
    e.preventDefault();
    const r = el.getBoundingClientRect(), sx = e.clientX, sy = e.clientY;
    const body = document.getElementById('dir-body').getBoundingClientRect();
    sp.classList.add('drag'); document.body.classList.add('dir-drag');
    const onMove = e => {
      let v;
      if (k === 'ok') v = Math.min(body.height - 120, r.height + e.clientY - sy);
      else {
        // Lo que ocupan las otras dos columnas pone el tope: Encargos conserva 220 px
        const otra = document.getElementById(k === 'c1' ? 'dir-c3' : 'dir-c1').getBoundingClientRect().width;
        v = Math.min(body.width - otra - 244, r.width + e.clientX - sx);
      }
      dirLay[k] = Math.max(k === 'ok' ? 60 : 200, Math.round(v));
      dirAplicarLay();
    };
    const onUp = () => {
      sp.classList.remove('drag'); document.body.classList.remove('dir-drag');
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      try { localStorage.setItem(DIR_LAY_KEY, JSON.stringify(dirLay)); } catch {}
    };
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  });
  sp.addEventListener('dblclick', () => {
    delete dirLay[k]; dirAplicarLay();
    try { localStorage.setItem(DIR_LAY_KEY, JSON.stringify(dirLay)); } catch {}
  });
});

// ── Consola dentro del panel ──────────────────────────────────
// No es una copia: es el mismo panel del tablero, puesto encima del hueco
// mientras el panel «Director» está abierto. Al cerrar vuelve a su lugar.
const DIR_CON_KEY = 'claudemgr-dir-consola';
const dirSlot = document.getElementById('dir-term-slot');
const dirSel = document.getElementById('dir-term-sel');
let dirConId = null, dirConElegida = null, dirSelFirma = '';
try { dirConElegida = localStorage.getItem(DIR_CON_KEY); } catch {}

function dirSoltarConsola() {
  document.querySelectorAll('.panel.dir-focus').forEach(p => p.classList.remove('dir-focus'));
  if (dirConId) { dirConId = null; scheduleRefit(); }
}
function dirUbicarConsola() {
  const r = dirSlot.getBoundingClientRect(), st = document.documentElement.style;
  st.setProperty('--dt-x', r.left + 1 + 'px'); st.setProperty('--dt-y', r.top + 1 + 'px');
  st.setProperty('--dt-w', Math.max(0, r.width - 2) + 'px'); st.setProperty('--dt-h', Math.max(0, r.height - 2) + 'px');
}
function dirMontarConsola(enfocar) {
  if (!dirView.classList.contains('open') || document.body.classList.contains('movil')) return;
  const cons = (dirState && dirState.consolas) || [];
  // La elegida a mano; si no hay o ya no existe, la del director
  const esDir = c => c.nombre === 'director' || /\/director$/.test(c.carpeta || '');
  const c = cons.find(c => c.id === dirConElegida) || cons.find(esDir);
  const firma = cons.map(c => c.id + c.nombre).join('|') + '>' + (c ? c.id : '');
  if (firma !== dirSelFirma && document.activeElement !== dirSel) {
    dirSelFirma = firma;
    dirSel.innerHTML = (c ? '' : '<option value="">— elegir —</option>') + cons.map(x => `<option value="${escHtml(x.id)}">${escHtml(x.nombre)}${x.nombre !== x.proyecto ? ' · ' + escHtml(x.proyecto) : ''}</option>`).join('');
    dirSel.value = c ? c.id : '';
  }
  const panel = c && document.querySelector(`.panel[data-id="${c.id}"]`);
  document.getElementById('dir-term-vacio').hidden = !!panel;
  if (!panel) { dirSoltarConsola(); return; }
  if (dirConId === c.id && panel.classList.contains('dir-focus')) return;
  dirSoltarConsola();
  dirConId = c.id;
  dirUbicarConsola();
  panel.classList.add('dir-focus');
  debouncedFit(c.id, 60);
  setTimeout(() => { try { terms[c.id]?.scrollToBottom(); if (enfocar) terms[c.id]?.focus(); } catch {} }, 140);
}
dirSel.addEventListener('change', () => {
  dirConElegida = dirSel.value;
  try { localStorage.setItem(DIR_CON_KEY, dirConElegida); } catch {}
  dirSelFirma = '';
  dirMontarConsola(true);
});
new ResizeObserver(dirUbicarConsola).observe(dirSlot);
window.addEventListener('resize', dirUbicarConsola);
function dirBadge(n) {
  document.querySelectorAll('.dir-badge').forEach(b => { b.hidden = !n; b.textContent = n || ''; });
}
function dirHace(ts) {
  const s = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (s < 60) return 'hace un momento';
  if (s < 3600) return `hace ${Math.floor(s / 60)} min`;
  if (s < 86400) return `hace ${Math.floor(s / 3600)} h`;
  return `hace ${Math.floor(s / 86400)} d`;
}
const dirModelo = m => String(m || '').replace(/^claude-/, '');
const dirClase = e => ({ 'esperando permiso': 'permiso', 'en curso': 'curso' })[e] || e;

function dirRender() {
  const st = dirState;
  if (!st) return;
  dirMontarConsola(false);
  // Límite de la suscripción
  const pct = (x, t) => x ? `${t} <b class="${x.percent >= 90 ? 'tope' : x.percent >= 80 ? 'alto' : ''}">${Math.round(x.percent)}%</b>` : '';
  document.getElementById('dir-limite').innerHTML = st.limite
    ? [pct(st.limite.sesion, 'ventana 5h'), pct(st.limite.semanal, 'semanal'),
       st.reporteDiario ? `reporte diario ${escHtml(st.reporteDiario)}` : ''].filter(Boolean).join(' · ') : '';

  // Pendientes de OK. No se repinta mientras escribes un comentario: se perdería el foco.
  const oks = document.getElementById('dir-oks');
  const pend = st.oks.filter(o => o.estado === 'pendiente');
  document.getElementById('dir-n-ok').textContent = pend.length || '';
  if (!oks.contains(document.activeElement)) {
    oks.innerHTML = st.oks.length ? '' : '<div class="dir-vacio">Nada espera tu OK.</div>';
    for (const o of st.oks) {
      const el = document.createElement('div');
      el.className = 'dir-card dir-ok' + (o.estado === 'pendiente' ? '' : ' res');
      el.innerHTML = `<div class="dir-ok-q">${escHtml(o.pregunta)}</div>` +
        (o.detalle ? `<div class="dir-ok-d">${escHtml(o.detalle)}</div>` : '') +
        `<div class="dir-ok-meta">${o.encargo ? `encargo #${o.encargo} · ` : ''}${dirHace(o.creado)}</div>` +
        (o.estado === 'pendiente'
          ? `<textarea placeholder="Comentario para el director (opcional)"></textarea>
             <div class="dir-ok-btns"><button class="dir-si">✓ APROBAR</button><button class="dir-no">✕ RECHAZAR</button></div>`
          : `<div class="dir-ok-meta dir-res-${o.estado}">${o.estado}${o.comentario ? ' — ' + escHtml(o.comentario) : ''}</div>`);
      if (o.estado === 'pendiente') {
        const ta = el.querySelector('textarea');
        ta.value = dirBorradores[o.id] || '';
        ta.addEventListener('input', () => { dirBorradores[o.id] = ta.value; });
        const resolver = aprobado => {
          ws.send(JSON.stringify({ type: 'orq-ok-resolve', id: o.id, aprobado, comentario: ta.value.trim() }));
          delete dirBorradores[o.id];
          ta.blur();
        };
        el.querySelector('.dir-si').addEventListener('click', () => resolver(true));
        el.querySelector('.dir-no').addEventListener('click', () => resolver(false));
      }
      oks.appendChild(el);
    }
  }

  // Consolas: primero las que necesitan atención
  const orden = { 'esperando permiso': 0, atorada: 1, ocupada: 2, libre: 3, cerrada: 4 };
  const cons = [...st.consolas].sort((a, b) => (orden[a.estado] ?? 9) - (orden[b.estado] ?? 9));
  document.getElementById('dir-n-con').textContent = cons.length;
  document.getElementById('dir-consolas').innerHTML = cons.map(c =>
    `<div class="dir-card dir-con" data-id="${escHtml(c.id)}" title="${escHtml(c.carpeta)}">
       <span class="dir-est ${dirClase(c.estado)}">${escHtml(c.estado)}</span>
       <span class="dir-con-n">${escHtml(c.nombre)}${c.nombre !== c.proyecto ? `<small>${escHtml(c.proyecto)}</small>` : ''}${c.refuerzoDe ? '<small>refuerzo</small>' : ''}</span>
       <span class="dir-con-m">${c.encargoAbierto ? `#${c.encargoAbierto} · ` : ''}${escHtml(c.herramienta === 'claude' ? dirModelo(c.modelo) : c.herramienta)}</span>
     </div>`).join('') || '<div class="dir-vacio">Sin consolas.</div>';

  // Encargos, del más nuevo al más viejo
  document.getElementById('dir-n-enc').textContent = st.encargos.length || '';
  document.getElementById('dir-encargos').innerHTML = st.encargos.map(e => {
    const g = e.gasto;
    const extra = [dirModelo((g && g.modelo) || e.modelo), g && g.costoRef != null ? `$${g.costoRef.toFixed(2)} ref.` : '',
      e.escalaDe ? `escala #${e.escalaDe}` : '', dirHace(e.actualizado)].filter(Boolean).join(' · ');
    return `<div class="dir-card dir-enc${dirAbiertos.has(e.n) ? ' abierto' : ''}" data-n="${e.n}">
      <div class="dir-enc-top"><span class="dir-enc-n">#${e.n}</span><span class="dir-enc-c">${escHtml(e.consolaNombre)}</span>
        <span class="dir-est ${dirClase(e.estado)}">${escHtml(e.estado)}</span><span class="dir-enc-x">${escHtml(extra)}</span></div>
      <div class="dir-enc-i">${escHtml(e.instruccion)}</div>
      ${e.resultado ? `<div class="dir-enc-r">${escHtml(e.resultado)}</div>` : ''}</div>`;
  }).join('') || '<div class="dir-vacio">Todavía no hay encargos.</div>';
}

document.getElementById('dir-encargos').addEventListener('click', e => {
  const card = e.target.closest('.dir-enc');
  if (!card || window.getSelection().toString()) return;
  const n = +card.dataset.n;
  if (dirAbiertos.has(n)) dirAbiertos.delete(n); else dirAbiertos.add(n);
  card.classList.toggle('abierto');
});
// Clic en una consola: ir a ella en el tablero (en móvil esa navegación es de la vista móvil)
document.getElementById('dir-consolas').addEventListener('click', e => {
  const row = e.target.closest('.dir-con');
  if (!row || document.body.classList.contains('movil')) return;
  const id = row.dataset.id;
  const panel = document.querySelector(`.panel[data-id="${id}"]`);
  if (!panel) return;
  dirClose();
  if (typeof chatOn !== 'undefined' && chatOn) { chatSelect(id); return; }
  const wsName = Object.keys(wsStore.workspaces).find(n => (wsStore.workspaces[n].panelIds || []).includes(id));
  if (wsName && wsName !== wsStore.active) switchWorkspace(wsName);
  raise(panel); setActiveSession(id);
  panel.scrollIntoView({ block: 'center', inline: 'center' });
  try { terms[id]?.focus(); } catch {}
});

// ── Lanzar consolas desde el panel ────────────────────────────
// Mismo menú del clic derecho del tablero. La consola nueva nace en el espacio
// de trabajo activo y se muestra en la sección «Consola» en cuanto existe.
let dirEsperaNueva = 0;
function dirLanzar(x, y) { dirEsperaNueva = Date.now(); openSpawnMenu(x, y, null); }
document.getElementById('dir-nueva').addEventListener('click', e => {
  const r = e.currentTarget.getBoundingClientRect();
  dirLanzar(r.left, r.bottom + 4);
});
document.getElementById('dir-s-con').addEventListener('contextmenu', e => {
  if (document.body.classList.contains('movil')) return;
  e.preventDefault();
  dirLanzar(e.clientX, e.clientY);
});

// ── Fondo del panel ───────────────────────────────────────────
// Usa las mismas imágenes de la carpeta fondos/; se guarda en este navegador.
const DIR_BG_KEY = 'claudemgr-dir-bg';
function dirAplicarFondo(previo) {
  let bg = previo;
  if (bg === undefined) try { bg = localStorage.getItem(DIR_BG_KEY); } catch {}
  dirView.classList.toggle('con-fondo', !!bg);
  if (bg) dirView.style.setProperty('--dir-bg', `url('/fondos/${encodeURIComponent(bg)}')`);
  else dirView.style.removeProperty('--dir-bg');
}
dirAplicarFondo();
function dirCerrarFondo() {
  document.getElementById('dir-fondo-menu')?.remove();
  document.removeEventListener('mousedown', dirFondoFuera);
  dirAplicarFondo();
}
function dirFondoFuera(e) { if (!e.target.closest('#dir-fondo-menu, #dir-fondo')) dirCerrarFondo(); }
document.getElementById('dir-fondo').addEventListener('click', e => {
  if (document.getElementById('dir-fondo-menu')) { dirCerrarFondo(); return; }
  let actual = null; try { actual = localStorage.getItem(DIR_BG_KEY); } catch {}
  const m = document.createElement('div');
  m.id = 'dir-fondo-menu';
  const r = e.currentTarget.getBoundingClientRect();
  m.style.top = r.bottom + 6 + 'px';
  m.style.left = Math.max(8, Math.min(r.left, innerWidth - 350)) + 'px';
  const tile = (file, html) => {
    const t = document.createElement('div');
    t.className = 'bg-tile' + (file ? '' : ' bg-none') + ((actual || null) === file ? ' active' : '');
    if (file) t.style.backgroundImage = `url('/fondos/${encodeURIComponent(file)}')`;
    t.title = file || 'Sin fondo';
    t.innerHTML = (html || '') + '<div class="bg-check">✓</div>';
    t.addEventListener('mouseenter', () => dirAplicarFondo(file));
    t.addEventListener('mouseleave', () => dirAplicarFondo());
    t.addEventListener('click', () => {
      try { if (file) localStorage.setItem(DIR_BG_KEY, file); else localStorage.removeItem(DIR_BG_KEY); } catch {}
      dirCerrarFondo();
    });
    m.appendChild(t);
  };
  tile(null, '🚫');
  backgrounds.forEach(f => tile(f));
  if (!backgrounds.length) {
    const h = document.createElement('div');
    h.className = 'bg-empty';
    h.innerHTML = 'No hay imágenes todavía.<br>Copia tus fondos a la carpeta <code>fondos/</code> del proyecto.';
    m.appendChild(h);
  }
  document.body.appendChild(m);
  setTimeout(() => document.addEventListener('mousedown', dirFondoFuera), 0);
});

document.getElementById('btn-dir').addEventListener('click', dirOpen);
document.getElementById('mv-dir').addEventListener('click', dirOpen);
document.getElementById('dir-close').addEventListener('click', dirClose);
document.getElementById('dir-reporte').addEventListener('click', () => {
  ws.send(JSON.stringify({ type: 'orq-reporte' }));
});
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && dirView.classList.contains('open') && !e.target.closest('textarea, select')) dirClose();
});

ws.addEventListener('message', ev => {
  let msg; try { msg = JSON.parse(ev.data); } catch { return; }
  if (msg.type === 'session-added' && dirView.classList.contains('open') && Date.now() - dirEsperaNueva < 60000) {
    // La que acabas de lanzar desde aquí pasa a la sección «Consola»
    dirEsperaNueva = 0;
    const nueva = msg.session && msg.session.id;
    if (nueva) { dirConElegida = nueva; dirSelFirma = ''; setTimeout(dirPedir, 400); }
  } else if (msg.type === 'orq-state') {
    dirState = msg;
    dirBadge(msg.oks.filter(o => o.estado === 'pendiente').length);
    if (dirView.classList.contains('open')) dirRender();
  } else if (msg.type === 'orq-aviso') {
    vToast(msg.msg);
  } else if (msg.type === 'orq-update') {
    dirBadge(msg.pendientes);
    if (dirView.classList.contains('open')) dirPedir();
  }
});
// Contador del botón desde el arranque, y apertura directa desde una notificación
if (ws.readyState === 1) dirPedir(); else ws.addEventListener('open', dirPedir);
if (new URLSearchParams(location.search).get('director') === '1') dirOpen();
if (navigator.serviceWorker)
  navigator.serviceWorker.addEventListener('message', ev => { if (ev.data && ev.data.type === 'abrir-director') dirOpen(); });
