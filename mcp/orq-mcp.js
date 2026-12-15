#!/usr/bin/env node
// mcp/orq-mcp.js — Servidor MCP (stdio) de orquestación para el chat director.
// No tiene dependencias: habla JSON-RPC por stdin/stdout y traduce cada
// herramienta a la API local de Claude Manager (/api/orq/*), con la contraseña
// local de ~/.claudemanager/orq.json.
//   claude mcp add orquestacion -- node /ruta/a/claudemanager/mcp/orq-mcp.js
const fs = require('fs');
const path = require('path');
const http = require('http');

const DATA_DIR = process.env.CLAUDEMANAGER_DATA || path.join(require('os').homedir(), '.claudemanager');
const BASE = new URL(process.env.CLAUDEMANAGER_URL || 'http://127.0.0.1:3000');

function api(method, ruta, body) {
  return new Promise(resolve => {
    let token;
    try { token = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'orq.json'), 'utf8')).token; }
    catch { return resolve({ error: 'No encuentro la contraseña local (orq.json). ¿Está corriendo Claude Manager?' }); }
    const data = body ? JSON.stringify(body) : null;
    const req = http.request({ host: BASE.hostname, port: BASE.port || 80, path: '/api/orq/' + ruta, method,
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json',
                 ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}) } }, res => {
      let raw = '';
      res.on('data', c => { raw += c; });
      res.on('end', () => { try { resolve(JSON.parse(raw)); } catch { resolve({ error: `respuesta inesperada (${res.statusCode})` }); } });
    });
    req.on('error', err => resolve({ error: 'No pude hablar con Claude Manager: ' + err.message }));
    if (data) req.write(data);
    req.end();
  });
}

