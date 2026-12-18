'use strict';
/*
 * TR-069 Lab Web: interface minima sobre o NBI do GenieACS.
 * Sem dependencias (Node 18+). Serve a pagina e expoe /api/* para a pagina.
 *
 * Variaveis de ambiente:
 *   PORT          porta HTTP (8088)
 *   HOST          endereco de escuta (0.0.0.0)
 *   NBI_URL       URL do NBI do GenieACS (http://127.0.0.1:7557)
 *   ACS_HOST      IP/DNS do servidor GenieACS alcancavel pelos roteadores (padrao inicial da tela Configuracoes; vazio = usa NBI_URL)
 *   REPORT_BASE   URL desta interface alcancavel pelos roteadores (padrao: http://<primeiro IPv4 da maquina>:PORT)
 *   FS_PUBLIC_URL URL do servidor de arquivos do GenieACS alcancavel pelos roteadores (padrao: http://<ACS>:7567)
 *   MAGIC_BASE    URL publica dos links do WhatsApp (padrao: REPORT_BASE)
 *   (login: usuarios em DATA_DIR/users.json, ver auth.js; APP_PASSWORD nao e mais usada)
 *   DATA_DIR      onde guardar o historico de atividade (./data)
 *   ONLINE_SECONDS  considera "online" quem informou ha menos que isto (60; hoje e uma configuracao da interface)
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const createAuth = require('./auth');
const PORT = Number(process.env.PORT || 8088);
const HOST = process.env.HOST || '0.0.0.0';
const NBI_ENV = (process.env.NBI_URL || 'http://127.0.0.1:7557').replace(/\/$/, '');
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const PUBLIC = path.join(__dirname, 'public');
// primeiro IPv4 nao interno da maquina (padrao para os enderecos que o roteador precisa alcancar)
function localIPv4() {
  for (const list of Object.values(require('os').networkInterfaces())) {
    for (const a of list || []) if ((a.family === 'IPv4' || a.family === 4) && !a.internal) return a.address;
  }
  return '127.0.0.1';
}
const VERSION = '0.14.0';
const auth = createAuth(DATA_DIR);
const createWhatsApp = require('./whatsapp');
const createPortmap = require('./portmap');

const IDENTITY_PARAM = 'Device.DeviceInfo.X_MIKROTIK_SystemIdentity';
const PPPOE_PROVISION = 'pppoe-client';

// ---------- historico de atividade (ultimas acoes feitas por esta interface) ----------
const ACTIVITY_MAX = 200;
let activity = [];
const ACTIVITY_FILE = path.join(DATA_DIR, 'activity.jsonl');
try {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (fs.existsSync(ACTIVITY_FILE)) {
    activity = fs.readFileSync(ACTIVITY_FILE, 'utf8').split('\n').filter(Boolean).slice(-ACTIVITY_MAX)
      .map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  }
} catch (e) { console.error('aviso: sem historico em disco:', e.message); }

function logActivity(entry) {
  const e = { t: new Date().toISOString(), ...entry };
  activity.push(e);
  if (activity.length > ACTIVITY_MAX) activity = activity.slice(-ACTIVITY_MAX);
  try { fs.appendFileSync(ACTIVITY_FILE, JSON.stringify(e) + '\n'); } catch { /* sem disco: segue em memoria */ }
}

