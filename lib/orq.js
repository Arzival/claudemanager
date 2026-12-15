// lib/orq.js — Orquestación: la base para que un chat «director» reparta
// encargos a las consolas (plan: nota 645 de Qstify, fase 1).
// Es un EXTRA: no cambia nada de cómo se abren o usan las consolas a mano.
//   · API local /api/orq/* — solo desde esta máquina y con contraseña local
//   · Estado de cada consola: libre, ocupada, esperando permiso, atorada, cerrada
//   · Registro de encargos con el protocolo [ENCARGO #N] … REPORTE #N:
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const https = require('https');

const ATORADA_MS = 10 * 60 * 1000;   // ocupada sin dar señales → atorada
const SIN_REPORTE_MS = 2 * 60 * 1000; // consola ya libre y sin REPORTE → encargo bloqueado
const VIGILAR_MS = 24 * 3600 * 1000;  // un encargo bloqueado aún puede cerrarse solo si llega su REPORTE
const COLA = 768 * 1024;              // cuánto transcript se relee para buscar reportes / la última salida
const ABIERTOS = ['enviado', 'en curso', 'bloqueado'];
const MODELOS = ['haiku', 'sonnet', 'opus']; // Fable siempre pide OK de Armando: no se abre desde aquí
const ARRANQUE_MS = 90 * 1000;               // cuánto se espera a que una consola nueva quede lista

