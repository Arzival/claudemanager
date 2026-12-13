// 02-workspaces.js — Workspaces: crear/cambiar, fondos, transparencia y scroll por workspace
// Script clásico: comparte scope global con los demás; el orden de carga importa.
// ── Workspace system ──────────────────────────────────────────
const WS_KEY = 'claudemgr-ws';
let wsStore = { workspaces: {}, active: null };

function loadWsStore() {
  try { wsStore = JSON.parse(localStorage.getItem(WS_KEY) || '{"workspaces":{},"active":null}'); }
  catch { wsStore = { workspaces: {}, active: null }; }
}

// Guarda en localStorage (caché) y en el servidor (fuente de verdad para
// cualquier navegador o dispositivo), con un pequeño debounce.
let wsPushTimer = null;
function saveWsStore() {
  localStorage.setItem(WS_KEY, JSON.stringify(wsStore));
  clearTimeout(wsPushTimer);
  wsPushTimer = setTimeout(() => {
    if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'save-ws-store', store: wsStore }));
  }, 300);
}

// Al conectar: lo del servidor manda. Si el servidor aún no tiene nada y este
// navegador sí (p. ej. Opera GX con todo configurado), se sube — migración única.
function applyServerWsStore(store) {
  const srvHas = store && store.workspaces && Object.keys(store.workspaces).length;
  if (srvHas) {
    wsStore = { workspaces: store.workspaces, active: store.active || Object.keys(store.workspaces)[0] };
    localStorage.setItem(WS_KEY, JSON.stringify(wsStore));
  } else if (Object.keys(wsStore.workspaces).length) {
    saveWsStore();
  }
}

// Merge fields into a workspace WITHOUT dropping its bg / opacity settings
function writeWs(name, fields) {
  wsStore.workspaces[name] = { ...(wsStore.workspaces[name] || {}), ...fields };
}

// ── Per-workspace background & terminal transparency ──────────
// bgOpacity = alpha of the terminal background (1 = solid, lower = see-through)
function activeWs() { return wsStore.active ? wsStore.workspaces[wsStore.active] : null; }
function wsBgAlpha() {
  const ws = activeWs();
  return (ws && typeof ws.bgOpacity === 'number') ? ws.bgOpacity : 1;
}
function applyTermOpacity(id) {
  const t = terms[id];
  const a = wsBgAlpha();
  const rgba = `rgba(${TERM_BG_RGB},${a})`;
  if (t) t.options.theme = { ...TERM_THEME, background: rgba };
  const p = document.querySelector(`.panel[data-id="${id}"]`);
  if (p) p.style.background = rgba;
}
// Re-theming every terminal is expensive; coalesce rapid calls (opacity slider)
// into one application per animation frame.
let termOpacityRaf = null;
function applyAllTermOpacity() {
  if (termOpacityRaf) return;
  termOpacityRaf = requestAnimationFrame(() => {
    termOpacityRaf = null;
    Object.keys(terms).forEach(applyTermOpacity);
  });
}
function applyWorkspaceBg(bgName) {
  const bg = bgName !== undefined ? bgName : (activeWs() && activeWs().bg);
  gridWrap.style.backgroundImage    = bg ? `url('/fondos/${encodeURIComponent(bg)}')` : '';
  gridWrap.style.backgroundSize     = 'cover';
  gridWrap.style.backgroundPosition = 'center';
  gridWrap.style.backgroundRepeat   = 'no-repeat';
}
function applyWorkspaceTheme() { applyWorkspaceBg(); applyAllTermOpacity(); }

function snapshotLayout() {
  const layout = {};
  canvas.querySelectorAll('.panel').forEach(p => {
    if (!p.dataset.hidden) {
      layout[p.dataset.id] = {
        x: Math.round(parseFloat(p.style.left)),
        y: Math.round(parseFloat(p.style.top)),
        w: Math.round(parseFloat(p.style.width)),
        h: Math.round(parseFloat(p.style.height)),
      };
    }
  });
  return layout;
}

// Migración única del formato viejo (fracciones del viewport) a px: se
// congela con la pantalla en la que se abre el dashboard tras actualizar.
function migrateLayoutsToPx() {
  if (!gridWrap.clientWidth || !gridWrap.clientHeight) return;
  let changed = false;
  for (const ws of Object.values(wsStore.workspaces)) {
    for (const [id, lay] of Object.entries(ws.layout || {})) {
      if (lay && !('x' in lay)) { ws.layout[id] = layToPx(lay); changed = true; }
    }
  }
  if (changed) saveWsStore();
}

function visiblePanelIds() {
  return [...canvas.querySelectorAll('.panel')]
    .filter(p => !p.dataset.hidden).map(p => p.dataset.id);
}