// ---------- configuracoes do sistema (valem para todos os usuarios da interface) ----------
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
const SETTINGS_DEFAULT = { deviceRefreshSeconds: 30, listRefreshSeconds: 10, offlineAfterSeconds: Number(process.env.ONLINE_SECONDS || 60), acsHost: process.env.ACS_HOST || '', acsPort: null, nbiPort: null };
const ACS_DEFAULT_PORT = 7547;
const NBI_DEFAULT_PORT = 7557;
const HOST_RE = /^(?:(?:\d{1,3}\.){3}\d{1,3}|(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*)$/;
const SETTINGS_RULES = {
  deviceRefreshSeconds: [0, 15, 30, 60, 120, 300], // 0 = desligado
  listRefreshSeconds: [0, 5, 10, 30, 60],
  offlineAfterSeconds: [45, 60, 90, 120, 180, 300], // sem contato ha mais que isto = offline (Inform periodico = 30 s)
};
let settings = { ...SETTINGS_DEFAULT };
try { if (fs.existsSync(SETTINGS_FILE)) settings = { ...SETTINGS_DEFAULT, ...JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')) }; }
catch (e) { console.error('aviso: settings.json invalido, usando padrao:', e.message); }
function saveSettings(b, force) {
  const next = { ...settings };
  for (const [k, allowed] of Object.entries(SETTINGS_RULES)) {
    if (b[k] === undefined) continue;
    const n = Number(b[k]);
    if (!allowed.includes(n)) throw bad(`${k}: valores aceitos ${allowed.join(', ')}`);
    next[k] = n;
  }
  if (b.acsHost !== undefined) {
    const hst = String(b.acsHost).trim().replace(/^https?:\/\//i, '').replace(/[:/].*$/, '');
    if (hst && !HOST_RE.test(hst)) throw bad('acsHost: informe um IP ou nome DNS valido');
    if (/^\d+\.\d+\.\d+\.\d+$/.test(hst) && hst.split('.').some((o) => Number(o) > 255)) throw bad('acsHost: IP invalido');
    next.acsHost = hst;
  }
  for (const [k, def] of [['acsPort', ACS_DEFAULT_PORT], ['nbiPort', NBI_DEFAULT_PORT]]) {
    if (b[k] === undefined) continue;
    if (b[k] === null || String(b[k]).trim() === '') { next[k] = null; continue; }
    const n = Number(b[k]);
    if (!Number.isInteger(n) || n < 1 || n > 65535) throw bad(`${k}: porta entre 1 e 65535 (ou vazio para usar a padrao ${def})`);
    next[k] = n;
  }
  fs.writeFileSync(SETTINGS_FILE + '.tmp', JSON.stringify(next, null, 1)); fs.renameSync(SETTINGS_FILE + '.tmp', SETTINGS_FILE);
  const changed = Object.keys(next).filter((k) => next[k] !== settings[k]).map((k) => `${k}=${next[k]}`);
  settings = next;
  if (changed.length) logActivity({ device: '-', action: 'configuracao', detail: changed.join(', '), result: 'ok' });
  return settings;
}

// ---------- teste/validacao do servidor TR-069 ----------
const net = require('net');
function normHost(h) { return String(h || '').trim().replace(/^https?:\/\//i, '').replace(/[:/].*$/, ''); }
function acsTarget(b, cur) {
  const host = b.acsHost !== undefined ? normHost(b.acsHost) : cur.acsHost;
  const pick = (k) => (b[k] === undefined ? cur[k] : (b[k] === null || String(b[k]).trim() === '' ? null : Number(b[k])));
  const t = { host, acsPort: pick('acsPort'), nbiPort: pick('nbiPort') };
  t.changed = host !== cur.acsHost || t.acsPort !== (cur.acsPort || null) || t.nbiPort !== (cur.nbiPort || null);
  return t;
}
function tcpCheck(host, port) {
  return new Promise((resolve) => {
    const sk = net.connect({ host, port, timeout: 4000 });
    sk.once('connect', () => { sk.destroy(); resolve({ ok: true, msg: 'porta aberta' }); });
    sk.once('timeout', () => { sk.destroy(); resolve({ ok: false, msg: 'sem resposta (timeout)' }); });
    sk.once('error', (e) => resolve({ ok: false, msg: e.code === 'ECONNREFUSED' ? 'conexao recusada (nada escutando)' : e.code === 'ENOTFOUND' ? 'nome DNS nao encontrado' : e.message }));
  });
}
async function testAcs(b) {
  const t = acsTarget(b || {}, settings);
  if (!t.host || !HOST_RE.test(t.host)) throw bad('Informe um IP ou nome DNS valido');
  const cwmpPort = t.acsPort || ACS_DEFAULT_PORT; const nbiPort = t.nbiPort || NBI_DEFAULT_PORT;
  const checks = [];
  const c = await tcpCheck(t.host, cwmpPort);
  checks.push({ name: `CWMP (roteadores) porta ${cwmpPort}`, ...c });
  let n = { ok: false, msg: '' }; let devices = null;
  try {
    const r = await fetch(`http://${t.host}:${nbiPort}/devices/?projection=_id&limit=1000`, { signal: AbortSignal.timeout(6000) });
    const j = await r.json().catch(() => null);
    if (r.status === 200 && Array.isArray(j)) { n = { ok: true, msg: `API respondeu, ${j.length} equipamento(s)` }; devices = j.length; }
    else n.msg = `resposta inesperada (HTTP ${r.status})`;
  } catch (e) { n.msg = e.name === 'TimeoutError' ? 'sem resposta (timeout)' : (e.cause && (e.cause.code === 'ECONNREFUSED' ? 'conexao recusada (nada escutando)' : e.cause.code === 'ENOTFOUND' ? 'nome DNS nao encontrado' : e.cause.code)) || e.message; }
  checks.push({ name: `API NBI (esta interface) porta ${nbiPort}`, ...n });
  return { ok: checks.every((x) => x.ok), host: t.host, devices, checks };
}

// ---------- cliente do NBI ----------
const enc = encodeURIComponent;
// URL do NBI efetiva: vem das configuracoes (servidor TR-069 escolhido na tela); sem host salvo, usa NBI_URL
function nbiBase() { return settings.acsHost ? `http://${settings.acsHost.includes(':') ? '[' + settings.acsHost + ']' : settings.acsHost}:${settings.nbiPort || NBI_DEFAULT_PORT}` : NBI_ENV; }
async function nbi(method, p, { body, query } = {}) {
  const url = nbiBase() + p + (query ? '?' + query : '');
  const init = { method, signal: AbortSignal.timeout(30000), headers: {} };
  if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = typeof body === 'string' ? body : JSON.stringify(body);
  }
  const res = await fetch(url, init);
  const text = await res.text();
  let data = text;
  try { data = JSON.parse(text); } catch { /* resposta nao-JSON */ }
  return { status: res.status, data };
}

// ---------- leitura da arvore de parametros ----------
function node(dev, p) {
  let o = dev;
  for (const k of p.split('.')) {
    if (!o || typeof o !== 'object') return undefined;
    o = o[k];
  }
  return o;
}
function val(dev, p) {
  const o = node(dev, p);
  return o && typeof o === 'object' ? o._value : undefined;
}
function instances(dev, p) {
  const o = node(dev, p);
  return o && typeof o === 'object' ? Object.keys(o).filter((k) => /^\d+$/.test(k)).sort((a, b) => a - b) : [];
}
// ---------- fabricante (define o que a interface mostra e o que o servidor aceita) ----------
// Vale a tag (sem diferenciar maiusculas) e, sem tag de fabricante conhecido, o Manufacturer informado pelo CPE.
// Para um fabricante novo basta incluir uma linha aqui: 'features' lista os recursos exclusivos dele.
const VENDORS = {
  mikrotik: { label: 'MikroTik', features: ['identity', 'health', 'pppoeClient', 'pppoeServer', 'firmware'] },
};
function vendorOf(dev) {
  const tags = (dev._tags || []).map((t) => String(t).toLowerCase());
  const man = String((dev._deviceId || {})._Manufacturer || '').trim();
  let key = Object.keys(VENDORS).find((k) => tags.includes(k)) || null;
  let source = key ? 'tag' : null;
  if (!key) { key = Object.keys(VENDORS).find((k) => man.toLowerCase().includes(k)) || null; if (key) source = 'fabricante'; }
  const name = key ? VENDORS[key].label : (man || null);
  const hasTag = !!name && tags.includes(name.toLowerCase());
  return { key, name, source: source || (man ? 'fabricante' : null), features: key ? VENDORS[key].features : [], tagSuggestion: name && !hasTag ? name.toUpperCase() : null };
}
async function requireFeature(id, feature) {
  const dev = await getDevice(id); const v = vendorOf(dev);
  if (!v.features.includes(feature)) throw Object.assign(new Error(`recurso exclusivo de ${VENDORS.mikrotik.label}: este equipamento e ${v.name || 'de fabricante nao identificado'} (confira as tags)`), { http: 409 });
  return dev;
}

function summarize(dev) {
  const id = dev._id;
  const did = dev._deviceId || {};
  const last = dev._lastInform || null;
  const ageSec = last ? Math.max(0, Math.round((Date.now() - Date.parse(last)) / 1000)) : null;
  return {
    id,
    manufacturer: did._Manufacturer || null,
    model: did._ProductClass || null,
    serial: did._SerialNumber || null,
    identity: val(dev, IDENTITY_PARAM) || null,
    software: val(dev, 'Device.DeviceInfo.SoftwareVersion') || null,
    arch: val(dev, 'Device.DeviceInfo.X_MIKROTIK_ArchName') || null,
    uptime: val(dev, 'Device.DeviceInfo.UpTime') ?? null,
    tags: dev._tags || [],
    lastInform: last,
    ageSec,
    online: ageSec !== null && ageSec <= settings.offlineAfterSeconds,
    supported: dev.Device !== undefined,
    vendor: vendorOf(dev),
  };
}

// ---------- validacao ----------
const RE_ID = /^[A-Za-z0-9._%~-]{1,128}$/;
const RE_IDENTITY = /^[A-Za-z0-9._-]{1,64}$/;
const RE_LOWER = /^Device\.Ethernet\.(Link|Interface)\.\d{1,3}$/;
const RE_TAG = /^[^/\\\u0000-\u001f]{1,64}$/;
function bad(msg) { return Object.assign(new Error(msg), { http: 400 }); }
function printable(s, max, name, { empty = false } = {}) {
  if (typeof s !== 'string') throw bad(`${name} invalido`);
  if (!empty && s.length === 0) throw bad(`${name} obrigatorio`);
  if (s.length > max) throw bad(`${name} muito longo (max ${max})`);
  if (/[\u0000-\u001f\u007f]/.test(s)) throw bad(`${name} com caracteres invalidos`);
  return s;
}

// ---------- operacoes ----------
async function runTask(id, task, { dropIfQueued = false } = {}) {
  const r = await nbi('POST', `/devices/${enc(id)}/tasks`, { query: 'connection_request&timeout=10000', body: task });
  if (r.status === 200) return { executed: true, queued: false, httpStatus: 200, task: task.name };
  if (r.status === 202 && dropIfQueued && r.data && r.data._id) {
    await nbi('DELETE', `/tasks/${enc(r.data._id)}`); // leitura automatica: nao acumula na fila de quem esta offline
    return { executed: false, queued: false, dropped: true, httpStatus: 202, task: task.name };
  }
  if (r.status === 202) return { executed: false, queued: true, httpStatus: 202, task: task.name };
  const detail = typeof r.data === 'string' ? r.data.slice(0, 200) : JSON.stringify(r.data).slice(0, 200);
  throw Object.assign(new Error(`NBI recusou a tarefa ${task.name} (HTTP ${r.status}): ${detail}`), { http: 502 });
}

async function getDevice(id) {
  const q = enc(JSON.stringify({ _id: id }));
  const r = await nbi('GET', '/devices/', { query: `query=${q}` });
  if (r.status !== 200 || !Array.isArray(r.data)) throw Object.assign(new Error('NBI indisponivel'), { http: 502 });
  if (r.data.length === 0) throw Object.assign(new Error('equipamento nao encontrado'), { http: 404 });
  return r.data[0];
}

function presetIdFor(id) { return `ui-pppoe-${id}`; }

async function getPppoePreset(id) {
  const q = enc(JSON.stringify({ _id: presetIdFor(id) }));
  const r = await nbi('GET', '/presets/', { query: `query=${q}` });
  if (r.status !== 200 || !Array.isArray(r.data) || r.data.length === 0) return null;
  const cfg = (r.data[0].configurations || []).find((c) => c.type === 'provision' && c.name === PPPOE_PROVISION);
  if (!cfg) return null;
  const a = cfg.args || [];
  return { lowerLayers: a[0] || '', username: a[1] || '', serviceName: a[3] || '', hasPassword: !!a[2] };
}

async function deviceDetail(id) {
  const dev = await getDevice(id);
  const s = summarize(dev);
  const ppp = instances(dev, 'Device.PPP.Interface').map((i) => {
    const b = `Device.PPP.Interface.${i}`;
    return {
      index: Number(i),
      type: val(dev, `${b}.X_MIKROTIK_Type`) || null,
      enable: val(dev, `${b}.Enable`) ?? null,
      username: val(dev, `${b}.Username`) || null,
      lowerLayers: val(dev, `${b}.LowerLayers`) || null,
      status: val(dev, `${b}.Status`) || null,
      connectionStatus: val(dev, `${b}.ConnectionStatus`) || null,
      localIp: val(dev, `${b}.IPCP.LocalIPAddress`) || null,
      serviceName: val(dev, `${b}.PPPoE.ServiceName`) ?? null,
    };
  });
  const links = instances(dev, 'Device.Ethernet.Link').map((i) => {
    const lower = val(dev, `Device.Ethernet.Link.${i}.LowerLayers`) || '';
    const m = /Interface\.(\d+)$/.exec(lower);
    const name = m ? val(dev, `Device.Ethernet.Interface.${m[1]}.X_MIKROTIK_Name`) : null;
    return { value: `Device.Ethernet.Link.${i}`, label: `Link ${i}${name ? ` (${name})` : ''}` };
  });
  const ips = instances(dev, 'Device.IP.Interface').flatMap((i) =>
    instances(dev, `Device.IP.Interface.${i}.IPv4Address`).map((j) => val(dev, `Device.IP.Interface.${i}.IPv4Address.${j}.IPAddress`)).filter(Boolean));
  for (const p of ppp) {
    const b = `Device.PPP.Interface.${p.index}`;
    p.remoteIp = val(dev, `${b}.IPCP.RemoteIPAddress`) || null;
    p.bytesIn = num(val(dev, `${b}.Stats.BytesReceived`));
    p.bytesOut = num(val(dev, `${b}.Stats.BytesSent`));
    p.errors = (num(val(dev, `${b}.Stats.ErrorsReceived`)) || 0) + (num(val(dev, `${b}.Stats.ErrorsSent`)) || 0);
  }
  const [faults, tasks, preset] = await Promise.all([
    nbi('GET', '/faults/', { query: `query=${enc(JSON.stringify({ device: id }))}` }),
    nbi('GET', '/tasks/', { query: `query=${enc(JSON.stringify({ device: id }))}` }),
    getPppoePreset(id),
  ]);
  return {
    ...s,
    ips,
    ...panel(dev),
    diagnostics: diagResults(dev),
    wifi: wifiPanel(dev),
    portmap: { supported: !!pm.layoutOf(dev) },
    ppp,
    links,
    ipTraffic: instances(dev, 'Device.IP.Interface').map((i) => {
      const b = `Device.IP.Interface.${i}`;
      return { name: val(dev, `${b}.Name`) || val(dev, `${b}.Alias`) || null, enable: val(dev, `${b}.Enable`), status: val(dev, `${b}.Status`) || null,
        rxBytes: num(val(dev, `${b}.Stats.BytesReceived`)), txBytes: num(val(dev, `${b}.Stats.BytesSent`)) };
    }).filter((x) => x.name && x.enable !== false && x.status === 'Up' && (x.rxBytes || x.txBytes)).map(({ enable, ...x }) => x), // desativada = interface fantasma do roteador
    pppoePreset: preset,
    pppoeActive: loadPppoeActive(id),
    pppoeMonitor: { installed: pppoeMonitorInstalled(id, s.online) },
    identityController: await identityController(dev),
    faults: Array.isArray(faults.data) ? faults.data.map((f) => ({ id: f._id, channel: f.channel, code: f.code, message: f.message, retries: f.retries, timestamp: f.timestamp })) : [],
    pendingTasks: Array.isArray(tasks.data) ? tasks.data.map((t) => ({ id: t._id, name: t.name, timestamp: t.timestamp })) : [],
  };
}

// ---------- sessoes PPPoE ativas (o roteador envia o relatorio; a interface so guarda e mostra) ----------
// O roteador roda o script "tr069-pppoe-ativos" (instalado por .alter, so se ainda nao existir) e faz POST em
// /report/pppoe/<id>. Formato: 1a linha "n=<total>", depois "usuario;ip;caller-id;uptime" por sessao.
const REPORT_BASE = (process.env.REPORT_BASE || `http://${localIPv4()}:${PORT}`).replace(/\/$/, '');
const PPPOE_SCRIPT = 'tr069-pppoe-ativos';
const pppoeActive = new Map(); // id -> { at, total, sessions }
function pppoeFile(id) { return path.join(DATA_DIR, `pppoe-ativos-${id}.json`); }
function loadPppoeActive(id) {
  if (pppoeActive.has(id)) return pppoeActive.get(id);
  let v = null;
  try { v = JSON.parse(fs.readFileSync(pppoeFile(id), 'utf8')); } catch { /* sem relatorio ainda */ }
  if (v) pppoeActive.set(id, v);
  return v;
}
// Tempo do RouterOS ("01:02:33", "1d02:03:04", "1w2d03:04:05", "5d") em segundos.
function rosUptimeSec(t) {
  const m = /^(?:(\d+)w)?(?:(\d+)d)?(?:(\d+):(\d+):(\d+))?$/.exec(String(t || '').trim());
  if (!m || !String(t || '').trim()) return null;
  return (+m[1] || 0) * 604800 + (+m[2] || 0) * 86400 + (+m[3] || 0) * 3600 + (+m[4] || 0) * 60 + (+m[5] || 0);
}
// Formato: "n=<total>", linhas "usuario;ip;caller-id;uptime" e, a partir da v2, a marca "#if" seguida de
// "idInterface;usuario;uptime;rx-byte;tx-byte" (contadores da interface de cada sessao).
function parsePppoeReport(text) {
  const lines = String(text).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const m = /^n=(\d{1,6})$/.exec(lines[0] || '');
  if (!m) throw bad('relatorio invalido (esperado n=<total> na primeira linha)');
  const cut = lines.indexOf('#if');
  const sessLines = lines.slice(1, cut < 0 ? undefined : cut).slice(0, 5000);
  const ifLines = cut < 0 ? [] : lines.slice(cut + 1, cut + 5001);
  const sessions = sessLines.map((l) => {
    const [user, address, callerId, uptime] = l.split(';');
    return { user: (user || '').slice(0, 64), address: (address || '').slice(0, 45), callerId: (callerId || '').slice(0, 45), uptime: (uptime || '').slice(0, 32) };
  });
  if (cut >= 0) {
    const ifs = ifLines.map((l) => {
      const [ifId, user, uptime, rx, tx] = l.split(';');
      return { ifId: (ifId || '').slice(0, 24), user: (user || '').slice(0, 64), up: rosUptimeSec(uptime), rx: Number(rx), tx: Number(tx), used: false };
    }).filter((x) => x.ifId && Number.isFinite(x.rx) && Number.isFinite(x.tx));
    // junta cada sessao a sua interface: mesmo usuario e tempo conectado quase igual (lidos no mesmo instante)
    for (const s of sessions) {
      const up = rosUptimeSec(s.uptime); if (up == null) continue;
      let best = null;
      for (const f of ifs) if (!f.used && f.user === s.user && f.up != null && Math.abs(f.up - up) <= 3 && (!best || Math.abs(f.up - up) < Math.abs(best.up - up))) best = f;
      if (best) { best.used = true; s.ifId = best.ifId; s.rx = best.rx; s.tx = best.tx; s.upSec = up; }
    }
  }
  return { at: new Date().toISOString(), total: Number(m[1]), v: cut >= 0 ? 2 : 1, sessions };
}
function readRaw(req, max) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > max) { reject(bad('corpo muito grande')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
async function receivePppoeReport(req, res, id) {
  if (req.method !== 'POST' && req.method !== 'PUT') return send(res, 405, { error: 'metodo nao permitido' });
  const rep = parsePppoeReport(await readRaw(req, 256 * 1024));
  const r = await nbi('GET', '/devices/', { query: `query=${enc(JSON.stringify({ _id: id }))}&projection=_id` });
  if (r.status !== 200 || !Array.isArray(r.data) || r.data.length === 0) return send(res, 404, { error: 'equipamento desconhecido' });
  pppoeActive.set(id, rep);
  try { recordPppoeHistory(id, rep); } catch (e) { console.error('historico pppoe:', e.message); }
  try { fs.writeFileSync(pppoeFile(id), JSON.stringify(rep)); } catch { /* sem disco: segue em memoria */ }
  return send(res, 200, { ok: true, total: rep.total });
}

// ---------- historico de trafego por cliente PPPoE (calculado aqui; o roteador so envia os contadores) ----------
// Por usuario guardamos 2 niveis: raw = 1 ponto por relatorio (~30 s), mantido 6 h; m5 = baldes de 5 min, mantidos 7 dias.
// Cada ponto guarda BYTES do intervalo (nao taxa), assim medias e totais ficam exatos em qualquer janela.
//   raw: [t, rxBytes, txBytes, segundos]      m5: [t, rxBytes, txBytes, segundos, picoDown_bps, picoUp_bps]
// Do ponto de vista do cliente: download = tx-byte da interface no roteador; upload = rx-byte.
const HIST_RAW_MS = 6 * 3600e3; const HIST_M5_MS = 7 * 86400e3; const HIST_GAP_S = 180; const HIST_FLUSH_MS = 60e3;
const pppHist = new Map(); // id -> { users: {user:{raw,m5}}, last: {chave:{rx,tx,t,up}} }
const pppHistDirty = new Set();
function histFile(id) { return path.join(DATA_DIR, `pppoe-hist-${id}.json`); }
function loadHist(id) {
  let h = pppHist.get(id); if (h) return h;
  try { h = JSON.parse(fs.readFileSync(histFile(id), 'utf8')); } catch { h = null; }
  if (!h || typeof h.users !== 'object') h = { users: {}, last: {} };
  if (!h.last) h.last = {};
  pppHist.set(id, h); return h;
}
function recordPppoeHistory(id, rep) {
  if (!rep || rep.v < 2) return;
  const h = loadHist(id); const now = Date.now(); const seen = {}; const add = {};
  for (const s of rep.sessions) {
    if (!s.ifId) continue;
    const key = `${s.ifId}|${s.user}`; seen[key] = true;
    const prev = h.last[key];
    h.last[key] = { rx: s.rx, tx: s.tx, t: now, up: s.upSec };
    const dt = prev ? (now - prev.t) / 1000 : 0;
    let drx; let dtx; let secs;
    if (prev && s.rx >= prev.rx && s.tx >= prev.tx && (s.upSec == null || prev.up == null || s.upSec >= prev.up) && dt > 0 && dt <= HIST_GAP_S) { drx = s.rx - prev.rx; dtx = s.tx - prev.tx; secs = dt; }
    else if (!prev && s.upSec != null && s.upSec <= 90) { drx = s.rx; dtx = s.tx; secs = Math.max(1, s.upSec); } // sessao nova: tudo desde o inicio
    else continue; // 1a leitura, reinicio de contador ou lacuna longa: sem ponto (evita pico falso)
    const a = add[s.user] || (add[s.user] = { rx: 0, tx: 0, secs: 0 });
    a.rx += drx; a.tx += dtx; a.secs = Math.max(a.secs, secs);
  }
  for (const k of Object.keys(h.last)) if (!seen[k]) delete h.last[k];
  for (const [user, a] of Object.entries(add)) {
    const u = h.users[user] || (h.users[user] = { raw: [], m5: [] });
    u.raw.push([now, a.rx, a.tx, a.secs]);
    const bt = Math.floor(now / 300e3) * 300e3; let b = u.m5[u.m5.length - 1];
    if (!b || b[0] !== bt) { b = [bt, 0, 0, 0, 0, 0]; u.m5.push(b); }
    b[1] += a.rx; b[2] += a.tx; b[3] += a.secs;
    b[4] = Math.max(b[4], Math.round(a.tx * 8 / a.secs)); b[5] = Math.max(b[5], Math.round(a.rx * 8 / a.secs));
  }
  pppHistDirty.add(id);
}
function flushHist() {
  const now = Date.now();
  for (const id of pppHistDirty) {
    const h = pppHist.get(id); if (!h) continue;
    for (const [user, u] of Object.entries(h.users)) {
      u.raw = u.raw.filter((p) => p[0] >= now - HIST_RAW_MS); u.m5 = u.m5.filter((p) => p[0] >= now - HIST_M5_MS);
      if (!u.m5.length && !u.raw.length) delete h.users[user];
    }
    try { const f = histFile(id); fs.writeFileSync(f + '.tmp', JSON.stringify(h)); fs.renameSync(f + '.tmp', f); }
    catch (e) { console.error('sem disco p/ historico pppoe:', e.message); }
  }
  pppHistDirty.clear();
}
setInterval(flushHist, HIST_FLUSH_MS).unref?.();
process.on('SIGTERM', () => { try { flushHist(); } finally { process.exit(0); } });
// janela -> [duracao, tamanho do balde em s]. <=6 h usa os pontos de 30 s; acima disso, os baldes de 5 min.
const HIST_RANGES = { '1h': [3600, 30], '2h': [7200, 30], '3h': [10800, 30], '6h': [21600, 60], '12h': [43200, 300], '24h': [86400, 300], '3d': [259200, 900], '7d': [604800, 1800] };
function pppoeHistory(id, user, range) {
  const r = HIST_RANGES[range]; if (!r) throw bad('janela invalida');
  const u = loadHist(id).users[user] || { raw: [], m5: [] };
  const now = Date.now(); const from = now - r[0] * 1000; const step = r[1] * 1000;
  const rows = r[0] <= 21600 ? u.raw.map((p) => [p[0], p[1], p[2], p[3], Math.round(p[2] * 8 / p[3]), Math.round(p[1] * 8 / p[3])]) : u.m5;
  const bk = new Map(); let rxT = 0; let txT = 0; let pkD = 0; let pkU = 0; let secsT = 0;
  for (const p of rows) {
    if (p[0] < from) continue;
    const t = Math.floor(p[0] / step) * step; let b = bk.get(t);
    if (!b) { b = { t, rx: 0, tx: 0, secs: 0, pd: 0, pu: 0 }; bk.set(t, b); }
    b.rx += p[1]; b.tx += p[2]; b.secs += p[3]; b.pd = Math.max(b.pd, p[4]); b.pu = Math.max(b.pu, p[5]);
    rxT += p[1]; txT += p[2]; secsT += p[3]; pkD = Math.max(pkD, p[4]); pkU = Math.max(pkU, p[5]);
  }
  const points = [...bk.values()].sort((a, b) => a.t - b.t).map((b) => ({ t: b.t, down: Math.round(b.tx * 8 / b.secs), up: Math.round(b.rx * 8 / b.secs), peakDown: b.pd, peakUp: b.pu }));
  const rep = loadPppoeActive(id);
  const sessions = rep ? rep.sessions.filter((s) => s.user === user).map((s) => ({ address: s.address, callerId: s.callerId, uptime: s.uptime, rxBytes: s.rx ?? null, txBytes: s.tx ?? null })) : [];
  return { user, range, from, to: now, stepSec: r[1], points, sessions, online: sessions.length > 0, hasTraffic: !!(rep && rep.v >= 2),
    totals: { downBytes: txT, upBytes: rxT, avgDown: secsT ? Math.round(txT * 8 / secsT) : 0, avgUp: secsT ? Math.round(rxT * 8 / secsT) : 0, peakDown: pkD, peakUp: pkU, coveredSec: Math.round(secsT) } };
}

// Fonte do script que fica no roteador. Lista so PPPoE e envia ao servidor da interface.
function pppoeScriptSource(id) {
  // v2: alem da lista de sessoes, envia so os 2 contadores de cada interface. Todo o resto (taxas, medias,
  // historico) e calculado no servidor; o roteador nao guarda nada.
  return [
    ':local d ""',
    ':local n [/ppp active print count-only where service=pppoe]',
    ':set d ("n=" . $n . "\\n")',
    ':foreach i in=[/ppp active find where service=pppoe] do={',
    '  :local r [/ppp active get $i]',
    '  :set d ($d . ($r->"name") . ";" . ($r->"address") . ";" . ($r->"caller-id") . ";" . ($r->"uptime") . "\\n")',
    '}',
    ':set d ($d . "#if\\n")',
    ':foreach i in=[/interface pppoe-server find] do={',
    '  :set d ($d . $i . ";" . [/interface pppoe-server get $i user] . ";" . [/interface pppoe-server get $i uptime] . ";" . [/interface get $i rx-byte] . ";" . [/interface get $i tx-byte] . "\\n")',
    '}',
    `/tool fetch url="${REPORT_BASE}/report/pppoe/${id}" http-method=post http-data=$d http-header-field="Content-Type: text/plain" output=none`,
  ].join('\n');
}
function rosQuote(src) { return '"' + src.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\$/g, '\\$').replace(/\n/g, '\\n') + '"'; }
function pppoeAlter(id) {
  return [
    `:if ([:len [/system script find name="${PPPOE_SCRIPT}"]] = 0) do={`,
    `  /system script add name="${PPPOE_SCRIPT}" policy=read,write,test source=${rosQuote(pppoeScriptSource(id))}`,
    `} else={`,
    `  /system script set [find name="${PPPOE_SCRIPT}"] source=${rosQuote(pppoeScriptSource(id))}`,
    '}',
    `:if ([:len [/system scheduler find name="${PPPOE_SCRIPT}"]] = 0) do={`,
    `  /system scheduler add name="${PPPOE_SCRIPT}" interval=30s policy=read,write,test on-event="/system script run ${PPPOE_SCRIPT}"`,
    '}',
    // roda uma vez agora: o relatorio chega na hora, sem esperar o 1o disparo do scheduler
    `:do { /system script run "${PPPOE_SCRIPT}" } on-error={}`,
    '',
  ].join('\n');
}
async function putAlter(id, fileName, body, version) {
  const did = (await getDevice(id))._deviceId || {};
  const res = await fetch(`${nbiBase()}/files/${enc(fileName)}`, {
    method: 'PUT', signal: AbortSignal.timeout(30000), body,
    headers: { fileType: '3 Vendor Configuration File', oui: did._OUI || '', productClass: did._ProductClass || '', version },
  });
  if (res.status !== 201 && res.status !== 200) throw Object.assign(new Error(`NBI recusou o arquivo (HTTP ${res.status})`), { http: 502 });
}
async function installPppoeMonitor(id) {
  const fileName = `pppoe-ativos-${id}.alter`;
  await putAlter(id, fileName, pppoeAlter(id), 'pppoe-ativos-2');
  const t = await runTask(id, { name: 'download', fileType: '3 Vendor Configuration File', fileName });
  logActivity({ device: id, action: 'pppoe-monitor', detail: fileName, result: t.executed ? 'executada' : 'na fila' });
  return { ...t, fileName };
}

// Sonda: o roteador diz se o script E o scheduler existem (so consulta, nao altera nada). Roda em "Ler tudo".
const pppoeProbe = new Map(); // id -> { installed, at }
function pppoeProbeAlter(id) {
  return [
    ':local ok "0"',
    `:if (([:len [/system script find name="${PPPOE_SCRIPT}"]] > 0) && ([:len [/system scheduler find name="${PPPOE_SCRIPT}"]] > 0)) do={ :set ok "1" }`,
    `/tool fetch url=("${REPORT_BASE}/report/pppoe-monitor/${id}?installed=" . $ok) output=none`,
    '',
  ].join('\n');
}
async function probePppoeMonitor(id) {
  if (!loadPppoeActive(id) && !pppoeProbe.get(id)) return; // nunca teve monitor: nada a verificar
  const fileName = `pppoe-sonda-${id}.alter`;
  await putAlter(id, fileName, pppoeProbeAlter(id), 'pppoe-sonda-1');
  await runTask(id, { name: 'download', fileType: '3 Vendor Configuration File', fileName }, { dropIfQueued: true });
}
async function receivePppoeProbe(req, res, id) {
  const q = new URL(req.url, 'http://x').searchParams.get('installed');
  if (q !== '0' && q !== '1') return send(res, 400, { error: 'installed deve ser 0 ou 1' });
  const r = await nbi('GET', '/devices/', { query: `query=${enc(JSON.stringify({ _id: id }))}&projection=_id` });
  if (r.status !== 200 || !Array.isArray(r.data) || r.data.length === 0) return send(res, 404, { error: 'equipamento desconhecido' });
  pppoeProbe.set(id, { installed: q === '1', at: Date.now() });
  return send(res, 200, { ok: true });
}
// O monitor existe no roteador? Sonda mais recente que o ultimo relatorio manda; senao vale a frescura do relatorio
// (o scheduler envia a cada 30 s; sem relatorio ha mais de 100 s com o roteador online = nao esta rodando).
function pppoeMonitorInstalled(id, online) {
  const rep = loadPppoeActive(id); const pr = pppoeProbe.get(id);
  const repAt = rep ? Date.parse(rep.at) : 0;
  if (pr && pr.at >= repAt) return pr.installed;
  if (!rep) return false;
  return Date.now() - repAt <= 100000 || !online;
}

async function listDevices() {
  const proj = ['_id', '_lastInform', '_registered', '_tags', '_deviceId', IDENTITY_PARAM,
    'Device.DeviceInfo.SoftwareVersion', 'Device.DeviceInfo.UpTime', 'Device.DeviceInfo.X_MIKROTIK_ArchName'].join(',');
  const r = await nbi('GET', '/devices/', { query: `projection=${enc(proj)}` });
  if (r.status !== 200 || !Array.isArray(r.data)) throw Object.assign(new Error('NBI indisponivel'), { http: 502 });
  const out = r.data.map(summarize);
  out.sort((a, b) => (b.online - a.online) || String(a.identity || a.id).localeCompare(String(b.identity || b.id)));
  return out;
}

// Presets que escrevem o identity (hoje: o preset "mercado" monta o nome pelas tags). Se o equipamento
// casa com um deles, o nome digitado seria desfeito na sessao seguinte.
async function identityController(dev) {
  const tags = dev._tags || [];
  const r = await nbi('GET', '/presets/');
  if (r.status !== 200 || !Array.isArray(r.data)) return null;
  for (const p of r.data) {
    if (!(p.configurations || []).some((c) => c.type === 'provision' && c.name === 'mercado-identity')) continue;
    const m = /^Tags\.([^ ]+) = true$/.exec(p.precondition || '');
    if (m && tags.includes(m[1])) return { preset: p._id, tag: m[1] };
  }
  return null;
}

async function setIdentity(id, name, { force } = {}) {
  if (!RE_IDENTITY.test(name || '')) throw bad('nome invalido: use letras, numeros, ponto, hifen e sublinhado (ate 64)');
  const ctrl = await identityController(await getDevice(id));
  if (ctrl && !force) {
    throw Object.assign(new Error(`o nome deste equipamento e controlado pela tag "${ctrl.tag}" (preset ${ctrl.preset}); ` +
      'ele voltaria ao valor anterior na proxima sessao. Altere as tags loja-NNN e nome-XXXX, ou remova a tag.'), { http: 409, controller: ctrl });
  }
  const res = await runTask(id, { name: 'setParameterValues', parameterValues: [[IDENTITY_PARAM, name, 'xsd:string']] });
  logActivity({ device: id, action: 'identity', detail: name + (ctrl ? ' (forcado; sera desfeito pelo preset)' : ''), result: res.executed ? 'executada' : 'na fila' });
  return res;
}

// ---------- Wi-Fi (TR-181 padrao: vale para qualquer fabricante que tenha Device.WiFi) ----------
// Rede = AccessPoint.N -> SSIDReference -> SSID.M (nome) -> LowerLayers -> Radio.K (banda/canal).
// A senha e Security.KeyPassphrase do AccessPoint; o roteador nao a devolve na leitura, entao ela so e enviada, nunca exibida.
const WIFI_AREAS = ['Device.WiFi.SSID', 'Device.WiFi.Radio', 'Device.WiFi.AccessPoint'];
function wifiRefs(dev, ap) {
  const b = `Device.WiFi.AccessPoint.${ap}`;
  const m = /^Device\.WiFi\.SSID\.(\d+)\.?$/.exec(val(dev, `${b}.SSIDReference`) || '');
  if (!m) return null;
  const sb = `Device.WiFi.SSID.${m[1]}`;
  const rm = /^Device\.WiFi\.Radio\.(\d+)\.?$/.exec(val(dev, `${sb}.LowerLayers`) || '');
  return { b, sb, rb: rm ? `Device.WiFi.Radio.${rm[1]}` : null, ssidIdx: m[1] };
}
function wifiRadio(dev, k) {
  const rb = `Device.WiFi.Radio.${k}`;
  const writable = (p) => !!(node(dev, p) || {})._writable;
  const list = (p) => String(val(dev, p) || '').split(',').map((x) => x.trim()).filter(Boolean);
  const bw = val(dev, `${rb}.OperatingChannelBandwidth`) ?? null;
  const bws = list(`${rb}.SupportedOperatingChannelBandwidths`);
  if (bw && !bws.includes(bw)) bws.push(bw);
  return {
    radio: Number(k),
    band: val(dev, `${rb}.OperatingFrequencyBand`) || null,
    enabled: val(dev, `${rb}.Enable`) !== false,
    status: val(dev, `${rb}.Status`) || null,
    auto: val(dev, `${rb}.AutoChannelEnable`) ?? null, // true = o roteador escolhe; Channel e o canal em uso
    autoSupported: val(dev, `${rb}.AutoChannelSupported`) !== false,
    channel: num(val(dev, `${rb}.Channel`)),
    possibleChannels: list(`${rb}.PossibleChannels`).map(Number).filter(Number.isFinite),
    bandwidth: bw,
    currentBandwidth: val(dev, `${rb}.CurrentOperatingChannelBandwidth`) ?? null, // largura em uso (com "Auto" mostra a real, se o roteador informar)
    bandwidths: bws,
    canChannel: writable(`${rb}.Channel`),
    canAuto: writable(`${rb}.AutoChannelEnable`),
    canBandwidth: writable(`${rb}.OperatingChannelBandwidth`),
    readAt: ts(dev, `${rb}.Channel`),
  };
}
function wifiClients(dev, ap, r) {
  const list = instances(dev, `${r.b}.AssociatedDevice`).map((j) => {
    const c = `${r.b}.AssociatedDevice.${j}`;
    return { mac: val(dev, `${c}.MACAddress`) || null, ip: val(dev, `${c}.X_TP_IPAddress`) || val(dev, `${c}.IPAddress`) || null,
      standard: val(dev, `${c}.OperatingStandard`) || null, signal: num(val(dev, `${c}.SignalStrength`)) };
  });
  // contador do proprio roteador: AccessPoint (AC12G) ou WLANConfiguration (MR60X); sem ele, conta a lista
  const n = num(val(dev, `${r.b}.AssociatedDeviceNumberOfEntries`)) ?? num(val(dev, `Device.WiFi.WLANConfiguration.${ap}.AssociatedDeviceNumberOfEntries`));
  return { count: n ?? (list.length || (instances(dev, `${r.b}.AssociatedDevice`).length ? 0 : null)), list };
}
function wifiPanel(dev) {
  const aps = instances(dev, 'Device.WiFi.AccessPoint');
  const networks = [];
  const usedRadios = new Set();
  for (const ap of aps) {
    const r = wifiRefs(dev, ap);
    if (!r) continue;
    const ssid = val(dev, `${r.sb}.SSID`);
    if (ssid === undefined || ssid === null) continue; // ainda nao lido
    const writable = (p) => !!(node(dev, p) || {})._writable;
    const cl = wifiClients(dev, ap, r);
    const rm = /Radio\.(\d+)$/.exec(r.rb || '');
    if (rm) usedRadios.add(rm[1]);
    networks.push({
      ap: Number(ap),
      radio: rm ? Number(rm[1]) : null,
      ssid,
      enabled: val(dev, `${r.b}.Enable`) === true && val(dev, `${r.sb}.Enable`) !== false,
      status: val(dev, `${r.b}.Status`) || null,
      band: r.rb ? val(dev, `${r.rb}.OperatingFrequencyBand`) || null : null,
      channel: r.rb ? num(val(dev, `${r.rb}.Channel`)) : null,
      security: val(dev, `${r.b}.Security.ModeEnabled`) || null,
      kind: val(dev, `${r.b}.X_TP_APType`) || null, // Primary / Guest (TP-Link/Mercusys)
      clients: cl.count,
      clientList: cl.list,
      canEnable: writable(`${r.b}.Enable`) && writable(`${r.sb}.Enable`),
      canSsid: writable(`${r.sb}.SSID`),
      canPassword: writable(`${r.b}.Security.KeyPassphrase`),
      readAt: ts(dev, `${r.sb}.SSID`),
    });
  }
  const radios = [...usedRadios].sort((x, y) => x - y).filter((k) => val(dev, `Device.WiFi.Radio.${k}.Channel`) !== undefined).map(wifiRadio.bind(null, dev));
  return { supported: aps.length > 0, networks, radios };
}
const RE_WIFI_PASS = /^[\x20-\x7e]{8,63}$/;
// valida e monta os parametros de UMA rede (usado pela tela e pelo link magico do WhatsApp)
function wifiPv(dev, apArg, b) {
  if (!/^\d{1,3}$/.test(String(apArg))) throw bad('rede invalida');
  const ap = String(Number(apArg));
  if (!instances(dev, 'Device.WiFi.AccessPoint').includes(ap)) throw Object.assign(new Error('este equipamento nao tem essa rede Wi-Fi (use "Ler tudo")'), { http: 409 });
  const r = wifiRefs(dev, ap);
  if (!r) throw Object.assign(new Error('rede Wi-Fi sem SSID associado (use "Ler tudo")'), { http: 409 });
  const pv = []; const what = [];
  if (b.enabled !== undefined) {
    if (typeof b.enabled !== 'boolean') throw bad('enabled deve ser verdadeiro ou falso');
    const cur = val(dev, `${r.b}.Enable`) === true && val(dev, `${r.sb}.Enable`) !== false;
    if (b.enabled !== cur) { // a rede so e considerada ligada com o AccessPoint E o SSID ligados: grava os dois
      pv.push([`${r.b}.Enable`, b.enabled, 'xsd:boolean'], [`${r.sb}.Enable`, b.enabled, 'xsd:boolean']);
      what.push(b.enabled ? 'ativar' : 'desativar');
    }
  }
  let ssid = null;
  if (b.ssid !== undefined && b.ssid !== null && b.ssid !== '') {
    ssid = printable(b.ssid, 64, 'nome do Wi-Fi');
    const n = Buffer.byteLength(ssid, 'utf8');
    if (n < 1 || n > 32) throw bad('nome do Wi-Fi: de 1 a 32 bytes (acentos contam mais de 1)');
    if (ssid !== val(dev, `${r.sb}.SSID`)) { pv.push([`${r.sb}.SSID`, ssid, 'xsd:string']); what.push(`nome "${ssid}"`); } else ssid = null;
  }
  if (b.password !== undefined && b.password !== null && b.password !== '') {
    if (typeof b.password !== 'string' || !RE_WIFI_PASS.test(b.password)) throw bad('senha do Wi-Fi: de 8 a 63 caracteres (letras, numeros e simbolos sem acento)');
    if ((val(dev, `${r.b}.Security.ModeEnabled`) || '') === 'None') throw Object.assign(new Error('esta rede esta aberta (sem seguranca); ative WPA2 no roteador antes de definir senha'), { http: 409 });
    pv.push([`${r.b}.Security.KeyPassphrase`, b.password, 'xsd:string']); what.push('senha');
  }
  return { ap, refs: r, pv, what, ssid };
}
async function setWifi(id, apArg, b) {
  const dev = await getDevice(id);
  const { ap, pv, what } = wifiPv(dev, apArg, b);
  if (!pv.length) throw bad('nada para alterar: ative/desative, informe um nome diferente do atual e/ou uma senha');
  const res = await runTask(id, { name: 'setParameterValues', parameterValues: pv });
  logActivity({ device: id, action: 'wifi', detail: `rede ${ap}: ${what.join(' + ')}`, result: res.executed ? 'executada' : 'na fila' }); // a senha nunca vai para o historico
  return { ...res, changed: what };
}
// Link magico: grava varias redes numa sessao e CONFIRMA. Nada fica na fila: roteador sem resposta = erro (link segue valido).
// Confirmacao: a tarefa terminar sem falha (o roteador devolve a senha vazia na leitura) + releitura do nome (SSID).
async function faultOfTask(id, taskId) {
  const r = await nbi('GET', '/faults/', { query: 'query=' + enc(JSON.stringify({ _id: `${id}:task_${taskId}` })) });
  return r.status === 200 && Array.isArray(r.data) && r.data[0] ? r.data[0] : null;
}
async function dropTask(id, taskId) {
  await nbi('DELETE', `/tasks/${enc(taskId)}`).catch(() => {});
  await nbi('DELETE', `/faults/${enc(`${id}:task_${taskId}`)}`).catch(() => {});
}
async function applyWifiBatch(id, items, who) {
  const dev = await getDevice(id);
  const pv = []; const what = []; const ssids = [];
  for (const it of items) {
    const x = wifiPv(dev, it.ap, it);
    pv.push(...x.pv); if (x.what.length) what.push(`rede ${x.ap}: ${x.what.join(' + ')}`);
    if (x.ssid) ssids.push([`${x.refs.sb}.SSID`, x.ssid]);
  }
  if (!pv.length) throw bad('nada para alterar (o nome ja e esse?)');
  const r1 = await nbi('POST', `/devices/${enc(id)}/tasks`, { query: 'connection_request&timeout=25000', body: { name: 'setParameterValues', parameterValues: pv } });
  if (r1.status !== 200 && r1.status !== 202) throw Object.assign(new Error(`ACS recusou a tarefa (HTTP ${r1.status})`), { http: 502 });
  if (r1.status === 202) {
    const tid = r1.data && r1.data._id;
    const f = tid ? await faultOfTask(id, tid) : null;
    if (tid) await dropTask(id, tid);
    const msg = f ? `o roteador recusou a alteracao (${f.code || ''} ${String(f.message || '').slice(0, 120)})` : 'o roteador nao respondeu agora; tente de novo em alguns minutos';
    logActivity({ device: id, action: 'wifi', detail: `${what.join('; ')} (${who})`, result: 'falhou: ' + msg });
    return { ok: false, error: msg };
  }
  let verified = null; // so da para conferir o nome; senha = tarefa concluida sem falha
  if (ssids.length) {
    const r2 = await nbi('POST', `/devices/${enc(id)}/tasks`, { query: 'connection_request&timeout=25000', body: { name: 'getParameterValues', parameterNames: ssids.map((x) => x[0]) } });
    if (r2.status === 200) { const d2 = await getDevice(id); verified = ssids.every(([p, v]) => val(d2, p) === v); }
    else if (r2.data && r2.data._id) await dropTask(id, r2.data._id);
  }
  logActivity({ device: id, action: 'wifi', detail: `${what.join('; ')} (${who})`, result: verified === false ? 'executada, mas a releitura nao confere' : 'executada' });
  if (verified === false) return { ok: false, error: 'o roteador aceitou, mas o nome lido de volta nao confere; um atendente vai verificar' };
  return { ok: true, verified, names: ssids.map((x) => x[1]) };
}
// redes que o cliente pode trocar pelo link: as ligadas (sem convidados); se nenhuma ligada, todas
async function deviceWifi(id) {
  const dev = await getDevice(id);
  const s = summarize(dev);
  const all = wifiPanel(dev).networks.filter((n) => n.canSsid || n.canPassword);
  let nets = all.filter((n) => n.enabled && !/guest/i.test(n.kind || ''));
  if (!nets.length) nets = all.filter((n) => !/guest/i.test(n.kind || ''));
  return { name: s.identity || s.model || 'roteador', online: s.online,
    networks: nets.map((n) => ({ ap: n.ap, ssid: n.ssid, band: n.band, security: n.security, canSsid: n.canSsid, canPassword: n.canPassword && n.security !== 'None' })) };
}
// equipamentos do cliente (pela tag) que servem para a acao: 'wifi' (tem rede para trocar) ou 'portas' (tem redirecionamento)
async function devicesOfTag(tag, kind = 'wifi') {
  if (!tag) return [];
  const out = [];
  for (const d of (await listDevices()).filter((x) => x.tags.includes(tag))) {
    try {
      if (kind === 'portas') { const dev = await getDevice(d.id); if (pm.layoutOf(dev)) { const pl = pm.lanOf(dev); out.push({ id: d.id, name: d.identity || d.model || 'roteador', lan: pl }); } continue; }
      const w = await deviceWifi(d.id); if (w.networks.length) out.push({ id: d.id, name: w.name });
    } catch { /* sem leitura */ }
  }
  return out;
}

// Canal e largura sao do RADIO (valem para a rede normal e a de convidados da mesma banda).
// auto=true: o roteador escolhe (so liga AutoChannelEnable; o canal em uso e lido de volta). auto=false: fixa 'channel'.
async function setWifiRadio(id, radioArg, b) {
  if (!/^\d{1,2}$/.test(radioArg)) throw bad('radio invalido');
  const dev = await getDevice(id);
  const k = String(Number(radioArg));
  if (!instances(dev, 'Device.WiFi.Radio').includes(k) || val(dev, `Device.WiFi.Radio.${k}.Channel`) === undefined) throw Object.assign(new Error('este equipamento nao tem esse radio (use "Ler tudo")'), { http: 409 });
  const x = wifiRadio(dev, k); const rb = `Device.WiFi.Radio.${k}`;
  const pv = []; const what = [];
  if (b.auto !== undefined && typeof b.auto !== 'boolean') throw bad('auto deve ser verdadeiro ou falso');
  if (b.auto === true) {
    if (!x.autoSupported) throw Object.assign(new Error('este radio nao tem canal automatico'), { http: 409 });
    if (x.auto !== true) { pv.push([`${rb}.AutoChannelEnable`, true, 'xsd:boolean']); what.push('canal automatico'); }
  } else if (b.auto === false || b.channel !== undefined) {
    const ch = Number(b.channel);
    if (!Number.isInteger(ch)) throw bad('informe o canal');
    if (x.possibleChannels.length && !x.possibleChannels.includes(ch)) throw bad(`canal ${ch} nao permitido neste radio (validos: ${x.possibleChannels.join(', ')})`);
    if (x.auto !== false) pv.push([`${rb}.AutoChannelEnable`, false, 'xsd:boolean']); // desliga o automatico antes de fixar
    if (x.auto !== false || ch !== x.channel) { pv.push([`${rb}.Channel`, ch, 'xsd:unsignedInt']); what.push(`canal ${ch} fixo`); }
  }
  if (b.bandwidth !== undefined && b.bandwidth !== null && b.bandwidth !== '') {
    if (typeof b.bandwidth !== 'string' || !x.bandwidths.includes(b.bandwidth)) throw bad(`largura invalida (validas: ${x.bandwidths.join(', ')})`);
    if (b.bandwidth !== x.bandwidth) { pv.push([`${rb}.OperatingChannelBandwidth`, b.bandwidth, 'xsd:string']); what.push(`largura ${b.bandwidth}`); }
  }
  if (!pv.length) throw bad('nada para alterar neste radio');
  // 1 sessao: grava e, na mesma sessao, le de volta o radio (mostra o canal que o automatico escolheu)
  const queued = [];
  try {
    const r1 = await nbi('POST', `/devices/${enc(id)}/tasks`, { body: { name: 'setParameterValues', parameterValues: pv } });
    if (r1.status !== 200 && r1.status !== 202) throw Object.assign(new Error(`NBI recusou a tarefa (HTTP ${r1.status})`), { http: 502 });
    if (r1.data && r1.data._id) queued.push(r1.data._id);
    const r2 = await nbi('POST', `/devices/${enc(id)}/tasks`, { query: 'connection_request&timeout=25000', body: { name: 'refreshObject', objectName: rb } });
    logActivity({ device: id, action: 'wifi-radio', detail: `radio ${k} (${x.band || '?'}): ${what.join(' + ')}`, result: r2.status === 200 ? 'executada' : 'na fila' });
    return { executed: r2.status === 200, queued: r2.status === 202, changed: what };
  } catch (e) { for (const t of queued) await nbi('DELETE', `/tasks/${enc(t)}`).catch(() => {}); throw e; }
}

// Redescobre so as areas que a tela usa (um refresh de "Device" inteiro e lento e nao expande tudo).
// Device.IP.Diagnostics fica de fora: os campos vazios de Download/Upload geram avisos no ACS.
const REFRESH_AREAS = ['Device.DeviceInfo', 'Device.Ethernet', 'Device.IP.Interface', 'Device.PPP',
  'Device.Hosts', 'Device.DHCPv4', 'Device.DNS', 'Device.Routing', 'Device.Firewall.X_MIKROTIK_ConnTrack'];
// Atualizacao automatica: so o que muda com o tempo (contadores, CPU, clientes, PPPoE). Nao entra na atividade.
const AUTO_AREAS = ['Device.DeviceInfo', 'Device.Ethernet.Interface', 'Device.PPP', 'Device.Hosts', 'Device.DHCPv4', 'Device.Firewall.X_MIKROTIK_ConnTrack'];
// Uma unica sessao TR-069 para todas as areas: as N-1 primeiras tarefas entram na fila sem connection request
// e so a ultima acorda o equipamento; a sessao executa a fila toda em ordem (menos conexoes no roteador).
async function refresh(id, { auto = false } = {}) {
  const dev0 = await getDevice(id);
  const mk = vendorOf(dev0).features.includes('pppoeServer'); // areas X_MIKROTIK so existem em MikroTik
  const hasWifi = node(dev0, 'Device.WiFi') !== undefined; // so quem tem radio (CHR nao tem)
  if (!auto && mk) await probePppoeMonitor(id).catch((e) => console.error('sonda pppoe:', e.message));
  const pmL = pm.layoutOf(dev0); // tabela de redirecionamento de portas (nao MikroTik)
  const areas = (auto ? AUTO_AREAS : [...REFRESH_AREAS, ...(hasWifi ? WIFI_AREAS : []), ...(pmL ? [pmL.base] : [])]).filter((a) => mk || !/X_MIKROTIK/.test(a));
  const queuedIds = [];
  const dropQueued = async () => { for (const t of queuedIds) await nbi('DELETE', `/tasks/${enc(t)}`).catch(() => {}); };
  try {
    for (const objectName of areas.slice(0, -1)) {
      const r = await nbi('POST', `/devices/${enc(id)}/tasks`, { body: { name: 'refreshObject', objectName } });
      if (r.status !== 200 && r.status !== 202) throw Object.assign(new Error(`NBI recusou a tarefa refreshObject (HTTP ${r.status})`), { http: 502 });
      if (r.data && r.data._id) queuedIds.push(r.data._id);
    }
    const last = { name: 'refreshObject', objectName: areas[areas.length - 1] };
    const r = await nbi('POST', `/devices/${enc(id)}/tasks`, { query: 'connection_request&timeout=25000', body: last });
    if (r.status === 202 && r.data && r.data._id) queuedIds.push(r.data._id);
    if (r.status === 200) {
      if (!auto) logActivity({ device: id, action: 'refresh', detail: areas.join(', '), result: 'executada' });
      return { executed: true, queued: false };
    }
    if (r.status === 202) {
      if (auto) { await dropQueued(); return { executed: false, queued: false, unreachable: true }; } // offline: nao acumula fila
      logActivity({ device: id, action: 'refresh', detail: areas.join(', '), result: 'na fila' });
      return { executed: false, queued: true };
    }
    throw Object.assign(new Error(`NBI recusou a tarefa refreshObject (HTTP ${r.status})`), { http: 502 });
  } catch (e) { await dropQueued(); throw e; }
}

async function applyPppoe(id, b) {
  const username = printable(b.username, 64, 'usuario');
  const password = printable(b.password, 64, 'senha');
  const serviceName = printable(b.serviceName ?? '', 64, 'service name', { empty: true });
  const lower = b.lowerLayers;
  if (typeof lower !== 'string' || !RE_LOWER.test(lower)) throw bad('interface base invalida');
  await getDevice(id); // 404 se nao existe
  const presetId = presetIdFor(id);
  const body = {
    weight: 0,
    channel: presetId,
    events: {},
    precondition: `DeviceID.ID = ${JSON.stringify(id)}`,
    configurations: [{ type: 'provision', name: PPPOE_PROVISION, args: [lower, username, password, serviceName] }],
  };
  const pr = await nbi('PUT', `/presets/${enc(presetId)}`, { body });
  if (pr.status !== 200) throw Object.assign(new Error(`NBI recusou o preset (HTTP ${pr.status})`), { http: 502 });
  // acorda o equipamento: a sessao executa o preset
  const res = await runTask(id, { name: 'refreshObject', objectName: 'Device.PPP' });
  logActivity({ device: id, action: 'pppoe-aplicar', detail: `${username} em ${lower}`, result: res.executed ? 'executada' : 'na fila' });
  return { ...res, preset: presetId };
}

async function removeDevice(id) {
  await getDevice(id); // 404 se nao existe
  // preset do PPPoE primeiro (senao recria o que for apagado), depois tarefas pendentes, falhas e o equipamento
  await nbi('DELETE', `/presets/${enc(presetIdFor(id))}`).catch(() => {});
  const q = enc(JSON.stringify({ device: id }));
  const tasks = await nbi('GET', '/tasks/', { query: `query=${q}` });
  if (Array.isArray(tasks.data)) for (const t of tasks.data) await nbi('DELETE', `/tasks/${enc(t._id)}`).catch(() => {});
  const faults = await nbi('GET', '/faults/', { query: `query=${q}` });
  if (Array.isArray(faults.data)) for (const f of faults.data) await nbi('DELETE', `/faults/${enc(f._id)}`).catch(() => {});
  const r = await nbi('DELETE', `/devices/${enc(id)}`);
  if (r.status !== 200) throw Object.assign(new Error(`NBI recusou a remocao (HTTP ${r.status})`), { http: 502 });
  pppoeActive.delete(id);
  try { fs.unlinkSync(pppoeFile(id)); } catch { /* sem relatorio */ }
  logActivity({ device: id, action: 'equipamento-remover', detail: 'removido do GenieACS', result: 'ok' });
  return { removed: id };
}

async function removePppoe(id) {
  const dev = await getDevice(id);
  const presetId = presetIdFor(id);
  await nbi('DELETE', `/presets/${enc(presetId)}`); // primeiro o preset, para ele nao recriar
  const targets = instances(dev, 'Device.PPP.Interface').filter((i) => val(dev, `Device.PPP.Interface.${i}.X_MIKROTIK_Type`) === 'PPPoE');
  const results = [];
  for (const i of targets) results.push(await runTask(id, { name: 'deleteObject', objectName: `Device.PPP.Interface.${i}` }));
  logActivity({ device: id, action: 'pppoe-remover', detail: `${targets.length} interface(s)`, result: results.every((r) => r.executed) ? 'executada' : 'na fila' });
  return { removed: targets.length, executed: results.length ? results.every((r) => r.executed) : true, queued: results.some((r) => r.queued) };
}

async function addTag(id, tag) {
  if (typeof tag !== 'string' || !RE_TAG.test(tag.trim())) throw bad('tag invalida');
  const t = tag.trim();
  const r = await nbi('POST', `/devices/${enc(id)}/tags/${enc(t)}`);
  if (r.status !== 200) throw Object.assign(new Error(`NBI recusou a tag (HTTP ${r.status})`), { http: 502 });
  logActivity({ device: id, action: 'tag-adicionar', detail: t, result: 'ok' });
  return { tag: t };
}
async function delTag(id, tag) {
  const r = await nbi('DELETE', `/devices/${enc(id)}/tags/${enc(tag)}`);
  if (r.status !== 200) throw Object.assign(new Error(`NBI recusou a remocao (HTTP ${r.status})`), { http: 502 });
  logActivity({ device: id, action: 'tag-remover', detail: tag, result: 'ok' });
  return { tag };
}


// ---------- firmware (pacotes .npk enviados para este servidor) ----------
// Fluxo: o arquivo e gravado em DATA_DIR/firmware, copiado para o GenieACS (tipo "1 Firmware Upgrade Image")
// e, ao aplicar, cada roteador escolhido recebe uma task "download" (o MikroTik baixa, instala e reinicia).
const FW_DIR = path.join(DATA_DIR, 'firmware');
const FW_INDEX = path.join(FW_DIR, 'index.json');
const FW_JOBS = path.join(DATA_DIR, 'firmware-jobs.json');
const FW_MAX_BYTES = 300 * 1024 * 1024;
const RE_NPK = /^[A-Za-z0-9._-]{1,96}\.(npk|bin)$/i; // so .npk (MikroTik) e .bin (outros fabricantes)
const NPK_MAGIC = Buffer.from([0x1e, 0xf1, 0xd0, 0xba]);
const FW_ARCHS = ['arm64', 'arm', 'mipsbe', 'mmips', 'smips', 'ppc', 'tile', 'x86'];
fs.mkdirSync(FW_DIR, { recursive: true });

function readJson(file, def) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return def; } }
function writeJson(file, obj) { fs.writeFileSync(file + '.tmp', JSON.stringify(obj, null, 1)); fs.renameSync(file + '.tmp', file); }
function fwList() { return readJson(FW_INDEX, []).map((f) => ({ ...parseNpkName(f.name), ...f, pkg: f.pkg !== undefined ? f.pkg : parseNpkName(f.name).pkg })); }

// routeros-7.16.2-arm64.npk | routeros-7.16.2.npk (x86 no v7) | routeros-mipsbe-6.49.10.npk
function parseNpkName(name) {
  const base = name.replace(/\.(npk|bin)$/i, '');
  const isNpk = /\.npk$/i.test(name);
  const v = /(\d+\.\d+(?:\.\d+)?(?:(?:beta|rc)\d+)?)/.exec(base);
  const arch = FW_ARCHS.find((a) => new RegExp(`(^|[-_.])${a}([-_.]|$)`).test(base));
  const isMain = isNpk && /^routeros/i.test(base);
  // nome do pacote sem versao/arquitetura: routeros, tr069-client, wireless...
  const pkg = isNpk ? base.replace(/-\d.*$/, '').replace(new RegExp(`-(${FW_ARCHS.join('|')})$`), '').toLowerCase() : null;
  return { version: v ? v[1] : null, arch: arch || (isNpk && v && v[1].startsWith('7') ? 'x86' : null), main: isMain, pkg };
}
function normArch(a) {
  const s = String(a || '').toLowerCase();
  if (!s) return null;
  if (s.includes('x86') || s.includes('i386') || s.includes('amd64')) return 'x86';
  if (s.includes('arm64') || s.includes('aarch64')) return 'arm64';
  return s;
}

// copia o arquivo para o GenieACS (FS) via NBI: PUT /files/<nome>
function pushToAcs(file, name, version) {
  return new Promise((resolve, reject) => {
    const u = new URL(nbiBase() + '/files/' + enc(name));
    const rq = http.request({ method: 'PUT', hostname: u.hostname, port: u.port, path: u.pathname, timeout: 120000, headers: {
      fileType: '1 Firmware Upgrade Image', oui: 'E48D8C', productClass: 'CHR', version: version || 'upload',
      'Content-Length': fs.statSync(file).size } }, (r) => {
      r.resume(); r.on('end', () => (r.statusCode >= 200 && r.statusCode < 300 ? resolve() : reject(Object.assign(new Error(`GenieACS recusou o arquivo (HTTP ${r.statusCode})`), { http: 502 }))));
    });
    rq.on('error', (e) => reject(Object.assign(new Error('sem acesso ao GenieACS: ' + e.message), { http: 502 })));
    rq.on('timeout', () => rq.destroy(new Error('tempo esgotado')));
    fs.createReadStream(file).pipe(rq);
  });
}

function receiveFirmware(req, res, name) {
  if (!RE_NPK.test(name)) return send(res, 400, { error: 'nome invalido: use letras, numeros, ponto, hifen ou _, sem espacos, e terminar em .npk ou .bin' });
  const declared = Number(req.headers['content-length'] || 0);
  if (declared > FW_MAX_BYTES) return send(res, 413, { error: 'arquivo maior que 300 MB' });
  const tmp = path.join(FW_DIR, `.up-${crypto.randomBytes(6).toString('hex')}`);
  const out = fs.createWriteStream(tmp); const hash = crypto.createHash('sha256');
  let size = 0; let head = Buffer.alloc(0); let failed = false;
  const fail = (code, msg) => { if (failed) return; failed = true; out.destroy(); fs.rmSync(tmp, { force: true }); if (!res.headersSent) send(res, code, { error: msg }); req.unpipe?.(); req.resume(); };
  req.on('data', (c) => {
    if (failed) return;
    size += c.length;
    if (size > FW_MAX_BYTES) return fail(413, 'arquivo maior que 300 MB');
    if (head.length < 4) head = Buffer.concat([head, c.subarray(0, 4 - head.length)]);
    hash.update(c); out.write(c);
  });
  req.on('error', () => fail(400, 'envio interrompido'));
  req.on('aborted', () => fail(400, 'envio interrompido'));
  req.on('end', () => {
    if (failed) return;
    out.end(async () => {
      try {
        if (size < 1024) return fail(400, 'arquivo pequeno demais para ser um firmware');
        if (/\.npk$/i.test(name) && !head.equals(NPK_MAGIC)) return fail(400, 'o arquivo nao parece um pacote .npk do MikroTik');
        const meta = parseNpkName(name);
        const final = path.join(FW_DIR, name);
        fs.renameSync(tmp, final);
        await pushToAcs(final, name, meta.version).catch((e) => { fs.rmSync(final, { force: true }); throw e; });
        const entry = { name, size, sha256: hash.digest('hex'), uploadedAt: new Date().toISOString(), ...meta };
        writeJson(FW_INDEX, [entry, ...fwList().filter((f) => f.name !== name)]);
        logActivity({ device: '-', action: 'firmware-enviar', detail: `${name} (${(size / 1048576).toFixed(1)} MB)`, result: 'ok' });
        send(res, 200, { firmware: entry });
      } catch (e) { fs.rmSync(tmp, { force: true }); send(res, e.http || 500, { error: e.message }); }
    });
  });
}

async function deleteFirmware(name) {
  if (!RE_NPK.test(name)) throw bad('nome invalido');
  const list = fwList();
  if (!list.some((f) => f.name === name)) throw Object.assign(new Error('firmware nao encontrado'), { http: 404 });
  await nbi('DELETE', `/files/${enc(name)}`).catch(() => {});
  fs.rmSync(path.join(FW_DIR, name), { force: true });
  writeJson(FW_INDEX, list.filter((f) => f.name !== name));
  logActivity({ device: '-', action: 'firmware-remover', detail: name, result: 'ok' });
  return { name };
}

// Envia a ordem de atualizacao a cada roteador escolhido. O roteador baixa o .npk do GenieACS, instala e reinicia.
// Atualizacao MikroTik por TR-069: o Download "1 Firmware Upgrade Image" recebe um XML com a lista de links dos .npk
// (routeros + tr069-client da mesma versao/arquitetura). O roteador baixa o XML, depois cada .npk, instala e reinicia.
// Endereco (alcancavel pelo roteador) do servidor de arquivos do ACS escolhido nas configuracoes: porta 7567.
function fsBase() {
  if (process.env.FS_PUBLIC_URL) return process.env.FS_PUBLIC_URL.replace(/\/$/, '');
  let h = settings.acsHost;
  if (!h) { try { h = new URL(NBI_ENV).hostname.replace(/^\[|\]$/g, ''); } catch { h = ''; } }
  if (!h || h === '127.0.0.1' || h === 'localhost' || h === '::1') h = localIPv4();
  return `http://${h.includes(':') ? '[' + h + ']' : h}:7567`;
}
// ---------- pacotes instalados em cada roteador ----------
// O TR-069 do MikroTik nao expoe a lista de pacotes. Um .alter SO DE LEITURA faz o roteador enviar "nome;versao;desativado"
// por linha para /report/packages/<id> (mesmo mecanismo da sonda do monitor PPPoE). Nada e alterado na configuracao.
const sleep = (ms) => new Promise((r2) => setTimeout(r2, ms));
function pkgFile(id) { return path.join(DATA_DIR, `pacotes-${id}.json`); }
function loadPackages(id) { return readJson(pkgFile(id), null); }
function pkgProbeAlter(id) {
  return [
    ':local d ""',
    ':foreach i in=[/system package find] do={',
    '  :set d ($d . [/system package get $i name] . ";" . [/system package get $i version] . ";" . [/system package get $i disabled] . "\\n")',
    '}',
    `/tool fetch url="${REPORT_BASE}/report/packages/${id}" http-method=post http-data=$d http-header-field="Content-Type: text/plain" output=none`,
    '',
  ].join('\n');
}
async function receivePackages(req, res, id) {
  if (req.method !== 'POST' && req.method !== 'PUT') return send(res, 405, { error: 'metodo nao permitido' });
  const text = (await readRaw(req, 16 * 1024)).toString('utf8');
  const packages = [];
  for (const line of text.split('\n')) {
    const [name, version, disabled] = line.trim().split(';');
    if (name && /^[a-z0-9-]{1,40}$/.test(name) && /^[0-9A-Za-z.]{1,24}$/.test(version || '')) packages.push({ name, version, disabled: disabled === 'true' || disabled === 'yes' });
  }
  const r2 = await nbi('GET', '/devices/', { query: `query=${enc(JSON.stringify({ _id: id }))}&projection=_id` });
  if (r2.status !== 200 || !Array.isArray(r2.data) || r2.data.length === 0) return send(res, 404, { error: 'equipamento desconhecido' });
  if (!packages.length) return send(res, 400, { error: 'lista vazia' });
  writeJson(pkgFile(id), { at: new Date().toISOString(), packages });
  return send(res, 200, { ok: true, total: packages.length });
}
async function probePackages(id, maxAgeMs) {
  const cur = loadPackages(id);
  if (cur && Date.now() - Date.parse(cur.at) < maxAgeMs) return { id, ...cur };
  const t0 = Date.now();
  try {
    const fileName = `pacotes-sonda-${id}.alter`;
    await putAlter(id, fileName, pkgProbeAlter(id), 'pacotes-1');
    const r2 = await runTask(id, { name: 'download', fileType: '3 Vendor Configuration File', fileName }, { dropIfQueued: true });
    if (!r2.executed) return { id, error: 'roteador offline: não foi possível ler os pacotes instalados' };
    for (let i = 0; i < 20; i++) {
      const p2 = loadPackages(id);
      if (p2 && Date.parse(p2.at) >= t0 - 1000) return { id, ...p2 };
      await sleep(1000);
    }
    return { id, error: 'o roteador não enviou a lista de pacotes (ele alcança o servidor da interface em ' + REPORT_BASE + '?)' };
  } catch (e) { return { id, error: e.message }; }
}
// Para cada pacote ATIVO do roteador precisa existir o .npk da mesma versao e arquitetura do firmware escolhido.
function archHint(fw) { return fw.arch && normArch(fw.arch) !== 'x86' ? '-' + fw.arch : ''; }
function packageFiles(fw, packages) {
  const list = fwList(); const files = []; const missing = [];
  for (const pk of packages) {
    if (pk.disabled) continue;
    if (pk.name === fw.pkg) { files.push(fw); continue; }
    const f = list.find((x) => x.pkg === pk.name && x.version === fw.version && normArch(x.arch) === normArch(fw.arch));
    if (f) files.push(f); else missing.push({ name: pk.name, installed: pk.version, need: `${pk.name}-${fw.version}${archHint(fw)}.npk` });
  }
  if (!files.some((f) => f.name === fw.name)) files.unshift(fw);
  return { files, missing };
}
async function buildUpgradeXml(fw, files) {
  files = [...files].sort((x, y) => (x.name === fw.name ? -1 : y.name === fw.name ? 1 : x.name.localeCompare(y.name)));
  const base = fsBase();
  for (const f of files) { // o ACS escolhido precisa ter os .npk (se o servidor foi trocado, reenvia do disco local)
    const have = await nbi('GET', '/files/', { query: `query=${enc(JSON.stringify({ _id: f.name }))}` });
    if (!(have.status === 200 && Array.isArray(have.data) && have.data.length)) await pushToAcs(path.join(FW_DIR, f.name), f.name, f.version);
  }
  const xml = '<?xml version="1.0" encoding="UTF-8"?>\n<upgrade version="1" type="links"><config/><links>' +
    files.map((f) => `<link><url>${base}/${encodeURIComponent(f.name)}</url></link>`).join('') + '</links></upgrade>\n';
  const key = crypto.createHash('sha1').update(files.map((f) => f.name).join('|')).digest('hex').slice(0, 8);
  const xname = `upgrade-${fw.name.replace(/\.npk$/i, '')}-${key}.xml`;
  const dir = path.join(FW_DIR, '.generated'); fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, xname); fs.writeFileSync(file, xml);
  await pushToAcs(file, xname, fw.version);
  return { xname, files: files.map((f) => f.name) };
}

async function applyFirmware(name, ids, host) {
  if (!RE_NPK.test(name)) throw bad('nome invalido');
  const fw = fwList().find((f) => f.name === name);
  if (!fw) throw Object.assign(new Error('firmware nao encontrado'), { http: 404 });
  if (!Array.isArray(ids) || !ids.length || ids.length > 200 || !ids.every((i) => typeof i === 'string' && RE_ID.test(i))) throw bad('escolha de 1 a 200 equipamentos');
  const uniq = [...new Set(ids)];
  const isNpk = /\.npk$/i.test(name);
  const xmlCache = new Map();
  const job = { id: crypto.randomBytes(5).toString('hex'), firmware: name, version: fw.version, startedAt: new Date().toISOString(), devices: [] };
  for (const id of uniq) {
    const item = { id, identity: null, from: null, state: 'erro', msg: '' };
    try {
      const dev = await getDevice(id); const s = summarize(dev);
      item.identity = s.identity; item.from = s.software;
      if (isNpk && !s.vendor.features.includes('firmware')) { item.state = 'recusado'; item.origin = 'interface'; item.msg = `pacote .npk e so para MikroTik; este equipamento e ${s.vendor.name || 'de fabricante nao identificado'}.`; job.devices.push(item); logActivity({ device: id, action: 'firmware-atualizar', detail: name, result: 'RECUSADO: ' + item.msg }); continue; }
      const un = node(dev, 'Device.DeviceInfo.UpTime');
      item.u0 = un && un._value !== undefined ? num(un._value) : null;
      item.ts0 = un && un._timestamp ? (typeof un._timestamp === 'number' ? un._timestamp : Date.parse(un._timestamp)) : null;
      const fa = normArch(fw.arch); const da = normArch(s.arch);
      if (fa && da && fa !== da) { // trava: pacote de outra arquitetura nunca e enviado
        item.state = 'recusado'; item.origin = 'interface'; item.msg = `arquitetura diferente: pacote ${fw.arch}, roteador ${s.arch}. A interface bloqueou o envio para proteger o roteador.`;
        job.devices.push(item);
        logActivity({ device: id, action: 'firmware-atualizar', detail: name, result: 'RECUSADO: ' + item.msg });
        continue;
      }
      let sendName = name;
      if (isNpk) { // confere os pacotes que ESTE roteador tem e monta o XML so com eles
        const pk = await probePackages(id, 0); // sempre le de novo na hora: lista em cache pode estar velha (pacote instalado depois)
        const refuse = (msg) => { item.state = 'recusado'; item.origin = 'interface'; item.msg = msg; job.devices.push(item); logActivity({ device: id, action: 'firmware-atualizar', detail: name, result: 'RECUSADO: ' + msg }); };
        if (pk.error) { refuse(`não consegui conferir os pacotes instalados: ${pk.error}. A interface bloqueou o envio para proteger o roteador.`); continue; }
        const { files, missing } = packageFiles(fw, pk.packages);
        if (missing.length) { refuse(`faltam pacotes adicionais deste roteador no servidor: ${missing.map((m) => `${m.need} (instalado ${m.installed})`).join(', ')}. Sem eles a atualização daria erro. Envie os arquivos no passo 1.`); continue; }
        const key = files.map((f) => f.name).sort().join('|');
        if (!xmlCache.has(key)) xmlCache.set(key, await buildUpgradeXml(fw, files));
        const pack = xmlCache.get(key); sendName = pack.xname; item.xml = pack.xname; item.packages = pack.files;
      }
      const r = await runTask(id, { name: 'download', fileType: '1 Firmware Upgrade Image', fileName: sendName });
      item.state = r.executed ? 'enviado' : 'fila';
    } catch (e) { item.msg = e.message; item.origin = /NBI|GenieACS/i.test(e.message) ? 'tr069' : 'interface'; }
    job.devices.push(item);
    logActivity({ device: id, action: 'firmware-atualizar', detail: `${name}${item.from ? ' (de ' + item.from + ')' : ''}`, result: item.state === 'enviado' ? 'ordem enviada' : item.state === 'fila' ? 'na fila (roteador offline)' : 'erro: ' + item.msg });
  }
  const jobs = [job, ...readJson(FW_JOBS, [])].slice(0, 30);
  writeJson(FW_JOBS, jobs);
  return job;
}

// ---------- acompanhamento da atualizacao ----------
// Depois de FW_CHECK_AFTER da ordem entregue, le uptime e versao do roteador (getParameterValues). Duas leituras seguidas
// (separadas por >= FW_GAP) sem sucesso = "falhou": ou nao reiniciou (uptime seguiu crescendo) ou reiniciou e a versao nao mudou.
const FW_CHECK_AFTER = 60000; const FW_GAP = 10000; const FW_GIVEUP = 30 * 60000; const FW_OFFLINE_MAX = 10 * 60000;
const FW_FINAL = ['concluido', 'falhou', 'recusado', 'erro'];
let fwChecking = false;
const verNorm = (v) => String(v || '').replace(/^v/i, '').split(' ')[0];

async function readNow(id) {
  try {
    const r = await runTask(id, { name: 'getParameterValues', parameterNames: ['Device.DeviceInfo.UpTime', 'Device.DeviceInfo.SoftwareVersion'] }, { dropIfQueued: true });
    if (!r.executed) return null; // offline (reiniciando)
    const dev = await getDevice(id);
    return { up: num(val(dev, 'Device.DeviceInfo.UpTime')), sw: val(dev, 'Device.DeviceInfo.SoftwareVersion') || null };
  } catch { return null; }
}
async function pendingDownload(id, name) {
  const q = enc(JSON.stringify({ device: id, name: 'download', fileName: name }));
  const r = await nbi('GET', '/tasks/', { query: `query=${q}` });
  return r.status === 200 && Array.isArray(r.data) && r.data[0] ? r.data[0] : null;
}
// falha registrada pelo GenieACS/roteador para este download (ex.: cwmp.9017). Fica em /faults, nao na fila de tasks.
async function faultFor(id, name, sinceIso) {
  const r = await nbi('GET', '/faults/', { query: `query=${enc(JSON.stringify({ device: id }))}` });
  if (r.status !== 200 || !Array.isArray(r.data)) return null;
  const since = Date.parse(sinceIso) - 5000;
  return r.data.filter((f) => String(f.provisions || '').includes(name) && Date.parse(f.timestamp) >= since)
    .sort((x, y) => Date.parse(y.timestamp) - Date.parse(x.timestamp))[0] || null;
}
function faultText(f) {
  const m = String(f.message || f.code || 'falha');
  const hint = /9017|Too big file|XML describing/i.test(m) ? ' — o roteador esperava um XML com a lista de pacotes (tipo "1 Firmware Upgrade Image"), não o .npk direto' : '';
  return `${f.code || 'falha'}: ${m}${hint}`.slice(0, 400);
}
// origin: de quem e o erro: 'tr069' (GenieACS/protocolo), 'roteador' (o equipamento recusou/nao aplicou), 'interface' (esta interface web)
function setState(j, d, state, msg, origin, raw) {
  if (d.state === state && (d.msg || '') === (msg || '') && (d.origin || '') === (origin || '')) return;
  const was = d.state; d.state = state; d.msg = msg || ''; d.origin = origin || null; d.raw = raw || null;
  if (FW_FINAL.includes(state) && state !== was) logActivity({ device: d.id, action: 'firmware-resultado', detail: j.firmware, result: state + (msg ? ': ' + msg : '') });
}

async function checkItem(j, d, cur) {
  if (d.state === 'recusado' || d.state === 'erro') return;
  const target = j.version && cur && verNorm(cur.software) === verNorm(j.version);
  const changed = cur && cur.software && d.from && verNorm(cur.software) !== verNorm(d.from);
  if (target || (changed && !j.version)) return setState(j, d, 'concluido', '');
  if (d.state === 'concluido') return;
  const now = Date.now(); const age = now - Date.parse(j.startedAt);
  const flt = await faultFor(d.id, d.xml || j.xml || j.firmware, j.startedAt).catch(() => null);
  if (flt) return setState(j, d, 'falhou', faultText(flt), /^cwmp\.9/.test(String(flt.code)) ? 'roteador' : 'tr069', { code: flt.code, message: flt.message, timestamp: flt.timestamp, retries: flt.retries, detail: flt.detail });
  const pend = await pendingDownload(d.id, d.xml || j.xml || j.firmware).catch(() => null);
  if (pend) { // ordem ainda na fila do GenieACS: o roteador nao a recebeu
    if (pend.fault) return setState(j, d, 'falhou', 'GenieACS/roteador: ' + String(pend.fault.message || pend.fault.code || 'falha no download').slice(0, 160), 'tr069', pend.fault);
    d.state = 'fila'; return;
  }
  if (d.state === 'fila') { d.state = 'enviado'; d.deliveredAt = new Date(now).toISOString(); }
  if (d.state === 'falhou') return; // ja decidido; so volta a "concluido" pela versao (acima)
  const since = Date.parse(d.deliveredAt || j.startedAt);
  if (now - since < FW_CHECK_AFTER) { d.state = 'enviado'; return; }
  if (d.lastCheck && now - d.lastCheck < FW_GAP) return;
  d.lastCheck = now;
  const r = await readNow(d.id);
  if (!r) { // sem resposta: normalmente esta reiniciando para instalar
    d.offSince = d.offSince || now;
    if (now - d.offSince > FW_OFFLINE_MAX) return setState(j, d, 'falhou', 'o roteador não voltou em 10 min depois da ordem (esperado: reiniciar e voltar).', 'roteador');
    return setState(j, d, 'reiniciando', '');
  }
  d.offSince = null;
  if (r.sw && ((j.version && verNorm(r.sw) === verNorm(j.version)) || (!j.version && d.from && verNorm(r.sw) !== verNorm(d.from)))) return setState(j, d, 'concluido', '');
  let rebooted = null;
  if (r.up !== null) {
    rebooted = d.u0 !== null && d.u0 !== undefined && d.ts0 ? r.up < d.u0 + (now - d.ts0) / 1000 - 20 : r.up < age / 1000 + 5;
  }
  if (rebooted === null) return age > FW_GIVEUP ? setState(j, d, 'falhou', 'sem resposta útil do roteador em 30 min', 'roteador') : undefined;
  d.checks = (d.checks || 0) + 1;
  const why = rebooted ? `o roteador reiniciou, mas a versão continua ${r.sw || d.from || '?'} (pacote não aplicado). Causa comum: o roteador rejeitou a instalação porque algum pacote dele não veio na lista (veja no log do roteador: "missing package ...")` : 'o roteador não reiniciou e a versão não mudou (atualização não realizada)';
  if (d.checks >= 2) setState(j, d, 'falhou', why, 'roteador', { uptimeAtual: r.up, versaoAtual: r.sw, versaoAntes: d.from, reiniciou: rebooted }); else d.state = 'enviado';
}

async function firmwareJobs() {
  const jobs = readJson(FW_JOBS, []);
  let byId = {};
  try { byId = Object.fromEntries((await listDevices()).map((d) => [d.id, d])); } catch { /* sem NBI */ }
  if (!fwChecking) {
    fwChecking = true;
    try {
      const todo = [];
      for (const j of jobs.slice(0, 10)) for (const d of j.devices) {
        const recent = Date.now() - Date.parse(j.startedAt) < 2 * 3600000;
        if (d.state !== 'recusado' && d.state !== 'erro' && (recent || d.state !== 'concluido')) todo.push(checkItem(j, d, byId[d.id]).catch(() => {}));
      }
      await Promise.all(todo);
      writeJson(FW_JOBS, jobs);
    } finally { fwChecking = false; }
  }
  const out = jobs.slice(0, 10);
  for (const j of out) for (const d of j.devices) { const cur = byId[d.id]; d.now = cur ? cur.software : null; d.online = cur ? cur.online : null; }
  return out;
}

// Monitor em segundo plano: roda no proprio servidor (nao depende de nenhuma aba aberta) e so trabalha enquanto
// houver atualizacao pendente. Sem pendencia, nao faz nenhuma chamada.
const FW_TICK = 15000;
function fwHasPending() {
  const now = Date.now();
  return readJson(FW_JOBS, []).slice(0, 10).some((j) => j.devices.some((d) => ['enviado', 'fila', 'reiniciando'].includes(d.state)
    || (d.state === 'falhou' && now - Date.parse(j.startedAt) < 2 * 3600000))); // "falhou" ainda pode virar "atualizado"
}
setInterval(() => { if (fwHasPending()) firmwareJobs().catch((e) => console.error('monitor firmware:', e.message)); }, FW_TICK).unref?.();

// ---------- painel do equipamento (Fase 1: so leitura) ----------
function num(v) { if (v === undefined || v === null || v === '') return null; const n = Number(v); return Number.isFinite(n) ? n : null; }
function ts(dev, p) { const o = node(dev, p); return o && o._timestamp ? o._timestamp : null; }

// "Device.IP.Interface.1" -> "ether1" (segue LowerLayers ate achar um nome)
function refName(dev, ref, depth = 0) {
  if (!ref || depth > 4) return null;
  ref = String(ref).split(',')[0].trim().replace(/\.$/, '');
  let m;
  if ((m = /^Device\.Ethernet\.Interface\.(\d+)$/.exec(ref))) return val(dev, `${ref}.X_MIKROTIK_Name`) || val(dev, `${ref}.Name`) || `ether ${m[1]}`;
  if ((m = /^Device\.PPP\.Interface\.(\d+)$/.exec(ref))) return `pppoe ${m[1]}`;
  if ((m = /^Device\.X_MIKROTIK_Interface\.Generic\.(\d+)$/.exec(ref))) return val(dev, `${ref}.Name`) || ref;
  if ((m = /^Device\.(Ethernet\.Link|IP\.Interface)\.(\d+)$/.exec(ref))) return refName(dev, val(dev, `${ref}.LowerLayers`), depth + 1) || ref.replace('Device.', '');
  return ref.replace('Device.', '');
}

// 255.255.255.0 -> 24 (se a mascara nao for valida, devolve como veio)
function prefix(mask) {
  const o = String(mask || '').split('.').map(Number);
  if (o.length !== 4 || o.some((x) => !(x >= 0 && x <= 255))) return mask;
  const bits = o.map((x) => x.toString(2).padStart(8, '0')).join('');
  return /^1*0*$/.test(bits) ? String(bits.indexOf('0') === -1 ? 32 : bits.indexOf('0')) : mask;
}

function panel(dev) {
  const D = 'Device.DeviceInfo';
  const health = {
    cpu: num(val(dev, `${D}.ProcessStatus.CPUUsage`)),
    memTotalKiB: num(val(dev, `${D}.MemoryStatus.Total`)),
    memFreeKiB: num(val(dev, `${D}.MemoryStatus.Free`)),
    arch: val(dev, `${D}.X_MIKROTIK_ArchName`) || null,
    hardware: val(dev, `${D}.HardwareVersion`) || null,
    conntrack: num(val(dev, 'Device.Firewall.X_MIKROTIK_ConnTrack.TotalEntries')),
    readAt: ts(dev, `${D}.UpTime`),
  };
  const interfaces = instances(dev, 'Device.Ethernet.Interface').map((i) => {
    const b = `Device.Ethernet.Interface.${i}`; const s = `${b}.Stats`;
    return {
      index: Number(i), name: val(dev, `${b}.X_MIKROTIK_Name`) || val(dev, `${b}.Name`) || `ether ${i}`, comment: val(dev, `${b}.X_MIKROTIK_Comment`) || '',
      enable: val(dev, `${b}.Enable`) ?? null, status: val(dev, `${b}.Status`) || null, mac: val(dev, `${b}.MACAddress`) || null,
      speedMbps: num(val(dev, `${b}.CurrentBitRate`)), linkDowns: num(val(dev, `${b}.X_MIKROTIK_LinkDowns`)),
      rxBytes: num(val(dev, `${s}.BytesReceived`)), txBytes: num(val(dev, `${s}.BytesSent`)),
      rxPackets: num(val(dev, `${s}.PacketsReceived`)), txPackets: num(val(dev, `${s}.PacketsSent`)),
      rxErrors: num(val(dev, `${s}.ErrorsReceived`)), txErrors: num(val(dev, `${s}.ErrorsSent`)),
      rxDiscards: num(val(dev, `${s}.DiscardPacketsReceived`)), txDiscards: num(val(dev, `${s}.DiscardPacketsSent`)),
    };
  });
  const addresses = instances(dev, 'Device.IP.Interface').flatMap((i) => instances(dev, `Device.IP.Interface.${i}.IPv4Address`).map((j) => {
    const b = `Device.IP.Interface.${i}.IPv4Address.${j}`;
    return { iface: refName(dev, `Device.IP.Interface.${i}`), ip: val(dev, `${b}.IPAddress`) || null, mask: val(dev, `${b}.SubnetMask`) || null,
      type: val(dev, `${b}.AddressingType`) || null, status: val(dev, `${b}.Status`) || null };
  })).filter((a) => a.ip);
  const routes = instances(dev, 'Device.Routing.Router').flatMap((r) => instances(dev, `Device.Routing.Router.${r}.IPv4Forwarding`).map((j) => {
    const b = `Device.Routing.Router.${r}.IPv4Forwarding.${j}`;
    const dest = val(dev, `${b}.DestIPAddress`) || ''; const mask = val(dev, `${b}.DestSubnetMask`) || '';
    return { dest: dest ? `${dest}/${prefix(mask)}` : 'padrão (0.0.0.0/0)', gateway: val(dev, `${b}.GatewayIPAddress`) || null,
      iface: refName(dev, val(dev, `${b}.Interface`)), origin: (val(dev, `${b}.Origin`) || '').replace('X_MIKROTIK_', ''),
      status: val(dev, `${b}.Status`) || null, enable: val(dev, `${b}.Enable`) ?? null };
  }));
  const dhcpClients = instances(dev, 'Device.DHCPv4.Client').map((i) => {
    const b = `Device.DHCPv4.Client.${i}`;
    return { iface: refName(dev, val(dev, `${b}.Interface`)), enable: val(dev, `${b}.Enable`) ?? null, state: val(dev, `${b}.DHCPStatus`) || null,
      ip: val(dev, `${b}.IPAddress`) || null, mask: val(dev, `${b}.SubnetMask`) || null, gateway: val(dev, `${b}.IPRouters`) || null,
      dns: val(dev, `${b}.DNSServers`) || null, server: val(dev, `${b}.DHCPServer`) || null };
  });
  const dns = instances(dev, 'Device.DNS.Client.Server').map((i) => ({
    server: val(dev, `Device.DNS.Client.Server.${i}.DNSServer`) || null, type: val(dev, `Device.DNS.Client.Server.${i}.Type`) || null,
    status: val(dev, `Device.DNS.Client.Server.${i}.Status`) || null })).filter((d) => d.server);
  const hosts = instances(dev, 'Device.Hosts.Host').map((i) => {
    const b = `Device.Hosts.Host.${i}`;
    return { mac: val(dev, `${b}.PhysAddress`) || null, ip: val(dev, `${b}.IPAddress`) || null, hostname: val(dev, `${b}.HostName`) || null,
      port: refName(dev, val(dev, `${b}.Layer1Interface`)), dhcp: !!val(dev, `${b}.DHCPClient`) };
  });
  const dhcpPools = instances(dev, 'Device.DHCPv4.Server.Pool').map((p) => {
    const b = `Device.DHCPv4.Server.Pool.${p}`;
    return {
      iface: refName(dev, val(dev, `${b}.Interface`)), enable: val(dev, `${b}.Enable`) ?? null,
      range: [val(dev, `${b}.MinAddress`), val(dev, `${b}.MaxAddress`)].filter(Boolean).join(' – ') || null,
      gateway: val(dev, `${b}.IPRouters`) || null, dns: val(dev, `${b}.DNSServers`) || null, leaseTime: num(val(dev, `${b}.LeaseTime`)),
      leases: instances(dev, `${b}.Client`).flatMap((c) => instances(dev, `${b}.Client.${c}.IPv4Address`).map((a) => ({
        mac: val(dev, `${b}.Client.${c}.Chaddr`) || null, ip: val(dev, `${b}.Client.${c}.IPv4Address.${a}.IPAddress`) || null,
        expires: val(dev, `${b}.Client.${c}.IPv4Address.${a}.LeaseTimeRemaining`) || null }))),
      reservations: instances(dev, `${b}.StaticAddress`).map((s) => ({ mac: val(dev, `${b}.StaticAddress.${s}.Chaddr`) || null,
        ip: val(dev, `${b}.StaticAddress.${s}.Yiaddr`) || null, enable: val(dev, `${b}.StaticAddress.${s}.Enable`) ?? null })),
    };
  });
  return { health, interfaces, addresses, routes, dhcpClients, dns, hosts, dhcpPools };
}

// ---------- diagnosticos remotos (o roteador executa e o ACS le o resultado) ----------
const DIAG = {
  ping: { base: 'Device.IP.Diagnostics.IPPing',
    read: ['DiagnosticsState', 'Host', 'NumberOfRepetitions', 'SuccessCount', 'FailureCount', 'AverageResponseTime', 'MinimumResponseTime',
      'MaximumResponseTime', 'AverageResponseTimeDetailed', 'MinimumResponseTimeDetailed', 'MaximumResponseTimeDetailed'] },
  traceroute: { base: 'Device.IP.Diagnostics.TraceRoute', refresh: true },
  download: { base: 'Device.IP.Diagnostics.DownloadDiagnostics',
    read: ['DiagnosticsState', 'DownloadURL', 'NumberOfConnections', 'ROMTime', 'BOMTime', 'EOMTime', 'TestBytesReceived', 'TotalBytesReceived',
      'TCPOpenRequestTime', 'TCPOpenResponseTime'] },
  upload: { base: 'Device.IP.Diagnostics.UploadDiagnostics',
    read: ['DiagnosticsState', 'UploadURL', 'NumberOfConnections', 'TestFileLength', 'ROMTime', 'BOMTime', 'EOMTime', 'TestBytesSent', 'TotalBytesSent',
      'TCPOpenRequestTime', 'TCPOpenResponseTime'] },
};
const RE_HOST = /^(?:\d{1,3}(?:\.\d{1,3}){3}|(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,62}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,62}[A-Za-z0-9])?)*)$/;
const RE_URL = /^(?:http|ftp):\/\/[A-Za-z0-9.\-:@%_]+(?:\/[A-Za-z0-9._~\-/%?=&+]*)?$/;
function intIn(v, min, max, def, name) {
  if (v === undefined || v === null || v === '') return def;
  const n = Number(v); if (!Number.isInteger(n) || n < min || n > max) throw bad(`${name}: use um numero entre ${min} e ${max}`);
  return n;
}
// tempo TR-069 com microssegundos ("2026-12-09T00:05:51.123456Z") -> microssegundos desde 1970
function usTime(s) {
  const m = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d+))?Z?$/.exec(s || ''); if (!m) return null;
  const t = Date.parse(m[1] + 'Z'); if (!Number.isFinite(t) || t < 86400000) return null; // 0001-01-01 = vazio
  return t * 1000 + Number((m[2] || '').padEnd(6, '0').slice(0, 6));
}