module.exports = function crearOrq({ DATA_DIR, sessions, buffers, claudeProcInfo, chatTranscriptFor, chatEventsOf,
                                     herramientas, abrirSesion, cerrarSesion, guardarSesiones,
                                     precios, limite, notificar, difundir, teclado }) {
  const TOKEN_FILE = path.join(DATA_DIR, 'orq.json');
  const ENCARGOS_FILE = path.join(DATA_DIR, 'encargos.json');

  // ── Contraseña local y ajustes ──────────────────────────────
  // orq.json también puede traer (opcionales, se leen al vuelo):
  //   "qstify": { "proyecto": "105", "llave": "~/.config/qstify/director.key",
  //               "columnas": { "enCurso": "…", "ok": "…", "hecho": "…" } }   → tablero «Orquestación»
  //   "reporteDiario": { "hora": "19:00", "consola": "director" }             → encargo automático al director
  //   "director": "director"                                                   → consola que recibe los avisos
  //   "proyectos": { "videAssembler": { "reglas": "…" } }                      → se pegan a cada consola nueva del proyecto
  let token;
  const ajustes = () => { try { return JSON.parse(fs.readFileSync(TOKEN_FILE, 'utf8')); } catch { return {}; } };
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
  if (!Array.isArray(store.oks)) store.oks = [];
  const pendientes = () => store.oks.filter(o => o.estado === 'pendiente').length;
  // Avisa a los navegadores abiertos que algo cambió (el panel se repinta y el botón actualiza su contador)
  const cambio = () => { try { difundir({ type: 'orq-update', pendientes: pendientes() }); } catch {} };

  // ── Avisos al director ──────────────────────────────────────
  // El director no se queda esperando: manda el encargo y termina su turno.
  // Cuando algo cambia (un encargo termina o se bloquea, Armando contesta un
  // OK) se le escribe un aviso en su consola. Si Armando tiene algo a medio
  // escribir ahí, el aviso espera a que lo envíe para no mezclarse con su texto.
  const AVISO_RETENIDO_MS = 10 * 60 * 1000; // tope de espera por un texto a medio escribir
  if (!Array.isArray(store.avisos)) store.avisos = [];
  const directorRef = () => { const a = ajustes(); return a.director || (a.reporteDiario || {}).consola || 'director'; };
  function avisar(texto) { store.avisos.push({ texto: String(texto), creado: Date.now() }); guardar(); }
  function entregarAvisos() {
    if (!store.avisos.length) return;
    const ahora = Date.now();
    const c = buscarConsola(directorRef());
    if (c.error) { // sin director abierto: los avisos viejos se descartan, el registro de encargos ya lo tiene todo
      const vivos = store.avisos.filter(a => ahora - a.creado < VIGILAR_MS);
      if (vivos.length !== store.avisos.length) { store.avisos = vivos; guardar(); }
      return;
    }
    const e = estadoDe(c.s);
    if (e.estado === 'cerrada' || e.estado === 'esperando permiso' || e.claude === false) return;
    const t = (teclado && teclado(c.id)) || {};
    if (t.hace < 4000) return; // Armando está tecleando ahí
    if (t.pendiente && ahora - store.avisos[0].creado < AVISO_RETENIDO_MS) return;
    const lote = store.avisos.splice(0, 8);
    guardar();
    const texto = '[AVISO de Claude Manager] ' + lote.map(a => a.texto).join('\n\n') +
      '\n\n(Aviso automático: no es un encargo y no lleva REPORTE. Haz lo que siga y dile a Armando solo lo que le sirva.)';
    try {
      c.s.proc.write(`\x1b[200~${texto}\x1b[201~`);
      setTimeout(() => { try { c.s.proc.write('\r'); } catch {} }, 300);
    } catch { store.avisos.unshift(...lote); }
  }
  // ¿Esta consola es la del director? (a él no se le avisa de sus propios encargos)
  const esDirector = id => { const d = buscarConsola(directorRef()); return !d.error && d.id === id; };
  // Reglas fijas de un proyecto (orq.json → proyectos), por nombre del proyecto o de su carpeta
  function reglasProyecto(s) {
    const p = ajustes().proyectos || {};
    const nombres = [s.name, path.basename(String((s.orq && s.orq.repo) || s.cwd || ''))].map(v => String(v || '').toLowerCase());
    const k = Object.keys(p).find(k => nombres.includes(k.toLowerCase()));
    return k && p[k] && p[k].reglas ? String(p[k].reglas).trim() : '';
  }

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
             herramienta: s.toolId || '', carpeta: (s.orq && s.orq.worktree) || s.cwd, estado: e.estado, detalle: e.detalle || '',
             modelo: modeloDe(s), refuerzoDe: s.orq ? s.orq.de : null, copiaAparte: !!(s.orq && s.orq.worktree), rama: s.orq ? s.orq.rama || '' : '',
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

  // ── Modelo y gasto ──────────────────────────────────────────
  function colaCruda(file, bytes) {
    const st = fs.statSync(file);
    const skip = Math.max(0, st.size - bytes);
    const buf = Buffer.alloc(st.size - skip);
    const fd = fs.openSync(file, 'r');
    try { fs.readSync(fd, buf, 0, buf.length, skip); } finally { fs.closeSync(fd); }
    const lines = buf.toString('utf8').split('\n');
    if (skip > 0) lines.shift();
    return lines;
  }
  // Modelo con el que está respondiendo la consola: el último que dejó escrito
  // en su conversación; si aún no ha respondido, el de su bandera --model.
  const modeloCache = new Map(); // file -> { size, modelo }
  function modeloDe(s) {
    const i = (s.args || []).indexOf('--model');
    const bandera = i >= 0 ? s.args[i + 1] || '' : '';
    try {
      const t = chatTranscriptFor(s);
      if (!t.file) return bandera;
      const size = fs.statSync(t.file).size;
      let c = modeloCache.get(t.file);
      if (!c || c.size !== size) {
        const m = [...colaCruda(t.file, 128 * 1024).join('\n').matchAll(/"model":"(claude-[^"]+)"/g)].pop();
        c = { size, modelo: m ? m[1] : '' };
        modeloCache.set(t.file, c);
      }
      return c.modelo || bandera;
    } catch { return bandera; }
  }
  // Tokens que costó un encargo: del mensaje [ENCARGO #N] al final de la
  // conversación. Claude Code repite el mismo uso en cada bloque de una
  // respuesta, así que se cuenta una vez por mensaje. No incluye subagentes.
  function gastoDe(s, n) {
    const t = chatTranscriptFor(s);
    if (!t.file) return null;
    const marca = `[ENCARGO #${n}]`;
    const porMsg = new Map();
    let dentro = false;
    for (const line of colaCruda(t.file, 4 * 1024 * 1024)) {
      if (!line) continue;
      if (!dentro) { if (line.includes(marca) && line.includes('"type":"user"')) dentro = true; continue; }
      if (!line.includes('"usage"')) continue;
      let o; try { o = JSON.parse(line); } catch { continue; }
      if (o.type !== 'assistant' || o.isSidechain || !o.message || !o.message.usage) continue;
      porMsg.set(o.message.id || porMsg.size, { u: o.message.usage, modelo: o.message.model || '' });
    }
    if (!porMsg.size) return null;
    const g = { modelo: '', mensajes: porMsg.size, entrada: 0, salida: 0, cacheLeido: 0, cacheEscrito: 0, costoRef: 0 };
    const tabla = precios() || {};
    for (const { u, modelo } of porMsg.values()) {
      g.modelo = modelo || g.modelo;
      const cw = u.cache_creation || {};
      const cw1 = cw.ephemeral_1h_input_tokens || 0;
      const cw5 = (u.cache_creation_input_tokens || 0) - cw1;
      g.entrada += u.input_tokens || 0; g.salida += u.output_tokens || 0;
      g.cacheLeido += u.cache_read_input_tokens || 0; g.cacheEscrito += u.cache_creation_input_tokens || 0;
      const p = tabla[modelo] || tabla[Object.keys(tabla).find(k => modelo.startsWith(k))];
      if (!p) { g.sinPrecio = true; continue; } // sin precio capturado en STATS: no se inventa una cifra
      g.costoRef += ((u.input_tokens || 0) * p.in + (u.output_tokens || 0) * p.out +
        (u.cache_read_input_tokens || 0) * p.cr + cw5 * p.cw5 + cw1 * p.cw1) / 1e6;
    }
    g.costoRef = g.sinPrecio ? null : +g.costoRef.toFixed(4); // USD a precio de API: solo referencia, la suscripción no cobra por token
    return g;
  }
  // Cuánto gasta cada modelo y cuántas veces hubo que subir de nivel
  function resumenGasto() {
    const porModelo = {};
    for (const e of store.encargos) {
      const m = (e.gasto && e.gasto.modelo) || e.modelo || 'desconocido';
      const r = porModelo[m] = porModelo[m] || { encargos: 0, hechos: 0, bloqueados: 0, escalados: 0, salida: 0, costoRef: 0 };
      r.encargos++;
      if (e.estado === 'hecho') r.hechos++;
      if (e.estado === 'bloqueado') r.bloqueados++;
      if (e.escaladoA) r.escalados++;
      if (e.gasto) {
        r.salida += e.gasto.salida;
        if (e.gasto.costoRef === null) r.sinPrecio = true; else r.costoRef = +(r.costoRef + e.gasto.costoRef).toFixed(4);
      }
    }
    for (const r of Object.values(porModelo)) {
      if (r.sinPrecio) { r.costoRef = null; r.costoRefPromedio = null; } // falta capturar el precio de ese modelo en STATS
      else r.costoRefPromedio = r.encargos ? +(r.costoRef / r.encargos).toFixed(4) : 0;
    }
    return { porModelo, nota: 'costoRef es en dólares a precio de API, solo como referencia para comparar modelos.',
             ultimos: store.encargos.slice(-15).map(e => ({ n: e.n, consola: e.consolaNombre, estado: e.estado,
               modelo: (e.gasto && e.gasto.modelo) || e.modelo || '', escalaDe: e.escalaDe || null, escaladoA: e.escaladoA || null,
               gasto: e.gasto || null })) };
  }

  // ── Protocolo de encargos ───────────────────────────────────
  function mandar(ref, instruccion, escalaDe, origen) {
    instruccion = String(instruccion || '').trim();
    if (!instruccion) return { error: 'falta la instrucción' };
    const c = buscarConsola(ref);
    if (c.error) return c;
    const e = estadoDe(c.s);
    if (e.estado === 'cerrada') return { error: 'esa consola está cerrada' };
    // Escribir encima de un aviso de permisos equivaldría a contestarlo por Armando
    if (e.estado === 'esperando permiso')
      return { error: 'esa consola espera un permiso de Armando; no se le manda nada hasta que él responda' };
    // Un Claude que aún no se registra está arrancando o detenido en un aviso en pantalla
    // (p. ej. el de confianza de la carpeta): escribirle ahí sería contestar ese aviso.
    if (c.s.toolId === 'claude' && e.claude === false)
      return { error: 'esa consola todavía no termina de arrancar o espera una confirmación en pantalla' };
    // Escalar: este encargo repite, con un modelo mayor, uno que no salió
    const previo = escalaDe ? store.encargos.find(x => x.n === Number(escalaDe)) : null;
    if (escalaDe && !previo) return { error: `no existe el encargo #${escalaDe} que dices escalar` };
    const n = ++store.seq;
    const ahora = Date.now();
    const texto = `[ENCARGO #${n}] ${instruccion}\n\nAl terminar, cierra tu respuesta con una línea que empiece con ` +
      `"REPORTE #${n}:" y diga qué hiciste, qué quedó pendiente y si necesitas algo.`;
    c.s.proc.write(`\x1b[200~${texto}\x1b[201~`);
    // El Enter va aparte y con pausa, igual que el dictado: pegado al texto no envía
    setTimeout(() => { try { c.s.proc.write('\r'); } catch {} }, 300);
    const enc = { n, consola: c.id, consolaNombre: consolaInfo(c.id, c.s).nombre, instruccion,
                  estado: 'enviado', resultado: '', creado: ahora, actualizado: ahora, cerrado: null,
                  enCola: e.estado === 'ocupada', modelo: modeloDe(c.s), gasto: null,
                  origen: origen === 'panel' ? 'panel' : 'director' };
    if (previo) { enc.escalaDe = previo.n; previo.escaladoA = n; }
    store.encargos.push(enc);
    guardar();
    cambio();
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
    cambio();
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
    if (estado === 'bloqueado')
      notificar({ title: `⚠️ Encargo #${enc.n} bloqueado`, body: `${enc.consolaNombre}: ${resultado || 'sin reporte'}`.slice(0, 160),
                  url: '/?director=1', tag: `cm-enc-${enc.n}` });
    cambio();
    if (estado === 'hecho' || estado === 'bloqueado') {
      const s = sessions.get(enc.consola);
      try { const g = s && gastoDe(s, enc.n); if (g) { enc.gasto = g; enc.modelo = g.modelo || enc.modelo; } } catch {}
      // Al director se le avisa de lo que él mandó; de lo que mandó Armando desde el panel, solo si se bloquea
      if (!esDirector(enc.consola) && (enc.origen !== 'panel' || estado === 'bloqueado')) {
        const quien = enc.origen === 'panel' ? ' (lo mandó Armando desde el panel)' : '';
        const r = String(enc.resultado || '');
        avisar(estado === 'hecho'
          ? `El encargo #${enc.n} para «${enc.consolaNombre}»${quien} terminó: hecho.\nREPORTE: ${r.slice(0, 1500)}${r.length > 1500 ? '… (completo con ver_encargos)' : ''}`
          : `El encargo #${enc.n} para «${enc.consolaNombre}»${quien} quedó BLOQUEADO: ${r.slice(0, 600) || 'sin reporte'}`);
      }
    }
    guardar();
  }
  // Una consola que pide permiso o se atora necesita a Armando: se avisa una vez por episodio
  const avisadas = new Map(); // id -> último estado avisado
  function vigilarConsolas() {
    for (const [id, s] of sessions) {
      const est = estadoDe(s).estado;
      const previo = avisadas.get(id);
      if (est === previo) continue;
      avisadas.set(id, est);
      if (previo === undefined) continue; // primer vistazo tras arrancar: no es novedad
      if (est === 'esperando permiso' || est === 'atorada') {
        const nombre = consolaInfo(id, s).nombre;
        notificar({ title: est === 'atorada' ? `⚠️ ${nombre} está atorada` : `🟡 ${nombre} pide un permiso`,
                    body: est === 'atorada' ? 'Lleva mucho tiempo ocupada sin avanzar.' : 'Espera tu respuesta en la terminal.',
                    sessionId: id, tag: `cm-orq-${id}` });
      }
      cambio();
    }
    for (const id of avisadas.keys()) if (!sessions.has(id)) avisadas.delete(id);
  }
  setInterval(() => {
    try { vigilar(); vigilarConsolas(); entregarAvisos(); } catch (err) { console.error('[orq]', err.message); }
  }, 2000).unref();

  // ── Pendientes que necesitan el OK de Armando ───────────────
  // El director los crea y espera; SOLO Armando los resuelve, desde el panel
  // (por la WebSocket del tablero). La API del director no tiene forma de aprobar.
  function pedirOk({ pregunta, detalle, encargo }) {
    pregunta = String(pregunta || '').trim();
    if (!pregunta) return { error: 'falta la pregunta' };
    const ok = { id: store.seqOk = (store.seqOk || 0) + 1, pregunta: pregunta.slice(0, 500),
                 detalle: String(detalle || '').slice(0, 4000), encargo: Number(encargo) || null,
                 estado: 'pendiente', comentario: '', creado: Date.now(), resuelto: null, usado: false };
    store.oks.push(ok);
    guardar();
    notificar({ title: '🟡 El director necesita tu OK', body: ok.pregunta.slice(0, 160), url: '/?director=1', tag: `cm-ok-${ok.id}` });
    cambio();
    return { ok };
  }
  function resolverOk(id, aprobado, comentario) {
    const ok = store.oks.find(o => o.id === Number(id));
    if (!ok || ok.estado !== 'pendiente') return false;
    ok.estado = aprobado ? 'aprobado' : 'rechazado';
    ok.comentario = String(comentario || '').slice(0, 2000);
    ok.resuelto = Date.now();
    avisar(`Armando contestó el pendiente OK #${ok.id} («${ok.pregunta.slice(0, 160)}»): ${ok.estado.toUpperCase()}.` +
      (ok.comentario ? ` Comentario: ${ok.comentario}` : ''));
    guardar();
    cambio();
    return true;
  }
  function esperarOk(id, segundos, cb) {
    const ok = store.oks.find(o => o.id === Number(id));
    if (!ok) return cb({ error: `no existe el pendiente #${id}` });
    const limiteT = Date.now() + Math.min(300, Math.max(1, Number(segundos) || 120)) * 1000;
    const mirar = () => {
      if (ok.estado !== 'pendiente') return cb({ resuelto: true, ok });
      if (Date.now() > limiteT) return cb({ resuelto: false, motivo: 'Armando aún no responde; vuelve a esperar con esperar_ok', ok });
      setTimeout(mirar, 1000);
    };
    mirar();
  }
  // ── Tablero «Orquestación» en Qstify ────────────────────────
  // Cada encargo y cada pendiente de OK es una tarjeta que se mueve sola:
  // En curso → Hecho, o a «Necesita tu OK» si se bloquea o espera a Armando.
  // Si Qstify no responde no pasa nada: se reintenta en la siguiente vuelta.
  function qstify(cfg, method, ruta, body) {
    return new Promise(resolve => {
      let llave;
      try { llave = fs.readFileSync(String(cfg.llave || '').replace(/^~/, process.env.HOME || ''), 'utf8').trim(); }
      catch { return resolve(null); }
      const data = body ? JSON.stringify(body) : null;
      const req = https.request({ host: 'qstify.com', path: '/api' + ruta, method, timeout: 15000,
        headers: { Authorization: 'Bearer ' + llave, Accept: 'application/json', 'Content-Type': 'application/json',
                   ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}) } }, res => {
        let raw = '';
        res.on('data', ch => { raw += ch; });
        res.on('end', () => { try { resolve(res.statusCode < 300 ? JSON.parse(raw) : null); } catch { resolve(null); } });
      });
      req.on('error', () => resolve(null));
      req.on('timeout', () => req.destroy());
      if (data) req.write(data);
      req.end();
    });
  }
  let sincronizando = false;
  async function sincronizarTablero() {
    const cfg = ajustes().qstify;
    if (sincronizando || !cfg || !cfg.proyecto || !cfg.columnas) return;
    sincronizando = true;
    try {
      const reciente = Date.now() - 7 * 24 * 3600 * 1000;
      const poner = async (item, col, title, description) => {
        const firma = col + '|' + title + '|' + description.length;
        if (item.q && item.q.firma === firma) return;
        const body = { column_id: String(col), title: title.slice(0, 480), description };
        const r = item.q && item.q.card
          ? await qstify(cfg, 'PUT', `/cards/${item.q.card}`, body)
          : await qstify(cfg, 'POST', `/projects/${cfg.proyecto}/cards`, body);
        if (r && r.card) { item.q = { card: r.card.id, firma }; guardar(); }
      };
      for (const e of store.encargos) {
        if (e.creado < reciente) continue;
        const col = e.estado === 'hecho' ? cfg.columnas.hecho : e.estado === 'bloqueado' ? cfg.columnas.ok : cfg.columnas.enCurso;
        const g = e.gasto;
        await poner(e, col, `${e.estado === 'bloqueado' ? '⚠ ' : ''}#${e.n} · ${e.consolaNombre} · ${e.instruccion.replace(/\s+/g, ' ').slice(0, 90)}`,
          `Encargo #${e.n} para ${e.consolaNombre} (${e.estado}).\n\n${e.instruccion}` +
          (e.resultado ? `\n\nResultado:\n${e.resultado}` : '') +
          (g ? `\n\nModelo: ${g.modelo}${g.costoRef != null ? ` · costo de referencia $${g.costoRef.toFixed(2)}` : ''}` : ''));
      }
      for (const o of store.oks) {
        if (o.creado < reciente) continue;
        await poner(o, o.estado === 'pendiente' ? cfg.columnas.ok : cfg.columnas.hecho,
          `OK #${o.id} · ${o.pregunta.slice(0, 110)}`,
          o.pregunta + (o.detalle ? `\n\n${o.detalle}` : '') +
          (o.estado === 'pendiente' ? '\n\nEspera tu respuesta en el panel «Director» de Claude Manager.'
            : `\n\nRespuesta: ${o.estado}${o.comentario ? ' — ' + o.comentario : ''}`));
      }
    } finally { sincronizando = false; }
  }
  setInterval(() => { sincronizarTablero().catch(err => console.error('[orq] qstify:', err.message)); }, 15000).unref();

  // ── Reportes ────────────────────────────────────────────────
  // Datos crudos para que el director arme su reporte sin gastar encargos:
  // qué pasó con los encargos y, por proyecto, qué commits hubo y qué falta subir.
  async function datosReporte(horas) {
    horas = Math.min(168, Math.max(1, Number(horas) || 24));
    const desde = Date.now() - horas * 3600 * 1000;
    const porRepo = new Map();
    const proyectos = [];
    for (const [id, s] of sessions) {
      if (s.orq && s.orq.worktree) continue; // las de copia aparte trabajan en otra carpeta
      if (!porRepo.has(s.cwd)) {
        const p = { proyecto: s.name, carpeta: s.cwd, consolas: [], git: null };
        porRepo.set(s.cwd, p); proyectos.push(p);
      }
      const c = consolaInfo(id, s);
      porRepo.get(s.cwd).consolas.push({ id, nombre: c.nombre, herramienta: c.herramienta, estado: c.estado, modelo: c.modelo });
    }
    await Promise.all(proyectos.map(async p => {
      const rama = await git(p.carpeta, ['rev-parse', '--abbrev-ref', 'HEAD']);
      if (!rama.ok) return;
      const [log, sinSubir, sucio] = await Promise.all([
        git(p.carpeta, ['log', `--since=${horas} hours ago`, '--pretty=%h %ad %s', '--date=format:%d/%m %H:%M', '-n', '25']),
        git(p.carpeta, ['rev-list', '--count', '@{u}..HEAD']),
        git(p.carpeta, ['status', '--porcelain']),
      ]);
      p.git = { rama: rama.out, commits: log.out ? log.out.split('\n') : [],
                commitsSinSubir: sinSubir.ok ? Number(sinSubir.out) : null, // null = la rama no tiene remoto
                archivosSinCommit: sucio.out ? sucio.out.split('\n').filter(Boolean).length : 0 };
    }));
    const corta = (t, n) => { t = String(t || ''); return t.length > n ? t.slice(0, n) + '…' : t; };
    return new Promise(resolve => limite(u => resolve({
      periodoHoras: horas, generado: new Date().toISOString(),
      proyectos,
      encargos: store.encargos.filter(e => e.actualizado >= desde || ABIERTOS.includes(e.estado)).map(e => ({
        n: e.n, consola: e.consolaNombre, estado: e.estado, instruccion: corta(e.instruccion, 300), resultado: corta(e.resultado, 800),
        modelo: (e.gasto && e.gasto.modelo) || e.modelo || '', costoRef: e.gasto ? e.gasto.costoRef : null,
        escalaDe: e.escalaDe || null })),
      necesitanOk: store.oks.filter(o => o.estado === 'pendiente').map(o => ({ id: o.id, pregunta: o.pregunta, encargo: o.encargo })),
      okResueltos: store.oks.filter(o => o.resuelto && o.resuelto >= desde).map(o => ({ id: o.id, pregunta: o.pregunta, estado: o.estado, comentario: o.comentario })),
      limite: u ? { sesion5h: u.session || null, semanal: u.weekly || null } : null,
      nota: 'git.commits son los commits del periodo en la carpeta de cada proyecto; commitsSinSubir es lo que falta de push. ' +
            'Si algo ya está en producción no se ve aquí: pregúntaselo a la consola del proyecto solo si hubo commits.',
    })));
  }

  // Reporte diario: a la hora configurada se le manda al director como un encargo más
  function pedirReporte(manual) {
    const cfg = ajustes().reporteDiario || {};
    const c = buscarConsola(cfg.consola || 'director');
    if (c.error) return { error: 'no encuentro la consola del director: ' + c.error };
    if (estadoDe(c.s).estado !== 'libre') return { error: 'el director no está libre ahora' };
    return mandar(c.id, (manual ? 'Armando pide el reporte ahora. ' : 'Reporte diario automático. ') +
      'Haz el reporte de hoy siguiendo la sección «Reporte diario» de tus instrucciones.');
  }
  setInterval(() => {
    try {
      const cfg = ajustes().reporteDiario;
      if (!cfg || !/^\d\d:\d\d$/.test(cfg.hora || '')) return;
      const d = new Date(), hoy = d.toLocaleDateString('sv');
      const ahora = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
      if (store.ultimoReporte === hoy || ahora < cfg.hora) return;
      const r = pedirReporte(false); // si el director está ocupado se reintenta en la siguiente vuelta
      if (!r.error) { store.ultimoReporte = hoy; guardar(); }
    } catch (err) { console.error('[orq] reporte:', err.message); }
  }, 60000).unref();

  // Lo que pinta el panel «Director»
  function estadoPanel(cb) {
    limite(u => cb({
      consolas: listarConsolas(),
      encargos: store.encargos.slice(-40).reverse(),
      oks: store.oks.filter(o => o.estado === 'pendiente').concat(store.oks.filter(o => o.estado !== 'pendiente').slice(-8).reverse()),
      limite: u ? { sesion: u.session || null, semanal: u.weekly || null } : null,
      reporteDiario: (ajustes().reporteDiario || {}).hora || '', ultimoReporte: store.ultimoReporte || '',
    }));
  }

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

  // ── Refuerzos: consolas extra que abre el director ──────────
  const git = (cwd, args) => new Promise(resolve => {
    execFile('git', ['-C', cwd, ...args], { timeout: 20000 }, (err, out, errOut) =>
      resolve({ ok: !err, out: String(out || '').trim(), err: String(errOut || (err && err.message) || '').trim() }));
  });
  const pausa = ms => new Promise(r => setTimeout(r, ms));

  // Abre una consola nueva junto a una ya abierta («de»): mismo proyecto y
  // mismas banderas, con el modelo pedido. Lo normal es la MISMA carpeta, igual
  // que cuando Armando abre otra consola a mano; con copiaAparte va en un git
  // worktree con su propia rama, para cuando las dos tocarían el mismo código.
  async function abrir({ de, modelo, nota, instruccion, copiaAparte, enWorktree, trabajoPrincipal, ok }) {
    let c = buscarConsola(de);
    if (c.error) return c;
    if (c.s.orq) { // se abre a partir de la principal, no de otra consola del director
      const p = sessions.get(c.s.orq.de);
      if (p && !p.orq) c = { id: c.s.orq.de, s: p };
      else if (c.s.orq.worktree) return { error: 'esa consola trabaja en una copia aparte; abre la nueva a partir de la consola principal del proyecto' };
    }
    const copia = copiaAparte === true || enWorktree === true;
    modelo = String(modelo || '').trim().toLowerCase();
    const repoDe = x => (x.orq && x.orq.repo) || x.cwd;
    // Fable: una por proyecto y solo con un OK de Armando ya aprobado (pedir_ok); cada OK sirve una vez
    let okFable = null;
    if (modelo === 'fable') {
      const ya = [...sessions].find(([, x]) => x.status === 'running' && repoDe(x) === c.s.cwd && /fable/i.test(modeloDe(x)));
      if (ya) return { error: `ese proyecto ya tiene una consola con Fable abierta (${ya[0]}); el máximo es una por proyecto` };
      okFable = store.oks.find(o => o.id === Number(ok));
      if (!okFable || okFable.estado !== 'aprobado' || okFable.usado)
        return { error: 'usar Fable necesita el OK de Armando: pídelo con pedir_ok y pasa aquí el número del pendiente aprobado en «ok»' };
    } else if (modelo && !MODELOS.includes(modelo)) return { error: `modelo desconocido; usa ${MODELOS.join(', ')} o fable (con OK)` };

    const principal = consolaInfo(c.id, c.s);
    const orq = { de: c.id, repo: c.s.cwd, n: 0, worktree: null, rama: '', base: '' };
    // Mismas banderas que la principal, sin «reanudar» ni su modelo
    const tool = (herramientas() || []).find(t => t.id === c.s.toolId) || {};
    const args = [];
    for (let i = 0; i < (c.s.args || []).length; i++) {
      const a = c.s.args[i];
      if (a === '--model' || a === '--worktree' || a === '-w') { i++; continue; }
      if (a === tool.resumeFlag) continue;
      args.push(a);
    }
    if (modelo && c.s.toolId === 'claude') args.push('--model', modelo === 'fable' ? 'claude-fable-5-2' : modelo);
    if (copia) {
      // La copia la crea el propio Claude Code (--worktree) arrancando en la carpeta
      // de la principal: una carpeta nueva abierta directo se detiene en el aviso
      // de confianza, y ese aviso solo lo contesta Armando.
      if (c.s.toolId !== 'claude') return { error: 'la copia aparte solo está disponible para consolas de Claude Code' };
      const top = await git(c.s.cwd, ['rev-parse', '--show-toplevel']);
      if (!top.ok) return { error: 'la carpeta de esa consola no es un repositorio git: ahí no se puede hacer copia aparte, ábrela sin copiaAparte' };
      do { orq.n = store.seqRefuerzo = (store.seqRefuerzo || 0) + 1; }
      while (fs.existsSync(path.join(top.out, '.claude', 'worktrees', `refuerzo-${orq.n}`)));
      guardar();
      orq.worktree = path.join(top.out, '.claude', 'worktrees', `refuerzo-${orq.n}`);
      // Que la copia no aparezca como archivos sin seguimiento de la principal (exclusión local, no versionada)
      const excl = await git(top.out, ['rev-parse', '--git-path', 'info/exclude']);
      if (excl.ok) {
        const f = path.resolve(top.out, excl.out);
        let cur = ''; try { cur = fs.readFileSync(f, 'utf8'); } catch {}
        if (!/^\.claude\/worktrees\/?$/m.test(cur)) {
          try { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.appendFileSync(f, (cur && !cur.endsWith('\n') ? '\n' : '') + '.claude/worktrees/\n'); } catch {}
        }
      }
      args.push('--worktree', `refuerzo-${orq.n}`);
    }
    if (okFable) { okFable.usado = true; guardar(); }
    const id = abrirSesion({ name: c.s.name, cwd: c.s.cwd, toolId: c.s.toolId, args,
      subtitle: String(nota || `apoyo ${principal.nombre}`).slice(0, 60), orq, junto: c.id });
    const s = sessions.get(id);
    // Espera a que quede lista: hasta entonces no se le puede escribir (ni existe la copia)
    const limite = Date.now() + ARRANQUE_MS;
    let lista = false;
    while (Date.now() < limite && !lista) {
      await pausa(1000);
      const e = estadoDe(s);
      if (e.estado === 'cerrada')
        return { error: 'la consola se cerró al arrancar: ' + leerSalida(id, s).texto.trim().slice(-300), consola: consolaInfo(id, s) };
      lista = e.claude !== false && e.estado === 'libre';
    }
    if (orq.worktree && fs.existsSync(orq.worktree)) {
      orq.rama = (await git(orq.worktree, ['rev-parse', '--abbrev-ref', 'HEAD'])).out;
      orq.base = (await git(orq.worktree, ['rev-parse', 'HEAD'])).out;
      guardarSesiones();
    }
    const delProyecto = reglasProyecto(c.s);
    const res = { consola: consolaInfo(id, s), principal: principal.id };
    if (delProyecto) res.reglasProyecto = delProyecto;
    if (!lista) return { ...res, aviso: 'La consola no terminó de arrancar a tiempo (puede estar en un aviso en pantalla). ' +
      'Revísala con listar_consolas antes de mandarle nada.' };
    if (orq.worktree) res.aviso = 'La copia no trae los cambios sin commit de la principal ni las carpetas que git ignora ' +
      '(dependencias instaladas, .env).';
    if (!String(instruccion || '').trim()) return res;
    const hace = String(trabajoPrincipal || '').trim();
    const reglas = (orq.worktree
      ? `Trabajas junto a la consola «${principal.nombre}», en una copia aparte del proyecto ` +
        `(rama ${orq.rama}, carpeta ${orq.worktree}). Reglas: no hagas push; no toques la carpeta ` +
        `de la principal (${c.s.cwd}); deja tus cambios en commits dentro de tu rama.`
      : `Compartes la carpeta del proyecto con la consola «${principal.nombre}»` +
        (hace ? `, que ahorita está en esto: ${hace}. No toques nada de eso.` : '. No toques los archivos en los que ella esté trabajando.') +
        ' Reglas: no hagas push y no deshagas ni descartes cambios que no sean tuyos.') +
      (delProyecto ? `\nReglas de este proyecto: ${delProyecto}` : '');
    const m = mandar(id, `${String(instruccion).trim()}\n\n${reglas}`);
    if (m.error) return { ...res, aviso: (res.aviso ? res.aviso + ' ' : '') + 'No se pudo mandar la hoja de relevo: ' + m.error };
    return { ...res, encargo: m.encargo };
  }

  // Solo se cierran las consolas que abrió el director. La copia aparte y su
  // rama se conservan: juntar o borrar esos cambios lo decide Armando.
  async function cerrarConsola(ref, forzar) {
    const c = buscarConsola(ref);
    if (c.error) return c;
    if (!c.s.orq) return { error: 'solo se pueden cerrar las consolas que abrió el director' };
    const est = estadoDe(c.s).estado;
    if ((est === 'ocupada' || est === 'esperando permiso') && !forzar)
      return { error: `esa consola está ${est}; espera a que termine o ciérrala con forzar=true` };
    const o = c.s.orq, res = { cerrada: c.id, rama: o.rama, carpeta: o.worktree };
    if (o.worktree) {
      res.archivosSinCommit = (await git(o.worktree, ['status', '--porcelain'])).out.split('\n').filter(Boolean).length;
      res.commitsNuevos = Number((await git(o.worktree, ['rev-list', '--count', `${o.base}..HEAD`])).out) || 0;
      res.aviso = 'La copia y su rama se conservan para juntar los cambios después.';
    } else {
      const st = await git(c.s.cwd, ['status', '--porcelain']);
      if (st.ok) {
        res.carpeta = c.s.cwd;
        res.archivosSinCommit = st.out.split('\n').filter(Boolean).length;
        res.aviso = 'Compartía carpeta con la principal: los archivos sin commit pueden ser de cualquiera de las dos.';
      }
    }
    cerrarSesion(c.id);
    return res;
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
    if (req.method === 'POST' && a === 'consolas' && !b) return cuerpo(x => abrir(x).then(resp));
    if (req.method === 'POST' && a === 'consolas' && c === 'cerrar') return cuerpo(x => cerrarConsola(b, x.forzar).then(resp));
    if (req.method === 'POST' && a === 'encargos' && !b) return cuerpo(x => resp(mandar(x.consola, x.instruccion, x.escalaDe)));
    if (req.method === 'GET' && a === 'gasto') return json(200, resumenGasto());
    if (req.method === 'GET' && a === 'reporte') return datosReporte(url.searchParams.get('horas')).then(r => json(200, r));
    if (req.method === 'POST' && a === 'ok' && !b) return cuerpo(x => {
      const r = pedirOk(x);
      if (r.error || x.sinEsperar) return resp(r); // sin esperar: la respuesta llega como aviso
      return esperarOk(r.ok.id, x.segundos, resp);
    });
    if (req.method === 'POST' && a === 'ok' && c === 'esperar') return cuerpo(x => esperarOk(b, x.segundos, resp));
    if (req.method === 'GET' && a === 'limite') return limite(u => json(200, u
      ? { sesion5h: u.session || null, semanal: u.weekly || null, nota: 'percent = porcentaje usado del límite de la suscripción; lo comparten todas las consolas.' }
      : { error: 'no hay datos del límite por ahora' }));
    if (req.method === 'POST' && a === 'encargos' && c === 'cerrar') return cuerpo(x => resp(cerrar(b, x.resultado, x.estado)));
    if (req.method === 'POST' && a === 'esperar') return cuerpo(x => esperar(x, resp));
    return json(404, { error: 'ruta desconocida' });
  }

  return { http, listarConsolas, estadoPanel, resolverOk, pedirReporte, pendientes, tokenFile: TOKEN_FILE,
           encargoPanel: (consola, instruccion) => mandar(consola, instruccion, null, 'panel') };
};