// Save current state into active workspace
let wsSaveTimer;
let wsPanelsReady = false; // true cuando cada panel ya quedó visible u oculto según su workspace
function persistToWorkspace() {
  clearTimeout(wsSaveTimer);
  wsSaveTimer = setTimeout(() => {
    // Antes de repartir los paneles por workspace TODOS están visibles: guardar
    // ahí metería todas las consolas en el workspace activo.
    if (!wsStore.active || !wsPanelsReady) return;
    writeWs(wsStore.active, { panelIds: visiblePanelIds(), layout: snapshotLayout() });
    saveWsStore();
  }, 300);
}

// ── Scroll por workspace ──────────────────────────────────────
// El scroll vive en #grid-wrap (compartido), así que sin esto cambiar de
// workspace hereda el scroll del anterior. Cada workspace guarda su posición
// y se restaura al volver (también sobrevive recargas vía localStorage).
let wsScrollTimer;
gridWrap.addEventListener('scroll', () => {
  clearTimeout(wsScrollTimer);
  wsScrollTimer = setTimeout(() => {
    if (!wsStore.active) return;
    writeWs(wsStore.active, { scroll: { x: gridWrap.scrollLeft, y: gridWrap.scrollTop } });
    saveWsStore();
  }, 200);
});

function restoreWsScroll() {
  const sc = activeWs()?.scroll;
  // El alto del canvas se recalcula al aplicar el layout; restaurar en el
  // siguiente frame para que el clamp del navegador use el tamaño final.
  requestAnimationFrame(() => {
    gridWrap.scrollLeft = sc ? sc.x : 0;
    gridWrap.scrollTop  = sc ? sc.y : 0;
  });
}

function applyWorkspace(name) {
  const ws = wsStore.workspaces[name];
  if (!ws) return;
  canvas.querySelectorAll('.panel').forEach(p => {
    const id = p.dataset.id;
    if (ws.panelIds.includes(id)) {
      delete p.dataset.hidden;
      p.style.visibility = ''; p.style.pointerEvents = '';
      if (ws.layout[id]) applyLayout(p, ws.layout[id]);
      setTimeout(() => { debouncedFit(id, 0); try { terms[id]?.scrollToBottom(); } catch {}; }, 80);
    } else {
      p.dataset.hidden = '1';
      p.style.visibility = 'hidden'; p.style.pointerEvents = 'none';
    }
  });
  updateCanvasHeight();
}

function switchWorkspace(name) {
  // Cancela el guardado diferido de scroll: si disparara después del cambio,
  // escribiría el scroll del workspace viejo en el nuevo.
  clearTimeout(wsScrollTimer);
  if (wsStore.active) {
    writeWs(wsStore.active, {
      panelIds: visiblePanelIds(), layout: snapshotLayout(),
      scroll: { x: gridWrap.scrollLeft, y: gridWrap.scrollTop },
    });
  }
  wsStore.active = name;
  saveWsStore();
  applyWorkspace(name);
  restoreWsScroll();
  applyWorkspaceTheme();
  renderWsBar();
}

function newWorkspace() {
  const name = prompt('Nombre del workspace:');
  if (!name?.trim()) return;
  const n = name.trim().toUpperCase();
  if (wsStore.workspaces[n] && !confirm(`"${n}" ya existe. ¿Sobreescribir?`)) return;
  // Save current before switching
  clearTimeout(wsScrollTimer);
  if (wsStore.active)
    writeWs(wsStore.active, {
      panelIds: visiblePanelIds(), layout: snapshotLayout(),
      scroll: { x: gridWrap.scrollLeft, y: gridWrap.scrollTop },
    });
  // New workspace starts EMPTY — hide all panels
  wsStore.workspaces[n] = { panelIds: [], layout: {}, bg: null, bgOpacity: 1 };
  wsStore.active = n;
  canvas.querySelectorAll('.panel').forEach(p => {
    p.dataset.hidden = '1';
    p.style.visibility = 'hidden'; p.style.pointerEvents = 'none';
  });
  updateCanvasHeight(); restoreWsScroll(); saveWsStore(); applyWorkspaceTheme(); renderWsBar();
}

function deleteWorkspace(name) {
  if (!confirm(`Eliminar workspace "${name}"?`)) return;
  delete wsStore.workspaces[name];
  const keys = Object.keys(wsStore.workspaces);
  wsStore.active = keys[0] || null;
  if (wsStore.active) applyWorkspace(wsStore.active);
  applyWorkspaceTheme();
  saveWsStore(); renderWsBar();
}