async function startDiag(id, type, b) {
  const d = DIAG[type]; if (!d) throw bad('diagnostico desconhecido');
  const pv = [];
  const S = (n, v, t = 'xsd:string') => pv.push([`${d.base}.${n}`, v, t]);
  let detail;
  if (type === 'ping' || type === 'traceroute') {
    const host = String(b.host || '').trim();
    if (!RE_HOST.test(host)) throw bad('destino invalido: use um IP (ex.: 8.8.8.8) ou nome (ex.: google.com)');
    S('Host', host); S('Interface', '');
    if (type === 'ping') {
      S('NumberOfRepetitions', intIn(b.count, 1, 20, 4, 'quantidade'), 'xsd:unsignedInt');
      S('DataBlockSize', intIn(b.size, 8, 1472, 64, 'tamanho'), 'xsd:unsignedInt');
      S('Timeout', 2000, 'xsd:unsignedInt');
      detail = `ping ${host}`;
    } else {
      S('MaxHopCount', intIn(b.maxHops, 1, 30, 15, 'saltos'), 'xsd:unsignedInt');
      S('NumberOfTries', 3, 'xsd:unsignedInt'); S('Timeout', 2000, 'xsd:unsignedInt');
      detail = `traceroute ${host}`;
    }
  } else {
    const url = String(b.url || '').trim();
    if (!RE_URL.test(url) || url.length > 256) throw bad('URL invalida: use http://... ou ftp://...');
    S(type === 'download' ? 'DownloadURL' : 'UploadURL', url);
    S('NumberOfConnections', intIn(b.connections, 1, 4, 1, 'conexoes'), 'xsd:unsignedInt');
    if (type === 'upload') S('TestFileLength', intIn(b.bytes, 100000, 200000000, 10000000, 'tamanho do envio'), 'xsd:unsignedInt');
    detail = `${type} ${url}`;
  }
  S('DiagnosticsState', 'Requested');
  const res = await runTask(id, { name: 'setParameterValues', parameterValues: pv });
  logActivity({ device: id, action: 'diagnostico', detail, result: res.executed ? 'executada' : 'na fila' });
  return { ...res, type, startedAt: new Date().toISOString() };
}

