// 03-layout.js — Canvas y paneles: tamaño, layout, snap, refit, arrastrar y redimensionar
// Script clásico: comparte scope global con los demás; el orden de carga importa.
// ── Canvas size: expand in both axes to fit all panels ────────
function updateCanvasHeight() {
  // Only visible panels count — hidden ones belong to other workspaces and
  // keep stale positions that would inflate the canvas with phantom scroll.
  const panels = [...canvas.querySelectorAll('.panel')].filter(p => !p.dataset.hidden);
  if (!panels.length) { canvas.style.height = ''; canvas.style.width = ''; return; }
  const maxBottom = Math.max(...panels.map(p =>
    parseFloat(p.style.top) + parseFloat(p.style.height)));
  canvas.style.height = Math.max(gridWrap.clientHeight, maxBottom + 20) + 'px';
  // Same expansion to the right: panels can be dragged past the viewport edge
  // and the horizontal scrollbar follows them.
  const maxRight = Math.max(...panels.map(p =>
    parseFloat(p.style.left) + parseFloat(p.style.width)));
  canvas.style.width = Math.max(gridWrap.clientWidth, maxRight + 20) + 'px';
}

// ── Layout absoluto ───────────────────────────────────────────
// Las medidas de los paneles son ABSOLUTAS (px): una consola mide lo mismo
// en cualquier pantalla y el tablero hace scroll si no cabe. El formato
// viejo (fracciones l/t/w/h del viewport) se convierte con la pantalla
// actual la primera vez — ver migrateLayoutsToPx en 02-workspaces.js.
function layToPx(lay) {
  if (!lay) return null;
  if ('x' in lay) return lay; // ya es absoluto
  const W = gridWrap.clientWidth, H = gridWrap.clientHeight;
  return { x: Math.round(lay.l * W), y: Math.round(lay.t * H), w: Math.round(lay.w * W), h: Math.round(lay.h * H) };
}
// Tamaño de una consola nueva: 45% de la pantalla donde se crea, y de ahí fijo
function newPanelSize() {
  return { w: Math.round(0.45 * gridWrap.clientWidth), h: Math.round(0.45 * gridWrap.clientHeight) };
}

// Reparto proporcional SOLO para el arranque inicial sin layout guardado
function defaultLayout(idx, total) {
  const G = 0.008;
  if (total === 1) return layToPx({ l:G, t:G, w:1-2*G, h:1-2*G });
  const cols = total <= 2 ? 2 : total <= 4 ? 2 : 3;
  const rows = Math.ceil(total / cols);
  const ci = idx % cols, ri = Math.floor(idx / cols);
  const w = 1/cols - G*1.5, h = 1/rows - G*1.5;
  const l = ci*(1/cols) + G*0.75, t = ri*(1/rows) + G*0.75;
  return layToPx({ l, t, w, h });
}

// ── Apply absolute position (px) ─────────────────────────────
function applyLayout(panel, lay) {
  const p = layToPx(lay);
  panel.style.left   = p.x + 'px';
  panel.style.top    = p.y + 'px';
  panel.style.width  = Math.max(200, p.w) + 'px';
  panel.style.height = Math.max(120, p.h) + 'px';
}

// ── Snap to 10px grid ─────────────────────────────────────────
function snap(v) { return Math.round(v / 10) * 10; }

// ── Refit ─────────────────────────────────────────────────────
function scheduleRefit() {
  Object.keys(fits).forEach(id => debouncedFit(id, 80));
}

// Raise panel to top. Renormalize before z-indexes reach the modals' z:500 —
// otherwise, after enough clicks, panels render ON TOP of every modal.
function raise(panel) {
  panel.style.zIndex = ++zTop;
  if (zTop > 400) {
    const ps = [...canvas.querySelectorAll('.panel')]
      .sort((a, b) => (+a.style.zIndex || 0) - (+b.style.zIndex || 0));
    zTop = 10;
    ps.forEach(p => p.style.zIndex = ++zTop);
  }
}

// ── DRAG MOVE (header) ────────────────────────────────────────
function initDragMove(panel, header) {
  header.addEventListener('contextmenu', e => {
    if (e.target.closest('button, [contenteditable="true"]')) return;
    e.preventDefault();
    wsMoveMenu(panel.dataset.id, e.clientX, e.clientY);
  });
  header.addEventListener('mousedown', e => {
    if (e.target.closest('button')) return;
    e.preventDefault(); raise(panel);
    const sx = e.clientX, sy = e.clientY;
    const sl = parseFloat(panel.style.left), st = parseFloat(panel.style.top);
    panel.style.opacity = '.88';

    function onMove(e) {
      // Sin tope a la derecha: el canvas crece (updateCanvasHeight) y aparece
      // scroll horizontal, igual que ya pasa hacia abajo.
      const l = Math.max(0, sl + e.clientX - sx);
      const t = Math.max(0, st + e.clientY - sy);
      panel.style.left = l + 'px';
      panel.style.top  = t + 'px';
      // Sobre la pestaña de otro workspace: se marca como destino
      const tab = tabBajo(e);
      document.querySelectorAll('.ws-tab.ws-drop-en').forEach(x => { if (x !== tab) x.classList.remove('ws-drop-en'); });
      if (tab) tab.classList.add('ws-drop-en');
    }
    function tabBajo(e) {
      const el = document.elementFromPoint(e.clientX, e.clientY);
      const tab = el && el.closest && el.closest('.ws-tab');
      return tab && tab.dataset.ws !== wsStore.active ? tab : null;
    }
    function onUp(e) {
      panel.style.opacity = '1';
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      document.querySelectorAll('.ws-tab.ws-drop-en').forEach(x => x.classList.remove('ws-drop-en'));
      // Soltada sobre la pestaña de otro workspace: se va para allá
      const tab = tabBajo(e);
      if (tab) {
        panel.style.left = sl + 'px'; panel.style.top = st + 'px';
        moveSessionToWorkspace(panel.dataset.id, tab.dataset.ws);
        vToast(`→ ${tab.dataset.ws}`);
        return;
      }
      // Moving doesn't change any panel's size — no terminal refit needed
      updateCanvasHeight(); persistToWorkspace();
    }
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  });
}