// ── Orden y movimiento ────────────────────────────────────────
// El orden de los workspaces es el orden de las llaves de wsStore.workspaces.
// Cada workspace guarda además `order`: el orden de sus consolas en las listas
// (panel «Director», vista de chat). panelIds no sirve para eso porque se
// reescribe con el orden del DOM cada vez que se guarda el tablero.
function wsOf(id) {
  return Object.keys(wsStore.workspaces).find(n => (wsStore.workspaces[n].panelIds || []).includes(id)) || null;
}
function wsOrdered(name) {
  const w = wsStore.workspaces[name];
  if (!w) return [];
  const ids = w.panelIds || [];
  const ord = (w.order || []).filter(id => ids.includes(id));
  return ord.concat(ids.filter(id => !ord.includes(id)));
}
// Mueve el workspace `name` justo antes de `before` (o al final si no se da)
function moveWorkspace(name, before) {
  if (!wsStore.workspaces[name] || name === before) return;
  const keys = Object.keys(wsStore.workspaces).filter(k => k !== name);
  const i = before ? keys.indexOf(before) : -1;
  if (i >= 0) keys.splice(i, 0, name); else keys.push(name);
  const nuevo = {};
  keys.forEach(k => { nuevo[k] = wsStore.workspaces[k]; });
  wsStore.workspaces = nuevo;
  saveWsStore(); renderWsBar();
  document.dispatchEvent(new Event('ws-changed'));
}
// Pasa una consola al workspace `target`, antes de `beforeId` en su lista (o al
// final). Si ya estaba ahí, solo cambia su lugar en la lista.
function moveSessionToWorkspace(id, target, beforeId) {
  if (!wsStore.workspaces[target] || !wsPanelsReady) return;
  // Primero se guarda el tablero tal como está: lo de abajo parte de ahí
  clearTimeout(wsSaveTimer);
  if (wsStore.active) writeWs(wsStore.active, { panelIds: visiblePanelIds(), layout: snapshotLayout() });
  const t = wsStore.workspaces[target]; // después de writeWs, que reemplaza el objeto
  const panel = document.querySelector(`.panel[data-id="${id}"]`);
  const yaEstaba = (t.panelIds || []).includes(id);
  let lay = null;
  for (const [n, w] of Object.entries(wsStore.workspaces)) {
    if (n === target) continue;
    if ((w.panelIds || []).includes(id)) {
      lay = lay || (w.layout || {})[id];
      w.panelIds = w.panelIds.filter(x => x !== id);
      if (w.layout) delete w.layout[id];
    }
    if (w.order) w.order = w.order.filter(x => x !== id);
  }
  const orden = wsOrdered(target).filter(x => x !== id);
  t.panelIds = t.panelIds || []; t.layout = t.layout || {};
  if (!yaEstaba) {
    t.panelIds.push(id);
    // Conserva su tamaño, pero nace donde ese workspace está mirando (su scroll),
    // escalonada para no tapar exacto a otra
    const base = layToPx(lay) || (panel && panel.style.width
      ? { w: parseFloat(panel.style.width), h: parseFloat(panel.style.height) } : newPanelSize());
    const sc = t.scroll || { x: 0, y: 0 }, k = (t.panelIds.length - 1) % 6;
    t.layout[id] = { x: Math.round(sc.x + 20 + k * 30), y: Math.round(sc.y + 20 + k * 30), w: Math.round(base.w), h: Math.round(base.h) };
  }
  const i = beforeId ? orden.indexOf(beforeId) : -1;
  if (i >= 0) orden.splice(i, 0, id); else orden.push(id);
  t.order = orden;
  if (panel && !yaEstaba) {
    if (target === wsStore.active) {
      delete panel.dataset.hidden;
      panel.style.visibility = ''; panel.style.pointerEvents = '';
      applyLayout(panel, t.layout[id]); raise(panel);
      debouncedFit(id, 60);
    } else {
      panel.dataset.hidden = '1';
      panel.style.visibility = 'hidden'; panel.style.pointerEvents = 'none';
    }
    updateCanvasHeight();
  }
  saveWsStore();
  document.dispatchEvent(new Event('ws-changed'));
}

// Menú «mover a…» de una consola: lista de workspaces, clic y listo
function wsMoveMenu(id, x, y) {
  document.getElementById('ws-move-menu')?.remove();
  const nombres = Object.keys(wsStore.workspaces);
  const actual = wsOf(id);
  const m = document.createElement('div');
  m.id = 'ws-move-menu';
  m.style.left = Math.max(0, Math.min(x, innerWidth - 230)) + 'px';
  m.style.top = Math.max(0, Math.min(y, innerHeight - 40 - nombres.length * 26)) + 'px';
  m.innerHTML = '<div class="vm-hdr">MOVER A…</div>' + nombres.map(n =>
    `<div class="vm-item${n === actual ? ' sel' : ''}" data-ws="${escHtml(n)}">${n === actual ? '◉' : '○'} ${escHtml(n)}</div>`).join('');
  const fuera = e => { if (!e.target.closest('#ws-move-menu')) cerrar(); };
  const cerrar = () => { m.remove(); document.removeEventListener('mousedown', fuera); };
  m.addEventListener('click', e => {
    const it = e.target.closest('.vm-item');
    if (!it) return;
    cerrar();
    if (it.dataset.ws !== actual) { moveSessionToWorkspace(id, it.dataset.ws); vToast(`→ ${it.dataset.ws}`); }
  });
  document.body.appendChild(m);
  setTimeout(() => document.addEventListener('mousedown', fuera), 0);
}