// Pede ao roteador o estado atual do diagnostico e devolve o resultado. Se o equipamento nao atender,
// a tarefa de leitura e apagada da fila (nao acumula leituras para quando ele voltar).
async function pollDiag(id, type) {
  const d = DIAG[type]; if (!d) throw bad('diagnostico desconhecido');
  const task = d.refresh ? { name: 'refreshObject', objectName: d.base } : { name: 'getParameterValues', parameterNames: d.read.map((n) => `${d.base}.${n}`) };
  const r = await nbi('POST', `/devices/${enc(id)}/tasks`, { query: 'connection_request&timeout=10000', body: task });
  let reachable = r.status === 200;
  if (r.status === 202 && r.data && r.data._id) { await nbi('DELETE', `/tasks/${enc(r.data._id)}`); reachable = false; }
  else if (r.status !== 200) throw Object.assign(new Error(`NBI recusou a leitura (HTTP ${r.status})`), { http: 502 });
  const q = enc(JSON.stringify({ _id: id }));
  const dv = await nbi('GET', '/devices/', { query: `query=${q}&projection=${enc(d.base)}` });
  if (dv.status !== 200 || !Array.isArray(dv.data) || !dv.data.length) throw Object.assign(new Error('equipamento nao encontrado'), { http: 404 });
  return { reachable, ...diagResults(dv.data[0])[type] };
}

