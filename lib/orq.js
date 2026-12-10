// lib/orq.js — Orquestación: la base para que un chat «director» reparta
// encargos a las consolas (plan: nota 645 de Qstify, fase 1).
// Es un EXTRA: no cambia nada de cómo se abren o usan las consolas a mano.
//   · API local /api/orq/* — solo desde esta máquina y con contraseña local
//   · Estado de cada consola: libre, ocupada, esperando permiso, atorada, cerrada
//   · Registro de encargos con el protocolo [ENCARGO #N] … REPORTE #N:
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ATORADA_MS = 10 * 60 * 1000;   // ocupada sin dar señales → atorada
const SIN_REPORTE_MS = 2 * 60 * 1000; // consola ya libre y sin REPORTE → encargo bloqueado
const VIGILAR_MS = 24 * 3600 * 1000;  // un encargo bloqueado aún puede cerrarse solo si llega su REPORTE
const COLA = 768 * 1024;              // cuánto transcript se relee para buscar reportes / la última salida
const ABIERTOS = ['enviado', 'en curso', 'bloqueado'];

module.exports = function crearOrq({ DATA_DIR, sessions, buffers, claudeProcInfo, chatTranscriptFor, chatEventsOf }) {
  const TOKEN_FILE = path.join(DATA_DIR, 'orq.json');
  const ENCARGOS_FILE = path.join(DATA_DIR, 'encargos.json');

  // ── Contraseña local ────────────────────────────────────────
  let token;
  try { token = JSON.parse(fs.readFileSync(TOKEN_FILE, 'utf8')).token; } catch {}
  if (!token) {
    token = crypto.randomBytes(24).toString('hex');
    fs.writeFileSync(TOKEN_FILE, JSON.stringify({ token }, null, 2), { mode: 0o600 });
  }
  const tokenBuf = Buffer.from(token);
  function autorizado(req) {
    const ip = req.socket.remoteAddress || '';
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(ip)) return false;
    if (req.headers['x-forwarded-for']) return false; // llegó por un proxy: no es local de verdad
    const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
    if (!m) return false;
    const got = Buffer.from(m[1]);
    return got.length === tokenBuf.length && crypto.timingSafeEqual(got, tokenBuf);
  }

  // ── Encargos ────────────────────────────────────────────────
  let store = { seq: 0, encargos: [] };
  try { store = JSON.parse(fs.readFileSync(ENCARGOS_FILE, 'utf8')); } catch {}
  let saveTimer = null;
  function guardar() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      fs.writeFile(ENCARGOS_FILE, JSON.stringify(store, null, 1), err => {
        if (err) console.error('[orq] no se pudo guardar encargos:', err.message);
      });
    }, 200);
  }
  const libreDesde = new Map(); // n -> desde cuándo su consola está quieta sin haber reportado

  // ── Consolas ────────────────────────────────────────────────
  function estadoDe(s) {
    if (!s.proc || s.status !== 'running') return { estado: 'cerrada' };
    const info = claudeProcInfo(s.proc.pid);
    const quieta = Date.now() - (s.lastOutAt || 0);
    if (!info) return { estado: quieta < 5000 ? 'ocupada' : 'libre', claude: false };
    const base = { claude: true, nombreClaude: info.name || '' };
    if (info.waitingFor) return { ...base, estado: 'esperando permiso', detalle: String(info.waitingFor) };
    if (info.status !== 'busy') return { ...base, estado: 'libre' };
    // Ocupada: ¿da señales? La TUI repinta mientras trabaja y el transcript crece.
    let mt = 0;
    const t = chatTranscriptFor(s);
    if (t.file) { try { mt = fs.statSync(t.file).mtimeMs; } catch {} }
    const silencio = Math.min(quieta, Date.now() - mt);
    return { ...base, estado: silencio > ATORADA_MS ? 'atorada' : 'ocupada' };
  }
  function consolaInfo(id, s) {
    const e = estadoDe(s);
    return { id, proyecto: s.name, nota: s.subtitle || '', nombre: s.subtitle || e.nombreClaude || s.name,
             herramienta: s.toolId || '', carpeta: s.cwd, estado: e.estado, detalle: e.detalle || '',
             encargoAbierto: (store.encargos.find(x => x.consola === id && ABIERTOS.includes(x.estado)) || {}).n || null };
  }
  function listarConsolas() { return [...sessions].map(([id, s]) => consolaInfo(id, s)); }
  // Una consola se nombra por id, por su nota («jornadas erp») o por su proyecto
  function buscarConsola(ref) {
    ref = String(ref || '').trim().toLowerCase();
    if (!ref) return { error: 'falta la consola' };
    if (sessions.has(ref)) return { id: ref, s: sessions.get(ref) };
    const hits = listarConsolas().filter(c => c.estado !== 'cerrada' &&
      [c.nota, c.nombre, c.proyecto].some(v => v.toLowerCase() === ref));
    // Varias coinciden (p. ej. el Claude y la terminal del mismo proyecto): gana la que se llama así por su nota
    const porNota = hits.filter(c => c.nota.toLowerCase() === ref);
    const una = hits.length === 1 ? hits[0] : porNota.length === 1 ? porNota[0] : null;
    if (una) return { id: una.id, s: sessions.get(una.id) };
    if (hits.length > 1)
      return { error: `«${ref}» corresponde a ${hits.length} consolas; usa el id: ${hits.map(h => `${h.id} (${h.herramienta})`).join(', ')}` };
    return { error: `no hay ninguna consola abierta llamada «${ref}»` };
  }

  // ── Leer el transcript ──────────────────────────────────────
  function eventosRecientes(s) {
    const t = chatTranscriptFor(s);
    if (!t.file) return null;
    let st; try { st = fs.statSync(t.file); } catch { return null; }
    const skip = Math.max(0, st.size - COLA);
    const buf = Buffer.alloc(st.size - skip);
    const fd = fs.openSync(t.file, 'r');
    try { fs.readSync(fd, buf, 0, buf.length, skip); } finally { fs.closeSync(fd); }
    const lines = buf.toString('utf8').split('\n');
    if (skip > 0) lines.shift();
    const out = [];
    for (const line of lines) {
      if (!line.trim()) continue;
      try { out.push(...chatEventsOf(JSON.parse(line))); } catch {}
    }
    return out;
  }
  const SIN_ANSI = /\x1b\[[0-9;?<>=]*[ -\/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[ -\/]*[0-~]|[\x00-\x08\x0b-\x1f]/g;
  function leerSalida(id, s) {
    const ev = eventosRecientes(s);
    if (ev) {
      // La última respuesta: todo el texto de Claude desde el último mensaje recibido
      let i = ev.length - 1;
      while (i >= 0 && ev[i].k !== 'u') i--;
      const textos = ev.slice(i + 1).filter(e => e.k === 'a').map(e => e.text);
      return { fuente: 'conversación', pregunta: i >= 0 ? ev[i].text.slice(0, 600) : '',
               texto: textos.join('\n\n').slice(-12000) };
    }
    // Sin transcript (una terminal normal): la cola de la pantalla, sin códigos de color
    const crudo = (buffers.get(id) || []).join('').slice(-20000);
    return { fuente: 'pantalla', pregunta: '', texto: crudo.replace(SIN_ANSI, '').replace(/\r/g, '').slice(-6000) };
  }

  // ── Protocolo de encargos ───────────────────────────────────
  function mandar(ref, instruccion) {
    instruccion = String(instruccion || '').trim();
    if (!instruccion) return { error: 'falta la instrucción' };
    const c = buscarConsola(ref);
    if (c.error) return c;
    const e = estadoDe(c.s);
    if (e.estado === 'cerrada') return { error: 'esa consola está cerrada' };
    // Escribir encima de un aviso de permisos equivaldría a contestarlo por Armando
    if (e.estado === 'esperando permiso')
      return { error: 'esa consola espera un permiso de Armando; no se le manda nada hasta que él responda' };
    const n = ++store.seq;
    const ahora = Date.now();
    const texto = `[ENCARGO #${n}] ${instruccion}\n\nAl terminar, cierra tu respuesta con una línea que empiece con ` +
      `"REPORTE #${n}:" y diga qué hiciste, qué quedó pendiente y si necesitas algo.`;
    c.s.proc.write(`\x1b[200~${texto}\x1b[201~`);
    // El Enter va aparte y con pausa, igual que el dictado: pegado al texto no envía
    setTimeout(() => { try { c.s.proc.write('\r'); } catch {} }, 300);
    const enc = { n, consola: c.id, consolaNombre: consolaInfo(c.id, c.s).nombre, instruccion,
                  estado: 'enviado', resultado: '', creado: ahora, actualizado: ahora, cerrado: null,
                  enCola: e.estado === 'ocupada' };
    store.encargos.push(enc);
    guardar();
    return { encargo: enc };
  }
  function cerrar(n, resultado, estado) {
    const enc = store.encargos.find(x => x.n === Number(n));
    if (!enc) return { error: `no existe el encargo #${n}` };
    enc.estado = estado === 'bloqueado' ? 'bloqueado' : 'hecho';
    if (resultado) enc.resultado = String(resultado).slice(0, 6000);
    enc.actualizado = Date.now();
    enc.cerrado = enc.estado === 'hecho' ? enc.actualizado : null;
    libreDesde.delete(enc.n);
    guardar();
    return { encargo: enc };
  }

  // Vigila los encargos abiertos: el mensaje ya entró → en curso; apareció
  // "REPORTE #N:" en la respuesta → hecho; la consola quedó libre sin reportar → bloqueado.
  function vigilar() {
    const ahora = Date.now();
    for (const enc of store.encargos) {
      if (!ABIERTOS.includes(enc.estado) || ahora - enc.creado > VIGILAR_MS) continue;
      const s = sessions.get(enc.consola);
      if (!s) { if (enc.estado !== 'bloqueado') cambiar(enc, 'bloqueado', 'La consola ya no existe.'); continue; }
      const ev = eventosRecientes(s);
      if (ev) {
        const marca = `[ENCARGO #${enc.n}]`;
        const re = new RegExp(`REPORTE #${enc.n}\\s*:\\s*([\\s\\S]*)`);
        let visto = false, reporte = null;
        for (const e of ev) {
          if (e.k === 'u' && e.text.includes(marca)) visto = true;
          else if (visto && e.k === 'a') { const m = re.exec(e.text); if (m) reporte = m[1].trim(); }
        }
        if (reporte !== null) { cambiar(enc, 'hecho', reporte.slice(0, 6000)); continue; }
        if (visto && enc.estado === 'enviado') cambiar(enc, 'en curso');
      }
      if (enc.estado === 'bloqueado') continue;
      const est = estadoDe(s).estado;
      if (est === 'ocupada') { libreDesde.delete(enc.n); continue; }
      if (est === 'esperando permiso') { libreDesde.delete(enc.n); continue; } // no es culpa del encargo: espera a Armando
      if (!libreDesde.has(enc.n)) libreDesde.set(enc.n, ahora);
      if (ahora - libreDesde.get(enc.n) > SIN_REPORTE_MS)
        cambiar(enc, 'bloqueado', est === 'atorada' ? 'La consola lleva mucho tiempo sin avanzar.'
          : est === 'cerrada' ? 'La consola se cerró sin reportar.' : 'La consola terminó sin escribir su REPORTE.');
    }
  }
  function cambiar(enc, estado, resultado) {
    enc.estado = estado;
    if (resultado !== undefined) enc.resultado = resultado;
    enc.actualizado = Date.now();
    if (estado === 'hecho') enc.cerrado = enc.actualizado;
    if (estado !== 'en curso') libreDesde.delete(enc.n);
    guardar();
  }
  setInterval(() => { try { vigilar(); } catch (err) { console.error('[orq]', err.message); } }, 2000).unref();

  // Espera a que un encargo se cierre o se bloquee, o a que una consola quede libre
  function esperar({ encargo, consola, segundos }, cb) {
    const limite = Date.now() + Math.min(300, Math.max(1, Number(segundos) || 60)) * 1000;
    let c = null;
    if (!encargo) { c = buscarConsola(consola); if (c.error) return cb(c); }
    const enc = encargo ? store.encargos.find(x => x.n === Number(encargo)) : null;
    if (encargo && !enc) return cb({ error: `no existe el encargo #${encargo}` });
    const mirar = () => {
      if (enc) {
        if (enc.estado === 'hecho' || enc.estado === 'bloqueado') return cb({ listo: true, encargo: enc });
        const s = sessions.get(enc.consola);
        if (s && estadoDe(s).estado === 'esperando permiso') return cb({ listo: false, motivo: 'esperando permiso', encargo: enc });
      } else {
        const info = consolaInfo(c.id, c.s);
        if (info.estado !== 'ocupada') return cb({ listo: info.estado === 'libre', consola: info });
      }
      if (Date.now() > limite) return cb({ listo: false, motivo: 'se acabó el tiempo de espera', encargo: enc || undefined });
      setTimeout(mirar, 1000);
    };
    mirar();
  }

  // ── HTTP ────────────────────────────────────────────────────
  function http(req, res) {
    const url = new URL(req.url, 'http://local');
    const json = (code, obj) => {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(obj));
    };
    if (!autorizado(req)) return json(401, { error: 'no autorizado' });
    const resp = r => json(r && r.error ? 400 : 200, r);
    const partes = url.pathname.replace(/^\/api\/orq\/?/, '').split('/').filter(Boolean).map(decodeURIComponent);
    const cuerpo = cb => {
      let raw = '';
      req.on('data', ch => { raw += ch; if (raw.length > 256 * 1024) req.destroy(); });
      req.on('end', () => { let b; try { b = raw ? JSON.parse(raw) : {}; } catch { return json(400, { error: 'JSON inválido' }); } cb(b || {}); });
    };
    const [a, b, c] = partes;
    if (req.method === 'GET' && a === 'consolas' && !b) return json(200, { consolas: listarConsolas() });
    if (req.method === 'GET' && a === 'consolas' && c === 'salida') {
      const k = buscarConsola(b);
      return k.error ? resp(k) : json(200, { consola: consolaInfo(k.id, k.s), ...leerSalida(k.id, k.s) });
    }
    if (req.method === 'GET' && a === 'encargos' && !b) {
      const est = url.searchParams.get('estado');
      const lista = store.encargos.filter(e => !est || (est === 'abiertos' ? ABIERTOS.includes(e.estado) : e.estado === est));
      return json(200, { encargos: lista.slice(-100) });
    }
    if (req.method === 'GET' && a === 'encargos' && b) {
      const enc = store.encargos.find(x => x.n === Number(b));
      return enc ? json(200, { encargo: enc }) : json(404, { error: `no existe el encargo #${b}` });
    }
    if (req.method === 'POST' && a === 'encargos' && !b) return cuerpo(x => resp(mandar(x.consola, x.instruccion)));
    if (req.method === 'POST' && a === 'encargos' && c === 'cerrar') return cuerpo(x => resp(cerrar(b, x.resultado, x.estado)));
    if (req.method === 'POST' && a === 'esperar') return cuerpo(x => esperar(x, resp));
    return json(404, { error: 'ruta desconocida' });
  }

  return { http, listarConsolas, tokenFile: TOKEN_FILE };
};
