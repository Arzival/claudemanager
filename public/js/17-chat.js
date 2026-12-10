// 17-chat.js — Vista de chat: sesiones agrupadas por workspace y la conversación de cada una
// Script clásico: comparte scope global con los demás; el orden de carga importa.
// La vista es una capa encima del tablero: los paneles y sus terminales siguen
// vivos debajo, así que alternar no reinicia nada. La conversación sale del
// transcript de Claude Code (servidor: chat-open / chat-history / chat-append);
// lo que no es Claude, o lo que pide interactuar con la TUI, se ve en "Terminal",
// que no es más que el panel real colocado en el área del chat.
const CHAT_KEY = 'claudemgr-view';
const chList = document.getElementById('ch-list');
const chMsgs = document.getElementById('ch-msgs');
const chScroll = document.getElementById('ch-scroll');
const chInput = document.getElementById('ch-input');
const chatSess = {};            // id -> { name, cwd, toolId }
const chatClosedWs = new Set(); // workspaces plegados en la lista
let chatOn = false, chatSel = null, chatMode = 'chat';
let chatBlocks = [], chatToolIdx = {}, chatPending = [], chatState = '', chatIsClaude = true;
let chatWantOnLoad = localStorage.getItem(CHAT_KEY) === 'chat';

const chatMd = new marked.Marked({ gfm: true, breaks: true });
chatMd.use({ renderer: { html: h => escHtml(typeof h === 'string' ? h : (h.raw || h.text || '')) } });

function chatPanel(id) { return document.querySelector(`.panel[data-id="${id}"]`); }
function chatTitle(id) {
  const sub = chatPanel(id)?.querySelector('.ph-sub')?.textContent.trim();
  return sub || chatSess[id]?.name || id;
}
function chatIsTerm(id) { const t = chatSess[id]?.toolId; return !!t && t !== 'claude'; }

// ── Lista lateral ─────────────────────────────────────────────
let chatSideSig = '';
function chatRenderSide(force) {
  if (!chatOn) return;
  const groups = [];
  const seen = new Set();
  for (const [name, w] of Object.entries(wsStore.workspaces)) {
    const ids = (w.panelIds || []).filter(id => chatSess[id]);
    ids.forEach(id => seen.add(id));
    groups.push({ name, ids });
  }
  const sueltas = Object.keys(chatSess).filter(id => !seen.has(id));
  if (sueltas.length) groups.push({ name: 'SIN ESPACIO', ids: sueltas, suelto: true });
  // Solo se repinta si algo visible cambió (esto corre cada segundo por los puntos de estado)
  const sig = JSON.stringify([wsStore.active, chatSel, [...chatClosedWs],
    groups.map(g => [g.name, g.ids.map(id => [id, chatTitle(id), statuses[id]])])]);
  if (!force && sig === chatSideSig) return;
  chatSideSig = sig;
  chList.innerHTML = '';
  for (const g of groups) {
    const closed = chatClosedWs.has(g.name);
    const h = document.createElement('div');
    h.className = 'ch-ws' + (g.name === wsStore.active ? ' active' : '') + (closed ? ' closed' : '');
    h.innerHTML = `<span class="ch-caret">▼</span><span>${escHtml(g.name)}</span><span class="ch-count">${g.ids.length}</span>`;
    h.addEventListener('click', () => {
      if (closed) chatClosedWs.delete(g.name); else chatClosedWs.add(g.name);
      chatRenderSide(true);
    });
    chList.appendChild(h);
    if (closed) continue;
    if (!g.ids.length) {
      const e = document.createElement('div'); e.className = 'ch-empty'; e.textContent = 'sin sesiones';
      chList.appendChild(e);
    }
    for (const id of g.ids) {
      const s = chatSess[id], t = chatTitle(id);
      const el = document.createElement('div');
      el.className = 'ch-item' + (id === chatSel ? ' sel' : '');
      el.innerHTML = `<span class="ch-dot ${statuses[id] || ''}"></span>
        <div class="ch-item-txt"><div class="ch-item-t">${escHtml(t)}</div>
        ${t !== s.name ? `<div class="ch-item-s">${escHtml(s.name)}</div>` : ''}</div>
        ${chatIsTerm(id) ? '<span class="ch-kind">&gt;_</span>' : ''}`;
      el.title = s.cwd;
      el.addEventListener('click', () => chatSelect(id));
      chList.appendChild(el);
    }
  }
}