function diagResults(dev) {
  const v = (b, n) => val(dev, `${b}.${n}`);
  const ms = (detUs, plain) => { const a = num(detUs); if (a) return Math.round(a / 10) / 100; const p = num(plain); return p || null; };
  const P = DIAG.ping.base; const T = DIAG.traceroute.base; const DL = DIAG.download.base; const UL = DIAG.upload.base;
  const speed = (b, bytesName, urlName) => {
    const bom = usTime(v(b, 'BOMTime')); const eom = usTime(v(b, 'EOMTime')); const bytes = num(v(b, bytesName));
    const secs = bom && eom && eom > bom ? (eom - bom) / 1e6 : null;
    const tq = usTime(v(b, 'TCPOpenRequestTime')); const tr = usTime(v(b, 'TCPOpenResponseTime'));
    return { state: v(b, 'DiagnosticsState') || null, url: v(b, urlName) || null, connections: num(v(b, 'NumberOfConnections')),
      bytes, seconds: secs, mbps: secs && bytes ? Math.round((bytes * 8 / secs / 1e6) * 100) / 100 : null,
      tcpOpenMs: tq && tr && tr >= tq ? Math.round((tr - tq) / 100) / 10 : null, at: v(b, 'ROMTime') && usTime(v(b, 'ROMTime')) ? v(b, 'ROMTime') : null,
      readAt: ts(dev, `${b}.DiagnosticsState`) };
  };
  return {
    ping: { state: v(P, 'DiagnosticsState') || null, host: v(P, 'Host') || null, sent: num(v(P, 'NumberOfRepetitions')),
      success: num(v(P, 'SuccessCount')), failure: num(v(P, 'FailureCount')),
      avgMs: ms(v(P, 'AverageResponseTimeDetailed'), v(P, 'AverageResponseTime')),
      minMs: ms(v(P, 'MinimumResponseTimeDetailed'), v(P, 'MinimumResponseTime')),
      maxMs: ms(v(P, 'MaximumResponseTimeDetailed'), v(P, 'MaximumResponseTime')), readAt: ts(dev, `${P}.DiagnosticsState`) },
    traceroute: { state: v(T, 'DiagnosticsState') || null, host: v(T, 'Host') || null, readAt: ts(dev, `${T}.DiagnosticsState`),
      hops: instances(dev, `${T}.RouteHops`).map((i) => ({ n: Number(i), host: v(`${T}.RouteHops.${i}`, 'Host') || v(`${T}.RouteHops.${i}`, 'HostAddress') || null,
        rtt: String(v(`${T}.RouteHops.${i}`, 'RTTimes') || '').split(',').filter((x) => x !== '').map(Number), error: num(v(`${T}.RouteHops.${i}`, 'ErrorCode')) })) },
    download: speed(DL, 'TestBytesReceived', 'DownloadURL'),
    upload: speed(UL, 'TestBytesSent', 'UploadURL'),
  };
}