const txt = (type, description) => ({ type, description });
const TOOLS = [
  { name: 'listar_consolas',
    description: 'Lista las consolas abiertas en Claude Manager: id, nombre, proyecto, herramienta, carpeta, estado (libre, ocupada, esperando permiso, atorada, cerrada) y su encargo abierto.',
    inputSchema: { type: 'object', properties: {} },
    run: () => api('GET', 'consolas') },
  { name: 'mandar_encargo',
    description: 'Escribe una instrucción en una consola como [ENCARGO #N] y la registra. La consola debe terminar con "REPORTE #N: …", que Claude Manager detecta solo. No te quedes esperando: cuando el encargo termine o se bloquee te llega un [AVISO de Claude Manager] con el reporte. No se puede mandar a una consola que espera un permiso de Armando.',
    inputSchema: { type: 'object', required: ['consola', 'instruccion'], properties: {
      consola: txt('string', 'Id de la consola, o su nombre (p. ej. «jornadas erp»).'),
      instruccion: txt('string', 'Qué hay que hacer, corto y preciso: qué, en qué archivos, qué no tocar y cómo saber que quedó.'),
      escalaDe: txt('number', 'Si este encargo repite con un modelo mayor uno que no salió, el número de aquel encargo.') } },
    run: a => api('POST', 'encargos', a) },
  { name: 'abrir_consola',
    description: 'Abre una consola nueva en un proyecto, junto a una ya abierta y con sus mismas banderas, igual que si Armando la abriera a mano: en la MISMA carpeta, con todo lo que hay ahí. Úsala cuando llega algo que no tiene que ver con lo que traen las consolas de ese proyecto. Con "instruccion" le manda el encargo en cuanto arranca. Sin tope con haiku, sonnet u opus. Fable: una por proyecto y solo con un OK de Armando ya aprobado. La respuesta trae "reglasProyecto" si ese proyecto tiene reglas fijas (ya se le pegaron a la consola nueva).',
    inputSchema: { type: 'object', required: ['de'], properties: {
      de: txt('string', 'Id o nombre de una consola principal de ese proyecto.'),
      modelo: txt('string', 'haiku, sonnet u opus: el más barato que alcance. fable solo con «ok».'),
      nota: txt('string', 'Nombre corto de la consola nueva, que diga para qué es (p. ej. «revisa archivo 13»).'),
      instruccion: txt('string', 'El encargo: qué es el proyecto en una línea, qué hay que hacer con su detalle y cómo saber que quedó.'),
      trabajoPrincipal: txt('string', 'En qué están trabajando ahorita las otras consolas del proyecto (tema y archivos). Se le dice a la nueva para que no lo toque.'),
      copiaAparte: txt('boolean', 'true solo si va a modificar el mismo código que otra consola está tocando: trabaja en una copia del proyecto con su propia rama (no trae cambios sin commit, dependencias instaladas ni .env).'),
      ok: txt('number', 'Solo para modelo fable: número del pendiente que Armando ya aprobó con pedir_ok.') } },
    run: a => api('POST', 'consolas', a) },
  { name: 'cerrar_consola',
    description: 'Cierra una consola que abrió el director (nunca una de Armando). Devuelve cuántos archivos sin commit hay; si trabajaba en copia aparte, la copia y su rama se conservan.',
    inputSchema: { type: 'object', required: ['consola'], properties: {
      consola: txt('string', 'Id o nombre de la consola.'),
      forzar: txt('boolean', 'true para cerrarla aunque esté ocupada.') } },
    run: a => api('POST', `consolas/${encodeURIComponent(a.consola)}/cerrar`, { forzar: a.forzar }) },
  { name: 'leer_salida',
    description: 'Devuelve lo último que respondió una consola, en texto limpio (sin códigos de color).',
    inputSchema: { type: 'object', required: ['consola'], properties: { consola: txt('string', 'Id o nombre de la consola.') } },
    run: a => api('GET', `consolas/${encodeURIComponent(a.consola)}/salida`) },
  { name: 'esperar',
    description: 'Espera a que un encargo termine (hecho o bloqueado) o a que una consola quede libre. Mientras esperas no puedes atender a Armando, así que úsala solo para algo que termina en segundos (máximo 30). Para todo lo demás no esperes: te llega un [AVISO de Claude Manager] cuando el encargo termina.',
    inputSchema: { type: 'object', properties: {
      encargo: txt('number', 'Número de encargo a esperar.'),
      consola: txt('string', 'Id o nombre de la consola, si no se espera un encargo.'),
      segundos: txt('number', 'Tiempo máximo de espera (1 a 300; por omisión 60).') } },
    run: a => api('POST', 'esperar', a) },
  { name: 'ver_encargos',
    description: 'Lista los encargos registrados (número, consola, instrucción, estado, resultado, fechas). Con estado="abiertos" solo los que no han terminado.',
    inputSchema: { type: 'object', properties: { estado: txt('string', 'abiertos, enviado, en curso, bloqueado o hecho.') } },
    run: a => api('GET', 'encargos' + (a.estado ? '?estado=' + encodeURIComponent(a.estado) : '')) },
  { name: 'pedir_ok',
    description: 'Deja un pendiente para Armando (le llega una notificación y aparece en su panel con botones de Aprobar y Rechazar). Úsala para todo lo que necesita su OK: push, despliegues, borrar, mandar algo a clientes, gastar dinero, usar Fable o algo fuera de lo rutinario. Regresa de inmediato con el número del pendiente; su respuesta te llega después como un [AVISO de Claude Manager]. No hagas eso que pediste hasta que llegue aprobado.',
    inputSchema: { type: 'object', required: ['pregunta'], properties: {
      pregunta: txt('string', 'Qué quieres hacer, en una frase que se entienda sola. Ej.: «¿Hago push de la rama X de gassabinas?»'),
      detalle: txt('string', 'Lo necesario para decidir: por qué, qué cambia, riesgos y alternativas.'),
      encargo: txt('number', 'Número del encargo relacionado, si hay.'),
      segundos: txt('number', 'Solo si quieres quedarte esperando la respuesta en esta llamada (1 a 300). Normalmente no lo pongas.') } },
    run: a => api('POST', 'ok', { ...a, sinEsperar: !a.segundos }) },
  { name: 'esperar_ok',
    description: 'Consulta (o espera unos segundos) la respuesta de Armando a un pendiente que ya creaste con pedir_ok. Normalmente no hace falta: su respuesta te llega como aviso.',
    inputSchema: { type: 'object', required: ['id'], properties: {
      id: txt('number', 'Número del pendiente.'),
      segundos: txt('number', 'Cuánto esperar (1 a 300; por omisión 120).') } },
    run: a => api('POST', `ok/${Number(a.id)}/esperar`, { segundos: a.segundos }) },
  { name: 'datos_reporte',
    description: 'Datos para armar un reporte sin molestar a las consolas: por proyecto, sus consolas con estado y los commits del periodo (con lo que falta subir y los archivos sin commit); los encargos del periodo con su resultado; lo que espera el OK de Armando y lo ya resuelto; y el límite de la suscripción.',
    inputSchema: { type: 'object', properties: { horas: txt('number', 'Periodo hacia atrás en horas (por omisión 24, máximo 168).') } },
    run: a => api('GET', 'reporte' + (a.horas ? '?horas=' + Number(a.horas) : '')) },
  { name: 'resumen_gasto',
    description: 'Cuánto ha gastado cada modelo en los encargos (tokens y costo de referencia a precio de API), cuántos se bloquearon y cuántos hubo que escalar a un modelo mayor. Sirve para ajustar con qué modelo se manda cada tipo de encargo.',
    inputSchema: { type: 'object', properties: {} },
    run: () => api('GET', 'gasto') },
  { name: 'ver_limite',
    description: 'Porcentaje usado del límite de la suscripción (ventana de 5 horas y semanal) y cuándo se restablece. Lo comparten todas las consolas.',
    inputSchema: { type: 'object', properties: {} },
    run: () => api('GET', 'limite') },
  { name: 'cerrar_encargo',
    description: 'Marca un encargo como hecho (o bloqueado) con su resultado. Normalmente se cierra solo al llegar el REPORTE; úsala cuando no llegó.',
    inputSchema: { type: 'object', required: ['encargo'], properties: {
      encargo: txt('number', 'Número de encargo.'),
      resultado: txt('string', 'Qué se hizo o por qué quedó bloqueado.'),
      estado: txt('string', 'hecho (por omisión) o bloqueado.') } },
    run: a => api('POST', `encargos/${Number(a.encargo)}/cerrar`, { resultado: a.resultado, estado: a.estado }) },
];

