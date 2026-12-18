'use strict';
/*
 * Redirecionamento de portas por TR-069 (roteadores genericos: Mercusys/TP-Link e TR-181 padrao; MikroTik fica de fora).
 * Dois formatos de tabela no roteador:
 *   tp  : Device.X_TP_PortMapping.{i} (MR60X). Tabela que cresce: AddObject cria, DeleteObject apaga. Sem campo de nome
 *         (o nome fica guardado aqui em data/portmap-<id>.json, pela chave protocolo/porta externa).
 *   nat : Device.NAT.PortMapping.{i} (TR-181; AC12G). Se o objeto nao aceita AddObject, usa vagas fixas: vaga livre =
 *         desligada e porta externa 0; apagar = zerar a vaga. Nome em Description (e X_TP_ServiceName, se existir).
 * Armadilhas (testadas no MR60X em 18/12):
 *   - o roteador informa Writable=false no objeto e nas instancias; o GenieACS entao DESCARTA AddObject/DeleteObject sem
 *     erro. Marcamos _writable=true no MongoDB do GenieACS logo antes da tarefa (o roteador aceita de fato).
 *   - o MR60X RENUMERA as instancias: toda alteracao rele a tabela na hora e acha a regra pelo conteudo.
 *   - protocolo aceito: TCP, UDP, ALL (= ambos). Porta 0/acima de 65535 e IP invalido sao recusados pelo roteador,
 *     mas IP fora da LAN e aceito: a validacao da LAN e feita aqui.
 */
const fs = require('fs');
const path = require('path');

const LAYOUTS = {
  tp: { base: 'Device.X_TP_PortMapping', f: { en: 'PortMappingEnabled', proto: 'PortMappingProtocol', ext: 'ExternalPort', int: 'InternalPort', ip: 'InternalClient' }, names: [], max: 32 },
  nat: { base: 'Device.NAT.PortMapping', f: { en: 'Enable', proto: 'Protocol', ext: 'ExternalPort', int: 'InternalPort', ip: 'InternalClient' },
    names: ['Description', 'X_TP_ServiceName'], extEnd: 'X_TP_ExternalPortEnd', intEnd: 'X_TP_InternalPortEnd', max: 32 },
};
const PROTO_TEXT = { TCP: 'TCP', UDP: 'UDP', ALL: 'TCP e UDP' };
const NAME_MAX = 32;