// ---------- alvo do teste de velocidade (sem senha: o roteador nao sabe se autenticar) ----------
const SPEED_MAX_MB = 200; const SPEED_MAX_PARALLEL = 8; let speedActive = 0;
const ZERO = Buffer.alloc(64 * 1024);
function speedDown(req, res, mb) {
  if (!(mb >= 1 && mb <= SPEED_MAX_MB)) return send(res, 400, { error: `tamanho entre 1 e ${SPEED_MAX_MB} MB` });
  if (speedActive >= SPEED_MAX_PARALLEL) return send(res, 503, { error: 'muitos testes ao mesmo tempo' });
  speedActive++; let left = mb * 1024 * 1024; let done = false;
  const end = () => { if (!done) { done = true; speedActive--; } };
  res.on('close', end);
  res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': left, 'Cache-Control': 'no-store' });
  if (req.method === 'HEAD') return res.end();
  const pump = () => {
    while (left > 0) {
      const chunk = left >= ZERO.length ? ZERO : ZERO.subarray(0, left); left -= chunk.length;
      if (!res.write(chunk)) return res.once('drain', pump);
    }
    res.end();
  };
  pump();
}
function speedUp(req, res) {
  if (speedActive >= SPEED_MAX_PARALLEL) { req.resume(); return send(res, 503, { error: 'muitos testes ao mesmo tempo' }); }
  speedActive++; let bytes = 0; let done = false; const t0 = Date.now();
  const end = () => { if (!done) { done = true; speedActive--; console.log(`speedtest up: ${req.socket.remoteAddress} enviou ${bytes} bytes em ${Date.now() - t0} ms`); } };
  req.on('data', (c) => { bytes += c.length; if (bytes > SPEED_MAX_MB * 1024 * 1024) { end(); req.destroy(); } });
  req.on('end', () => { end(); send(res, 200, { received: bytes }); });
  req.on('error', end); req.on('close', end);
}