// ── Selección y modo ──────────────────────────────────────────
function chatSetMode(mode) {
  chatMode = mode;
  document.body.classList.toggle('chat-term', chatOn && mode === 'term');
  document.querySelectorAll('.panel.chat-focus').forEach(p => p.classList.remove('chat-focus'));
  document.getElementById('ch-mode-chat').classList.toggle('on', mode === 'chat');
  document.getElementById('ch-mode-term').classList.toggle('on', mode === 'term');
  if (chatOn && mode === 'term' && chatSel) {
    chatPanel(chatSel)?.classList.add('chat-focus');
    debouncedFit(chatSel, 60);
    setTimeout(() => { try { terms[chatSel]?.focus(); terms[chatSel]?.scrollToBottom(); } catch {} }, 120);
  } else if (chatOn) {
    chInput.focus();
  }
  scheduleRefit(); // el panel que deja el área del chat vuelve a su tamaño del tablero
}

function chatSelect(id) {
  if (!chatSess[id]) { chatSel = null; chatRenderHead(); chatRenderAll(); return; }
  chatSel = id;
  chatBlocks = []; chatToolIdx = {}; chatPending = []; chatState = ''; chatIsClaude = !chatIsTerm(id);
  const wsName = Object.keys(wsStore.workspaces).find(n => (wsStore.workspaces[n].panelIds || []).includes(id));
  if (wsName && wsName !== wsStore.active) switchWorkspace(wsName);
  setActiveSession(id);
  chMsgs.innerHTML = '<div class="ch-note">cargando conversación…</div>';
  chatSetMode(chatIsClaude ? 'chat' : 'term');
  chatRenderHead(); chatRenderSide(true); chatRenderFoot();
  if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'chat-open', sessionId: id }));
}

function chatRenderHead() {
  const s = chatSess[chatSel];
  document.getElementById('ch-title').textContent = s ? chatTitle(chatSel) : 'Elige una sesión';
  document.getElementById('ch-sub').textContent = s ? s.cwd : '';
  const g = s && typeof gitInfo !== 'undefined' ? gitInfo[chatSel] : null;
  document.getElementById('ch-branch').textContent = g && g.branch ? '⎇ ' + g.branch : '';
  document.getElementById('ch-mode-chat').disabled = !s || !chatIsClaude;
  document.getElementById('ch-mode-term').disabled = !s;
}

// ── Conversación ──────────────────────────────────────────────
function chatNearBottom() { return chScroll.scrollHeight - chScroll.scrollTop - chScroll.clientHeight < 120; }
function chatToBottom() { chScroll.scrollTop = chScroll.scrollHeight; }

function chatToolRow(it) {
  const m = it.done ? (it.err ? ['err', '✕'] : ['ok', '✓']) : ['run', '●'];
  return `<span class="ch-tm ${m[0]}">${m[1]}</span><span class="ch-tn">${escHtml(it.name || 'tool')}</span>` +
         `<span class="ch-ts">${escHtml(it.sum || '')}</span>`;
}
function chatPaintTools(b) {
  const last = b.items[b.items.length - 1];
  const open = b.el.open;
  const head = b.items.length === 1 ? chatToolRow(last)
    : chatToolRow({ ...last, done: b.items.every(i => i.done), err: false,
        name: `${b.items.length} acciones`, sum: `${last.name} ${last.sum || ''}` });
  b.el.innerHTML = `<summary>${head}</summary>` + (b.items.length > 1
    ? `<div class="ch-tl">${b.items.map(i => `<div class="ch-tr">${chatToolRow(i)}</div>`).join('')}</div>` : '');
  b.el.open = open && b.items.length > 1;
}
function chatBlockEl(b) {
  if (b.t === 'u') {
    b.el = document.createElement('div'); b.el.className = 'ch-u'; b.el.textContent = b.text;
  } else if (b.t === 'a') {
    b.el = document.createElement('div'); b.el.className = 'ch-a';
    try { b.el.innerHTML = chatMd.parse(b.text); } catch { b.el.textContent = b.text; }
    b.el.querySelectorAll('a').forEach(a => {
      if (!/^(https?:|mailto:)/i.test(a.getAttribute('href') || '')) a.removeAttribute('href');
      a.target = '_blank'; a.rel = 'noopener';
    });
  } else {
    b.el = document.createElement('details'); b.el.className = 'ch-tools';
    chatPaintTools(b);
  }
  return b.el;
}