// ── DRAG RESIZE (edges + corner) ─────────────────────────────
function initResizeHandle(panel, rh, dirs) {
  rh.addEventListener('mousedown', e => {
    e.preventDefault(); e.stopPropagation(); raise(panel);
    const sx = e.clientX, sy = e.clientY;
    const sl = parseFloat(panel.style.left), st = parseFloat(panel.style.top);
    const sw = parseFloat(panel.style.width), sh = parseFloat(panel.style.height);

    function onMove(e) {
      const dx = e.clientX - sx, dy = e.clientY - sy;
      if (dirs.includes('r')) panel.style.width  = Math.max(200, snap(sw+dx)) + 'px';
      if (dirs.includes('b')) panel.style.height = Math.max(120, snap(sh+dy)) + 'px';
      if (dirs.includes('l')) {
        const newW = Math.max(200, snap(sw-dx));
        panel.style.left  = (sl + sw - newW) + 'px';
        panel.style.width = newW + 'px';
      }
      if (dirs.includes('t')) {
        const newH = Math.max(120, snap(sh-dy));
        panel.style.top    = (st + sh - newH) + 'px';
        panel.style.height = newH + 'px';
      }
    }
    function onUp() {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      // Only this panel changed size; its own ResizeObserver also fires
      updateCanvasHeight(); debouncedFit(panel.dataset.id, 0); persistToWorkspace();
    }
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  });
}

// xterm.js delivers selection as Latin-1 encoded bytes (each byte as a char code ≤ 255).
// Decode those bytes as UTF-8 so Spanish/special chars paste correctly.
// If the string already contains proper Unicode (code points > 255), return it unchanged.
function decodeXtermSelection(sel) {
  if (!sel) return sel;
  if ([...sel].some(c => c.codePointAt(0) > 255)) return sel;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(
      Uint8Array.from(sel, c => c.charCodeAt(0))
    );
  } catch { return sel; }
}

// Texto de la selección tal como se escribió, no como se ve. Claude Code (fuera
// de fullscreen) parte los párrafos con saltos de línea REALES al ancho de la
// terminal y sangra la continuación, así que xterm copia "…quedan\n  92.65…".
// Aquí se reúnen esas líneas: una línea se une con la anterior si la anterior
// llegó al borde (la primera palabra de la siguiente ya no cabía) y la siguiente
// empieza justo donde empieza el texto de la anterior. Luego se quita la sangría.
function termSelectionText(term) {
  const sel = term.getSelection();
  if (!sel) return sel;
  const lines = sel.split('\n').map(l => decodeXtermSelection(l).replace(/\s+$/, ''));
  // La primera línea puede empezar a media fila: para medirla hace falta la
  // fila completa. getSelectionPosition() documenta y 1-based pero en la
  // práctica es 0-based, así que se prueban ambas y se valida el contenido.
  let firstFull = lines[0];
  const pos = term.getSelectionPosition && term.getSelectionPosition();
  if (pos) {
    for (const y of [pos.start.y, pos.start.y - 1]) {
      const row = term.buffer.active.getLine(y);
      const txt = row && decodeXtermSelection(row.translateToString(true));
      if (txt && txt.includes(lines[0].trim())) { firstFull = txt; break; }
    }
  }
  const cols = term.cols;
  const slack = Math.max(4, Math.round(cols * 0.08)); // margen derecho que deja Claude Code
  const indentOf = l => l.match(/^ */)[0].length;
  const MARKER = /^ *(?:[●⏺⎿•*-]|\d+[.)])\s+/;
  const textStart = l => (l.match(MARKER) || l.match(/^ */))[0].length;

  const out = [lines[0]];
  let prevFull = firstFull;
  for (let i = 1; i < lines.length; i++) {
    const b = lines[i];
    const word = b.trim().split(/\s/)[0] || '';
    const joins = prevFull.trim() && b.trim() &&
      indentOf(b) === textStart(prevFull) && !MARKER.test(b) &&
      prevFull.length + 1 + word.length > cols - slack;
    if (joins) {
      out[out.length - 1] += ' ' + b.trim();
      prevFull = b; // la continuación también puede llegar al borde
    } else {
      out.push(b);
      prevFull = b;
    }
  }
  // Viñeta de mensaje de Claude al inicio y sangría común del resto
  out[0] = out[0].replace(/^ *[●⏺] +/, '');
  const rest = out.slice(1).filter(l => l.trim());
  const cut = rest.length ? Math.min(...rest.map(indentOf)) : 0;
  return out.map((l, i) => i ? l.slice(Math.min(cut, indentOf(l))) : l).join('\n');
}

// Copiar al portapapeles; sin API asíncrona (origen http por IP) se usa
// execCommand, que dispara el listener 'copy' y ese pone el mismo texto.
function copyTermSelection(term) {
  const text = termSelectionText(term);
  if (!text) return;
  if (navigator.clipboard && navigator.clipboard.writeText)
    navigator.clipboard.writeText(text).catch(() => { try { document.execCommand('copy'); } catch {} });
  else try { document.execCommand('copy'); } catch {}
}