// ---------- redirecionamento de portas (portmap.js) ----------
const pm = createPortmap({ nbi, enc, getDevice, node, val, instances, vendorOf, logActivity, faultOfTask, dropTask, dataDir: DATA_DIR });

// ---------- HTTP ----------
const SEC_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'",
};
function send(res, code, obj, extra = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...SEC_HEADERS, ...extra });
  res.end(body);
}
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/app.css': ['app.css', 'text/css; charset=utf-8'],
};
// PWA: manifest, service worker e icones sem senha (o navegador os busca sem credenciais; nao tem dado sensivel)
const PWA_FILES = {
  '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json; charset=utf-8'],
  '/sw.js': ['sw.js', 'text/javascript; charset=utf-8'],
  '/icons/icon-192.png': ['icons/icon-192.png', 'image/png'],
  '/icons/icon-512.png': ['icons/icon-512.png', 'image/png'],
  '/icons/icon-maskable-512.png': ['icons/icon-maskable-512.png', 'image/png'],
  '/icons/apple-touch-icon.png': ['icons/apple-touch-icon.png', 'image/png'],
};
const MAGIC_FILES = { '/magic.js': ['magic.js', 'text/javascript; charset=utf-8'], '/magic.css': ['magic.css', 'text/css; charset=utf-8'] };
function sendFile(res, file, type, extra = {}) {
  try {
    const data = fs.readFileSync(path.join(PUBLIC, file));
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache', ...SEC_HEADERS, ...extra });
    return res.end(data);
  } catch { return send(res, 404, { error: 'arquivo ausente' }); }
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > 16 * 1024) { reject(bad('corpo muito grande')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(bad('JSON invalido')); }
    });
    req.on('error', reject);
  });
}
// cliente: so estas rotas (e so em equipamento que tenha a tag dele)
function clientMayUse(method, sub) {
  if (!sub) return method === 'GET';
  return (method === 'POST' && sub === 'refresh') ||
    (method === 'PUT' && (sub === 'wifi' || sub === 'wifi-radio')) ||
    (sub === 'portmap' && ['GET', 'POST', 'PUT', 'DELETE'].includes(method));
}
// O que o cliente enxerga: so o basico (sem fabricante, serial, versao, tags, falhas do ACS, tarefas, rotas, hosts etc.)
function clientListItem(d) {
  return { id: d.id, identity: d.identity, model: d.model, online: d.online, ageSec: d.ageSec, tags: [], vendor: { features: [] } };
}
function clientDetail(d) {
  return {
    ...clientListItem(d), supported: d.supported, uptime: d.uptime, wifi: d.wifi, portmap: d.portmap,
    health: { readAt: d.health && d.health.readAt },
    // trafego: contadores das interfaces IP (LAN, PPPoE...); se o equipamento nao tiver, usa as portas Ethernet
    traffic: (d.ipTraffic && d.ipTraffic.length ? d.ipTraffic : (d.interfaces || []).filter((i) => i.rxBytes != null || i.txBytes != null)
      .map((i) => ({ name: i.name, status: i.enable === false ? 'Disabled' : i.status, rxBytes: i.rxBytes, txBytes: i.txBytes }))),
    ips: [], ppp: [], links: [], faults: [], pendingTasks: [], // listas vazias: a tela monta cartoes que as leem
  };
}
const forbidden = () => Object.assign(new Error('sem permissao'), { http: 403 });
async function clientOwns(user, id) {
  let dev; try { dev = await getDevice(id); } catch (e) { if (e.http === 404) throw forbidden(); throw e; }
  if (!user.tag || !(dev._tags || []).includes(user.tag)) throw forbidden();
}