function renderWsBar() {
  const tabsEl = document.getElementById('ws-tabs');
  tabsEl.innerHTML = '';
  Object.keys(wsStore.workspaces).forEach(name => {
    const tab = document.createElement('div');
    tab.className = 'ws-tab' + (wsStore.active === name ? ' active' : '');
    tab.dataset.ws = name;
    tab.draggable = true;
    tab.title = 'Arrastra para acomodar · suelta aquí una consola para pasarla a este espacio';
    const nameSpan = document.createElement('span'); nameSpan.textContent = name;
    const del = document.createElement('button'); del.className = 'ws-del'; del.textContent = '✕';
    tab.appendChild(nameSpan); tab.appendChild(del);
    nameSpan.addEventListener('click', () => { if (wsStore.active !== name) switchWorkspace(name); });
    del.addEventListener('click', e => { e.stopPropagation(); deleteWorkspace(name); });
    // Arrastrar la pestaña la cambia de lugar: cae antes o después de la que
    // tenga debajo, según la mitad en la que se suelte
    tab.addEventListener('dragstart', e => {
      wsTabDrag = name;
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', name);
      setTimeout(() => tab.classList.add('ws-dragging'), 0);
    });
    tab.addEventListener('dragend', () => {
      wsTabDrag = null;
      tabsEl.querySelectorAll('.ws-tab').forEach(t => t.classList.remove('ws-dragging', 'ws-drop-l', 'ws-drop-r'));
    });
    tab.addEventListener('dragover', e => {
      if (!wsTabDrag || wsTabDrag === name) return;
      e.preventDefault();
      const r = tab.getBoundingClientRect(), izq = e.clientX < r.left + r.width / 2;
      tabsEl.querySelectorAll('.ws-tab').forEach(t => t.classList.remove('ws-drop-l', 'ws-drop-r'));
      tab.classList.add(izq ? 'ws-drop-l' : 'ws-drop-r');
    });
    tab.addEventListener('dragleave', () => tab.classList.remove('ws-drop-l', 'ws-drop-r'));
    tab.addEventListener('drop', e => {
      if (!wsTabDrag || wsTabDrag === name) return;
      e.preventDefault();
      const r = tab.getBoundingClientRect(), izq = e.clientX < r.left + r.width / 2;
      const keys = Object.keys(wsStore.workspaces);
      moveWorkspace(wsTabDrag, izq ? name : keys[keys.indexOf(name) + 1]);
    });
    tabsEl.appendChild(tab);
  });
}
let wsTabDrag = null;

// Get saved layout for a panel (from active workspace or any workspace)
function getSavedLayout(sessionId) {
  if (wsStore.active && wsStore.workspaces[wsStore.active]?.layout[sessionId])
    return wsStore.workspaces[wsStore.active].layout[sessionId];
  for (const ws of Object.values(wsStore.workspaces))
    if (ws.layout[sessionId]) return ws.layout[sessionId];
  return null;
}

loadWsStore();
const contextPaths = []; // { name, path }

function addContext(proj) {
  if (proj.path === selectedProject?.path) return; // don't add main project
  if (contextPaths.find(c => c.path === proj.path)) return; // no duplicates
  contextPaths.push(proj);
  renderChips();
}

function removeContext(path) {
  const i = contextPaths.findIndex(c => c.path === path);
  if (i >= 0) { contextPaths.splice(i, 1); renderChips(); }
}

function renderChips() {
  const row   = document.getElementById('ctx-row');
  const chips = document.getElementById('ctx-chips');
  chips.innerHTML = '';
  contextPaths.forEach(c => {
    const chip = document.createElement('div');
    chip.className = 'ctx-chip';
    chip.innerHTML = `<span>${c.name}</span><button title="Quitar">✕</button>`;
    chip.querySelector('button').addEventListener('click', () => removeContext(c.path));
    chips.appendChild(chip);
  });
  row.style.display = contextPaths.length ? 'flex' : 'none';
}

function clearContexts() { contextPaths.length = 0; renderChips(); }
let zTop = 10;

const fitTimers = {};
function debouncedFit(id, delay = 80) {
  clearTimeout(fitTimers[id]);
  fitTimers[id] = setTimeout(() => { try { fits[id]?.fit(); } catch {} }, delay);
}

