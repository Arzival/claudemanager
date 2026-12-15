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
  dirAplicarLay(); // ya abierto se conoce el ancho real del panel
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
// Las medidas se guardan junto con el tamaño de la ventana donde se pusieron
// (W, H). En otra pantalla se escalan en proporción y se recortan para que las
// tres columnas quepan: lo acomodado en el monitor ancho no desborda la laptop.
function dirMedidas() {
  const W = window.innerWidth, H = window.innerHeight;
  const m = {};
  for (const k of ['c1', 'c3']) if (dirLay[k]) m[k] = Math.max(200, Math.round(dirLay[k] * (dirLay.W ? W / dirLay.W : 1)));
  if (dirLay.ok) m.ok = Math.max(60, Math.round(dirLay.ok * (dirLay.H ? H / dirLay.H : 1)));
  // Ancho libre para las dos columnas con medida: menos márgenes, divisores y los 220 px de Encargos
  const cuerpo = document.getElementById('dir-body').getBoundingClientRect().width || W;
  const libre = cuerpo - 244;
  const c1 = m.c1 || 420, c3 = m.c3 || Math.round(W * 0.38);
  if (c1 + c3 > libre) {
    // No caben: las dos se encogen en la misma proporción
    m.c1 = Math.max(200, Math.round(c1 * libre / (c1 + c3)));
    m.c3 = Math.max(200, libre - m.c1);
  }
  if (m.ok) m.ok = Math.min(m.ok, Math.max(60, H - 220));
  return m;
}
function dirAplicarLay() {
  const m = dirMedidas();
  for (const k of ['c1', 'c3', 'ok']) {
    if (m[k]) dirView.style.setProperty('--dir-' + k, m[k] + 'px');
    else dirView.style.removeProperty('--dir-' + k);
  }
}
dirAplicarLay();
window.addEventListener('resize', dirAplicarLay);
dirView.querySelectorAll('.dir-split').forEach(sp => {
  const k = sp.dataset.split;
  const el = document.getElementById(k === 'ok' ? 'dir-s-ok' : 'dir-' + k);
  sp.addEventListener('mousedown', e => {
    e.preventDefault();
    const r = el.getBoundingClientRect(), sx = e.clientX, sy = e.clientY;
    const body = document.getElementById('dir-body').getBoundingClientRect();
    sp.classList.add('drag'); document.body.classList.add('dir-drag');
    // Lo guardado pasa a la escala de esta ventana antes de cambiarlo
    const m = dirMedidas();
    for (const q of ['c1', 'c3', 'ok']) if (dirLay[q]) dirLay[q] = m[q];
    dirLay.W = window.innerWidth; dirLay.H = window.innerHeight;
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
    // Lo ya resuelto solo se queda una hora, como constancia; después sale de la lista
    const visibles = st.oks.filter(o => o.estado === 'pendiente' || Date.now() - (o.resuelto || 0) < 3600000);
    oks.innerHTML = visibles.length ? '' : '<div class="dir-vacio">Nada espera tu OK.</div>';
    for (const o of visibles) {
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

  // Consolas: agrupadas por workspace, en el orden que tú les des (se arrastran)
  dirPintarConsolas();
  dirPintarRapido();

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
// ── Lista de consolas por workspace ───────────────────────────
// Los grupos siguen el orden de las pestañas del tablero y cada consola el
// orden propio de su workspace (wsOrdered). Arrastrar una fila la cambia de
// lugar o de workspace; soltarla sobre el título de un grupo la manda al final.
const dirConsolasEl = document.getElementById('dir-consolas');
const dirGruposCerrados = new Set();
try { JSON.parse(localStorage.getItem('claudemgr-dir-grupos') || '[]').forEach(n => dirGruposCerrados.add(n)); } catch {}
let dirArrastre = null, dirArrastreG = null, dirConsolasHtml = '';
function dirPintarConsolas() {
  const st = dirState;
  if (!st || dirArrastre || dirArrastreG) return; // repintar a media arrastrada la cancelaría
  const porId = {};
  st.consolas.forEach(c => { porId[c.id] = c; });
  const vistos = new Set(), grupos = [];
  for (const name of Object.keys(wsStore.workspaces)) {
    const ids = wsOrdered(name).filter(id => porId[id]);
    ids.forEach(id => vistos.add(id));
    grupos.push({ name, ids });
  }
  const sueltas = st.consolas.filter(c => !vistos.has(c.id)).map(c => c.id);
  if (sueltas.length) grupos.push({ name: 'SIN ESPACIO', ids: sueltas, suelto: true });
  document.getElementById('dir-n-con').textContent = st.consolas.length;
  const fila = c =>
    `<div class="dir-card dir-con" draggable="true" data-id="${escHtml(c.id)}" title="${escHtml(c.carpeta)}">
       <span class="dir-est ${dirClase(c.estado)}">${escHtml(c.estado)}</span>
       <span class="dir-con-n">${escHtml(c.nombre)}${c.nombre !== c.proyecto ? `<small>${escHtml(c.proyecto)}</small>` : ''}${c.refuerzoDe ? `<small>del director${c.copiaAparte ? ' · copia aparte' : ''}</small>` : ''}</span>
       <span class="dir-con-m">${c.encargoAbierto ? `#${c.encargoAbierto} · ` : ''}${escHtml(c.herramienta === 'claude' ? dirModeloVisto(c) : c.herramienta)}</span>
       <button class="dir-con-op" title="Nombre, modelo, mover, cerrar…">⋯</button>
     </div>`;
  const html = grupos.map(g => {
    const cerrado = dirGruposCerrados.has(g.name);
    // Con el grupo cerrado, que no se te pase una consola que te necesita
    const ojo = g.ids.filter(id => ['esperando permiso', 'atorada'].includes(porId[id].estado)).length;
    return `<div class="dir-grupo${g.name === wsStore.active ? ' activo' : ''}${cerrado ? ' cerrado' : ''}${g.suelto ? ' suelto' : ''}" data-ws="${escHtml(g.name)}"${g.suelto ? '' : ' draggable="true" title="Arrastra para acomodar el espacio · clic para plegar"'}>
        <span class="dir-grupo-c">▼</span><span class="dir-grupo-n">${escHtml(g.name)}</span>
        ${ojo ? `<span class="dir-grupo-ojo">${ojo} te necesita${ojo > 1 ? 'n' : ''}</span>` : ''}<span class="dir-grupo-k">${g.ids.length}</span></div>` +
      (cerrado ? '' : g.ids.map(id => fila(porId[id])).join(''));
  }).join('') || '<div class="dir-vacio">Sin consolas.</div>';
  if (html === dirConsolasHtml) return;
  dirConsolasHtml = html;
  dirConsolasEl.innerHTML = html;
}
document.addEventListener('ws-changed', () => { if (dirView.classList.contains('open')) dirPintarConsolas(); });

const dirQuitarMarcas = () => dirConsolasEl.querySelectorAll('.drop-antes, .drop-despues, .drop-en')
  .forEach(x => x.classList.remove('drop-antes', 'drop-despues', 'drop-en'));
// Dónde caería lo arrastrado: { ws, antes } — `antes` es el id que le seguiría
function dirDestino(e) {
  const row = e.target.closest('.dir-con'), grupo = e.target.closest('.dir-grupo');
  if (grupo) return grupo.classList.contains('suelto') ? null : { el: grupo, ws: grupo.dataset.ws, antes: null, marca: 'drop-en' };
  if (!row || row.dataset.id === dirArrastre) return null;
  let g = row.previousElementSibling;
  while (g && !g.classList.contains('dir-grupo')) g = g.previousElementSibling;
  if (!g || g.classList.contains('suelto')) return null;
  const r = row.getBoundingClientRect(), arriba = e.clientY < r.top + r.height / 2;
  let sig = row.nextElementSibling;
  if (sig && !sig.classList.contains('dir-con')) sig = null;
  return { el: row, ws: g.dataset.ws, antes: arriba ? row.dataset.id : (sig ? sig.dataset.id : null), marca: arriba ? 'drop-antes' : 'drop-despues' };
}
// Al arrastrar el título de un grupo se acomoda el workspace entero (y su pestaña).
// Destino: { el, antes } — `antes` es el workspace que le seguiría (null = al final)
function dirDestinoGrupo(e) {
  let g = e.target.closest('.dir-grupo');
  const row = e.target.closest('.dir-con');
  let arriba = false;
  if (g) { const r = g.getBoundingClientRect(); arriba = e.clientY < r.top + r.height / 2; }
  else if (row) { g = row.previousElementSibling; while (g && !g.classList.contains('dir-grupo')) g = g.previousElementSibling; }
  if (!g) return null;
  if (g.classList.contains('suelto')) arriba = true; // nada va después de «SIN ESPACIO»
  if (arriba) return g.dataset.ws === dirArrastreG ? null : { el: g, antes: g.classList.contains('suelto') ? null : g.dataset.ws, marca: 'drop-antes' };
  // Después de este grupo = antes del siguiente
  let sig = g.nextElementSibling, ult = g;
  while (sig && !sig.classList.contains('dir-grupo')) { ult = sig; sig = sig.nextElementSibling; }
  if (g.dataset.ws === dirArrastreG) return null;
  if (sig && sig.dataset.ws === dirArrastreG) return null; // ya está justo ahí
  if (sig) return { el: sig, antes: sig.classList.contains('suelto') ? null : sig.dataset.ws, marca: 'drop-antes' };
  return { el: ult, antes: null, marca: 'drop-despues' };
}
dirConsolasEl.addEventListener('dragstart', e => {
  const grupo = e.target.closest('.dir-grupo');
  if (grupo && !e.target.closest('.dir-con')) {
    dirArrastreG = grupo.dataset.ws;
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', grupo.dataset.ws);
    setTimeout(() => grupo.classList.add('arrastrando'), 0);
    return;
  }
  const row = e.target.closest('.dir-con');
  if (!row) return;
  dirArrastre = row.dataset.id;
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('text/plain', row.dataset.id);
  setTimeout(() => row.classList.add('arrastrando'), 0);
});
dirConsolasEl.addEventListener('dragover', e => {
  if (!dirArrastre && !dirArrastreG) return;
  const d = dirArrastreG ? dirDestinoGrupo(e) : dirDestino(e);
  dirQuitarMarcas();
  if (!d) return;
  e.preventDefault();
  d.el.classList.add(d.marca);
});
dirConsolasEl.addEventListener('drop', e => {
  if (dirArrastreG) {
    const d = dirDestinoGrupo(e), name = dirArrastreG;
    dirArrastreG = null; dirQuitarMarcas();
    if (!d) return;
    e.preventDefault();
    moveWorkspace(name, d.antes); // mueve también la pestaña; avisa 'ws-changed'
    return;
  }
  if (!dirArrastre) return;
  const d = dirDestino(e), id = dirArrastre;
  if (!d) return;
  e.preventDefault();
  dirArrastre = null; dirQuitarMarcas();
  if (d.antes === id) return;
  dirGruposCerrados.delete(d.ws);
  moveSessionToWorkspace(id, d.ws, d.antes); // avisa 'ws-changed' y la lista se repinta
  // La consola montada en «Consola» pudo quedar oculta o visible en el tablero: se recoloca
  dirConId = null; dirMontarConsola(false);
});
dirConsolasEl.addEventListener('dragend', () => {
  dirArrastre = null; dirArrastreG = null; dirQuitarMarcas();
  dirConsolasEl.querySelectorAll('.arrastrando').forEach(x => x.classList.remove('arrastrando'));
  dirPintarConsolas();
});

// ── Opciones de una consola: nombre, modelo, cerrar ───────────
// Menú aparte de la lista (la lista se repinta cada 3 s y se llevaría el foco).
const DIR_MODELOS = [['opus', 'Opus'], ['sonnet', 'Sonnet'], ['haiku', 'Haiku'], ['claude-fable-5-2', 'Fable']];
const dirModeloPedido = {}; // id -> modelo recién pedido; el real llega hasta que la consola contesta algo
function dirModeloVisto(c) {
  const p = dirModeloPedido[c.id];
  if (!p) return dirModelo(c.modelo);
  const clave = p.m.replace(/^claude-/, '').split('-')[0];
  // Se quita el aviso cuando el modelo real ya coincide, o a los 10 min
  if ((String(c.modelo || '').includes(clave) && Date.now() - p.ts > 5000) || Date.now() - p.ts > 600000) {
    delete dirModeloPedido[c.id]; return dirModelo(c.modelo);
  }
  return clave + ' (pedido)';
}
function dirCerrarMenuCon() {
  document.getElementById('dir-con-menu')?.remove();
  document.removeEventListener('mousedown', dirMenuConFuera);
}
function dirMenuConFuera(e) { if (!e.target.closest('#dir-con-menu')) dirCerrarMenuCon(); }
function dirMenuCon(id, x, y) {
  dirCerrarMenuCon(); closeSpawnMenu();
  const c = ((dirState && dirState.consolas) || []).find(c => c.id === id);
  if (!c) return;
  const m = document.createElement('div');
  m.id = 'dir-con-menu';
  m.style.left = Math.max(0, Math.min(x, innerWidth - 270)) + 'px';
  m.style.top = Math.max(0, Math.min(y, innerHeight - 330)) + 'px';
  const esClaude = c.herramienta === 'claude';
  m.innerHTML =
    `<div class="vm-hdr">${escHtml(c.nombre)}${c.nombre !== c.proyecto ? ' · ' + escHtml(c.proyecto) : ''}</div>
     <div class="dir-cm-nom"><input type="text" maxlength="40" placeholder="nombre de la consola" value="${escHtml(c.nota || '')}"><button>GUARDAR</button></div>` +
    (esClaude
      ? `<div class="vm-hdr">MODELO${c.estado === 'libre' ? '' : ' — espera a que esté libre'}</div>` +
        DIR_MODELOS.map(([v, n]) => {
          const actual = String(c.modelo || '').includes(v.replace(/^claude-/, '').split('-')[0]);
          return `<div class="vm-item dir-cm-mod${actual ? ' sel' : ''}${c.estado === 'libre' ? '' : ' off'}" data-m="${v}">${actual ? '◉' : '○'} ${n}</div>`;
        }).join('')
      : '') +
    `<div class="vm-hdr">CONSOLA</div>
     <div class="vm-item dir-cm-rap">✉ Mandarle un encargo rápido</div>
     <div class="vm-item dir-cm-ver">▸ Mostrar aquí, en «Consola»</div>
     <div class="vm-item dir-cm-ir">↗ Ir a ella en el tablero</div>
     <div class="vm-item dir-cm-mover">⇄ Mover a otro espacio…</div>
     <div class="vm-item dir-cm-cerrar">✕ Cerrar consola</div>`;
  const inp = m.querySelector('input');
  const guardarNombre = () => {
    const subtitle = inp.value.trim();
    ws.send(JSON.stringify({ type: 'save-subtitle', sessionId: id, subtitle }));
    // El tablero de este navegador también muestra el nombre nuevo
    const sub = document.querySelector(`.panel[data-id="${id}"] .ph-sub`);
    if (sub) sub.textContent = subtitle;
    if (typeof chatSess !== 'undefined' && chatSess[id]) chatSess[id].subtitle = subtitle;
    dirCerrarMenuCon(); setTimeout(dirPedir, 150);
  };
  m.querySelector('.dir-cm-nom button').addEventListener('click', guardarNombre);
  inp.addEventListener('keydown', e => {
    e.stopPropagation();
    if (e.key === 'Enter') guardarNombre();
    if (e.key === 'Escape') dirCerrarMenuCon();
  });
  m.addEventListener('click', e => {
    const mod = e.target.closest('.dir-cm-mod');
    if (mod) {
      if (mod.classList.contains('off')) { vToast('La consola está trabajando; cambia el modelo cuando quede libre.'); return; }
      // Se le escribe /model a la propia consola, igual que si lo teclearas
      ws.send(JSON.stringify({ type: 'input', sessionId: id, data: '/model ' + mod.dataset.m }));
      setTimeout(() => ws.send(JSON.stringify({ type: 'input', sessionId: id, data: '\r' })), 350);
      // Y queda como su modelo fijo: al reiniciar el servicio abre con este
      ws.send(JSON.stringify({ type: 'set-model', sessionId: id, model: mod.dataset.m }));
      dirModeloPedido[id] = { m: mod.dataset.m, ts: Date.now() };
      vToast(`Modelo de ${c.nombre}: ${mod.textContent.slice(2)}`);
      dirCerrarMenuCon(); setTimeout(dirPedir, 150);
    } else if (e.target.closest('.dir-cm-rap')) {
      dirCerrarMenuCon(); dirRapElegida = id; dirRapFirma = ''; dirPintarRapido();
      document.getElementById('dir-rap-txt').focus();
    } else if (e.target.closest('.dir-cm-ver')) {
      dirConElegida = id; dirSelFirma = '';
      try { localStorage.setItem(DIR_CON_KEY, id); } catch {}
      dirCerrarMenuCon(); dirMontarConsola(true);
    } else if (e.target.closest('.dir-cm-mover')) {
      const r = m.getBoundingClientRect();
      dirCerrarMenuCon(); wsMoveMenu(id, r.left, r.top);
    } else if (e.target.closest('.dir-cm-ir')) {
      dirCerrarMenuCon(); dirIrAConsola(id);
    } else if (e.target.closest('.dir-cm-cerrar')) {
      dirCerrarMenuCon();
      const aviso = c.estado === 'libre' ? '' : `\n\nOjo: está «${c.estado}»${c.encargoAbierto ? ` con el encargo #${c.encargoAbierto}` : ''}.`;
      if (confirm(`¿Cerrar la consola «${c.nombre}»?${aviso}`)) {
        ws.send(JSON.stringify({ type: 'close', sessionId: id }));
        setTimeout(dirPedir, 300);
      }
    }
  });
  document.body.appendChild(m);
  setTimeout(() => document.addEventListener('mousedown', dirMenuConFuera), 0);
}

// Clic en una consola: ir a ella en el tablero (en móvil esa navegación es de la vista móvil)
document.getElementById('dir-consolas').addEventListener('click', e => {
  const grupo = e.target.closest('.dir-grupo');
  if (grupo) {
    const n = grupo.dataset.ws;
    if (dirGruposCerrados.has(n)) dirGruposCerrados.delete(n); else dirGruposCerrados.add(n);
    try { localStorage.setItem('claudemgr-dir-grupos', JSON.stringify([...dirGruposCerrados])); } catch {}
    dirPintarConsolas();
    return;
  }
  const row = e.target.closest('.dir-con');
  if (!row) return;
  const op = e.target.closest('.dir-con-op');
  if (op) { const r = op.getBoundingClientRect(); dirMenuCon(row.dataset.id, r.right - 260, r.bottom + 2); return; }
  if (document.body.classList.contains('movil')) return;
  dirIrAConsola(row.dataset.id);
});
function dirIrAConsola(id) {
  const panel = document.querySelector(`.panel[data-id="${id}"]`);
  if (!panel) return;
  dirClose();
  if (typeof chatOn !== 'undefined' && chatOn) { chatSelect(id); return; }
  const wsName = Object.keys(wsStore.workspaces).find(n => (wsStore.workspaces[n].panelIds || []).includes(id));
  if (wsName && wsName !== wsStore.active) switchWorkspace(wsName);
  raise(panel); setActiveSession(id);
  panel.scrollIntoView({ block: 'center', inline: 'center' });
  try { terms[id]?.focus(); } catch {}
}

// ── Encargo rápido ────────────────────────────────────────────
// Armando le manda algo directo a una consola sin pasar por el director. Queda
// registrado como cualquier encargo (lista, tablero, reporte y gasto).
const dirRapSel = document.getElementById('dir-rap-con'), dirRapTxt = document.getElementById('dir-rap-txt');
let dirRapElegida = null, dirRapFirma = '';
try { dirRapElegida = localStorage.getItem('claudemgr-dir-rapida'); } catch {}
function dirPintarRapido() {
  const st = dirState;
  if (!st || document.activeElement === dirRapSel) return; // con la lista abierta no se repinta
  const porId = {};
  st.consolas.filter(c => c.estado !== 'cerrada').forEach(c => { porId[c.id] = c; });
  const vistos = new Set();
  const grupos = Object.keys(wsStore.workspaces).map(name => {
    const ids = wsOrdered(name).filter(id => porId[id]);
    ids.forEach(id => vistos.add(id));
    return { name, ids };
  });
  const sueltas = Object.keys(porId).filter(id => !vistos.has(id));
  if (sueltas.length) grupos.push({ name: 'SIN ESPACIO', ids: sueltas });
  if (!porId[dirRapElegida]) dirRapElegida = null;
  const op = c => `<option value="${escHtml(c.id)}"${c.id === dirRapElegida ? ' selected' : ''}>${escHtml(c.nombre)}${c.nombre !== c.proyecto ? ' · ' + escHtml(c.proyecto) : ''}${c.herramienta !== 'claude' ? ' (' + escHtml(c.herramienta) + ')' : ''} — ${escHtml(c.estado)}</option>`;
  const html = (dirRapElegida ? '' : '<option value="" selected>— elige la consola —</option>') +
    grupos.filter(g => g.ids.length).map(g => `<optgroup label="${escHtml(g.name)}">${g.ids.map(id => op(porId[id])).join('')}</optgroup>`).join('');
  if (html === dirRapFirma) return;
  dirRapFirma = html;
  dirRapSel.innerHTML = html;
}
dirRapSel.addEventListener('change', () => {
  dirRapElegida = dirRapSel.value || null; dirRapFirma = '';
  try { localStorage.setItem('claudemgr-dir-rapida', dirRapElegida || ''); } catch {}
  dirRapSel.blur(); dirPintarRapido();
});
let dirRapEnviando = 0;
function dirRapEnviar() {
  const instruccion = dirRapTxt.value.trim();
  if (!dirRapElegida) { vToast('Elige a qué consola va el encargo.'); return; }
  if (!instruccion) { vToast('Escribe qué hay que hacer.'); dirRapTxt.focus(); return; }
  if (Date.now() - dirRapEnviando < 1500) return; // doble clic
  dirRapEnviando = Date.now();
  ws.send(JSON.stringify({ type: 'orq-encargo', consola: dirRapElegida, instruccion }));
}
document.getElementById('dir-rap-env').addEventListener('click', dirRapEnviar);
dirRapTxt.addEventListener('keydown', e => {
  e.stopPropagation(); // que los atajos del tablero no se coman lo que escribes
  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); dirRapEnviar(); }
});

// Imágenes y archivos en el encargo rápido: igual que en una consola. La imagen
// pegada se guarda como archivo temporal y en el texto queda su ruta; lo que
// sueltas (archivos o carpetas) deja su ruta real, o la de una copia si no se
// encuentra. La consola que recibe el encargo abre esas rutas.
const DIR_RAP_SID = '__encargo_rapido';
const dirRapRuta = p => /\s/.test(p) ? '"' + p + '"' : p;
function dirRapInsertar(txt) {
  if (!txt) return;
  const a = dirRapTxt.selectionStart ?? dirRapTxt.value.length, b = dirRapTxt.selectionEnd ?? a;
  const antes = dirRapTxt.value.slice(0, a), despues = dirRapTxt.value.slice(b);
  const ins = (antes && !/\s$/.test(antes) ? ' ' : '') + txt.trim() + ' ';
  dirRapTxt.value = antes + ins + despues;
  dirRapTxt.selectionStart = dirRapTxt.selectionEnd = antes.length + ins.length;
  dirRapTxt.focus();
}
dirRapTxt.addEventListener('paste', e => {
  const img = Array.from(e.clipboardData?.items || []).find(it => it.type.startsWith('image/'));
  if (!img) return; // texto normal: lo pega el navegador
  e.preventDefault(); e.stopPropagation();
  const r = new FileReader();
  r.onload = () => ws.send(JSON.stringify({ type: 'paste-image', sessionId: DIR_RAP_SID, data: r.result }));
  r.readAsDataURL(img.getAsFile());
  vToast('Guardando la imagen…', 1500);
});
dirRapTxt.addEventListener('dragover', e => { e.preventDefault(); e.stopPropagation(); dirRapTxt.classList.add('drop-hover'); });
dirRapTxt.addEventListener('dragleave', () => dirRapTxt.classList.remove('drop-hover'));
dirRapTxt.addEventListener('drop', e => {
  e.preventDefault(); e.stopPropagation();
  dirRapTxt.classList.remove('drop-hover');
  const uris = (e.dataTransfer.getData('text/uri-list') || '').split(/\r?\n/).filter(u => u.startsWith('file://'));
  if (uris.length) {
    dirRapInsertar(uris.map(u => dirRapRuta(decodeURIComponent(u.replace(/^file:\/\/[^/]*/, '')))).join(' '));
    return;
  }
  const entries = Array.from(e.dataTransfer.items || [])
    .map(it => it.webkitGetAsEntry && it.webkitGetAsEntry()).filter(Boolean);
  if (entries.length) { smartDrop(entries, DIR_RAP_SID, { paste: dirRapInsertar }, dirRapRuta); return; }
  const txt = e.dataTransfer.getData('text/plain');
  if (txt) dirRapInsertar(txt);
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
  const row = e.target.closest('.dir-con');
  if (row) dirMenuCon(row.dataset.id, e.clientX, e.clientY);
  else dirLanzar(e.clientX, e.clientY);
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
    // El encargo rápido sí salió: se limpia el cuadro. Si no, tu texto se queda para corregir.
    if (msg.ok === true && Date.now() - dirRapEnviando < 15000) { dirRapTxt.value = ''; dirRapEnviando = 0; }
    else if (msg.ok === false) dirRapEnviando = 0;
  } else if ((msg.type === 'image-pasted' || msg.type === 'files-dropped') && msg.sessionId === DIR_RAP_SID) {
    dirRapInsertar(msg.type === 'image-pasted' ? msg.path : msg.paths.join(' '));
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