module.exports = function createPortmap({ nbi, enc, getDevice, node, val, instances, vendorOf, logActivity, faultOfTask, dropTask, dataDir }) {
  // ---------- banco do GenieACS (so para marcar o objeto como gravavel) ----------
  let mongo = null;
  async function devicesColl() {
    if (!mongo) {
      let mod;
      // driver: MONGODB_MODULE, o instalado com "npm install" (dependencia opcional) ou o que vem com o GenieACS
      for (const m of [process.env.MONGODB_MODULE, 'mongodb', '/usr/local/lib/node_modules/genieacs/node_modules/mongodb', '/usr/lib/node_modules/genieacs/node_modules/mongodb']) {
        if (!m) continue;
        try { mod = require(m); break; } catch { /* tenta o proximo */ }
      }
      if (!mod) throw Object.assign(new Error('sem acesso ao banco do GenieACS (driver mongodb não encontrado)'), { http: 500 });
      mongo = new mod.MongoClient(process.env.GENIEACS_MONGODB_URL || 'mongodb://127.0.0.1:27017/genieacs', { serverSelectionTimeoutMS: 5000 });
      await mongo.connect().catch((e) => { mongo = null; throw e; });
    }
    return mongo.db().collection('devices');
  }
  async function markWritable(id, p) {
    const r = await (await devicesColl()).updateOne({ _id: id }, { $set: { [`${p}._writable`]: true } });
    if (!r.matchedCount) throw Object.assign(new Error('equipamento não encontrado no banco do GenieACS'), { http: 404 });
  }

  // ---------- nomes guardados aqui (formato tp nao tem campo de nome) ----------
  const namesFile = (id) => path.join(dataDir, `portmap-${id.replace(/[^A-Za-z0-9._-]/g, '_')}.json`);
  const loadNames = (id) => { try { return JSON.parse(fs.readFileSync(namesFile(id), 'utf8')).names || {}; } catch { return {}; } };
  const saveNames = (id, names) => { try { fs.writeFileSync(namesFile(id) + '.tmp', JSON.stringify({ names }, null, 1)); fs.renameSync(namesFile(id) + '.tmp', namesFile(id)); } catch (e) { console.error('portmap: nomes sem disco:', e.message); } };
  const nameKey = (r) => `${r.protocol}/${r.externalPort}`;

  // ---------- leitura ----------
  function layoutOf(dev) {
    if (vendorOf(dev).key === 'mikrotik') return null; // MikroTik: NAT pelo firewall proprio, fora deste recurso
    for (const [k, L] of Object.entries(LAYOUTS)) if (node(dev, L.base) !== undefined) return { key: k, ...L };
    return null;
  }
  const num = (v) => (v === undefined || v === null || v === '' ? null : Number.isFinite(Number(v)) ? Number(v) : null);
  function canonProto(v) {
    const s = String(v || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase().replace(/\s+/g, '');
    if (s === 'TCP' || s === 'UDP') return s;
    if (['ALL', 'AMBOS', 'AMBAS', 'BOTH', 'TCP/UDP', 'TCP+UDP', 'TCPUDP', 'TCP&UDP', 'UDP/TCP', 'TCPEUDP'].includes(s)) return 'ALL';
    return null;
  }
  function rowsOf(dev, L) {
    return instances(dev, L.base).map((i) => {
      const b = `${L.base}.${i}`; const g = (k) => val(dev, `${b}.${k}`);
      const nm = L.names.map((k) => g(k)).find((x) => typeof x === 'string' && x.trim());
      return {
        i, enabled: g(L.f.en) === true, protocol: canonProto(g(L.f.proto)) || String(g(L.f.proto) || ''),
        externalPort: num(g(L.f.ext)), internalPort: num(g(L.f.int)), internalClient: String(g(L.f.ip) || ''),
        extEnd: L.extEnd ? num(g(L.extEnd)) : null, intEnd: L.intEnd ? num(g(L.intEnd)) : null, routerName: nm ? nm.trim() : null,
      };
    });
  }
  const isFree = (r) => !r.enabled && !r.externalPort && (!r.internalClient || r.internalClient === '0.0.0.0');
  const sig = (r) => [r.protocol, r.externalPort, r.internalClient, r.internalPort, r.enabled].join('|');

  // LAN do roteador: interface do servidor DHCP (Pool.1) -> IP e mascara; sem isso, a interface chamada LAN
  const ip2n = (ip) => ip.split('.').reduce((a, o) => a * 256 + Number(o), 0);
  const n2ip = (n) => [24, 16, 8, 0].map((s) => Math.floor(n / 2 ** s) % 256).join('.');
  const RE_IP = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
  function lanOf(dev) {
    const cands = [];
    const m = /IP\.Interface\.(\d+)/.exec(val(dev, 'Device.DHCPv4.Server.Pool.1.Interface') || '');
    if (m) cands.push(m[1]);
    for (const i of instances(dev, 'Device.IP.Interface')) if (/^lan/i.test(val(dev, `Device.IP.Interface.${i}.Name`) || '')) cands.push(i);
    for (const i of cands) {
      const ip = val(dev, `Device.IP.Interface.${i}.IPv4Address.1.IPAddress`); const mask = val(dev, `Device.IP.Interface.${i}.IPv4Address.1.SubnetMask`);
      if (!RE_IP.test(ip || '') || !RE_IP.test(mask || '') || ip === '0.0.0.0') continue;
      const mn = ip2n(mask); const bits = mn.toString(2).replace(/0+$/, '').length;
      if (bits < 8 || bits > 30) continue;
      const net = Math.floor(ip2n(ip) / 2 ** (32 - bits)) * 2 ** (32 - bits);
      const lastN = net + 2 ** (32 - bits) - 2; const ipN = ip2n(ip);
      // faixa sugerida sem o IP do roteador (normalmente .1 ou o ultimo)
      return { ip, mask, prefix: bits, network: n2ip(net), cidr: `${n2ip(net)}/${bits}`, first: n2ip(ipN === net + 1 ? net + 2 : net + 1), last: n2ip(ipN === lastN ? lastN - 1 : lastN) };
    }
    return null;
  }
  function isPrivate(ip) { const n = ip.split('.').map(Number); return n[0] === 10 || (n[0] === 172 && n[1] >= 16 && n[1] <= 31) || (n[0] === 192 && n[1] === 168); }

  function view(id, dev, L) {
    const names = loadNames(id);
    const rows = rowsOf(dev, L).filter((r) => !isFree(r));
    const first = rows[0] || rowsOf(dev, L)[0];
    const readAt = first ? (node(dev, `${L.base}.${first.i}.${L.f.ext}`) || {})._timestamp || null : null;
    const objW = !!(node(dev, L.base) || {})._writable;
    const slots = L.key === 'nat' && !objW ? instances(dev, L.base).length : null;
    return {
      supported: true, layout: L.key, lan: lanOf(dev), readAt, maxRules: slots || L.max,
      rules: rows.map((r) => ({
        protocol: r.protocol, protocolText: PROTO_TEXT[r.protocol] || r.protocol, externalPort: r.externalPort, internalPort: r.internalPort,
        internalClient: r.internalClient, enabled: r.enabled, name: r.routerName || names[nameKey(r)] || null,
        externalRange: r.extEnd && r.extEnd > r.externalPort ? `${r.externalPort}-${r.extEnd}` : null,
        internalRange: r.intEnd && r.intEnd > r.internalPort ? `${r.internalPort}-${r.intEnd}` : null,
      })).sort((a, b) => a.externalPort - b.externalPort),
    };
  }

  // ---------- tarefas (cada uma = 1 sessao; nada fica na fila) ----------
  async function exec(id, task, what) {
    const r = await nbi('POST', `/devices/${enc(id)}/tasks`, { query: 'connection_request&timeout=25000', body: task });
    if (r.status === 200) return;
    const tid = r.data && r.data._id;
    if (r.status === 202) {
      const f = tid ? await faultOfTask(id, tid) : null;
      if (tid) await dropTask(id, tid);
      if (f) throw Object.assign(new Error(`o roteador recusou ${what} (${f.code || ''} ${String(f.message || '').slice(0, 100)})`.replace(/\s+\)/, ')')), { http: 409, router: true });
      throw Object.assign(new Error('o roteador não respondeu agora; tente de novo em alguns minutos'), { http: 503, router: true });
    }
    throw Object.assign(new Error(`o ACS recusou a tarefa (HTTP ${r.status})`), { http: 502 });
  }
  async function fresh(id, base) {
    await exec(id, { name: 'refreshObject', objectName: base }, 'a leitura');
    return getDevice(id);
  }
  async function current(id, { read }) {
    let dev = await getDevice(id);
    const L = layoutOf(dev);
    if (!L) throw Object.assign(new Error('este equipamento não tem redirecionamento de portas por TR-069'), { http: 409 });
    if (read) dev = await fresh(id, L.base);
    return { dev, L };
  }

  // ---------- validacao ----------
  const bad = (m) => Object.assign(new Error(m), { http: 400 });
  function port(v, what) {
    const n = typeof v === 'string' && /^\s*\d{1,5}\s*$/.test(v) ? Number(v) : v;
    if (!Number.isInteger(n) || n < 1 || n > 65535) throw bad(`${what}: use um número de 1 a 65535`);
    return n;
  }
  function validate(b, lan) {
    if (!b || typeof b !== 'object') throw bad('dados da regra ausentes');
    const protocol = canonProto(b.protocol);
    if (!protocol) throw bad('protocolo: use TCP, UDP ou AMBOS');
    const ip = String(b.internalClient || '').trim();
    if (!RE_IP.test(ip)) throw bad(`IP do aparelho inválido: "${ip.slice(0, 20)}" (exemplo: ${lan ? lan.first.replace(/\.\d+$/, '.10') : '192.168.0.10'})`);
    if (lan) {
      const net = ip2n(lan.network); const size = 2 ** (32 - lan.prefix); const n = ip2n(ip);
      if (n < net || n >= net + size) throw bad(`o IP ${ip} não é da rede do roteador (${lan.cidr}); use um IP entre ${lan.first} e ${lan.last}`);
      if (n === net || n === net + size - 1) throw bad(`o IP ${ip} é o endereço da rede/broadcast; use um IP de aparelho`);
      if (ip === lan.ip) throw bad(`o IP ${ip} é o próprio roteador; use o IP do aparelho`);
    } else if (!isPrivate(ip)) throw bad(`o IP ${ip} não é de rede interna`);
    const externalPort = port(b.externalPort, 'porta externa');
    const internalPort = b.internalPort === undefined || b.internalPort === null || b.internalPort === '' ? externalPort : port(b.internalPort, 'porta interna');
    let name = b.name === undefined || b.name === null ? '' : String(b.name).trim();
    if (name.length > NAME_MAX) throw bad(`nome: até ${NAME_MAX} caracteres`);
    if (/[\u0000-\u001f\u007f<>"]/.test(name)) throw bad('nome com caracteres inválidos');
    const enabled = b.enabled === undefined ? true : b.enabled;
    if (typeof enabled !== 'boolean') throw bad('ativo deve ser verdadeiro ou falso');
    return { protocol, internalClient: ip, externalPort, internalPort, enabled, name };
  }
  const protoOverlap = (a, b) => a === b || a === 'ALL' || b === 'ALL';
  function checkOverlap(rows, rule, skip) {
    for (const r of rows) {
      if (r === skip || isFree(r)) continue;
      const end = r.extEnd && r.extEnd > r.externalPort ? r.extEnd : r.externalPort;
      if (rule.externalPort >= r.externalPort && rule.externalPort <= end && protoOverlap(rule.protocol, r.protocol)) {
        throw Object.assign(new Error(`a porta externa ${rule.externalPort} (${PROTO_TEXT[rule.protocol]}) já está em uso por outra regra (→ ${r.internalClient}:${r.internalPort})`), { http: 409 });
      }
    }
  }
  function findOrig(rows, orig) {
    if (!orig || typeof orig !== 'object') throw bad('regra original ausente');
    const p = canonProto(orig.protocol);
    const hit = rows.filter((r) => !isFree(r) && r.protocol === p && r.externalPort === Number(orig.externalPort) &&
      r.internalClient === String(orig.internalClient) && r.internalPort === Number(orig.internalPort));
    if (hit.length !== 1) throw Object.assign(new Error('essa regra mudou no roteador (ou não existe mais); atualize a lista e tente de novo'), { http: 409 });
    return hit[0];
  }

  function pvFor(dev, L, i, rule, cur) {
    const b = `${L.base}.${i}`; const pv = [];
    const t = (k, def) => (node(dev, `${b}.${k}`) || {})._type || def;
    const put = (k, v, def) => { if (!cur || cur[k] !== v) pv.push([`${b}.${L.f[k] || k}`, v, t(L.f[k] || k, def)]); };
    put('ext', rule.externalPort, 'xsd:unsignedInt'); put('int', rule.internalPort, 'xsd:unsignedInt');
    put('ip', rule.internalClient, 'xsd:string'); put('proto', rule.protocol, 'xsd:string'); put('en', rule.enabled, 'xsd:boolean');
    if (rule.name !== undefined) {
      for (const k of L.names) {
        const nd = node(dev, `${b}.${k}`);
        if (nd && nd._writable && (cur ? (cur.routerName || '') !== rule.name : true)) pv.push([`${b}.${k}`, rule.name, nd._type || 'xsd:string']);
      }
    }
    return pv;
  }
  const curOf = (r) => ({ ext: r.externalPort, int: r.internalPort, ip: r.internalClient, proto: r.protocol, en: r.enabled, routerName: r.routerName });
  const same = (r, rule) => r.protocol === rule.protocol && r.externalPort === rule.externalPort && r.internalClient === rule.internalClient &&
    r.internalPort === rule.internalPort && r.enabled === rule.enabled;
  const describe = (r) => `${PROTO_TEXT[r.protocol] || r.protocol} ${r.externalPort} → ${r.internalClient}:${r.internalPort}${r.enabled ? '' : ' (desativada)'}${r.name ? ` "${r.name}"` : ''}`;

  // ---------- uma alteracao por equipamento por vez ----------
  const busy = new Set();
  async function locked(id, fn) {
    if (busy.has(id)) throw Object.assign(new Error('já há uma alteração de portas em andamento neste equipamento; aguarde'), { http: 409 });
    busy.add(id);
    try { return await fn(); } finally { busy.delete(id); }
  }
  function done(id, who, action, rule, dev, L, ok = true) {
    logActivity({ device: id, action: 'portas', detail: `${action}: ${describe(rule)} (${who})`, result: ok ? 'executada' : 'executada, mas a releitura não confere' });
    if (!ok) throw Object.assign(new Error('o roteador aceitou, mas a regra lida de volta não confere; confira a lista'), { http: 409 });
    return { ok: true, rule: describe(rule), ...view(id, dev, L) };
  }

  async function list(id, { read = false } = {}) {
    const { dev, L } = await current(id, { read });
    return view(id, dev, L);
  }

  async function create(id, body, who) {
    return locked(id, async () => {
      const { dev, L } = await current(id, { read: true });
      const rule = validate(body, lanOf(dev));
      const rows = rowsOf(dev, L);
      checkOverlap(rows, rule);
      const used = rows.filter((r) => !isFree(r)).length;
      const dynamic = L.key === 'tp' || !!(node(dev, L.base) || {})._writable;
      let i;
      if (dynamic) {
        if (used >= L.max) throw Object.assign(new Error(`limite de ${L.max} regras atingido`), { http: 409 });
        const before = new Map(); for (const r of rows) before.set(sig(r), (before.get(sig(r)) || 0) + 1);
        await markWritable(id, L.base);
        await exec(id, { name: 'addObject', objectName: L.base }, 'criar a regra');
        const dev2 = await fresh(id, L.base);
        const fresh2 = rowsOf(dev2, L).filter((r) => { const k = sig(r); const n = before.get(k) || 0; if (n) { before.set(k, n - 1); return false; } return true; });
        if (fresh2.length !== 1) throw Object.assign(new Error('o roteador não criou a entrada (ou a tabela mudou ao mesmo tempo); atualize a lista'), { http: 409 });
        i = fresh2[0].i;
        try { await exec(id, { name: 'setParameterValues', parameterValues: pvFor(dev2, L, i, rule, null) }, 'os dados da regra'); }
        catch (e) { // desfaz a entrada vazia criada
          try { await markWritable(id, `${L.base}.${i}`); await exec(id, { name: 'deleteObject', objectName: `${L.base}.${i}` }, 'desfazer'); } catch (e2) { console.error('portmap: desfazer falhou:', e2.message); }
          throw e;
        }
      } else {
        const free = rows.find(isFree);
        if (!free) throw Object.assign(new Error(`o roteador não tem vaga para outra regra (máximo ${rows.length})`), { http: 409 });
        i = free.i;
        await exec(id, { name: 'setParameterValues', parameterValues: pvFor(dev, L, i, rule, null) }, 'os dados da regra');
      }
      const dev3 = await fresh(id, L.base);
      const ok = rowsOf(dev3, L).some((r) => same(r, rule));
      if (ok && !L.names.some((k) => node(dev3, `${L.base}.${i}.${k}`))) { const nm = loadNames(id); if (rule.name) nm[nameKey(rule)] = rule.name; else delete nm[nameKey(rule)]; saveNames(id, nm); }
      return done(id, who, 'criar', rule, dev3, L, ok);
    });
  }

  async function update(id, orig, body, who) {
    return locked(id, async () => {
      const { dev, L } = await current(id, { read: true });
      const rows = rowsOf(dev, L);
      const r0 = findOrig(rows, orig);
      const names = loadNames(id);
      const merged = { protocol: r0.protocol, internalClient: r0.internalClient, externalPort: r0.externalPort, internalPort: r0.internalPort,
        enabled: r0.enabled, name: r0.routerName || names[nameKey(r0)] || '', ...body };
      const rule = validate(merged, lanOf(dev));
      checkOverlap(rows, rule, r0);
      const pv = pvFor(dev, L, r0.i, rule, curOf(r0));
      const oldName = r0.routerName || names[nameKey(r0)] || '';
      if (!pv.length && rule.name === oldName) throw bad('nada para alterar');
      if (pv.length) await exec(id, { name: 'setParameterValues', parameterValues: pv }, 'a alteração');
      const dev2 = pv.length ? await fresh(id, L.base) : dev;
      const ok = rowsOf(dev2, L).some((r) => same(r, rule));
      if (ok) { delete names[nameKey(r0)]; if (rule.name) names[nameKey(rule)] = rule.name; saveNames(id, names); }
      return done(id, who, rule.enabled !== r0.enabled && pv.length === 1 ? (rule.enabled ? 'ativar' : 'desativar') : 'alterar', rule, dev2, L, ok);
    });
  }

  async function remove(id, orig, who) {
    return locked(id, async () => {
      const { dev, L } = await current(id, { read: true });
      const rows = rowsOf(dev, L);
      let r0 = findOrig(rows, orig);
      const wasOn = r0.enabled;
      const dynamic = L.key === 'tp' || !!(node(dev, L.base) || {})._writable;
      if (dynamic) {
        // MR60X: apagar regra ATIVA tira da tabela mas a porta continua aberta (o firewall nao e refeito);
        // desativar antes fecha a porta; depois rele (a instancia pode mudar) e so entao apaga
        if (r0.enabled) {
          await exec(id, { name: 'setParameterValues', parameterValues: [[`${L.base}.${r0.i}.${L.f.en}`, false, (node(dev, `${L.base}.${r0.i}.${L.f.en}`) || {})._type || 'xsd:boolean']] }, 'desativar a regra antes de apagar');
          r0 = findOrig(rowsOf(await fresh(id, L.base), L), orig); // rele: o numero da instancia pode ter mudado
        }
        await markWritable(id, `${L.base}.${r0.i}`);
        await exec(id, { name: 'deleteObject', objectName: `${L.base}.${r0.i}` }, 'apagar a regra');
      } else { // vaga fixa: zera
        const b = `${L.base}.${r0.i}`; const t = (k, d) => (node(dev, `${b}.${k}`) || {})._type || d;
        const pv = [[`${b}.${L.f.en}`, false, t(L.f.en, 'xsd:boolean')], [`${b}.${L.f.ext}`, 0, t(L.f.ext, 'xsd:unsignedInt')], [`${b}.${L.f.int}`, 0, t(L.f.int, 'xsd:unsignedInt')],
          [`${b}.${L.f.ip}`, '0.0.0.0', t(L.f.ip, 'xsd:string')]];
        for (const k of [L.extEnd, L.intEnd]) if (k && node(dev, `${b}.${k}`)) pv.push([`${b}.${k}`, 0, t(k, 'xsd:unsignedInt')]);
        for (const k of L.names) { const nd = node(dev, `${b}.${k}`); if (nd && nd._writable) pv.push([`${b}.${k}`, '', nd._type || 'xsd:string']); }
        await exec(id, { name: 'setParameterValues', parameterValues: pv }, 'apagar a regra');
      }
      const dev2 = await fresh(id, L.base);
      const still = rowsOf(dev2, L).filter((r) => !isFree(r) && r.protocol === r0.protocol && r.externalPort === r0.externalPort && r.internalClient === r0.internalClient && r.internalPort === r0.internalPort).length;
      const names = loadNames(id);
      const rule = { ...r0, enabled: wasOn, name: r0.routerName || names[nameKey(r0)] || null };
      if (!still) { delete names[nameKey(r0)]; saveNames(id, names); }
      return done(id, who, 'apagar', rule, dev2, L, !still);
    });
  }

  return { layoutOf, lanOf, list, create, update, remove, canonProto, describe, PROTO_TEXT };
};