async function handle(req, res) {
  // alvo do teste de velocidade: sem senha (o roteador baixa/envia direto), tamanho e paralelismo limitados
  const sp = /^\/speedtest\/(down\/(\d{1,3})|up)$/.exec((req.url || '').split('?')[0]);
  if (sp) {
    if (sp[2] && (req.method === 'GET' || req.method === 'HEAD')) return speedDown(req, res, Number(sp[2]));
    if (!sp[2] && (req.method === 'PUT' || req.method === 'POST')) return speedUp(req, res);
    return send(res, 405, { error: 'metodo nao permitido' });
  }
  const rq = /^\/report\/pppoe-monitor\/([^/?]+)$/.exec((req.url || '').split('?')[0]);
  if (rq) {
    const rid = decodeURIComponent(rq[1]);
    if (!RE_ID.test(rid)) return send(res, 400, { error: 'id invalido' });
    return receivePppoeProbe(req, res, rid);
  }
  const rk = /^\/report\/packages\/([^/?]+)$/.exec((req.url || '').split('?')[0]);
  if (rk) {
    const rid = decodeURIComponent(rk[1]);
    if (!RE_ID.test(rid)) return send(res, 400, { error: 'id invalido' });
    return receivePackages(req, res, rid);
  }
  const rp = /^\/report\/pppoe\/([^/?]+)$/.exec((req.url || '').split('?')[0]);
  if (rp) {
    const rid = decodeURIComponent(rp[1]);
    if (!RE_ID.test(rid)) return send(res, 400, { error: 'id invalido' });
    return receivePppoeReport(req, res, rid);
  }
  // WhatsApp (GOWA -> servidor): assinado com GOWA_WEBHOOK_SECRET; sem login
  const rawPath = (req.url || '').split('?')[0];
  if (rawPath === '/hook/whatsapp') {
    if (req.method !== 'POST') return send(res, 405, { error: 'metodo nao permitido' });
    return wa.handleWebhook(req, res);
  }
  // link magico: pagina publica (o codigo no endereco e a autorizacao; vale 15 min e 1 uso)
  const mg = /^\/m\/([A-Za-z0-9_-]{20,64})$/.exec(rawPath);
  if (mg && req.method === 'GET') return sendFile(res, 'magic.html', 'text/html; charset=utf-8', { 'Cache-Control': 'no-store' });
  if (req.method === 'GET' && MAGIC_FILES[rawPath]) return sendFile(res, ...MAGIC_FILES[rawPath]);
  const ma = /^\/magic\/api\/([A-Za-z0-9_-]{20,64})$/.exec(rawPath);
  if (ma) {
    if (req.method === 'GET') return send(res, 200, await wa.magicInfo(ma[1]));
    if (req.method === 'POST') {
      const origin = req.headers.origin;
      if (origin) { let ok = false; try { ok = new URL(origin).host === req.headers.host; } catch { /* origem invalida */ } if (!ok) return send(res, 403, { error: 'origem nao permitida' }); }
      if (!/^application\/json/i.test(req.headers['content-type'] || '')) return send(res, 415, { error: 'use application/json' });
      const r = await wa.magicApply(ma[1], await readBody(req));
      return send(res, r.ok ? 200 : 409, r.ok ? r : { error: r.error });
    }
    return send(res, 405, { error: 'metodo nao permitido' });
  }
  const pwa = (req.method === 'GET' || req.method === 'HEAD') && PWA_FILES[(req.url || '').split('?')[0]];
  if (pwa) {
    try {
      const data = fs.readFileSync(path.join(PUBLIC, pwa[0]));
      res.writeHead(200, { 'Content-Type': pwa[1], 'Cache-Control': 'no-cache', 'Service-Worker-Allowed': '/', ...SEC_HEADERS });
      return res.end(req.method === 'HEAD' ? undefined : data);
    } catch { return send(res, 404, { error: 'arquivo ausente' }); }
  }
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  const mutating = req.method !== 'GET' && req.method !== 'HEAD';
  const ip = req.socket.remoteAddress || '';

  if (req.method === 'GET' && STATIC[p]) { // a casca da pagina e publica (sem dados); quem pede a senha e a /api
    const [file, type] = STATIC[p];
    try {
      const data = fs.readFileSync(path.join(PUBLIC, file));
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache', ...SEC_HEADERS });
      return res.end(data);
    } catch { return send(res, 404, { error: 'arquivo ausente' }); }
  }

  if (mutating) {
    const origin = req.headers.origin;
    if (origin) { let ok = false; try { ok = new URL(origin).host === req.headers.host; } catch { /* origem invalida */ } if (!ok) return send(res, 403, { error: 'origem nao permitida' }); }
    const isFwUp = req.method === 'PUT' && /^\/api\/firmware\/[^/]+$/.test(p);
    if (!isFwUp && !/^application\/json/i.test(req.headers['content-type'] || '') && req.method !== 'DELETE') return send(res, 415, { error: 'use application/json' });
  }

  if (!p.startsWith('/api/')) return send(res, 404, { error: 'nao encontrado' });

  if (req.method === 'POST' && p === '/api/login') {
    const b = await readBody(req);
    const r = auth.login(b.username, b.password, ip);
    return send(res, 200, { user: r.user }, { 'Set-Cookie': r.setCookie });
  }
  if (req.method === 'POST' && p === '/api/logout') return send(res, 200, { ok: true }, { 'Set-Cookie': auth.logoutCookie() });
  const user = auth.userFromRequest(req);
  if (!user) return send(res, 401, { error: 'login necessario' });
  const admin = user.role === 'admin';
  if (req.method === 'GET' && p === '/api/me') return send(res, 200, { user: auth.pub(user) });

  if (!admin) { // cliente: leitura/ajuste so do(s) equipamento(s) com a tag dele
    if (req.method === 'GET' && p === '/api/health') return send(res, 200, { app: 'tr069-lab-web', version: VERSION, nbiOk: true });
    if (req.method === 'GET' && p === '/api/settings') return send(res, 200, { settings: Object.fromEntries(Object.keys(SETTINGS_RULES).map((k) => [k, settings[k]])), rules: SETTINGS_RULES, defaults: SETTINGS_DEFAULT });
    if (req.method === 'GET' && p === '/api/devices') return send(res, 200, { devices: (await listDevices()).filter((d) => user.tag && d.tags.includes(user.tag)).map(clientListItem) });
    const cm = /^\/api\/devices\/([^/]+)(?:\/([a-z-]+)(?:\/[^/]+)?)?$/.exec(p);
    if (!cm || !clientMayUse(req.method, cm[2])) throw forbidden();
    const cid = decodeURIComponent(cm[1]);
    if (!RE_ID.test(cid)) return send(res, 400, { error: 'id invalido' });
    await clientOwns(user, cid);
  } else if (p.startsWith('/api/users')) {
    const um = /^\/api\/users(?:\/([^/]+))?$/.exec(p);
    if (!um) return send(res, 404, { error: 'rota nao encontrada' });
    const name = um[1] && decodeURIComponent(um[1]);
    if (req.method === 'GET' && !name) return send(res, 200, { users: auth.list() });
    if (req.method === 'POST' && !name) { const u = auth.create(await readBody(req)); logActivity({ device: '-', action: 'usuario-criar', detail: `${u.username} (${u.role})`, result: 'ok' }); return send(res, 200, { user: u }); }
    if (req.method === 'PUT' && name) { const u = auth.update(name, await readBody(req)); logActivity({ device: '-', action: 'usuario-alterar', detail: u.username, result: 'ok' }); return send(res, 200, { user: u }); }
    if (req.method === 'DELETE' && name) { const r = auth.remove(name, user.username); logActivity({ device: '-', action: 'usuario-apagar', detail: r.username, result: 'ok' }); return send(res, 200, r); }
    return send(res, 405, { error: 'metodo nao permitido' });
  }

  if (req.method === 'GET' && p === '/api/health') {
    let nbiOk = false; let nbiMsg = '';
    try { const r = await nbi('GET', '/devices/', { query: 'projection=_id&limit=1' }); nbiOk = r.status === 200; if (!nbiOk) nbiMsg = `HTTP ${r.status}`; } catch (e) { nbiMsg = e.message; }
    return send(res, 200, { app: 'tr069-lab-web', version: VERSION, nbi: nbiBase(), nbiOk, nbiMsg, onlineSeconds: settings.offlineAfterSeconds, authRequired: true });
  }
  if (req.method === 'GET' && p === '/api/devices') return send(res, 200, { devices: await listDevices() });
  if (req.method === 'GET' && p === '/api/settings') return send(res, 200, { settings, rules: SETTINGS_RULES, defaults: SETTINGS_DEFAULT, acsDefaultPort: ACS_DEFAULT_PORT });
  if (req.method === 'POST' && p === '/api/acs/test') return send(res, 200, await testAcs(await readBody(req)));
  if (req.method === 'PUT' && p === '/api/settings') {
    const b = await readBody(req);
    if (acsTarget(b, settings).changed) {
      const t = await testAcs(b);
      if (!t.ok) throw bad('Servidor TR-069 nao validado: ' + t.checks.filter((c) => !c.ok).map((c) => `${c.name}: ${c.msg}`).join('; '));
    }
    return send(res, 200, { settings: saveSettings(b), nbi: nbiBase() });
  }
  if (req.method === 'GET' && p === '/api/activity') return send(res, 200, { activity: activity.slice(-100).reverse() });

  if (req.method === 'GET' && p === '/api/firmware') return send(res, 200, { firmware: fwList(), maxBytes: FW_MAX_BYTES });
  if (req.method === 'GET' && p === '/api/firmware-jobs') return send(res, 200, { jobs: await firmwareJobs() });
  if (req.method === 'POST' && p === '/api/firmware-inspect') {
    const ids = (await readBody(req)).devices;
    if (!Array.isArray(ids) || !ids.length || ids.length > 50 || !ids.every((i) => typeof i === 'string' && RE_ID.test(i))) throw bad('escolha de 1 a 50 equipamentos');
    for (const i of new Set(ids)) await requireFeature(i, 'firmware');
    return send(res, 200, { results: await Promise.all([...new Set(ids)].map((i) => probePackages(i, 0))) });
  }
  const fm = /^\/api\/firmware\/([^/]+)(?:\/(apply))?$/.exec(p);
  if (fm) {
    const fname = decodeURIComponent(fm[1]);
    if (req.method === 'PUT' && !fm[2]) return receiveFirmware(req, res, fname);
    if (req.method === 'DELETE' && !fm[2]) return send(res, 200, await deleteFirmware(fname));
    if (req.method === 'POST' && fm[2] === 'apply') return send(res, 200, { job: await applyFirmware(fname, (await readBody(req)).devices, req.headers.host) });
  }

  let m = /^\/api\/devices\/([^/]+)(?:\/([a-z-]+)(?:\/([^/]+))?)?$/.exec(p);
  if (m) {
    const id = decodeURIComponent(m[1]); const sub = m[2]; const arg = m[3] ? decodeURIComponent(m[3]) : undefined;
    if (!RE_ID.test(id)) return send(res, 400, { error: 'id invalido' });
    if (req.method === 'GET' && !sub) { const dd = await deviceDetail(id); return send(res, 200, admin ? dd : clientDetail(dd)); }
    if (req.method === 'DELETE' && !sub) return send(res, 200, await removeDevice(id));
    const FEAT = { identity: 'identity', pppoe: 'pppoeClient', 'pppoe-active': 'pppoeServer', 'pppoe-history': 'pppoeServer', 'pppoe-monitor': 'pppoeServer' };
    if (FEAT[sub]) await requireFeature(id, FEAT[sub]);
    if (req.method === 'POST' && sub === 'identity') return send(res, 200, await setIdentity(id, (await readBody(req)).name));
    if (req.method === 'POST' && sub === 'refresh') return send(res, 200, await refresh(id, { auto: (await readBody(req)).auto === true }));
    if (req.method === 'PUT' && sub === 'wifi-radio' && arg) return send(res, 200, await setWifiRadio(id, arg, await readBody(req)));
    if (req.method === 'PUT' && sub === 'wifi' && arg) return send(res, 200, await setWifi(id, arg, await readBody(req)));
    if (sub === 'portmap' && !arg) {
      const who = `site: ${user.username}`;
      if (req.method === 'GET') return send(res, 200, await pm.list(id, { read: url.searchParams.get('fresh') === '1' }));
      if (req.method === 'POST') return send(res, 200, await pm.create(id, (await readBody(req)).rule, who));
      if (req.method === 'PUT') { const b = await readBody(req); return send(res, 200, await pm.update(id, b.orig, b.rule, who)); }
      if (req.method === 'DELETE') return send(res, 200, await pm.remove(id, (await readBody(req)).orig, who));
    }
    if (req.method === 'PUT' && sub === 'pppoe') return send(res, 200, await applyPppoe(id, await readBody(req)));
    if (req.method === 'GET' && sub === 'pppoe-active') { const dv = summarize(await getDevice(id)); return send(res, 200, { installed: pppoeMonitorInstalled(id, dv.online), report: loadPppoeActive(id) || null }); }
    if (req.method === 'GET' && sub === 'pppoe-history') { const q = new URL(req.url, 'http://x').searchParams; const us = q.get('user') || ''; if (!us || us.length > 64) return send(res, 400, { error: 'usuario invalido' }); return send(res, 200, pppoeHistory(id, us, q.get('range') || '1h')); }
    if (req.method === 'POST' && sub === 'pppoe-monitor') return send(res, 200, await installPppoeMonitor(id));
    if (req.method === 'DELETE' && sub === 'pppoe') return send(res, 200, await removePppoe(id));
    if (req.method === 'POST' && sub === 'diag' && arg) return send(res, 200, await startDiag(id, arg, await readBody(req)));
    if (req.method === 'GET' && sub === 'diag' && arg) return send(res, 200, await pollDiag(id, arg));
    if (req.method === 'POST' && sub === 'tags') return send(res, 200, await addTag(id, (await readBody(req)).tag));
    if (req.method === 'DELETE' && sub === 'tags' && arg) return send(res, 200, await delTag(id, arg));
  }
  return send(res, 404, { error: 'rota nao encontrada' });
}

if (!process.env.MAGIC_BASE) process.env.MAGIC_BASE = REPORT_BASE; // links do WhatsApp: mesmo endereco da interface
const wa = createWhatsApp({ auth, logActivity, dataDir: DATA_DIR, devicesOf: devicesOfTag, deviceWifi, applyWifi: applyWifiBatch, portmap: pm });

const server = http.createServer((req, res) => {
  handle(req, res).catch((e) => {
    const code = e.http || 500;
    if (code === 500) console.error('erro interno:', e);
    if (!res.headersSent) send(res, code, { error: code === 500 ? 'erro interno' : e.message });
  });
});
server.listen(PORT, HOST, () => console.log(`tr069-lab-web ${VERSION} em http://${HOST}:${PORT}  (NBI ${nbiBase()})`));