function chatAddEvents(events) {
  const stick = chatNearBottom();
  const working = document.getElementById('ch-working');
  const dirty = new Set();
  for (const e of events) {
    if (e.k === 'res') {
      const hit = chatToolIdx[e.id];
      if (hit) { hit.it.done = true; hit.it.err = e.err; dirty.add(hit.b); }
      continue;
    }
    if (e.k === 'tool') {
      let b = chatBlocks[chatBlocks.length - 1];
      const it = { id: e.id, name: e.name, sum: e.sum, done: false, err: false };
      if (!b || b.t !== 'tools') {
        b = { t: 'tools', items: [it] }; chatBlocks.push(b);
        chMsgs.insertBefore(chatBlockEl(b), working);
      } else { b.items.push(it); dirty.add(b); }
      chatToolIdx[e.id] = { b, it };
      continue;
    }
    if (e.k === 'u') { // el transcript ya trae el mensaje: sobra la burbuja provisional
      chatPending.forEach(el => el.remove()); chatPending = [];
    }
    const b = { t: e.k, text: e.text };
    chatBlocks.push(b);
    chMsgs.insertBefore(chatBlockEl(b), working);
  }
  dirty.forEach(chatPaintTools);
  chatRenderFoot();
  if (stick) chatToBottom();
}

function chatRenderAll(events) {
  chMsgs.innerHTML = '';
  chatBlocks = []; chatToolIdx = {};
  const w = document.createElement('div'); w.id = 'ch-working'; w.style.display = 'none';
  w.innerHTML = '<i></i><i></i><i></i><span>trabajando…</span>';
  chMsgs.appendChild(w);
  if (!chatSel) {
    chMsgs.insertAdjacentHTML('afterbegin', '<div class="ch-note">Elige una sesión de la lista, o crea una nueva.</div>');
  } else if (events && events.length) {
    chatAddEvents(events);
  } else if (chatIsClaude) {
    chMsgs.insertAdjacentHTML('afterbegin', '<div class="ch-note">Conversación nueva. Escribe el primer mensaje.</div>');
  }
  chatPending.forEach(el => chMsgs.insertBefore(el, w));
  chatRenderFoot();
  chatToBottom();
}

// Estado al pie: "trabajando", aviso de confirmación pendiente, modelo y contexto
function chatRenderFoot() {
  const busy = chatState === 'busy' || chatPending.length > 0;
  const w = document.getElementById('ch-working');
  if (w) w.style.display = busy ? 'flex' : 'none';
  document.getElementById('ch-stop').style.display = chatState === 'busy' ? '' : 'none';
  // Una herramienta sin resultado con Claude ya quieto = pide permiso en la TUI
  const last = chatBlocks[chatBlocks.length - 1];
  const waits = !!last && last.t === 'tools' && last.items.some(i => !i.done) && chatState && chatState !== 'busy';
  document.getElementById('ch-wait').style.display = waits ? '' : 'none';
  const u = chatSel ? usageData[chatSel] : null;
  let meta = '';
  if (u && u.model) {
    meta = u.model;
    if (u.context && u.contextWindow) meta += ` · contexto ${Math.round(u.context / u.contextWindow * 100)}%`;
  }
  document.getElementById('ch-meta').textContent = meta;
  document.getElementById('ch-send').disabled = !chatSel || !chInput.value.trim();
}