const send = msg => process.stdout.write(JSON.stringify(msg) + '\n');
async function handle(msg) {
  const { id, method, params } = msg;
  if (id === undefined) return; // notificación: no lleva respuesta
  if (method === 'initialize')
    return send({ jsonrpc: '2.0', id, result: { protocolVersion: (params && params.protocolVersion) || '2024-11-05',
      capabilities: { tools: {} }, serverInfo: { name: 'claudemanager-orquestacion', version: '1.0.0' } } });
  if (method === 'ping') return send({ jsonrpc: '2.0', id, result: {} });
  if (method === 'tools/list')
    return send({ jsonrpc: '2.0', id, result: { tools: TOOLS.map(({ run, ...t }) => t) } });
  if (method === 'tools/call') {
    const tool = TOOLS.find(t => t.name === (params && params.name));
    if (!tool) return send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'herramienta desconocida' } });
    const r = await tool.run((params && params.arguments) || {});
    return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(r, null, 1) }], isError: !!(r && r.error) } });
  }
  send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'método no soportado' } });
}

let pend = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  pend += chunk;
  let i;
  while ((i = pend.indexOf('\n')) >= 0) {
    const line = pend.slice(0, i).trim(); pend = pend.slice(i + 1);
    if (!line) continue;
    try { handle(JSON.parse(line)); } catch {}
  }
});