// ── Compositor ────────────────────────────────────────────────
function chatGrow() {
  chInput.style.height = 'auto';
  chInput.style.height = Math.min(200, chInput.scrollHeight) + 'px';
}
function chatSend() {
  const v = chInput.value.replace(/\s+$/, '');
  if (!v.trim() || !chatSel || ws.readyState !== 1) return;
  const id = chatSel;
  // Varias líneas van como pegado (bracketed paste) para que los saltos no envíen a medias
  const data = v.includes('\n') ? `\x1b[200~${v}\x1b[201~` : v;
  ws.send(JSON.stringify({ type: 'input', sessionId: id, data }));
  // El Enter va aparte y con pausa: mismo patrón que el dictado y el compositor móvil
  setTimeout(() => ws.send(JSON.stringify({ type: 'input', sessionId: id, data: '\r' })), 300);
  const el = document.createElement('div'); el.className = 'ch-u pending'; el.textContent = v;
  chMsgs.querySelectorAll('.ch-note').forEach(n => n.remove());
  chMsgs.insertBefore(el, document.getElementById('ch-working'));
  chatPending.push(el);
  // Si el transcript nunca lo confirma (p. ej. un /comando local), no dejarlo "trabajando" para siempre
  setTimeout(() => {
    if (!chatPending.includes(el)) return;
    el.classList.remove('pending');
    chatPending = chatPending.filter(x => x !== el);
    chatRenderFoot();
  }, 8000);
  chInput.value = ''; chatGrow(); chatRenderFoot(); chatToBottom();
}
chInput.addEventListener('input', () => { chatGrow(); chatRenderFoot(); });
chInput.addEventListener('keydown', e => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); chatSend(); }
  else if (e.key === 'Escape' && chatSel && chatState === 'busy')
    ws.send(JSON.stringify({ type: 'input', sessionId: chatSel, data: '\x1b' }));
});
document.getElementById('ch-send').addEventListener('click', chatSend);
document.getElementById('ch-stop').addEventListener('click', () => {
  if (chatSel) ws.send(JSON.stringify({ type: 'input', sessionId: chatSel, data: '\x1b' }));
});
document.getElementById('ch-mode-chat').addEventListener('click', () => chatSetMode('chat'));
document.getElementById('ch-mode-term').addEventListener('click', () => chatSetMode('term'));
document.getElementById('ch-wait-btn').addEventListener('click', () => chatSetMode('term'));
document.getElementById('ch-new').addEventListener('click', () => document.getElementById('btn-open').click());
document.getElementById('ch-new-ws').addEventListener('click', newWorkspace);

// ── Alternar tablero ↔ chat ───────────────────────────────────
function chatToggle(on) {
  if (document.body.classList.contains('movil')) return; // el móvil ya tiene su propia vista
  chatOn = on;
  localStorage.setItem(CHAT_KEY, on ? 'chat' : 'board');
  document.body.classList.toggle('chatview', on);
  const btn = document.getElementById('btn-chat');
  btn.classList.toggle('on', on);
  btn.textContent = on ? '▦ TABLERO' : '💬 CHAT';
  if (on) {
    const activos = (activeWs()?.panelIds || []).filter(id => chatSess[id]);
    const pick = [chatSel, activeSessionId, activos[0], Object.keys(chatSess)[0]].find(id => id && chatSess[id]);
    chatRenderSide(true);
    chatSelect(pick);
  } else {
    chatSetMode('chat');
    if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'chat-close' }));
  }
}
document.getElementById('btn-chat').addEventListener('click', () => chatToggle(!chatOn));

// Los cambios de workspace (crear, borrar, cambiar) repintan la lista
const chatRenderWsBar = renderWsBar;
renderWsBar = function () { chatRenderWsBar(); chatRenderSide(); };
setInterval(() => { if (chatOn) { chatRenderSide(); chatRenderHead(); } }, 1000);

// Se registra después del dispatcher de 11-ws.js: aquí los paneles ya existen
ws.addEventListener('message', ev => {
  let msg; try { msg = JSON.parse(ev.data); } catch { return; }
  if (msg.type === 'sessions') {
    Object.keys(chatSess).forEach(k => delete chatSess[k]);
    msg.sessions.forEach(s => { chatSess[s.id] = { name: s.name, cwd: s.cwd, toolId: s.toolId || '' }; });
    if (chatWantOnLoad) { chatWantOnLoad = false; chatToggle(true); }
    else if (chatOn) { chatRenderSide(true); chatSelect(chatSel); }
  } else if (msg.type === 'session-added') {
    const s = msg.session;
    chatSess[s.id] = { name: s.name, cwd: s.cwd, toolId: s.toolId || '' };
    if (chatOn) chatSelect(s.id); // la sesión recién creada se abre sola
  } else if (msg.type === 'session-removed') {
    delete chatSess[msg.sessionId];
    if (chatOn) {
      if (chatSel === msg.sessionId) chatSelect(Object.keys(chatSess)[0]);
      else chatRenderSide(true);
    }
  } else if (msg.type === 'ws-store') {
    chatRenderSide(true);
  } else if (msg.sessionId !== chatSel || !chatOn) {
    return;
  } else if (msg.type === 'chat-history') {
    chatIsClaude = !!msg.claude;
    chatRenderAll(msg.events);
    chatRenderHead();
    if (!chatIsClaude && chatMode !== 'term') chatSetMode('term');
  } else if (msg.type === 'chat-append') {
    chMsgs.querySelectorAll('.ch-note').forEach(n => n.remove());
    chatAddEvents(msg.events);
  } else if (msg.type === 'chat-state') {
    chatState = msg.status || '';
    chatRenderFoot();
  }
});
