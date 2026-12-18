'use strict';
/* TR-069 Lab: interface minima. Sem framework, sem build. Dados dos equipamentos sempre via textContent. */
const $ = (s, r = document) => r.querySelector(s);
const view = $('#view');
let timer = null;
let me = null; // usuario logado {username, role, tag}
const isAdmin = () => !!me && me.role === 'admin';
const autoRead = new Set();
let diagBusy = false;
let settings = { deviceRefreshSeconds: 30, listRefreshSeconds: 10, offlineAfterSeconds: 60, acsHost: '', acsPort: null, nbiPort: null };
let settingsInfo = null;
let pageGen = 0; // muda a cada navegacao: loops de diagnostico param ao sair da pagina

function h(tag, attrs, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === false || v == null) continue;
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat()) if (k != null && k !== false) e.append(k.nodeType ? k : document.createTextNode(String(k)));
  return e;
}

// botoes de icone (SVG inline, herdam a cor do texto)
const ICONS = {
  refresh: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg>',
  trash: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v5M14 11v5"/></svg>',
};
function iconBtn(icon, title, cls, onclick) {
  const b = h('button', { class: 'icon-btn ' + (cls || ''), title, 'aria-label': title, type: 'button', onclick });
  b.innerHTML = ICONS[icon];
  return b;
}
// confirma e remove um equipamento; devolve true se removeu
async function removeDevice(d, btn) {
  const name = d.identity || d.id;
  if (!confirm('Remover ' + name + ' do GenieACS?\n\nApaga o equipamento, as tarefas na fila e o PPPoE agendado. Não altera o roteador. Se ele ainda apontar para este ACS, volta a aparecer no próximo contato.')) return false;
  return !!(await act(btn, () => api('DELETE', '/devices/' + encodeURIComponent(d.id)), 'Equipamento removido.'));
}

async function api(method, path, body) {
  const opt = { method, headers: {} };
  // POST/PUT sempre com JSON (o servidor recusa mutacao sem application/json, mesmo sem corpo)
  if (body === undefined && (method === 'POST' || method === 'PUT')) body = {};
  if (body !== undefined) { opt.headers['Content-Type'] = 'application/json'; opt.body = JSON.stringify(body); }
  const r = await fetch('/api' + path, opt);
  let data = {}; try { data = await r.json(); } catch { /* sem corpo */ }
  if (r.status === 401 && path !== '/login' && path !== '/me') { me = null; showLogin('Sessão expirada. Entre novamente.'); throw new Error('login necessário'); }
  if (!r.ok) throw new Error(data.error || `erro HTTP ${r.status}`);
  return data;
}

let toastTimer;
function toast(msg, err) {
  const t = $('#toast'); t.textContent = msg; t.className = 'toast show' + (err ? ' err' : '');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.className = 'toast'; }, err ? 6000 : 3500);
}
async function act(btn, fn, okMsg) {
  const old = btn.innerHTML; const isIcon = btn.classList.contains('icon-btn'); btn.disabled = true; if (!isIcon) btn.textContent = '…';
  try {
    const r = await fn();
    toast(r && r.queued ? 'Enviado: o equipamento aplica no próximo contato (na fila).' : (okMsg || 'Pronto.'));
    return r;
  } catch (e) { toast(e.message, true); }
  finally { btn.disabled = false; if (!isIcon) btn.innerHTML = old; }
}

// ---------- tema ----------
function applyTheme(m) {
  if (m === 'light' || m === 'dark') document.documentElement.setAttribute('data-theme', m);
  else document.documentElement.removeAttribute('data-theme');
  document.querySelectorAll('[data-theme-btn]').forEach((b) => b.classList.toggle('on', b.dataset.themeBtn === m));
}
let mode = 'auto'; try { mode = localStorage.getItem('tr069lab.theme') || 'auto'; } catch { /* sem storage */ }
applyTheme(mode);
document.querySelectorAll('[data-theme-btn]').forEach((b) => b.addEventListener('click', () => {
  mode = b.dataset.themeBtn; try { localStorage.setItem('tr069lab.theme', mode); } catch { /* sem storage */ }
  applyTheme(mode);
}));

// ---------- util ----------
function ago(sec) {
  if (sec == null) return 'nunca';
  if (sec < 90) return `há ${sec}s`;
  if (sec < 5400) return `há ${Math.round(sec / 60)} min`;
  if (sec < 172800) return `há ${Math.round(sec / 3600)} h`;
  return `há ${Math.round(sec / 86400)} dias`;
}
function uptime(s) {
  if (s == null) return '—'; s = Number(s);
  const d = Math.floor(s / 86400), hh = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  return (d ? d + 'd ' : '') + (hh || d ? hh + 'h ' : '') + m + 'min';
}
function bytes(n) {
  if (n == null) return '—'; n = Number(n);
  const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return (i ? n.toFixed(n < 10 ? 2 : 1) : n) + ' ' + u[i];
}
function untilIso(iso) {
  const t = Date.parse(iso || ''); if (!Number.isFinite(t)) return '—';
  const s = Math.round((t - Date.now()) / 1000); if (s <= 0) return 'expirada';
  return s < 5400 ? `${Math.round(s / 60)} min` : s < 172800 ? `${Math.round(s / 3600)} h` : `${Math.round(s / 86400)} dias`;
}
function agoIso(iso) { return iso ? ago(Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000))) : 'nunca'; }
function meter(pct, label) {
  const p = Math.max(0, Math.min(100, Number(pct) || 0));
  const cls = p >= 90 ? 'err' : p >= 70 ? 'warn' : 'ok';
  const bar = h('div', { class: 'meter-bar ' + cls }); bar.style.width = p + '%'; // via CSSOM: a CSP bloqueia style="" no HTML
  return h('div', { class: 'meter', title: label || `${p}%` }, bar, h('span', null, label || `${p}%`));
}
function table(cols, rows, empty) {
  if (!rows.length) return h('p', { class: 'muted' }, empty || 'Nada para mostrar.');
  return h('div', { class: 'table-wrap' }, h('table', { class: 'compact' },
    h('thead', null, h('tr', null, cols.map((c) => h('th', null, c)))),
    h('tbody', null, rows.map((r) => h('tr', null, r.map((c) => (c && c.nodeType && c.tagName === 'TD') ? c : h('td', null, c ?? '—')))))));
}
function td(content, cls) { return h('td', { class: cls }, content ?? '—'); }
function status(online) { return h('span', { class: 'pill ' + (online ? 'ok' : 'err') }, online ? 'online' : 'offline'); }
function stopTimer() { if (timer) { clearInterval(timer); timer = null; } }
function setTab(name) { document.querySelectorAll('.tabs a, .gear').forEach((a) => a.classList.toggle('on', a.dataset.tab === name)); }

// ---------- saude ----------
async function health() {
  const el = $('#health');
  try {
    const d = await api('GET', '/health');
    el.className = 'pill ' + (d.nbiOk ? 'ok' : 'err');
    el.textContent = d.nbiOk ? 'GenieACS conectado' : 'GenieACS fora do ar';
    el.title = `${d.nbi}${d.nbiMsg ? ' — ' + d.nbiMsg : ''}  (v${d.version})`;
  } catch { el.className = 'pill err'; el.textContent = 'sem resposta'; }
}

// ---------- lista ----------
async function pageDevices() {
  setTab('devices'); stopTimer();
  const body = h('div');
  view.replaceChildren(h('h1', null, 'Equipamentos'),
    h('p', { class: 'sub' }, 'Tudo o que o GenieACS já viu. Clique num equipamento para configurar.'), body);
  async function load() {
    try {
      const { devices } = await api('GET', '/devices');
      if (!devices.length) {
        body.replaceChildren(h('div', { class: 'card empty' },
          h('p', null, isAdmin() ? 'Nenhum equipamento conectou ainda.' : 'Nenhum equipamento está liberado para o seu usuário. Fale com o suporte.'),
          !isAdmin() ? null : h('p', { class: 'hint' }, `Aponte o ACS URL de um CPE para ${acsUrl(settings)}. Veja a aba "Como funciona".`)));
        return;
      }
      if (!isAdmin() && devices.length === 1 && !location.hash.startsWith('#/device/') && !sessionStorage.getItem('tr069lab.auto1')) { sessionStorage.setItem('tr069lab.auto1', '1'); location.hash = '#/device/' + encodeURIComponent(devices[0].id); return; }
      const go = (d) => { location.hash = '#/device/' + encodeURIComponent(d.id); };
      const actionBtns = (d) => h('div', { class: 'row-actions' },
        iconBtn('refresh', 'Atualizar dados do equipamento', '', async (ev) => {
          ev.stopPropagation(); const b = ev.currentTarget; b.disabled = true; b.classList.add('spin');
          try {
            const r = await api('POST', '/devices/' + encodeURIComponent(d.id) + '/refresh', { auto: true });
            if (r && r.unreachable) toast('Equipamento sem resposta (offline).', true); else toast('Dados atualizados.');
          } catch (e) { toast(e.message, true); }
          b.classList.remove('spin'); b.disabled = false; load();
        }),
        isAdmin() ? iconBtn('trash', 'Remover equipamento', 'danger', async (ev) => { ev.stopPropagation(); if (await removeDevice(d, ev.currentTarget)) load(); }) : null);
      const rows = devices.map((d) => h('tr', { class: 'row', tabindex: 0, onclick: () => go(d), onkeydown: (e) => { if (e.key === 'Enter') go(d); } },
        h('td', null, status(d.online)),
        h('td', null, d.identity || h('span', { class: 'muted' }, '(sem nome)')),
        h('td', null, [d.manufacturer, d.model].filter(Boolean).join(' ') || '—'),
        ...(isAdmin() ? [h('td', { class: 'mono' }, d.serial || '—'),
        h('td', null, d.software || '—'),
        h('td', null, h('div', { class: 'tags' }, d.tags.map((t) => h('span', { class: 'tag' }, t))))] : []),
        h('td', { class: 'muted' }, ago(d.ageSec)),
        h('td', { class: 'actions-col' }, actionBtns(d))));
      // celular: cartoes em vez de tabela (sem rolagem lateral)
      const cards = devices.map((d) => h('div', { class: 'dcard', role: 'link', tabindex: 0, onclick: () => go(d), onkeydown: (e) => { if (e.key === 'Enter') go(d); } },
        h('div', { class: 'dcard-top' }, status(d.online),
          h('div', { class: 'dcard-name' }, d.identity || [d.manufacturer, d.model].filter(Boolean).join(' ') || d.serial || '(sem nome)'),
          actionBtns(d)),
        h('div', { class: 'dcard-sub' }, [d.manufacturer, d.model].filter(Boolean).join(' ') || '—', isAdmin() ? h('span', { class: 'mono' }, ' · ' + (d.serial || '—')) : null),
        h('div', { class: 'dcard-sub' }, isAdmin() ? `${d.software || '—'} · contato ${ago(d.ageSec)}` : `contato ${ago(d.ageSec)}`),
        isAdmin() && d.tags.length ? h('div', { class: 'tags' }, d.tags.map((t) => h('span', { class: 'tag' }, t))) : null));
      body.replaceChildren(h('div', { class: 'card table-wrap dev-table' }, h('table', null,
        h('thead', null, h('tr', null, (isAdmin() ? ['Estado', 'Nome (identity)', 'Modelo', 'Serial', 'Versão', 'Tags', 'Último contato', 'Ações'] : ['Estado', 'Nome', 'Modelo', 'Último contato', 'Ações']).map((x, i, all) => h('th', { class: i === all.length - 1 ? 'actions-col' : null }, x)))),
        h('tbody', null, rows))), h('div', { class: 'dev-cards' }, cards));
    } catch (e) { body.replaceChildren(h('div', { class: 'banner err' }, 'Não consegui ler o GenieACS: ' + e.message)); }
  }
  await load();
  if (settings.listRefreshSeconds > 0) timer = setInterval(load, settings.listRefreshSeconds * 1000);
}

// Cards so de leitura: recriados a cada atualizacao automatica (formularios ficam intactos)
function readCards(d, base, reload) {
  const hl = d.health || {};
  const memUsed = hl.memTotalKiB ? Math.round(100 * (hl.memTotalKiB - (hl.memFreeKiB || 0)) / hl.memTotalKiB) : null;
  const refreshBtn = h('button', { class: 'btn primary' }, 'Ler tudo do equipamento agora');
  refreshBtn.addEventListener('click', async () => { if (await act(refreshBtn, () => api('POST', base + '/refresh'), 'Dados atualizados.')) reload(); });
  const vd = d.vendor || {}; const isMk = (vd.features || []).includes('health');
  const tagBtn = vd.tagSuggestion && isAdmin() ? h('button', { class: 'btn', onclick: async (ev) => { if (await act(ev.currentTarget, () => api('POST', base + '/tags', { tag: vd.tagSuggestion }), 'Tag adicionada.')) reload(); } }, `Adicionar tag ${vd.tagSuggestion}`) : null;
  const info = h('div', { class: 'card' }, h('h2', null, 'Resumo'), h('dl', { class: 'kv' },
    h('dt', null, 'Fabricante'), h('dd', null, vd.name || '—', ' ', h('span', { class: 'muted' }, vd.source === 'tag' ? '(pela tag)' : vd.name ? '(detectado pelo equipamento)' : ''), tagBtn ? [' ', tagBtn] : null),
    h('dt', null, 'Estado'), h('dd', null, status(d.online), ' ', h('span', { class: 'muted' }, ago(d.ageSec))),
    h('dt', null, 'Modelo'), h('dd', null, [d.manufacturer, d.model].filter(Boolean).join(' ') || '—', hl.arch ? h('span', { class: 'muted' }, ` (${hl.arch})`) : null),
    h('dt', null, 'Serial'), h('dd', { class: 'mono' }, d.serial || '—'),
    h('dt', null, isMk ? 'RouterOS' : 'Firmware'), h('dd', null, d.software || '—'),
    h('dt', null, 'Ligado há'), h('dd', null, uptime(d.uptime)),
    h('dt', null, 'IPs'), h('dd', { class: 'mono' }, d.ips.length ? d.ips.join(', ') : '—')));
  const healthCard = h('div', { class: 'card' }, h('h2', null, 'Saúde'), h('dl', { class: 'kv' },
    isMk ? [h('dt', null, 'CPU'), h('dd', null, hl.cpu == null ? '—' : meter(hl.cpu, `${hl.cpu}%`)),
    h('dt', null, 'Memória'), h('dd', null, memUsed == null ? '—' : meter(memUsed, `${memUsed}% usada · ${bytes((hl.memFreeKiB || 0) * 1024)} livre de ${bytes(hl.memTotalKiB * 1024)}`)),
    h('dt', null, 'Conexões ativas'), h('dd', null, hl.conntrack ?? '—', h('span', { class: 'muted' }, ' (connection tracking)'))] : null,
    h('dt', null, 'Lido em'), h('dd', { class: 'muted' }, agoIso(hl.readAt))),
    h('div', { class: 'actions' }, refreshBtn),
    h('p', { class: 'hint' }, 'Os valores são os da última leitura. O botão pede ao roteador tudo de novo (interfaces, rede, clientes, PPPoE).'));

  // interfaces
  const ifRows = (d.interfaces || []).map((i) => {
    const errs = (i.rxErrors || 0) + (i.txErrors || 0); const drops = (i.rxDiscards || 0) + (i.txDiscards || 0);
    return [
      td(h('span', null, h('b', null, i.name), i.comment ? h('span', { class: 'muted' }, ' ' + i.comment) : null)),
      td(h('span', { class: 'pill ' + (i.enable === false ? '' : i.status === 'Up' ? 'ok' : 'err') }, i.enable === false ? 'desativada' : (i.status || '—'))),
      td(i.speedMbps ? (i.speedMbps >= 1000 ? `${i.speedMbps / 1000} Gbps` : `${i.speedMbps} Mbps`) : '—'),
      td(i.mac, 'mono'),
      td(bytes(i.rxBytes)), td(bytes(i.txBytes)),
      td(errs || drops ? h('span', { class: 'pill warn' }, `${errs} erros · ${drops} descartes`) : h('span', { class: 'muted' }, '0')),
      td(i.linkDowns ? h('span', { class: 'pill warn' }, String(i.linkDowns)) : h('span', { class: 'muted' }, '0')),
    ];
  });
  const ifCard = h('div', { class: 'card' }, h('h2', null, 'Interfaces'),
    table(['Interface', 'Estado', 'Velocidade', 'MAC', 'Recebido', 'Enviado', 'Erros', 'Quedas de link'], ifRows, 'Nenhuma interface lida ainda. Use "Ler tudo do equipamento agora".'),
    h('p', { class: 'hint' }, 'Contadores desde o último boot. Erros ou quedas de link costumam indicar cabo, conector ou porta com problema.'));

  // rede
  const netCard = h('div', { class: 'card' }, h('h2', null, 'Rede'),
    h('h3', null, 'Endereços IP'),
    table(['Interface', 'IP', 'Máscara', 'Tipo'], (d.addresses || []).map((a) => [a.iface, td(a.ip, 'mono'), td(a.mask, 'mono'), a.type === 'Static' ? 'estático' : a.type === 'DHCP' ? 'DHCP' : a.type])),
    h('h3', null, 'Rotas'),
    table(['Destino', 'Gateway', 'Interface', 'Origem', 'Estado'], (d.routes || []).map((r) => [td(r.dest, 'mono'), td(r.gateway, 'mono'), r.iface,
      r.origin === 'Connect' ? 'rede conectada' : r.origin === 'Static' ? 'estática' : r.origin, r.enable === false ? 'desativada' : r.status === 'Enabled' ? 'ativa' : r.status])),
    h('h3', null, 'DNS'),
    (d.dns || []).length ? h('p', { class: 'mono' }, d.dns.map((x) => x.server).join(', '))
      : h('p', { class: 'muted' }, 'Nenhum servidor DNS configurado. Sem DNS o roteador não resolve nomes (ex.: ping em google.com falha).'),
    (d.dhcpClients || []).length ? [h('h3', null, 'Cliente DHCP'),
      table(['Interface', 'Estado', 'IP recebido', 'Gateway', 'DNS', 'Servidor'], d.dhcpClients.map((c) => [c.iface,
        td(h('span', { class: 'pill ' + (c.state === 'Bound' ? 'ok' : c.enable === false ? '' : 'warn') }, c.enable === false ? 'desativado' : c.state === 'Bound' ? 'conectado' : c.state === 'Selecting' ? 'procurando servidor' : (c.state || '—'))),
        td(c.ip, 'mono'), td(c.gateway, 'mono'), td(c.dns, 'mono'), td(c.server, 'mono')]))] : null);

  // clientes na LAN
  const leases = (d.dhcpPools || []).flatMap((p) => p.leases.map((l) => ({ ...l, iface: p.iface })));
  const lanCard = h('div', { class: 'card' }, h('h2', null, 'Clientes na rede local'),
    table(['Nome', 'IP', 'MAC', 'Porta', 'Origem'], (d.hosts || []).map((x) => [x.hostname || h('span', { class: 'muted' }, '(sem nome)'), td(x.ip, 'mono'), td(x.mac, 'mono'), x.port, x.dhcp ? 'DHCP' : 'fixo']),
      'Nenhum aparelho visto pelo roteador (tabela Hosts vazia).'),
    (d.dhcpPools || []).length ? [h('h3', null, 'Servidor DHCP'),
      table(['Interface', 'Faixa', 'Gateway', 'DNS', 'Concessões'], d.dhcpPools.map((p) => [p.iface, td(p.range, 'mono'), td(p.gateway, 'mono'), td(p.dns, 'mono'), String(p.leases.length)])),
      leases.length ? table(['IP', 'MAC', 'Interface', 'Expira em'], leases.map((l) => [td(l.ip, 'mono'), td(l.mac, 'mono'), l.iface, untilIso(l.expires)])) : null]
      : h('p', { class: 'hint' }, 'Este roteador não tem servidor DHCP configurado.'));

  const curPpp = d.ppp.filter((p) => p.type === 'PPPoE');
  const pppState = curPpp.length
    ? h('div', { class: 'table-wrap' }, h('table', null,
        h('thead', null, h('tr', null, ['Usuário', 'Interface', 'Estado', 'IP recebido', 'Gateway (BRAS)', 'Recebido', 'Enviado', 'Erros'].map((x) => h('th', null, x)))),
        h('tbody', null, curPpp.map((p) => h('tr', null, h('td', null, p.username || '—'), h('td', { class: 'mono' }, p.lowerLayers || '—'),
          h('td', null, h('span', { class: 'pill ' + (p.connectionStatus === 'Connected' ? 'ok' : 'warn') }, p.connectionStatus === 'Connected' ? 'conectado' : (p.connectionStatus || p.status || '—'))),
          h('td', { class: 'mono' }, p.localIp || '—'), h('td', { class: 'mono' }, p.remoteIp || '—'),
          h('td', null, bytes(p.bytesIn)), h('td', null, bytes(p.bytesOut)),
          h('td', null, p.errors ? h('span', { class: 'pill warn' }, String(p.errors)) : '0'))))))
    : h('p', { class: 'muted' }, 'Nenhum PPPoE client configurado.');
  const pppActive = pppActiveCard(d, base, reload);
  // visao do cliente: so o basico + trafego por porta (totais desde que o equipamento ligou)
  const clientCard = h('div', { class: 'card' }, h('h2', null, 'Resumo'), h('dl', { class: 'kv' },
    h('dt', null, 'Estado'), h('dd', null, status(d.online), ' ', h('span', { class: 'muted' }, ago(d.ageSec))),
    h('dt', null, 'Modelo'), h('dd', null, d.model || '—'),
    h('dt', null, 'Ligado há'), h('dd', null, uptime(d.uptime)),
    h('dt', null, 'Atualizado'), h('dd', { class: 'muted' }, agoIso(hl.readAt))),
    h('div', { class: 'actions' }, refreshBtn));
  const trafficRows = (d.traffic || []).map((i) => [
    td(h('b', null, i.name)),
    td(h('span', { class: 'pill ' + (i.status === 'Up' ? 'ok' : i.status === 'Disabled' ? '' : 'err') }, i.status === 'Up' ? 'conectada' : i.status === 'Disabled' ? 'desativada' : (i.status || '—'))),
    td(bytes(i.rxBytes)), td(bytes(i.txBytes))]);
  const trafficCard = h('div', { class: 'card' }, h('h2', null, 'Tráfego'),
    table(['Interface', 'Estado', 'Recebido', 'Enviado'], trafficRows, 'Ainda sem leitura de tráfego. Use "Ler tudo do equipamento agora".'),
    h('p', { class: 'hint' }, 'Total de dados desde que o equipamento foi ligado.'));
  return { info, healthCard, ifCard, netCard, lanCard, pppState, pppActive, clientCard, trafficCard };
}


// ---------- trafego por cliente PPPoE: grafico (SVG) + janelas de tempo ----------
function bps(n) {
  if (n == null) return '—'; n = Number(n);
  if (n >= 1e9) return (n / 1e9).toFixed(2) + ' Gbps';
  if (n >= 1e6) return (n / 1e6).toFixed(n >= 1e7 ? 1 : 2) + ' Mbps';
  if (n >= 1e3) return (n / 1e3).toFixed(n >= 1e4 ? 0 : 1) + ' kbps';
  return Math.round(n) + ' bps';
}
const HIST_RANGES_UI = [['1h', '1 h'], ['2h', '2 h'], ['3h', '3 h'], ['6h', '6 h'], ['12h', '12 h'], ['24h', '24 h'], ['3d', '3 dias'], ['7d', '7 dias']];
function niceMax(v) {
  if (v <= 0) return 1000;
  const p = Math.pow(10, Math.floor(Math.log10(v))); const f = v / p;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * p;
}
function svgNode(markup) { const t = document.createElement('template'); t.innerHTML = markup.trim(); return t.content.firstChild; }
// Linhas de 2 px, area suave so no download, grade discreta, dica ao passar o mouse, lacunas quando faltam leituras.
function trafficChart(data) {
  const W = 680; const H = 240; const L = 58; const R = 12; const T = 10; const B = 26; const pw = W - L - R; const ph = H - T - B;
  const pts = data.points; const wrap = h('div', { class: 'chart' });
  if (!pts.length) { wrap.append(h('p', { class: 'muted chart-empty' }, data.hasTraffic ? 'Ainda sem pontos nesta janela. O primeiro aparece ~1 minuto depois de o cliente gerar tráfego.' : 'Sem dados de tráfego: atualize o script do monitor.')); return wrap; }
  const t0 = data.from; const t1 = data.to;
  const xs = (t) => L + ((t - t0) / (t1 - t0)) * pw;
  const mx = niceMax(Math.max(...pts.map((p) => Math.max(p.down, p.up))));
  const ys = (v) => T + ph - (v / mx) * ph;
  const gap = data.stepSec * 1000 * 3;
  const path = (key, area) => {
    let d = ''; let seg = [];
    const flush = () => { if (!seg.length) return; d += seg.map((p, i) => `${i ? 'L' : 'M'}${xs(p.t).toFixed(1)},${ys(p[key]).toFixed(1)}`).join(''); if (area) d += `L${xs(seg[seg.length - 1].t).toFixed(1)},${T + ph}L${xs(seg[0].t).toFixed(1)},${T + ph}Z`; seg = []; };
    pts.forEach((p, i) => { if (i && p.t - pts[i - 1].t > gap) flush(); seg.push(p); });
    flush(); return d;
  };
  let grid = '';
  for (let i = 0; i <= 4; i++) { const v = (mx / 4) * i; const y = ys(v); grid += `<line class="ch-grid" x1="${L}" x2="${W - R}" y1="${y}" y2="${y}"/><text class="ch-tick" x="${L - 6}" y="${y + 4}" text-anchor="end">${bps(v)}</text>`; }
  const span = t1 - t0; const long = span > 86400e3;
  for (let i = 0; i <= 4; i++) {
    const t = t0 + (span / 4) * i; const dt = new Date(t);
    const lab = long ? dt.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' }) + ' ' + dt.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }) : dt.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
    grid += `<text class="ch-tick" x="${xs(t)}" y="${H - 8}" text-anchor="${i === 0 ? 'start' : i === 4 ? 'end' : 'middle'}">${lab}</text>`;
  }
  const dots = pts.length === 1 ? `<circle class="ch-dot-down" cx="${xs(pts[0].t)}" cy="${ys(pts[0].down)}" r="4"/><circle class="ch-dot-up" cx="${xs(pts[0].t)}" cy="${ys(pts[0].up)}" r="4"/>` : '';
  const svg = svgNode(`<svg class="ch-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="Gráfico de download e upload do cliente ${data.user.replace(/[<>&"]/g, '')}">${grid}
    <path class="ch-area-down" d="${path('down', true)}"/><path class="ch-line-down" d="${path('down')}"/><path class="ch-line-up" d="${path('up')}"/>${dots}
    <line class="ch-cross" x1="0" x2="0" y1="${T}" y2="${T + ph}" visibility="hidden"/>
    <circle class="ch-dot-down" r="4" visibility="hidden"/><circle class="ch-dot-up" r="4" visibility="hidden"/>
    <rect class="ch-hit" x="${L}" y="${T}" width="${pw}" height="${ph}"/></svg>`);
  const tip = h('div', { class: 'ch-tip' }); tip.hidden = true;
  const cross = svg.querySelector('.ch-cross'); const dd = svg.querySelector('circle.ch-dot-down[visibility]'); const du = svg.querySelector('circle.ch-dot-up[visibility]');
  const hit = svg.querySelector('.ch-hit');
  const hide = () => { tip.hidden = true; cross.setAttribute('visibility', 'hidden'); dd.setAttribute('visibility', 'hidden'); du.setAttribute('visibility', 'hidden'); };
  hit.addEventListener('pointermove', (e) => {
    const r = svg.getBoundingClientRect(); const x = ((e.clientX - r.left) / r.width) * W; const t = t0 + ((x - L) / pw) * span;
    let best = pts[0]; for (const p of pts) if (Math.abs(p.t - t) < Math.abs(best.t - t)) best = p;
    const cx = xs(best.t);
    cross.setAttribute('x1', cx); cross.setAttribute('x2', cx); cross.setAttribute('visibility', 'visible');
    dd.setAttribute('cx', cx); dd.setAttribute('cy', ys(best.down)); dd.setAttribute('visibility', 'visible');
    du.setAttribute('cx', cx); du.setAttribute('cy', ys(best.up)); du.setAttribute('visibility', 'visible');
    const dt = new Date(best.t);
    tip.replaceChildren(h('div', { class: 'ch-tip-t' }, dt.toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', second: data.stepSec < 60 ? '2-digit' : undefined })),
      h('div', null, h('i', { class: 'sw down' }), 'Download ', h('b', null, bps(best.down)), h('span', { class: 'muted' }, ` · pico ${bps(best.peakDown)}`)),
      h('div', null, h('i', { class: 'sw up' }), 'Upload ', h('b', null, bps(best.up)), h('span', { class: 'muted' }, ` · pico ${bps(best.peakUp)}`)));
    tip.hidden = false;
    const left = (cx / W) * r.width; tip.style.left = Math.min(Math.max(left + 12, 0), r.width - 190) + 'px'; tip.style.top = '8px';
  });
  hit.addEventListener('pointerleave', hide);
  wrap.append(svg, tip); return wrap;
}
let pppGraphRange = '1h';
function pppGraphModal(base, user) {
  let data = null; let range = pppGraphRange; let alive = true; let busy = false;
  const body = h('div', { class: 'pg' });
  const seg = h('div', { class: 'seg' });
  const draw = () => {
    seg.replaceChildren(...HIST_RANGES_UI.map(([k, lab]) => h('button', { class: 'seg-b' + (k === range ? ' on' : ''), onclick: () => { range = k; pppGraphRange = k; load(); } }, lab)));
    if (!data) { body.replaceChildren(seg, h('p', { class: 'muted' }, 'Carregando…')); return; }
    const t = data.totals; const s = data.sessions[0];
    const kv = (l, v, cls) => h('div', { class: 'stat ' + (cls || '') }, h('div', { class: 'stat-l' }, l), h('div', { class: 'stat-v' }, v));
    const rows = data.points.slice(-120).reverse().map((p) => [new Date(p.t).toLocaleString('pt-BR'), td(bps(p.down), 'mono'), td(bps(p.up), 'mono'), td(bps(p.peakDown), 'mono'), td(bps(p.peakUp), 'mono')]);
    body.replaceChildren(
      h('p', null, h('span', { class: 'pill ' + (data.online ? 'ok' : '') }, data.online ? 'online' : 'desconectado'),
        s ? h('span', { class: 'muted' }, ` · ${s.address} · ${s.callerId} · conectado há ${s.uptime}${data.sessions.length > 1 ? ` (+${data.sessions.length - 1} sessão)` : ''}`) : null),
      seg,
      h('div', { class: 'legend' }, h('span', null, h('i', { class: 'sw down' }), 'Download'), h('span', null, h('i', { class: 'sw up' }), 'Upload'), h('span', { class: 'muted' }, `média a cada ${data.stepSec < 60 ? data.stepSec + ' s' : data.stepSec / 60 + ' min'}`)),
      trafficChart(data),
      h('div', { class: 'stats' }, kv('Download médio', bps(t.avgDown)), kv('Download pico', bps(t.peakDown)), kv('Download total', bytes(t.downBytes)),
        kv('Upload médio', bps(t.avgUp)), kv('Upload pico', bps(t.peakUp)), kv('Upload total', bytes(t.upBytes))),
      h('p', { class: 'hint' }, `Total e médias consideram só o tempo coberto por leituras (${uptime(t.coveredSec)}). Valores do ponto de vista do cliente: download = roteador → cliente.`),
      rows.length ? h('details', null, h('summary', null, 'Ver como tabela'), table(['Horário', 'Download', 'Upload', 'Pico ↓', 'Pico ↑'], rows)) : null);
  };
  const load = async () => {
    if (busy) return; busy = true; draw();
    try { data = await api('GET', `${base}/pppoe-history?user=${encodeURIComponent(user)}&range=${range}`); } catch (e) { toast(e.message, true); }
    finally { busy = false; if (alive) draw(); }
  };
  const close = openModal(`Tráfego de ${user}`, body);
  const tick = setInterval(() => { if (!body.isConnected) { alive = false; clearInterval(tick); return; } if (!document.hidden) load(); }, 30000);
  draw(); load();
  return close;
}

// ---------- servidor PPPoE: sessoes ativas (relatorio enviado pelo roteador) com paginacao ----------
function oldScriptBanner(base) {
  const b = h('button', { class: 'btn primary' }, 'Atualizar script do monitor');
  b.addEventListener('click', async () => {
    if (!confirm('Isto troca o código do script tr069-pppoe-ativos no roteador (só esse script; o scheduler continua igual). Ele passa a enviar também os contadores de bytes de cada sessão. Continuar?')) return;
    if (await act(b, () => api('POST', base + '/pppoe-monitor'), 'Script enviado: o roteador aplica no próximo contato.')) b.disabled = true;
  });
  return h('div', { class: 'banner warn' }, 'O script deste roteador ainda é a versão antiga (sem contadores de tráfego). ', b);
}
let pppAct = { id: null, size: 10, page: 0 };
function pppActiveCard(d, base, reload) {
  if (pppAct.id !== d.id) pppAct = { id: d.id, size: 10, page: 0 };
  const card = h('div', { class: 'card' });
  let r = d.pppoeActive && d.pppoeActive.at ? d.pppoeActive : null;
  const draw = () => {
    const kids = [h('h2', null, 'Sessões PPPoE ativas')];
    if (!r) {
      kids.push(h('p', { class: 'muted' }, 'Aguardando o primeiro relatório de sessões do roteador…'));
      return card.replaceChildren(...kids);
    }
    const list = r.sessions || [];
    const pages = Math.max(1, Math.ceil(list.length / pppAct.size));
    if (pppAct.page >= pages) pppAct.page = pages - 1;
    const from = pppAct.page * pppAct.size;
    const stale = Date.now() - Date.parse(r.at) > 180000;
    const sel = h('select', { 'aria-label': 'Itens por página' }, [10, 25, 50, 100].map((n) => h('option', { value: String(n), selected: n === pppAct.size }, `${n} por página`)));
    sel.addEventListener('change', () => { pppAct.size = Number(sel.value); pppAct.page = 0; draw(); });
    const go = (label, to, off) => { const b = h('button', { class: 'btn', disabled: off }, label); b.addEventListener('click', () => { pppAct.page = to; draw(); }); return b; };
    kids.push(h('p', null, h('span', { class: 'pill ' + (r.total ? 'ok' : '') }, `${r.total} ${r.total === 1 ? 'sessão' : 'sessões'}`),
      h('span', { class: 'muted age' }, ` · último relatório ${agoIso(r.at)}`), stale ? h('span', { class: 'pill warn' }, 'desatualizado') : null),
      (r.v || 1) < 2 ? oldScriptBanner(base) : null,
      table(['Usuário', 'IP', 'MAC (caller-id)', 'Tempo conectado', 'Tráfego'], list.slice(from, from + pppAct.size).map((x) => [td(h('button', { class: 'linkbtn', onclick: () => pppGraphModal(base, x.user) }, x.user || '—')), td(x.address, 'mono'), td(x.callerId, 'mono'), td(x.uptime, 'mono'), td(h('button', { class: 'btn', onclick: () => pppGraphModal(base, x.user) }, 'Ver gráfico'))]),
        'Nenhum cliente PPPoE conectado.'),
      list.length ? h('div', { class: 'row-inline mt' }, sel,
        go('«', 0, pppAct.page === 0), go('‹', pppAct.page - 1, pppAct.page === 0),
        h('span', { class: 'muted' }, `${from + 1}–${Math.min(from + pppAct.size, list.length)} de ${list.length} · página ${pppAct.page + 1}/${pages}`),
        go('›', pppAct.page + 1, pppAct.page >= pages - 1), go('»', pages - 1, pppAct.page >= pages - 1)) : null);
    card.replaceChildren(...kids);
  };
  // atualizacao propria e leve: le o ultimo relatorio guardado no servidor (nao passa pelo TR-069)
  let busy = false; let tick = null;
  const poll = () => {
    if (tick) return;
    tick = setInterval(async () => {
      if (!card.isConnected) { clearInterval(tick); tick = null; return; }
      if (busy || document.hidden || card.offsetParent === null) return;
      busy = true;
      try {
        const resp = await api('GET', base + '/pppoe-active');
        if (!resp.installed) { clearInterval(tick); tick = null; return reload(); } // monitor removido do roteador: a aba PPPoE Server some
        const nr = resp.report;
        if (nr && nr.at && (!r || nr.at !== r.at)) {
          r = nr;
          const sy = window.scrollY; draw(); window.scrollTo(0, sy);
        } else if (r) { const stale = Date.now() - Date.parse(r.at) > 180000; if (stale !== card._stale) { card._stale = stale; draw(); } }
      } catch { /* tenta de novo no proximo ciclo */ }
      finally { busy = false; }
    }, 3000);
  };
  const ageTick = setInterval(() => {
    if (!card.isConnected) return clearInterval(ageTick);
    const el = card.querySelector('.age');
    if (el && r) el.textContent = ` · último relatório ${agoIso(r.at)}`;
  }, 1000);
  draw();
  poll();
  return card;
}

// ---------- atualizacao automatica (so na pagina do equipamento, so com a aba visivel) ----------
function autoRefresher(id, base, getCards, apply) {
  const period = settings.deviceRefreshSeconds;
  const text = h('span'); const btn = h('button', { class: 'linkbtn' });
  const el = h('div', { class: 'autorefresh' }, h('span', { class: 'dot' }), text, ' ', btn);
  if (!period) {
    el.classList.add('off'); text.textContent = 'Atualização automática desligada.';
    btn.replaceWith(h('a', { href: '#/settings' }, 'Ligar nas configurações'));
    return { el };
  }
  let left = period; let busy = false; let paused = false; let lastErr = '';
  const fmt = (s) => s >= 60 && s % 60 === 0 ? `${s / 60} min` : `${s} s`;
  const show = () => {
    el.classList.toggle('busy', busy); el.classList.toggle('paused', paused);
    btn.textContent = paused ? 'retomar' : 'pausar';
    if (busy) text.textContent = `Atualizando agora (a cada ${fmt(period)})…`;
    else if (paused) text.textContent = `Atualização automática pausada (a cada ${fmt(period)}).`;
    else if (document.hidden) text.textContent = 'Aba em segundo plano: atualização em espera.';
    else if (diagBusy) text.textContent = 'Diagnóstico em andamento: atualização em espera.';
    else text.textContent = `Atualiza a cada ${fmt(period)} · próxima em ${Math.max(0, left)} s${lastErr ? ' · ' + lastErr : ''}`;
  };
  btn.addEventListener('click', () => { paused = !paused; if (!paused) left = 0; show(); });
  const gen = pageGen;
  async function cycle() {
    busy = true; show();
    try {
      const r = await api('POST', base + '/refresh', { auto: true });
      if (pageGen !== gen) return;
      lastErr = r.unreachable ? 'o roteador não respondeu (mostrando a última leitura)' : '';
      apply(await api('GET', base));
    } catch (e) { lastErr = 'falhou: ' + e.message; }
    finally { busy = false; left = period; if (pageGen === gen) show(); }
  }
  timer = setInterval(() => {
    if (pageGen !== gen) return stopTimer();
    if (busy) return;
    if (paused || document.hidden || diagBusy) return show();
    left -= 1; show();
    if (left <= 0) cycle();
  }, 1000);
  show();
  return { el };
}

// ---------- configuracoes ----------
function acsUrl(s) { return `http://${s.acsHost || 'IP-DO-ACS'}:${s.acsPort || 7547}`; }
async function loadSettings() {
  try { const r = await api('GET', '/settings'); settings = r.settings; settingsInfo = r; } catch { /* usa o padrao */ }
}
async function pageSettings() {
  setTab('settings'); stopTimer();
  await loadSettings();
  const rules = (settingsInfo && settingsInfo.rules) || { deviceRefreshSeconds: [0, 15, 30, 60, 120, 300], listRefreshSeconds: [0, 5, 10, 30, 60], offlineAfterSeconds: [45, 60, 90, 120, 180, 300] };
  const label = (v) => v === 0 ? 'desligada' : v >= 60 ? `a cada ${v / 60} min` : `a cada ${v} s`;
  const mk = (key) => h('select', null, rules[key].map((v) => h('option', { value: v, selected: v === settings[key] }, label(v))));
  const dev = mk('deviceRefreshSeconds'); const list = mk('listRefreshSeconds');
  const off = h('select', null, rules.offlineAfterSeconds.map((v) => h('option', { value: v, selected: v === settings.offlineAfterSeconds }, v >= 60 && v % 60 === 0 ? `${v / 60} min (${v} s)` : `${v} s`)));
  const host = h('input', { type: 'text', value: settings.acsHost || '', placeholder: 'ex.: 192.0.2.10 ou acs.exemplo.com.br', autocomplete: 'off', spellcheck: 'false' });
  const port = h('input', { type: 'number', min: 1, max: 65535, value: settings.acsPort || '', placeholder: 'padrão: 7547' });
  const nport = h('input', { type: 'number', min: 1, max: 65535, value: settings.nbiPort || '', placeholder: 'padrão: 7557' });
  const testBox = h('div', { class: 'acs-test' });
  const upd = () => {};
  const helpBtn = h('button', { class: 'help-btn', type: 'button', title: 'Como apontar os roteadores para este servidor', 'aria-label': 'Ajuda' }, '?');
  helpBtn.addEventListener('click', () => {
    const u = acsUrl({ acsHost: norm(host.value), acsPort: Number(port.value) || null });
    openModal('Apontar roteadores para este servidor', h('div', null,
      h('p', null, 'ACS URL para os roteadores:'), h('p', null, h('code', null, u)),
      h('h3', null, 'MikroTik (RouterOS)'), h('p', null, h('code', null, `/tr069-client set acs-url=${u} enabled=yes`)),
      h('p', { class: 'hint' }, 'Exige o pacote tr069-client instalado. Para conferir: ', h('code', null, '/tr069-client print'), '.'),
      h('h3', null, 'Outros roteadores'), h('p', null, 'Na tela do TR-069 / ACS do equipamento, informe o ACS URL acima (usuário e senha só se o ACS exigir).'),
      h('p', { class: 'hint' }, 'Salvar aqui não altera os roteadores já conectados: é preciso rodar o comando em cada um.')));
  });
  const norm = (v) => String(v || '').trim().replace(/^https?:\/\//i, '').replace(/[:/].*$/, '');
  const sig = () => `${norm(host.value)}|${port.value.trim()}|${nport.value.trim()}`;
  const savedSig = `${settings.acsHost || ''}|${settings.acsPort || ''}|${settings.nbiPort || ''}`;
  let okSig = savedSig; // valor ja salvo conta como validado
  const test = h('button', { class: 'btn' }, 'Testar conexão');
  const gate = () => { save.disabled = sig() !== okSig; save.title = save.disabled ? 'Teste a conexão com o servidor antes de salvar.' : ''; };
  const onEdit = () => { upd(); testBox.replaceChildren(); gate(); };
  host.addEventListener('input', onEdit); port.addEventListener('input', onEdit); nport.addEventListener('input', onEdit);
  test.addEventListener('click', async () => {
    const mine = sig();
    const r = await act(test, () => api('POST', '/acs/test', { acsHost: host.value, acsPort: port.value.trim() === '' ? null : Number(port.value), nbiPort: nport.value.trim() === '' ? null : Number(nport.value) }));
    if (!r) return;
    if (r.ok) okSig = mine;
    testBox.replaceChildren(
      h('div', { class: 'banner ' + (r.ok ? 'ok' : 'warn') }, r.ok ? `Conexão validada: servidor TR-069 ${r.host} conectado (${r.devices} equipamento(s)). Agora é só salvar.` : `Falha na conexão com ${r.host}. Não dá para salvar este servidor.`),
      h('ul', { class: 'acs-checks' }, r.checks.map((c) => h('li', { class: c.ok ? 'ok' : 'bad' }, `${c.ok ? '✔' : '✘'} ${c.name}: ${c.msg}`))));
    gate();
  });
  upd();
  const save = h('button', { class: 'btn primary' }, 'Salvar');
  save.addEventListener('click', async () => {
    const r = await act(save, () => api('PUT', '/settings', { deviceRefreshSeconds: Number(dev.value), listRefreshSeconds: Number(list.value), offlineAfterSeconds: Number(off.value), acsHost: host.value, acsPort: port.value.trim() === '' ? null : Number(port.value), nbiPort: nport.value.trim() === '' ? null : Number(nport.value) }), 'Configurações salvas. A interface agora usa o servidor ' + norm(host.value) + '.');
    if (r) { settings = r.settings; okSig = sig(); gate(); testBox.replaceChildren(); }
  });
  view.replaceChildren(h('h1', null, 'Configurações'), h('p', { class: 'sub' }, 'Valem para todos que usam esta interface.'),
    h('div', { class: 'settings-grid' },
      h('div', { class: 'card settings' },
        h('div', { class: 'card-h' }, h('h2', null, 'Servidor TR-069 (ACS)'), helpBtn),
        h('label', null, 'IP ou DNS do servidor'), host,
        h('div', { class: 'two' },
          h('div', null, h('label', null, 'Porta (roteadores)'), port),
          h('div', null, h('label', null, 'Porta da API (NBI)'), nport)),
        h('p', { class: 'hint' }, 'Portas em branco usam o padrão (7547 e 7557).'),
        h('div', { class: 'actions' }, test), testBox),
      h('div', { class: 'card settings' }, h('h2', null, 'Atualização automática'),
        h('label', null, 'Página do equipamento'), dev,
        h('p', { class: 'hint' }, 'Só funciona enquanto alguém está com a página de um equipamento aberta e visível. ',
          'Cada ciclo pede ao roteador 6 leituras (saúde, interfaces, PPPoE, clientes, DHCP, conexões). ',
          'Rotas, DNS e IPs só são relidos pelo botão "Ler tudo". Pausa sozinha durante um diagnóstico e quando a aba fica em segundo plano.'),
        h('label', null, 'Lista de equipamentos'), list,
        h('p', { class: 'hint' }, 'Só relê o banco do GenieACS (não fala com os roteadores).'),
        h('h2', null, 'Estado online/offline'),
        h('label', null, 'Considerar offline após'), off,
        h('p', { class: 'hint' }, 'O roteador avisa o servidor a cada 30 s (Inform periódico). Com 60 s, duas falhas seguidas já marcam o equipamento como offline. Valores menores que 45 s dão falso offline.'))),
    h('div', { class: 'actions' }, save));
  gate();
}

// ---------- detalhe ----------
let devTab = { id: null, name: 'sec-resumo' };
async function pageDevice(id) {
  setTab('devices'); stopTimer();
  view.replaceChildren(h('a', { class: 'back', href: '#/' }, '← Equipamentos'), h('p', { class: 'muted' }, 'Carregando…'));
  let d;
  try { d = await api('GET', '/devices/' + encodeURIComponent(id)); }
  catch (e) { view.replaceChildren(h('a', { class: 'back', href: '#/' }, '← Equipamentos'), h('div', { class: 'banner err' }, e.message)); return; }
  const base = '/devices/' + encodeURIComponent(id);
  const reload = () => pageDevice(id);
  // primeira visita a um equipamento nunca lido: busca os dados uma vez, sozinho
  if (d.online && d.supported && !(d.health && d.health.readAt) && !autoRead.has(id)) {
    autoRead.add(id);
    view.replaceChildren(h('a', { class: 'back', href: '#/' }, '← Equipamentos'), h('p', { class: 'muted' }, 'Primeira leitura deste equipamento (interfaces, rede, clientes)…'));
    try { await api('POST', base + '/refresh'); } catch (e) { toast(e.message, true); }
    return reload();
  }

  const rmBtn = iconBtn('trash', 'Remover equipamento', 'danger', async (ev) => { if (await removeDevice(d, ev.currentTarget)) location.hash = '#/'; });
  const head = h('div', null,
    h('a', { class: 'back', href: '#/' }, '← Equipamentos'),
    h('div', { class: 'title-row' }, h('h1', null, d.identity || (isAdmin() ? d.id : (d.model || 'Meu equipamento'))), isAdmin() ? rmBtn : null),
    isAdmin() ? h('p', { class: 'sub mono' }, d.id) : null);
  const banners = [];
  if (!isAdmin()) {
    if (!d.online) banners.push(h('div', { class: 'banner warn' }, `Equipamento offline (último contato ${ago(d.ageSec)}).`));
  } else {
  if (!d.supported) banners.push(h('div', { class: 'banner warn' }, 'Este equipamento não usa o modelo TR-181 (Device.*). Esta interface só configura MikroTik com o pacote tr069-client.'));
  if (d.vendor && !d.vendor.key) banners.push(h('div', { class: 'banner warn' }, `Fabricante ${d.vendor.name || 'não identificado'}: só os recursos genéricos (resumo, diagnóstico, interfaces, rede, clientes, Wi-Fi e tags) estão disponíveis. Os recursos MikroTik aparecem com a tag MikroTik.`));
  if (!d.online) banners.push(h('div', { class: 'banner warn' }, `Offline (último contato ${ago(d.ageSec)}). Os comandos ficam na fila e são aplicados quando ele voltar.`));
  if (d.faults.length) banners.push(h('div', { class: 'banner err' }, 'O GenieACS registrou falha: ' + d.faults.map((f) => `${f.code || ''} ${f.message || ''}`.trim()).join(' | ')));
  if (d.pendingTasks.length) banners.push(h('div', { class: 'banner warn' }, `${d.pendingTasks.length} tarefa(s) esperando o próximo contato do equipamento.`));
  }

  let cards = readCards(d, base, reload);
  const diagCard = isAdmin() ? diagnosticsCard(d, base) : null;

  // identity
  const idIn = h('input', { value: d.identity || '', maxlength: 64, 'aria-label': 'Nome do equipamento', placeholder: 'ex.: 001-MERCADO-VERACRUZ' });
  const idBtn = h('button', { class: 'btn primary' }, 'Aplicar');
  idBtn.addEventListener('click', async () => { if (await act(idBtn, () => api('POST', base + '/identity', { name: idIn.value.trim() }), 'Nome alterado.')) reload(); });
  const ctl = d.identityController;
  if (ctl) { idIn.disabled = true; idBtn.disabled = true; }
  const identity = h('div', { class: 'card' }, h('h2', null, 'Nome do equipamento (identity)'),
    ctl ? h('div', { class: 'banner warn' }, `Este nome é controlado pela tag "${ctl.tag}" (preset ${ctl.preset}): é montado pelas tags loja-NNN e nome-XXXX. `,
      'Para mudar, edite essas tags abaixo (ex.: loja-003 e nome-CRISTO) ou remova a tag "' + ctl.tag + '".') : null,
    h('div', { class: 'row-inline' }, idIn, idBtn),
    h('p', { class: 'hint' }, 'Letras, números, ponto, hífen e sublinhado. É o que aparece em /system identity.'));

  // pppoe
  const cur = d.ppp.filter((p) => p.type === 'PPPoE');
  const pre = d.pppoePreset;
  const lowerSel = h('select', { 'aria-label': 'Interface base' },
    (d.links.length ? d.links : [{ value: 'Device.Ethernet.Link.1', label: 'Link 1' }]).map((l) =>
      h('option', { value: l.value, selected: pre && pre.lowerLayers === l.value }, l.label)));
  const uIn = h('input', { value: pre ? pre.username : '', maxlength: 64, autocomplete: 'off', 'aria-label': 'Usuário PPPoE' });
  const pIn = h('input', { type: 'password', maxlength: 64, autocomplete: 'new-password', placeholder: pre ? '(digite para aplicar)' : '', 'aria-label': 'Senha PPPoE' });
  const sIn = h('input', { value: pre ? pre.serviceName : '', maxlength: 64, 'aria-label': 'Service name' });
  const apply = h('button', { class: 'btn primary' }, pre ? 'Atualizar PPPoE' : 'Criar PPPoE');
  apply.addEventListener('click', async () => {
    if (!uIn.value || !pIn.value) { toast('Informe usuário e senha.', true); return; }
    if (await act(apply, () => api('PUT', base + '/pppoe', { lowerLayers: lowerSel.value, username: uIn.value, password: pIn.value, serviceName: sIn.value }), 'PPPoE enviado.')) reload();
  });
  const del = h('button', { class: 'btn danger' }, 'Remover PPPoE');
  del.addEventListener('click', async () => {
    if (!confirm('Remover o PPPoE client deste equipamento?')) return;
    if (await act(del, () => api('DELETE', base + '/pppoe'), 'PPPoE removido.')) reload();
  });
  const pppoe = h('div', { class: 'card' }, h('h2', null, 'PPPoE client'), cards.pppState,
    h('label', null, 'Interface base'), lowerSel,
    h('label', null, 'Usuário'), uIn, h('label', null, 'Senha'), pIn,
    h('label', null, 'Service name (opcional)'), sIn,
    h('div', { class: 'actions' }, apply, cur.length || pre ? del : null),
    h('p', { class: 'hint' }, 'A configuração fica no GenieACS como um preset deste equipamento: ele a reaplica se alguém mudar à mão. A senha não é exibida de novo.'));

  const monitorOn = !!(d.pppoeMonitor && d.pppoeMonitor.installed);
  // monitor do servidor PPPoE (script + scheduler no roteador). A aba "PPPoE Server" so existe com ele instalado.
  const monBtn = h('button', { class: 'btn primary' }, 'Instalar monitor do servidor PPPoE');
  const monMsg = h('p', { class: 'hint' });
  const waitMonitor = async () => {
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 3000));
      try { if ((await api('GET', base + '/pppoe-active')).installed) { devTab = { id, name: 'sec-pppsrv' }; return reload(); } } catch { /* tenta de novo */ }
    }
    monMsg.textContent = 'O roteador ainda não respondeu. Se ele estiver offline, o envio fica na fila; use "Ler tudo" depois.'; monBtn.disabled = false;
  };
  monBtn.addEventListener('click', async () => {
    if (!confirm('Isto cria no roteador 1 script e 1 scheduler (tr069-pppoe-ativos). O que já existir não é alterado. Continuar?')) return;
    if (await act(monBtn, () => api('POST', base + '/pppoe-monitor'), 'Monitor enviado.')) { monBtn.disabled = true; monMsg.textContent = 'Aguardando o roteador executar e enviar o primeiro relatório…'; waitMonitor(); }
  });
  const monitorCard = h('div', { class: 'card' }, h('h2', null, 'Servidor PPPoE'),
    h('div', { class: 'banner warn' }, 'O monitor não está instalado neste roteador (ou foi removido). Sem ele não há como listar as sessões PPPoE.'),
    h('div', { class: 'actions' }, monBtn), monMsg,
    h('p', { class: 'hint' }, 'Cria no roteador 1 script e 1 scheduler (tr069-pppoe-ativos), que enviam a lista de sessões a cada 30 s. O que já existir não é alterado.'));
  // tags
  const tIn = h('input', { maxlength: 64, placeholder: 'ex.: mercado', 'aria-label': 'Nova tag' });
  const tBtn = h('button', { class: 'btn' }, 'Adicionar');
  tBtn.addEventListener('click', async () => { if (!tIn.value.trim()) return; if (await act(tBtn, () => api('POST', base + '/tags', { tag: tIn.value }), 'Tag adicionada.')) reload(); });
  const tags = h('div', { class: 'card' }, h('h2', null, 'Tags'),
    h('div', { class: 'tags' }, d.tags.length ? d.tags.map((t) => h('span', { class: 'tag' }, t, h('button', { title: 'Remover tag', 'aria-label': 'Remover ' + t,
      onclick: async (ev) => { if (await act(ev.currentTarget, () => api('DELETE', base + '/tags/' + encodeURIComponent(t)), 'Tag removida.')) reload(); } }, '×'))) : h('span', { class: 'muted' }, 'Sem tags.')),
    h('div', { class: 'row-inline mt' }, tIn, tBtn),
    h('p', { class: 'hint' }, 'Tags servem de filtro para automações no GenieACS (por exemplo, "todo equipamento com a tag mercado").'));

  const sec = (id, ...kids) => { const e = h('section', { id, class: 'sec' }, ...kids); if (kids[0] && kids[0].onshow) e.onshow = kids[0].onshow; return e; };
  const feat = (f) => ((d.vendor || {}).features || []).includes(f); // recursos exclusivos do fabricante (tag / Manufacturer)
  const adm = isAdmin();
  const TABS = [['sec-resumo', 'Resumo'], adm && ['sec-diag', 'Diagnóstico'], adm && ['sec-if', 'Interfaces'], adm && ['sec-rede', 'Rede'],
    adm && ['sec-lan', 'Clientes DHCP'], (d.wifi && d.wifi.supported) && ['sec-wifi', 'Wi-Fi'], (d.portmap && d.portmap.supported) && ['sec-portas', 'Portas'], isAdmin() && feat('pppoeClient') && ['sec-ppp', 'PPPoE Client'], isAdmin() && feat('pppoeServer') && ['sec-pppsrv', 'PPPoE Server'],
    isAdmin() && ['sec-cfg', feat('identity') ? 'Nome e tags' : 'Tags']].filter(Boolean);
  if (devTab.id !== id || !TABS.some(([k]) => k === devTab.name)) devTab = { id, name: 'sec-resumo' };
  const panes = [
    sec('sec-resumo', h('div', { class: 'grid' }, ...(adm ? [cards.info, cards.healthCard] : [cards.clientCard, cards.trafficCard]))),
    adm ? sec('sec-diag', diagCard) : null, adm ? sec('sec-if', cards.ifCard) : null, adm ? sec('sec-rede', cards.netCard) : null, adm ? sec('sec-lan', cards.lanCard) : null,
    (d.wifi && d.wifi.supported) ? sec('sec-wifi', wifiTab(d, base, reload)) : null,
    (d.portmap && d.portmap.supported) ? sec('sec-portas', portmapTab(base)) : null,
    isAdmin() && feat('pppoeClient') ? sec('sec-ppp', pppoe) : null,
    isAdmin() && feat('pppoeServer') ? sec('sec-pppsrv', monitorOn ? cards.pppActive : monitorCard) : null,
    isAdmin() ? sec('sec-cfg', h('div', { class: 'grid' }, feat('identity') ? identity : null, tags)) : null].filter(Boolean);
  const nav = h('nav', { class: 'subnav', role: 'tablist', 'aria-label': 'Seções do equipamento' });
  // celular: as seções viram um menu lateral em coluna (abre/fecha); no computador continuam como abas
  const curLbl = h('span', { class: 'menu-cur' });
  const back = h('div', { class: 'menu-back', onclick: () => setMenu(false) });
  const menuBtn = h('button', { class: 'menu-btn', type: 'button', 'aria-label': 'Menu do equipamento', 'aria-expanded': 'false', onclick: () => setMenu(!nav.classList.contains('open')) },
    h('span', { class: 'burger', 'aria-hidden': 'true' }, h('i'), h('i'), h('i')), curLbl);
  const bar = h('div', { class: 'menubar' }, menuBtn);
  const setMenu = (on) => { nav.classList.toggle('open', on); back.classList.toggle('open', on); menuBtn.setAttribute('aria-expanded', on ? 'true' : 'false'); };
  const onKey = (e) => { if (e.key === 'Escape') setMenu(false); };
  document.removeEventListener('keydown', window.__devMenuKey); window.__devMenuKey = onKey; document.addEventListener('keydown', onKey);
  const show = (name) => {
    devTab = { id, name };
    panes.forEach((p) => { p.hidden = p.id !== name; if (!p.hidden && p.onshow) p.onshow(); });
    nav.querySelectorAll('button').forEach((b) => { const on = b.dataset.pane === name; b.classList.toggle('on', on); b.setAttribute('aria-selected', on ? 'true' : 'false'); if (on) curLbl.textContent = b.textContent; });
    setMenu(false);
  };
  TABS.forEach(([k, t]) => nav.append(h('button', { class: 'subtab', role: 'tab', 'data-pane': k, onclick: () => show(k) }, t)));
  show(devTab.name);
  const auto = autoRefresher(id, base, () => cards, (nd) => {
    if (!!(nd.pppoeMonitor && nd.pppoeMonitor.installed) !== monitorOn) return reload();
    const next = readCards(nd, base, reload);
    for (const k of Object.keys(next)) { cards[k].replaceWith(next[k]); }
    cards = next;
  });
  head.append(auto.el);
  view.replaceChildren(head, bar, nav, back, ...banners, ...panes);
}

// ---------- Wi-Fi (rede: ativar, nome e senha; radio: canal e largura; vale para qualquer fabricante com Device.WiFi) ----------
function wifiRadioCard(x, base, reload) {
  const mode = h('select', { 'aria-label': 'Modo do canal', disabled: !x.canAuto && !x.canChannel },
    x.autoSupported ? h('option', { value: 'auto', selected: x.auto === true }, 'Automático') : null,
    h('option', { value: 'fixed', selected: x.auto !== true }, 'Fixo'));
  const chs = x.possibleChannels.length ? x.possibleChannels : (x.channel != null ? [x.channel] : []);
  const chSel = h('select', { 'aria-label': 'Canal', disabled: !x.canChannel }, chs.map((c) => h('option', { value: String(c), selected: c === x.channel }, String(c))));
  const bwSel = h('select', { 'aria-label': 'Largura do canal', disabled: !x.canBandwidth }, x.bandwidths.map((v) => h('option', { value: v, selected: v === x.bandwidth }, v)));
  const note = h('p', { class: 'hint' });
  const sync = () => {
    const auto = mode.value === 'auto';
    chSel.disabled = auto || !x.canChannel;
    note.textContent = auto ? `O roteador escolhe o canal sozinho; em uso agora: ${x.channel ?? '—'}${x.currentBandwidth && x.currentBandwidth !== x.bandwidth ? ` (largura em uso: ${x.currentBandwidth})` : ''}.`
      : 'Canal fixo: o roteador não muda sozinho, mesmo com interferência.';
  };
  mode.addEventListener('change', sync); sync();
  const apply = h('button', { class: 'btn primary' }, 'Aplicar');
  apply.addEventListener('click', async () => {
    const body = {};
    const auto = mode.value === 'auto';
    if (auto && x.auto !== true) body.auto = true;
    if (!auto && (x.auto !== false || Number(chSel.value) !== x.channel)) { body.auto = false; body.channel = Number(chSel.value); }
    if (bwSel.value !== x.bandwidth) body.bandwidth = bwSel.value;
    if (!Object.keys(body).length) { toast('Nada mudou neste rádio.', true); return; }
    const quais = [body.auto === true ? 'canal automático' : body.channel ? `canal ${body.channel} fixo` : null, body.bandwidth ? `largura ${body.bandwidth}` : null].filter(Boolean).join(' e ');
    if (!confirm(`Rádio ${x.band || x.radio}: ${quais}.\n\nIsto vale para todas as redes deste rádio (normal e convidados) e pode derrubar os clientes por alguns segundos. Continuar?`)) return;
    if (await act(apply, () => api('PUT', base + '/wifi-radio/' + x.radio, body), 'Rádio enviado ao roteador.')) reload();
  });
  return h('div', { class: 'card' },
    h('h2', null, `Rádio ${x.band || x.radio}`, ' ', h('span', { class: 'pill ' + (x.enabled && x.status !== 'Down' ? 'ok' : 'err') }, x.enabled ? (x.status === 'Down' ? 'Parado' : 'Ligado') : 'Desligado')),
    h('p', { class: 'muted' }, `Canal em uso: ${x.channel ?? '—'} · largura: ${x.currentBandwidth || x.bandwidth || '—'} · ${x.auto === true ? 'automático' : x.auto === false ? 'fixo' : 'modo desconhecido'}`),
    h('label', null, 'Canal'), mode, chSel,
    h('label', null, 'Largura do canal'), bwSel, note,
    h('div', { class: 'actions' }, apply),
    h('p', { class: 'hint' }, `Lido ${agoIso(x.readAt)}. Vale para a rede normal e a de convidados desta banda.`));
}

function wifiTab(d, base, reload) {
  const w = d.wifi || { supported: false, networks: [], radios: [] };
  if (!w.networks.length) {
    return h('div', { class: 'card' }, h('h2', null, 'Wi-Fi'),
      h('p', { class: 'muted' }, 'As redes Wi-Fi ainda não foram lidas deste equipamento. Use "Ler tudo" (botão de atualizar no topo) e volte a esta aba.'));
  }
  const bandText = (n) => [n.band, n.channel ? `canal ${n.channel}` : null].filter(Boolean).join(' · ');
  const nets = w.networks.map((n) => {
    const sIn = h('input', { value: n.ssid, maxlength: 32, autocomplete: 'off', 'aria-label': 'Nome do Wi-Fi', disabled: !n.canSsid });
    const pIn = h('input', { type: 'password', maxlength: 63, autocomplete: 'new-password', placeholder: '(digite para trocar)', 'aria-label': 'Senha do Wi-Fi', disabled: !n.canPassword || n.security === 'None' });
    const eye = h('button', { class: 'btn', type: 'button', title: 'Mostrar/ocultar a senha digitada', 'aria-label': 'Mostrar ou ocultar a senha',
      onclick: () => { pIn.type = pIn.type === 'password' ? 'text' : 'password'; } }, 'Ver');
    const apply = h('button', { class: 'btn primary' }, 'Aplicar nome/senha');
    apply.addEventListener('click', async () => {
      const body = {};
      if (sIn.value.trim() && sIn.value !== n.ssid) body.ssid = sIn.value;
      if (pIn.value) body.password = pIn.value;
      if (!body.ssid && !body.password) { toast('Altere o nome e/ou digite uma senha nova.', true); return; }
      if (body.password && !/^[\x20-\x7e]{8,63}$/.test(body.password)) { toast('Senha: de 8 a 63 caracteres, sem acentos.', true); return; }
      const quais = [body.ssid ? `nome → "${body.ssid}"` : null, body.password ? 'senha nova' : null].filter(Boolean).join(' e ');
      if (!confirm(`Alterar a rede "${n.ssid}" (${bandText(n) || 'Wi-Fi'}):\n${quais}.\n\nOs aparelhos conectados nela serão desconectados. Continuar?`)) return;
      if (await act(apply, () => api('PUT', base + '/wifi/' + n.ap, body), 'Wi-Fi enviado ao roteador.')) reload();
    });
    const tg = h('button', { class: 'btn ' + (n.enabled ? 'danger' : 'primary'), disabled: !n.canEnable }, n.enabled ? 'Desativar rede' : 'Ativar rede');
    tg.addEventListener('click', async () => {
      const on = !n.enabled;
      if (!confirm(`${on ? 'Ativar' : 'Desativar'} a rede "${n.ssid}" (${bandText(n) || 'Wi-Fi'})?` + (on ? '' : '\n\nOs aparelhos conectados nela perdem o Wi-Fi.'))) return;
      if (await act(tg, () => api('PUT', base + '/wifi/' + n.ap, { enabled: on }), on ? 'Rede ativada.' : 'Rede desativada.')) reload();
    });
    const clientsText = n.clients == null ? 'clientes: —' : `${n.clients} cliente(s)`;
    const list = n.clientList && n.clientList.length ? h('details', null, h('summary', null, 'Ver clientes conectados'),
      table(['MAC', 'IP', 'Padrão'], n.clientList.map((c) => [td(c.mac, 'mono'), td(c.ip, 'mono'), c.standard || '—']))) : null;
    return h('div', { class: 'card' },
      h('h2', null, n.ssid, ' ', h('span', { class: 'pill ' + (n.enabled ? 'ok' : 'err') }, n.enabled ? 'Ativa' : 'Desativada')),
      h('p', { class: 'muted' }, [bandText(n), n.kind === 'Guest' ? 'Convidado' : null, n.security, clientsText].filter(Boolean).join(' · '),
        h('span', { class: 'mono' }, ` · AccessPoint.${n.ap}`)),
      list,
      h('div', { class: 'actions' }, tg),
      h('label', null, 'Nome da rede (SSID)'), sIn,
      h('label', null, 'Senha'), h('div', { class: 'row-inline' }, pIn, eye),
      n.security === 'None' ? h('p', { class: 'hint' }, 'Rede aberta: sem senha. Ative a segurança no roteador para poder definir uma.') : null,
      h('div', { class: 'actions' }, apply),
      h('p', { class: 'hint' }, `Lido ${agoIso(n.readAt)}. Nome de 1 a 32 bytes; senha de 8 a 63 caracteres.`));
  });
  return h('div', null,
    h('div', { class: 'banner warn' }, 'Mudar nome, senha, canal ou desativar uma rede desconecta os aparelhos dela. A senha atual não aparece: o roteador não a informa.'),
    (w.radios || []).length ? h('h3', null, 'Rádios (canal e largura)') : null,
    h('div', { class: 'grid' }, (w.radios || []).map((x) => wifiRadioCard(x, base, reload))),
    h('h3', null, 'Redes'),
    h('div', { class: 'grid' }, nets));
}

// ---------- redirecionamento de portas (roteadores genericos; o IP do aparelho e sempre digitado) ----------
// A tabela e lida do roteador ao abrir a aba (1a vez) ou em "Reler". Cada alteracao rele a tabela no servidor.
function portmapTab(base) {
  const box = h('div', null, h('p', { class: 'muted' }, 'Abra esta aba para ler as regras do roteador.'));
  let st = null; let loading = false;
  const PROTOS = [['TCP', 'TCP'], ['UDP', 'UDP'], ['ALL', 'TCP e UDP (ambos)']];
  const origOf = (r) => ({ protocol: r.protocol, externalPort: r.externalPort, internalClient: r.internalClient, internalPort: r.internalPort });
  async function load(fresh) {
    if (loading) return; loading = true;
    box.replaceChildren(h('p', { class: 'muted' }, fresh ? 'Lendo as regras no roteador…' : 'Carregando…'));
    try { st = await api('GET', base + '/portmap' + (fresh ? '?fresh=1' : '')); draw(); }
    catch (e) {
      if (fresh) { try { st = await api('GET', base + '/portmap'); st.stale = e.message; draw(); } catch (e2) { box.replaceChildren(h('div', { class: 'banner err' }, e2.message)); } }
      else box.replaceChildren(h('div', { class: 'banner err' }, e.message));
    } finally { loading = false; }
  }
  function ruleModal(r) {
    const lan = st.lan;
    const name = h('input', { maxlength: 32, value: r ? r.name || '' : '', placeholder: 'ex.: Câmera, Jogo, Servidor', autocomplete: 'off' });
    const proto = h('select', null, PROTOS.map(([v, t]) => h('option', { value: v, selected: (r ? r.protocol : 'TCP') === v }, t)));
    const ip = h('input', { value: r ? r.internalClient : '', placeholder: lan ? `ex.: ${lan.network.replace(/\.\d+$/, '.')}10` : 'ex.: 192.168.0.10', autocomplete: 'off', inputmode: 'decimal' });
    const ext = h('input', { value: r ? String(r.externalPort) : '', placeholder: 'ex.: 8080', inputmode: 'numeric', autocomplete: 'off' });
    const int = h('input', { value: r ? String(r.internalPort) : '', placeholder: 'ex.: 80', inputmode: 'numeric', autocomplete: 'off' });
    const en = h('input', { type: 'checkbox', checked: r ? r.enabled : true });
    const err = h('p', { class: 'banner err', hidden: true });
    const fld = (label, el, hint) => h('div', { class: 'field' }, h('label', null, label), el, hint ? h('p', { class: 'hint' }, hint) : null);
    const ok = h('button', { class: 'btn primary' }, r ? 'Salvar' : 'Criar');
    const form = h('form', { class: 'new-user' },
      fld('Nome (opcional)', name), fld('Protocolo', proto),
      fld('IP do aparelho', ip, lan ? `Rede do roteador: ${lan.cidr} (de ${lan.first} a ${lan.last}).` : null),
      fld('Porta externa', ext, 'A porta aberta para a internet.'), fld('Porta interna', int, 'A porta do aparelho (normalmente igual).'),
      h('label', { class: 'show' }, en, ' Regra ativa'), err);
    const submit = async () => {
      if (ok.disabled) return;
      err.hidden = true;
      const P = (v) => (/^\d{1,5}$/.test(v.trim()) ? Number(v.trim()) : NaN);
      const rule = { name: name.value.trim(), protocol: proto.value, internalClient: ip.value.trim(), externalPort: P(ext.value), internalPort: P(int.value), enabled: en.checked };
      const bad = !/^\d{1,3}(\.\d{1,3}){3}$/.test(rule.internalClient) ? 'Digite o IP do aparelho.' : !(rule.externalPort >= 1 && rule.externalPort <= 65535) ? 'Porta externa: 1 a 65535.' : !(rule.internalPort >= 1 && rule.internalPort <= 65535) ? 'Porta interna: 1 a 65535.' : null;
      if (bad) { err.textContent = bad; err.hidden = false; return; }
      ok.disabled = true; ok.textContent = 'Aplicando no roteador…';
      try {
        st = await api(r ? 'PUT' : 'POST', base + '/portmap', r ? { orig: origOf(r), rule } : { rule });
        close(); draw(); toast('Pronto: ' + st.rule);
      } catch (e) { err.textContent = e.message; err.hidden = false; ok.disabled = false; ok.textContent = r ? 'Salvar' : 'Criar'; }
    };
    form.addEventListener('submit', (e) => { e.preventDefault(); submit(); });
    ok.addEventListener('click', submit);
    const close = openModal(r ? 'Alterar redirecionamento' : 'Novo redirecionamento', form, [h('span', { class: 'spacer' }), h('button', { class: 'btn', onclick: () => close() }, 'Cancelar'), ok], { small: true });
    (r ? name : ip).focus();
  }
  async function quick(btn, method, body, msg) {
    try { const r = await act(btn, () => api(method, base + '/portmap', body), msg); if (r) { st = r; draw(); } } catch { /* act ja avisou */ }
  }
  function draw() {
    const rules = st.rules || [];
    const add = h('button', { class: 'btn primary', disabled: rules.length >= st.maxRules, onclick: () => ruleModal(null) }, '+ Nova regra');
    const reread = h('button', { class: 'btn', onclick: () => load(true) }, 'Reler do roteador');
    const rows = rules.map((r) => [
      td(r.name || '—'), td(r.protocolText), td(r.externalRange || String(r.externalPort), 'mono'),
      td(`${r.internalClient}:${r.internalRange || r.internalPort}`, 'mono'),
      td(h('span', { class: 'pill ' + (r.enabled ? 'ok' : 'err') }, r.enabled ? 'Ativa' : 'Desativada')),
      td(h('div', { class: 'actions' },
        h('button', { class: 'btn sm', onclick: (ev) => quick(ev.currentTarget, 'PUT', { orig: origOf(r), rule: { enabled: !r.enabled } }, r.enabled ? 'Regra desativada.' : 'Regra ativada.') }, r.enabled ? 'Desativar' : 'Ativar'),
        h('button', { class: 'btn sm', onclick: () => ruleModal(r) }, 'Alterar'),
        h('button', { class: 'btn sm danger', onclick: (ev) => { if (confirm(`Apagar o redirecionamento ${r.protocolText} ${r.externalPort} → ${r.internalClient}:${r.internalPort}?`)) quick(ev.currentTarget, 'DELETE', { orig: origOf(r) }, 'Regra apagada.'); } }, 'Apagar')))]);
    box.replaceChildren(
      st.stale ? h('div', { class: 'banner warn' }, `O roteador não respondeu (${st.stale}). Mostrando a última leitura; alterações só com ele online.`) : null,
      h('div', { class: 'card' },
        h('div', { class: 'title-row' }, h('h2', null, `Redirecionamento de portas (${rules.length})`), h('div', { class: 'actions' }, reread, add)),
        table(['Nome', 'Protocolo', 'Porta externa', 'Destino (IP:porta)', 'Estado', ''], rows, 'Nenhuma regra no roteador.'),
        h('p', { class: 'hint' }, `${st.lan ? `Rede do roteador: ${st.lan.cidr}. ` : ''}Lido ${agoIso(st.readAt)}. Cada alteração é aplicada e conferida no roteador (pode levar até 1 minuto).`)),
      h('div', { class: 'banner warn' }, 'Abrir uma porta deixa o aparelho acessível pela internet. Use só para aparelhos conhecidos e com senha forte.'));
  }
  box.onshow = () => { if (!st) load(true); };
  return box;
}

// ---------- diagnostico remoto (o roteador executa; o ACS traz o resultado) ----------
const DIAG_LIMIT_S = { ping: 60, traceroute: 150, download: 240, upload: 420 };
const DIAG_STATE = {
  None: 'nunca executado', Requested: 'executando…', Complete: 'concluído', Completed: 'concluído', Canceled: 'cancelado',
  Error_CannotResolveHostName: 'não resolveu o nome (o roteador tem DNS?)', Error_NoRouteToHost: 'sem rota até o destino',
  Error_InitConnectionFailed: 'não conseguiu abrir a conexão', Error_NoResponse: 'o servidor não respondeu',
  Error_TransferFailed: 'a transferência falhou', Error_Timeout: 'tempo esgotado', Error_Internal: 'erro interno do roteador', Error_Other: 'erro',
};
const stateText = (s) => DIAG_STATE[s] || s || '—';
const isDone = (s) => s && s !== 'Requested';
const isOk = (s) => s === 'Complete' || s === 'Completed';

function diagResult(type, r) {
  if (!r || !r.state || r.state === 'None') return h('p', { class: 'muted' }, 'Nenhum resultado ainda.');
  const when = h('span', { class: 'muted' }, ` · lido ${agoIso(r.readAt)}`);
  const head = h('p', null, h('span', { class: 'pill ' + (isOk(r.state) ? 'ok' : r.state === 'Requested' ? 'warn' : 'err') }, stateText(r.state)), when);
  if (!isOk(r.state)) return head;
  if (type === 'ping') {
    const loss = r.sent ? Math.round(100 * (r.failure || 0) / r.sent) : null;
    return h('div', null, head, h('div', { class: 'stats' },
      stat('Destino', r.host), stat('Respostas', `${r.success ?? 0} de ${r.sent ?? '?'}`), stat('Perda', loss == null ? '—' : `${loss}%`, loss ? 'err' : 'ok'),
      stat('Média', r.avgMs == null ? (r.success ? '< 1 ms' : '—') : `${r.avgMs} ms`), stat('Mín / máx', r.minMs != null && r.maxMs != null ? `${r.minMs} / ${r.maxMs} ms` : '—')));
  }
  if (type === 'traceroute') {
    return h('div', null, head, h('p', null, 'Destino: ', h('b', { class: 'mono' }, r.host || '—')),
      table(['Salto', 'Endereço', 'Tempos (ms)'], (r.hops || []).map((x) => [String(x.n), td(x.host || '* (não respondeu)', 'mono'), x.rtt.length ? x.rtt.join(' / ') : '—'])));
  }
  return h('div', null, head, h('div', { class: 'stats' },
    stat('Velocidade', r.mbps == null ? '—' : `${r.mbps} Mbps`, 'big'), stat(type === 'download' ? 'Recebido' : 'Enviado', bytes(r.bytes)),
    stat('Duração', r.seconds == null ? '—' : `${r.seconds.toFixed(2)} s`), stat('Abertura TCP', r.tcpOpenMs == null ? '—' : `${r.tcpOpenMs} ms`),
    stat('Conexões', r.connections ?? '—')), h('p', { class: 'hint mono' }, r.url || ''));
}
function stat(label, value, cls) { return h('div', { class: 'stat ' + (cls || '') }, h('div', { class: 'stat-l' }, label), h('div', { class: 'stat-v' }, value ?? '—')); }

function diagnosticsCard(d, base) {
  const res = d.diagnostics || {};
  const srv = `http://${location.host}`;
  let type = 'ping';
  const out = h('div', { class: 'diag-out' });
  const form = h('div', { class: 'diag-form' });
  const run = h('button', { class: 'btn primary' }, 'Executar');
  const tabs = h('div', { class: 'seg', role: 'tablist' });
  const opts = {
    ping: { t: 'Ping', help: 'O roteador pinga o destino e devolve perda e tempo de resposta.' },
    traceroute: { t: 'Traceroute', help: 'Mostra o caminho (saltos) do roteador até o destino. Pode levar até 1–2 minutos.' },
    download: { t: 'Velocidade ↓', help: 'O roteador baixa um arquivo e mede a velocidade. Por padrão o arquivo vem desta interface.' },
    upload: { t: 'Velocidade ↑', help: 'O roteador envia dados e mede a velocidade. Atenção: o CHR com licença gratuita é limitado a 1 Mbps de upload.' },
  };
  const inputs = {};
  function field(label, el, hint) { return h('div', { class: 'field' }, h('label', null, label), el, hint ? h('p', { class: 'hint' }, hint) : null); }
  function sel(values, def) { return h('select', null, values.map(([v, t]) => h('option', { value: v, selected: v === def }, t))); }
  function build() {
    tabs.replaceChildren(...Object.entries(opts).map(([k, o]) => h('button', { class: 'seg-b' + (k === type ? ' on' : ''), role: 'tab', 'aria-selected': k === type ? 'true' : 'false',
      onclick: () => { type = k; build(); } }, o.t)));
    let fields;
    if (type === 'ping') {
      inputs.host = h('input', { value: res.ping && res.ping.host || '8.8.8.8', placeholder: '8.8.8.8 ou google.com', maxlength: 253 });
      inputs.count = sel([['4', '4 pacotes'], ['10', '10 pacotes'], ['20', '20 pacotes']], '4');
      fields = [field('Destino', inputs.host), field('Quantidade', inputs.count)];
    } else if (type === 'traceroute') {
      inputs.host = h('input', { value: res.traceroute && res.traceroute.host || '8.8.8.8', placeholder: '8.8.8.8 ou google.com', maxlength: 253 });
      inputs.maxHops = sel([['10', 'até 10 saltos'], ['15', 'até 15 saltos'], ['30', 'até 30 saltos']], '15');
      fields = [field('Destino', inputs.host), field('Limite', inputs.maxHops)];
    } else if (type === 'download') {
      inputs.size = sel([['10', '10 MB'], ['25', '25 MB'], ['50', '50 MB'], ['100', '100 MB']], '25');
      inputs.url = h('input', { value: `${srv}/speedtest/down/25`, maxlength: 256 });
      inputs.size.addEventListener('change', () => { if (inputs.url.value.startsWith(srv + '/speedtest/down/')) inputs.url.value = `${srv}/speedtest/down/${inputs.size.value}`; });
      inputs.connections = sel([['1', '1 conexão'], ['2', '2 conexões'], ['4', '4 conexões']], '1');
      fields = [field('Tamanho', inputs.size), field('Conexões', inputs.connections),
        field('URL do arquivo', inputs.url, 'Precisa ser acessível pelo roteador. Sem DNS no roteador, use IP. Pode ser um servidor seu (HTTP ou FTP).')];
    } else {
      inputs.bytes = sel([['1000000', '1 MB'], ['5000000', '5 MB'], ['10000000', '10 MB'], ['25000000', '25 MB']], '5000000');
      inputs.url = h('input', { value: `${srv}/speedtest/up`, maxlength: 256 });
      inputs.connections = sel([['1', '1 conexão'], ['2', '2 conexões'], ['4', '4 conexões']], '1');
      fields = [field('Quantidade', inputs.bytes), field('Conexões', inputs.connections),
        field('URL de destino', inputs.url, 'Recebe um HTTP PUT. Sem DNS no roteador, use IP.')];
    }
    form.replaceChildren(h('p', { class: 'hint' }, opts[type].help), h('div', { class: 'diag-fields' }, ...fields), h('div', { class: 'actions' }, run));
    out.replaceChildren(h('h3', null, 'Último resultado'), diagResult(type, res[type]));
  }
  run.addEventListener('click', async () => {
    const t = type; const gen = pageGen;
    const body = t === 'ping' ? { host: inputs.host.value.trim(), count: Number(inputs.count.value) }
      : t === 'traceroute' ? { host: inputs.host.value.trim(), maxHops: Number(inputs.maxHops.value) }
        : t === 'download' ? { url: inputs.url.value.trim(), connections: Number(inputs.connections.value) }
          : { url: inputs.url.value.trim(), connections: Number(inputs.connections.value), bytes: Number(inputs.bytes.value) };
    run.disabled = true; tabs.querySelectorAll('button').forEach((b) => { b.disabled = true; }); diagBusy = true;
    const t0 = Date.now();
    const progress = (msg) => out.replaceChildren(h('h3', null, 'Executando'), h('p', null, h('span', { class: 'pill warn' }, msg), h('span', { class: 'muted' }, ` ${Math.round((Date.now() - t0) / 1000)} s`)));
    try {
      progress('enviando ao roteador…');
      const st = await api('POST', `${base}/diag/${t}`, body);
      if (st.queued) {
        out.replaceChildren(h('div', { class: 'banner warn' }, 'O roteador não atendeu agora: o teste ficou na fila e roda quando ele se conectar. Volte depois e veja o "Último resultado".'));
        return;
      }
      let r;
      while (pageGen === gen) {
        await new Promise((ok) => setTimeout(ok, t === 'ping' ? 1000 : 2000));
        if (pageGen !== gen) return;
        r = await api('GET', `${base}/diag/${t}`);
        if (!r.reachable) { out.replaceChildren(h('div', { class: 'banner warn' }, 'O roteador parou de responder. O resultado aparece em "Último resultado" quando ele voltar.')); return; }
        if (isDone(r.state)) break;
        if ((Date.now() - t0) / 1000 > DIAG_LIMIT_S[t]) { out.replaceChildren(h('div', { class: 'banner warn' }, 'Demorou mais que o esperado. O teste pode continuar no roteador; clique em Executar de novo mais tarde ou recarregue a página.')); return; }
        progress(t === 'upload' || t === 'download' ? 'transferindo…' : 'executando…');
      }
      if (pageGen !== gen) return;
      res[t] = r;
      out.replaceChildren(h('h3', null, 'Resultado'), diagResult(t, r));
      if (!isOk(r.state)) toast('Diagnóstico terminou com erro: ' + stateText(r.state), true);
    } catch (e) { toast(e.message, true); out.replaceChildren(h('h3', null, 'Último resultado'), diagResult(t, res[t])); }
    finally { run.disabled = false; tabs.querySelectorAll('button').forEach((b) => { b.disabled = false; }); diagBusy = false; }
  });
  build();
  return h('div', { class: 'card' }, h('h2', null, 'Diagnóstico remoto'),
    h('p', { class: 'sub' }, 'Testes executados pelo próprio roteador, sem entrar nele. Não alteram a configuração.'),
    tabs, h('div', { class: 'diag' }, form, out));
}

// ---------- firmware ----------
const FW_STATE = { enviado: ['ok', 'ordem enviada (instalando/reiniciando)'], fila: ['warn', 'na fila (offline)'], concluido: ['ok', 'atualizado'],
  'sem-mudanca': ['err', 'versão não mudou'], reiniciando: ['warn', 'reiniciando / instalando…'], falhou: ['err', 'falhou'], recusado: ['err', 'recusado'], erro: ['err', 'falhou'] };
const FW_ORIGIN = { tr069: 'Erro de TR-069', roteador: 'Erro no roteador', interface: 'Erro do gerenciador' };
function fwOrigin(d) { return d.origin || (d.state === 'recusado' ? 'interface' : /cwmp\.9|reinici|voltou|resposta/.test(d.msg || '') ? 'roteador' : d.msg ? 'tr069' : null); }
function fmtMB(n) { return (n / 1048576).toFixed(1) + ' MB'; }
function normArchUi(a) { const s = String(a || '').toLowerCase(); if (!s) return null; if (/x86|i386|amd64/.test(s)) return 'x86'; if (/arm64|aarch64/.test(s)) return 'arm64'; return s; }
// 'bad' = arquitetura diferente (bloqueia); 'unknown' = nao da para confirmar; 'ok'
function archCheck(fw, d) {
  const fa = normArchUi(fw.arch); const da = normArchUi(d.arch);
  if (!fa || !da) return 'unknown';
  return fa === da ? 'ok' : 'bad';
}

function magnifier() {
  const NS = 'http://www.w3.org/2000/svg'; const svg = document.createElementNS(NS, 'svg');
  for (const [k, v] of Object.entries({ viewBox: '0 0 24 24', width: 15, height: 15, fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round' })) svg.setAttribute(k, v);
  const c = document.createElementNS(NS, 'circle'); c.setAttribute('cx', 11); c.setAttribute('cy', 11); c.setAttribute('r', 7);
  const l = document.createElementNS(NS, 'path'); l.setAttribute('d', 'M20 20l-4-4'); svg.append(c, l); return svg;
}
// janela modal simples: Esc ou clique fora fecham
function openModal(title, body, footer, opts) {
  const back = h('div', { class: 'modal-back' });
  const close = () => { back.remove(); document.removeEventListener('keydown', onKey); };
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  document.addEventListener('keydown', onKey);
  back.addEventListener('mousedown', (e) => { if (e.target === back) close(); });
  back.append(h('div', { class: 'modal' + (opts && opts.small ? ' sm' : ''), role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
    h('div', { class: 'modal-h' }, h('h2', null, title), h('button', { class: 'x', 'aria-label': 'Fechar', onclick: close }, '×')),
    h('div', { class: 'modal-b' }, body), footer ? h('div', { class: 'modal-f' }, footer) : null));
  document.body.append(back);
  return close;
}

async function pageFirmware() {
  setTab('firmware'); stopTimer();
  const gen = pageGen;
  let firmware = []; let devices = []; const chosen = new Set(); let allowUntagged = false;
  const left = h('div'); const right = h('div'); const jobsBox = h('div', { class: 'card' });
  view.replaceChildren(h('h1', null, 'Firmware'),
    h('p', { class: 'sub' }, 'Três passos: envie o firmware ao servidor, escolha os roteadores e escolha qual firmware aplicar.'),
    h('div', { class: 'fw-layout' }, left, right), jobsBox);

  // ----- passo 1: enviar -----
  const fileIn = h('input', { type: 'file', accept: '.npk,.bin' });
  const upBtn = h('button', { class: 'btn primary' }, 'Enviar'); const prog = h('span', { class: 'muted' });
  upBtn.addEventListener('click', () => {
    const f = fileIn.files[0]; if (!f) return toast('Escolha um arquivo .npk ou .bin.', true);
    upBtn.disabled = true; prog.textContent = 'enviando… 0%';
    const x = new XMLHttpRequest(); x.open('PUT', '/api/firmware/' + encodeURIComponent(f.name));
    x.upload.onprogress = (e) => { if (e.lengthComputable) prog.textContent = `enviando… ${Math.round(100 * e.loaded / e.total)}%`; };
    x.onload = async () => {
      upBtn.disabled = false; prog.textContent = '';
      let d = {}; try { d = JSON.parse(x.responseText); } catch { /* */ }
      if (x.status === 200) { toast('Firmware recebido.'); fileIn.value = ''; await loadAll(); } else toast(d.error || `erro HTTP ${x.status}`, true);
    };
    x.onerror = () => { upBtn.disabled = false; prog.textContent = ''; toast('Falha no envio.', true); };
    x.send(f);
  });

  async function loadAll() {
    try {
      [{ firmware }, { devices }] = await Promise.all([api('GET', '/firmware'), api('GET', '/devices')]);
      if (gen !== pageGen) return;
      devices = devices.filter((d) => ((d.vendor || {}).features || []).includes('firmware')); // .npk e so MikroTik
      for (const id of [...chosen]) if (!devices.some((d) => d.id === id)) chosen.delete(id);
      draw();
    } catch (e) { left.replaceChildren(h('div', { class: 'banner err' }, e.message)); }
  }

  function draw() {
    left.replaceChildren(
      h('div', { class: 'card' }, h('h2', null, '1. Enviar pacote'),
        h('p', { class: 'hint' }, 'Aceita .npk (MikroTik, ex.: routeros-7.16-arm64.npk) e .bin. Máx. 300 MB, sem espaços no nome.'),
        h('div', { class: 'row-inline' }, fileIn, upBtn, prog)),
      h('div', { class: 'card' }, h('h2', null, 'Pacotes no servidor'),
        firmware.length ? h('div', { class: 'table-wrap' }, h('table', { class: 'compact' },
          h('thead', null, h('tr', null, ['Arquivo', 'Versão', 'Arq.', 'Tamanho', ''].map((x) => h('th', null, x)))),
          h('tbody', null, firmware.map((f) => h('tr', null, h('td', { class: 'mono' }, f.name), td(f.version), td(f.arch), td(fmtMB(f.size)),
            h('td', null, h('button', { class: 'btn danger sm', title: 'Remover do servidor', onclick: async (ev) => { if (!confirm('Remover ' + f.name + ' do servidor?')) return;
              if (await act(ev.currentTarget, () => api('DELETE', '/firmware/' + encodeURIComponent(f.name)), 'Removido.')) loadAll(); } }, '×')))))))
          : h('p', { class: 'muted' }, 'Nenhum pacote enviado ainda.')));

    const sel = devices.filter((d) => chosen.has(d.id));
    right.replaceChildren(
      h('div', { class: 'card' }, h('h2', null, '2. Escolher roteadores'),
        sel.length ? h('div', { class: 'chips' }, ...sel.slice(0, 12).map((d) => h('span', { class: 'tag' }, d.identity || d.id)), sel.length > 12 ? h('span', { class: 'muted' }, `+${sel.length - 12}`) : null)
          : h('p', { class: 'muted' }, 'Nenhum roteador escolhido.'),
        h('div', { class: 'row-inline' }, h('button', { class: 'btn primary', onclick: routersModal }, sel.length ? `Alterar (${sel.length})` : 'Escolher roteadores…'),
          sel.length ? h('button', { class: 'btn', onclick: () => { chosen.clear(); draw(); } }, 'Limpar') : null)),
      h('div', { class: 'card' + (sel.length ? '' : ' off') }, h('h2', null, '3. Escolher firmware'),
        h('p', { class: 'hint' }, sel.length ? `O pacote será conferido contra os ${sel.length} roteador(es) escolhidos.` : 'Escolha os roteadores primeiro.'),
        h('button', { class: 'btn primary', disabled: !sel.length || !firmware.length, onclick: firmwareModal }, firmware.length ? 'Escolher firmware…' : 'Envie um pacote primeiro')));
  }

  // ----- passo 2: modal dos roteadores, agrupados por tag -----
  function routersModal() {
    const draft = new Set(chosen);
    const tagged = devices.some((d) => d.tags.length);
    const body = h('div'); const count = h('span', { class: 'muted' });
    const ok = h('button', { class: 'btn primary', onclick: () => { chosen.clear(); draft.forEach((i) => chosen.add(i)); close(); draw(); } }, 'Confirmar');
    const cancel = h('button', { class: 'btn', onclick: () => close() }, 'Cancelar');
    const close = openModal('Escolher roteadores', body, [count, h('span', { class: 'spacer' }), cancel, ok]);
    const search = h('input', { type: 'search', placeholder: 'Filtrar por nome, modelo ou tag…', 'aria-label': 'Filtrar' });
    const list = h('div');
    search.addEventListener('input', render);
    function sync() { count.textContent = `${draft.size} selecionado(s)`; ok.disabled = false; }
    function render() {
      if (!tagged && !allowUntagged) {
        body.replaceChildren(h('div', { class: 'banner warn' }, 'Você não possui tag nos roteadores. Deseja continuar?'),
          h('p', { class: 'hint' }, 'Com tags (ex.: loja-001) os roteadores ficam agrupados e dá para atualizar uma loja por vez.'),
          h('button', { class: 'btn primary', onclick: () => { allowUntagged = true; render(); } }, 'Continuar sem tags'));
        ok.disabled = true; count.textContent = ''; return;
      }
      body.replaceChildren(search, list); sync();
      const q = search.value.trim().toLowerCase();
      const match = (d, t) => !q || [d.identity, d.model, d.id, t].some((v) => String(v || '').toLowerCase().includes(q));
      const groups = new Map();
      for (const d of devices) for (const t of (d.tags.length ? d.tags : ['(sem tag)'])) { if (match(d, t)) { if (!groups.has(t)) groups.set(t, []); groups.get(t).push(d); } }
      const names = [...groups.keys()].sort((a, b) => (a === '(sem tag)') - (b === '(sem tag)') || a.localeCompare(b));
      list.replaceChildren(...(names.length ? names.map((t) => {
        const ds = groups.get(t);
        const gcb = h('input', { type: 'checkbox', checked: ds.every((d) => draft.has(d.id)), 'aria-label': 'Grupo ' + t,
          onchange: () => { ds.forEach((d) => (gcb.checked ? draft.add(d.id) : draft.delete(d.id))); render(); } });
        return h('div', { class: 'grp-box' }, h('label', { class: 'grp' }, gcb, h('span', { class: 'tag' }, t), h('span', { class: 'muted' }, `${ds.length} roteador(es)`)),
          ...ds.map((d) => h('label', { class: 'dev' }, h('input', { type: 'checkbox', checked: draft.has(d.id), onchange: (e) => { if (e.target.checked) draft.add(d.id); else draft.delete(d.id); render(); } }),
            h('span', { class: 'dn' }, d.identity || h('span', { class: 'muted' }, '(sem nome)')), h('span', { class: 'muted' }, [d.model, d.arch, d.software].filter(Boolean).join(' · ')), status(d.online))));
      }) : [h('p', { class: 'muted' }, 'Nada encontrado.')]));
    }
    render();
  }

  // ----- passo 3: modal do firmware, com a conferencia de arquitetura -----
  function firmwareModal() {
    const sel = devices.filter((d) => chosen.has(d.id));
    let pick = null; let info = null; // info: id -> { packages | error }, lido do proprio roteador
    const list = h('div', { class: 'fw-list' }); const verdict = h('div'); const status0 = h('div');
    const go = h('button', { class: 'btn primary', disabled: true }, 'Atualizar');
    const close = openModal(`Escolher firmware para ${sel.length} roteador(es)`, h('div', null, status0, list, verdict), [h('span', { class: 'spacer' }), h('button', { class: 'btn', onclick: () => close() }, 'Cancelar'), go]);
    const selectable = (f) => !/\.npk$/i.test(f.name) || f.pkg === 'routeros';
    const isNpk = (f) => /\.npk$/i.test(f.name);
    // pacotes ativos de cada roteador que NAO tem o .npk da mesma versao/arquitetura no servidor
    function missingFor(f, d) {
      const i = info && info[d.id]; if (!isNpk(f) || !i || i.error) return [];
      return (i.packages || []).filter((pk) => !pk.disabled && pk.name !== f.pkg
        && !firmware.some((x) => x.pkg === pk.name && x.version === f.version && normArchUi(x.arch) === normArchUi(f.arch)))
        .map((pk) => ({ name: pk.name, installed: pk.version, need: `${pk.name}-${f.version}${f.arch && normArchUi(f.arch) !== 'x86' ? '-' + f.arch : ''}.npk` }));
    }
    function check(f) {
      const bad = sel.filter((d) => archCheck(f, d) === 'bad'); const unk = sel.filter((d) => archCheck(f, d) === 'unknown');
      const unread = isNpk(f) && info ? sel.filter((d) => info[d.id] && info[d.id].error) : [];
      const miss = sel.map((d) => ({ d, m: missingFor(f, d) })).filter((x) => x.m.length);
      return { bad, unk, unread, miss, ok: !!(!isNpk(f) || info) && !bad.length && !unread.length && !miss.length };
    }
    function render() {
      list.replaceChildren(...firmware.filter(selectable).map((f) => { const c = check(f);
        const lab = c.bad.length ? ['err', 'arquitetura errada'] : c.miss.length ? ['err', 'faltam pacotes'] : c.unread.length ? ['err', 'pacotes não lidos'] : !c.ok ? ['warn', 'lendo pacotes…'] : c.unk.length ? ['warn', 'não confirmada'] : ['ok', 'compatível'];
        return h('button', { class: 'fw-row' + (pick === f.name ? ' on' : ''), onclick: () => { pick = f.name; render(); } },
          h('span', { class: 'mono' }, f.name), h('span', { class: 'muted' }, [f.version && 'v' + f.version, f.arch, fmtMB(f.size)].filter(Boolean).join(' · ')),
          h('span', { class: 'pill ' + lab[0] }, lab[1])); }));
      const f = firmware.find((x) => x.name === pick);
      const block = (...kids) => { verdict.replaceChildren(...kids); go.disabled = true; go.textContent = 'Bloqueado'; };
      if (!f) { verdict.replaceChildren(h('p', { class: 'hint' }, 'Clique num pacote para conferir.')); go.disabled = true; go.textContent = 'Atualizar'; return; }
      const c = check(f);
      const names = (arr) => arr.map((d) => `${d.identity || d.id} (${d.arch || '?'})`).join(', ');
      if (c.bad.length) return block(h('div', { class: 'banner err' }, h('strong', null, 'Olha só, a arquitetura está errada. '),
        `O pacote ${f.name} é ${f.arch}, mas ${c.bad.length} roteador(es) escolhido(s) não é: ${names(c.bad)}. Revise o pacote que você enviou (ou os roteadores escolhidos). A atualização está bloqueada.`));
      if (isNpk(f) && !info) return block(h('div', { class: 'banner warn' }, 'Lendo os pacotes instalados nos roteadores…'));
      if (c.unread.length) return block(h('div', { class: 'banner err' }, h('strong', null, 'Não consegui ler os pacotes de: '), c.unread.map((d) => `${d.identity || d.id} (${info[d.id].error})`).join('; '),
        h('div', { class: 'hint' }, 'Sem saber quais pacotes o roteador tem, a atualização fica bloqueada para não correr risco.')));
      if (c.miss.length) return block(h('div', { class: 'banner err' }, h('strong', null, 'Opa, essa atualização vai dar erro. '),
        'Faltam pacotes adicionais que o roteador tem instalados. Atualizando só o RouterOS, o roteador rejeita a atualização. Envie estes arquivos no passo 1 (mesma versão e arquitetura):',
        h('ul', { class: 'misslist' }, c.miss.flatMap((x) => x.m.map((m) => h('li', null, h('strong', { class: 'mono' }, m.need), ` — ${x.d.identity || x.d.id} tem ${m.name} ${m.installed}`))))));
      const together = isNpk(f) ? [...new Set(sel.flatMap((d) => ((info[d.id] && info[d.id].packages) || []).filter((pk) => !pk.disabled).map((pk) => pk.name)))] : [];
      verdict.replaceChildren(...[h('div', { class: 'banner ok' }, h('strong', null, 'Será atualizado. '),
        `${f.name} é compatível com os ${sel.length} roteador(es)${together.length ? '. Vão juntos, conforme o que cada um tem instalado: ' + together.join(', ') : ''}. Cada um vai baixar os pacotes, instalar e reiniciar.`),
        c.unk.length ? h('div', { class: 'banner warn' }, `Arquitetura não confirmada em ${c.unk.length}: ${names(c.unk)}. Use "Ler tudo do equipamento" para o servidor conferir; se for diferente, o servidor recusa.`) : null,
        sel.some((d) => !d.online) ? h('div', { class: 'banner warn' }, `${sel.filter((d) => !d.online).length} offline: ele precisa estar online para a interface ler os pacotes; se não estiver, a atualização dele é recusada.`) : null].filter(Boolean));
      go.disabled = false; go.textContent = `Atualizar ${sel.length} roteador(es)`;
    }
    go.addEventListener('click', async () => {
      const f = firmware.find((x) => x.name === pick); if (!f || !check(f).ok) return;
      if (await act(go, () => api('POST', '/firmware/' + encodeURIComponent(f.name) + '/apply', { devices: sel.map((d) => d.id) }), 'Ordens enviadas.')) { close(); chosen.clear(); draw(); loadJobs(); }
    });
    render();
    status0.replaceChildren(h('p', { class: 'hint' }, 'Lendo os pacotes instalados em cada roteador (consulta só de leitura)…'));
    api('POST', '/firmware-inspect', { devices: sel.map((d) => d.id) }).then(({ results }) => {
      info = Object.fromEntries(results.map((r) => [r.id, r]));
      status0.replaceChildren(h('p', { class: 'hint' }, 'Pacotes instalados: ' + sel.map((d) => `${d.identity || d.id}: ${info[d.id] && !info[d.id].error ? info[d.id].packages.filter((pk) => !pk.disabled).map((pk) => pk.name).join(', ') : 'não lido'}`).join(' | ')));
      render();
    }).catch((e) => { status0.replaceChildren(h('div', { class: 'banner err' }, 'Falha ao ler os pacotes: ' + e.message)); });
  }

  function errorModal(j, d, o) {
    const [c, t] = FW_STATE[d.state] || ['', d.state];
    const kv = (k, v) => [h('dt', null, k), h('dd', null, v ?? '—')];
    const body = h('div', null,
      h('dl', { class: 'kv' }, ...kv('Situação', h('span', { class: 'pill ' + c }, t)), ...kv('Resumo', o ? FW_ORIGIN[o] : '—'),
        ...kv('Roteador', d.identity || d.id), ...kv('Pacote', h('span', { class: 'mono' }, j.firmware)),
        ...kv('Enviado', new Date(j.startedAt).toLocaleString('pt-BR')), ...kv('Versão antes / agora', `${d.from || '—'} / ${d.now || '—'}`)),
      h('h3', null, 'O que aconteceu'), h('div', { class: 'banner err errbox' }, d.msg || '—'),
      d.raw ? [h('h3', null, 'Dados técnicos'), h('pre', { class: 'raw' }, JSON.stringify(d.raw, null, 2))] : null);
    const close = openModal('Investigar erro', body, [h('span', { class: 'spacer' }), h('button', { class: 'btn', onclick: () => close() }, 'Fechar')]);
  }

  async function loadJobs() {
    try {
      const { jobs } = await api('GET', '/firmware-jobs');
      if (gen !== pageGen) return;
      jobsBox.replaceChildren(h('h2', null, 'Atualizações recentes'), jobs.length ? h('div', { class: 'table-wrap' }, h('table', { class: 'compact' },
        h('thead', null, h('tr', null, ['Quando', 'Pacote', 'Roteador', 'Antes', 'Agora', 'Situação', 'Resumo', ''].map((x) => h('th', null, x)))),
        h('tbody', null, jobs.flatMap((j) => j.devices.map((d) => { const [c, t] = FW_STATE[d.state] || ['', d.state]; const o = ['falhou', 'recusado', 'erro'].includes(d.state) ? fwOrigin(d) : null;
          return h('tr', null, h('td', { class: 'muted' }, agoIso(j.startedAt)), h('td', { class: 'mono' }, j.firmware), h('td', null, d.identity || d.id),
            td(d.from), td(d.now), h('td', null, h('span', { class: 'pill ' + c }, t)),
            h('td', null, o ? FW_ORIGIN[o] : h('span', { class: 'muted' }, '—')),
            h('td', null, d.msg ? h('button', { class: 'btn sm', title: 'Investigar este erro', 'aria-label': 'Investigar este erro', onclick: () => errorModal(j, d, o) }, magnifier()) : null)); }))))) : h('p', { class: 'muted' }, 'Nada ainda.'));
    } catch { /* mantem o que estava */ }
  }
  await loadAll(); await loadJobs();
  timer = setInterval(loadJobs, 15000);
}

// ---------- atividade ----------
async function pageActivity() {
  setTab('activity'); stopTimer();
  view.replaceChildren(h('h1', null, 'Atividade'), h('p', { class: 'sub' }, 'O que foi feito por esta interface (últimas 100 ações).'), h('p', { class: 'muted' }, 'Carregando…'));
  try {
    const { activity } = await api('GET', '/activity');
    const box = activity.length ? h('div', { class: 'card table-wrap' }, h('table', null,
      h('thead', null, h('tr', null, ['Quando', 'Equipamento', 'Ação', 'Detalhe', 'Resultado'].map((x) => h('th', null, x)))),
      h('tbody', null, activity.map((a) => h('tr', null, h('td', { class: 'muted' }, new Date(a.t).toLocaleString('pt-BR')),
        h('td', { class: 'mono' }, a.device), h('td', null, a.action), h('td', null, a.detail || ''), h('td', null, a.result || ''))))))
      : h('div', { class: 'card empty' }, 'Nenhuma ação ainda.');
    view.replaceChildren(h('h1', null, 'Atividade'), h('p', { class: 'sub' }, 'O que foi feito por esta interface (últimas 100 ações).'), box);
  } catch (e) { view.append(h('div', { class: 'banner err' }, e.message)); }
}

// ---------- ajuda ----------
function pageHelp() {
  setTab('help'); stopTimer();
  view.replaceChildren(h('h1', null, 'Como funciona'), h('p', { class: 'sub' }, 'Resumo do TR-069 para quem está começando.'),
    h('div', { class: 'card help' }, h('h2', null, 'A ideia'),
      h('p', null, 'O equipamento (CPE) é quem liga para o servidor (ACS), não o contrário. Quando você manda uma configuração, o ACS guarda a ordem e entrega na próxima conexão. Esta tela fala com o GenieACS, que é o ACS.')),
    h('div', { class: 'card' }, h('h2', null, 'Passo a passo para um MikroTik'), h('ol', { class: 'steps' },
      h('li', null, 'Instale o pacote ', h('code', null, 'tr069-client'), ' (mesma versão do RouterOS) e reinicie.'),
      h('li', null, 'Configure: ', h('code', null, `/tr069-client set acs-url=${acsUrl(settings)} enabled=yes`)),
      h('li', null, 'O equipamento aparece em "Equipamentos". Clique nele para configurar nome, PPPoE e tags.'))),
    h('div', { class: 'card' }, h('h2', null, 'Fila ou na hora?'),
      h('p', null, 'A interface tenta falar com o equipamento imediatamente (connection request). Se ele não responder, a tarefa fica na fila e roda no próximo contato. Quando isso acontece, você vê "na fila".')),
    h('div', { class: 'card' }, h('h2', null, 'Limites desta versão'), h('ul', null,
      h('li', null, 'Só MikroTik (modelo TR-181 com extensões X_MIKROTIK).'),
      h('li', null, 'Leitura: saúde, interfaces, rede, clientes da LAN e PPPoE. Diagnóstico: ping, traceroute e teste de velocidade.'),
      h('li', null, 'Configuração: nome, PPPoE client e tags. DHCP server, firewall e Wi-Fi ficam para as próximas etapas.'),
      h('li', null, 'O CHR com licença gratuita limita o upload a 1 Mbps; o teste de velocidade ↑ mostra isso.'),
      h('li', null, 'Laboratório: sem autenticação dos equipamentos no ACS.'))));
}

// ---------- rotas ----------
function route() {
  pageGen++;
  const hash = location.hash.replace(/^#/, '') || '/';
  if (!me) return;
  if (!isAdmin() && /^\/(firmware|activity|settings|users)$/.test(hash)) { location.hash = '#/'; return; }
  const m = /^\/device\/(.+)$/.exec(hash);
  if (m) return pageDevice(decodeURIComponent(m[1]));
  if (hash === '/firmware') return pageFirmware();
  if (hash === '/activity') return pageActivity();
  if (hash === '/help') return pageHelp();
  if (hash === '/settings') return pageSettings();
  if (hash === '/users') return pageUsers();
  return pageDevices();
}
window.addEventListener('hashchange', route);

// ---------- PWA ----------
// Service worker e instalacao so funcionam em HTTPS (ou localhost); em http://IP o navegador ignora.
if ('serviceWorker' in navigator && window.isSecureContext) navigator.serviceWorker.register('/sw.js').catch(() => {});
let installEvt = null;
const installBtn = document.getElementById('install');
window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installEvt = e; if (installBtn) installBtn.hidden = false; });
if (installBtn) installBtn.addEventListener('click', async () => { if (!installEvt) return; installEvt.prompt(); await installEvt.userChoice.catch(() => {}); installEvt = null; installBtn.hidden = true; });
window.addEventListener('appinstalled', () => { if (installBtn) installBtn.hidden = true; });

// ---------- login e usuarios ----------
let healthTimer = null;
function applyRole() {
  document.body.classList.toggle('role-cliente', !!me && me.role !== 'admin');
  document.body.classList.toggle('logged-out', !me);
  const who = $('#whoami'); if (who) who.textContent = me ? me.username + (me.role === 'admin' ? ' (admin)' : '') : '';
}
function showLogin(msg) {
  stopTimer(); clearInterval(healthTimer); healthTimer = null; applyRole();
  const u = h('input', { name: 'username', autocomplete: 'username', autocapitalize: 'none', required: true, 'aria-label': 'Usuário' });
  const p = h('input', { name: 'password', type: 'password', autocomplete: 'current-password', required: true, 'aria-label': 'Senha' });
  const err = h('div', { class: 'banner err', hidden: !msg }, msg || '');
  const btn = h('button', { class: 'btn primary', type: 'submit' }, 'Entrar');
  const form = h('form', { class: 'card login' }, h('h1', null, 'Entrar'), err,
    h('label', null, 'Usuário', u), h('label', null, 'Senha', p), h('div', { class: 'actions' }, btn),
    h('p', { class: 'muted login-hint' }, 'Esqueceu a senha? Mande uma mensagem no nosso WhatsApp e escolha "Senha do sistema".'));
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault(); btn.disabled = true; err.hidden = true;
    try { const r = await api('POST', '/login', { username: u.value, password: p.value }); me = r.user; await startApp(); }
    catch (e) { err.textContent = e.message; err.hidden = false; btn.disabled = false; p.value = ''; p.focus(); }
  });
  view.replaceChildren(form); u.focus();
}
async function logout() { try { await api('POST', '/logout'); } catch { /* ja saiu */ } me = null; try { sessionStorage.removeItem('tr069lab.auto1'); } catch { /* sem storage */ } location.hash = '#/'; showLogin(); }
async function startApp() {
  applyRole();
  if (isAdmin()) { health(); healthTimer = setInterval(health, 15000); }
  await loadSettings(); route();
}

async function pageUsers() {
  setTab('users'); stopTimer();
  const body = h('div');
  view.replaceChildren(h('h1', null, 'Usuários'),
    h('p', { class: 'sub' }, 'Administrador vê todos os equipamentos. Cliente vê só os equipamentos que têm a tag dele (adicione a tag no equipamento, aba "Nome e tags").'), body);
  const newBtn = h('button', { class: 'btn primary', onclick: () => openNewUser() }, '+ Novo usuário');
  // formulário de novo usuário em janela modal (Salvar cria; erro mantém a janela aberta)
  function openNewUser() {
    const fld = (label, el) => h('div', { class: 'field' }, h('label', null, label), el);
    const nu = h('input', { placeholder: 'minúsculas, ex.: joao', maxlength: 32, autocomplete: 'off' });
    const np = h('input', { placeholder: 'mínimo 6 caracteres', type: 'text', autocomplete: 'off' });
    const nr = h('select', null, h('option', { value: 'cliente' }, 'Cliente'), h('option', { value: 'admin' }, 'Administrador'));
    const nt = h('input', { placeholder: 'ex.: cliente-joao', maxlength: 64, autocomplete: 'off' });
    const nn = h('input', { placeholder: 'nome e sobrenome', maxlength: 80, autocomplete: 'off' });
    const nw = h('input', { placeholder: 'DDD + número', inputmode: 'tel', maxlength: 20, autocomplete: 'off' });
    const nc = h('input', { placeholder: '3 primeiros dígitos', inputmode: 'numeric', maxlength: 3, autocomplete: 'off' });
    const roleHint = h('p', { class: 'hint' });
    const clientBox = h('div', null,
      h('div', { class: 'user-form' }, fld('Tag do cliente', nt), fld('Nome completo', nn)),
      h('h3', null, 'Atendimento por WhatsApp'),
      h('div', { class: 'user-form' }, fld('WhatsApp', nw), fld('CPF (3 primeiros dígitos)', nc)),
      h('p', { class: 'hint' }, 'WhatsApp e os 3 primeiros dígitos do CPF identificam o cliente no atendimento automático (troca de Wi-Fi por link). O número fica guardado completo, mas só aparece como •••• 1234.'));
    const syncRole = () => {
      const adm = nr.value === 'admin'; clientBox.hidden = adm;
      roleHint.textContent = adm ? 'Administrador vê e altera tudo, inclusive usuários.'
        : 'O cliente só vê os equipamentos com a tag dele: atualizar e mudar o Wi-Fi. Não vê PPPoE, firmware, configurações nem outros equipamentos.';
    };
    nr.addEventListener('change', syncRole); syncRole();
    const save = h('button', { class: 'btn primary' }, 'Salvar');
    const form = h('form', { class: 'new-user' },
      h('div', { class: 'user-form' }, fld('Usuário', nu), fld('Senha', np)),
      fld('Permissão', nr), roleHint, clientBox);
    const submit = async () => {
      if (save.disabled) return;
      const r = await act(save, () => api('POST', '/users', nr.value === 'admin' ? { username: nu.value, password: np.value, role: 'admin', tag: null }
        : { username: nu.value, password: np.value, role: 'cliente', tag: nt.value, fullName: nn.value, whatsapp: nw.value, cpf3: nc.value }), 'Usuário criado.');
      if (r) { close(); load(); }
    };
    form.addEventListener('submit', (e) => { e.preventDefault(); submit(); });
    form.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.tagName === 'INPUT') { e.preventDefault(); submit(); } });
    save.addEventListener('click', submit);
    const close = openModal('Novo usuário', form, [h('span', { class: 'spacer' }), h('button', { class: 'btn', onclick: () => close() }, 'Cancelar'), save]);
    nu.focus();
  }
  // janela pequena com formulário: Enter ou Salvar envia; erro mantém a janela aberta
  function formModal(title, content, okLabel, onSave, danger) {
    const ok = h('button', { class: 'btn ' + (danger ? 'danger-solid' : 'primary') }, okLabel);
    const form = h('form', { class: 'new-user' }, content);
    const submit = async () => {
      if (ok.disabled) return;
      const r = await onSave(ok);
      if (r) { close(); load(); }
    };
    form.addEventListener('submit', (e) => { e.preventDefault(); submit(); });
    form.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.tagName === 'INPUT' && e.target.type !== 'checkbox') { e.preventDefault(); submit(); } });
    ok.addEventListener('click', submit);
    const close = openModal(title, form, [h('span', { class: 'spacer' }), h('button', { class: 'btn', onclick: () => close() }, 'Cancelar'), ok], { small: true });
    const first = form.querySelector('input'); (first || ok).focus();
    if (first && first.value) first.select();
  }
  const fld = (label, el, hint) => h('div', { class: 'field' }, h('label', null, label), el, hint ? h('p', { class: 'hint' }, hint) : null);
  const putUser = (x, btn, body, msg) => act(btn, () => api('PUT', '/users/' + encodeURIComponent(x.username), body), msg);

  function editPassword(x) {
    const p1 = h('input', { type: 'password', placeholder: 'mínimo 6 caracteres', autocomplete: 'new-password' });
    const p2 = h('input', { type: 'password', placeholder: 'repita a senha', autocomplete: 'new-password' });
    const show = h('input', { type: 'checkbox' });
    show.addEventListener('change', () => { p1.type = p2.type = show.checked ? 'text' : 'password'; });
    formModal('Trocar senha de ' + x.username, [
      h('div', { class: 'user-form' }, fld('Nova senha', p1), fld('Repetir senha', p2)),
      h('label', { class: 'check' }, show, ' Mostrar senha'),
      h('p', { class: 'hint' }, 'Ao trocar a senha, a sessão aberta deste usuário é encerrada.')],
    'Salvar', (btn) => {
      if (p1.value.length < 6) { toast('A senha precisa de pelo menos 6 caracteres.', true); p1.focus(); return null; }
      if (p1.value !== p2.value) { toast('As senhas não conferem.', true); p2.focus(); return null; }
      return putUser(x, btn, { password: p1.value }, 'Senha alterada.');
    });
  }

  function editTag(x) {
    const t = h('input', { value: x.tag || '', placeholder: 'ex.: cliente-joao', maxlength: 64, autocomplete: 'off' });
    formModal('Mudar tag de ' + x.username, [fld('Tag do cliente', t, 'O cliente passa a ver só os equipamentos que têm esta tag.')],
      'Salvar', (btn) => {
        const v = t.value.trim();
        if (!v) { toast('Informe a tag.', true); t.focus(); return null; }
        if (v === (x.tag || '')) return true; // nada mudou
        return putUser(x, btn, { tag: v }, 'Tag alterada.');
      });
  }

  function editContact(x) {
    const fn = h('input', { value: x.fullName || '', placeholder: 'nome e sobrenome', maxlength: 80, autocomplete: 'off' });
    const wa = h('input', { placeholder: x.whatsapp ? 'atual: ' + x.whatsapp + ' (em branco = manter)' : 'DDD + número', inputmode: 'tel', maxlength: 20, autocomplete: 'off' });
    const cpf = h('input', { placeholder: x.hasCpf3 ? 'cadastrado (em branco = manter)' : '3 primeiros dígitos', inputmode: 'numeric', maxlength: 3, autocomplete: 'off' });
    const waDel = h('input', { type: 'checkbox' }); const cpfDel = h('input', { type: 'checkbox' });
    waDel.addEventListener('change', () => { wa.disabled = waDel.checked; if (waDel.checked) wa.value = ''; });
    cpfDel.addEventListener('change', () => { cpf.disabled = cpfDel.checked; if (cpfDel.checked) cpf.value = ''; });
    formModal('Atendimento de ' + x.username, [
      fld('Nome completo', fn),
      h('div', { class: 'user-form' },
        h('div', null, fld('WhatsApp', wa), x.whatsapp ? h('label', { class: 'check' }, waDel, ' Remover WhatsApp') : null),
        h('div', null, fld('CPF (3 primeiros dígitos)', cpf), x.hasCpf3 ? h('label', { class: 'check' }, cpfDel, ' Remover CPF') : null)),
      h('p', { class: 'hint' }, 'Campo em branco fica como está. O número aparece só como •••• 1234 e o CPF nunca é exibido.')],
    'Salvar', (btn) => {
      const b = {};
      if (fn.value.trim() !== (x.fullName || '')) b.fullName = fn.value.trim();
      if (waDel.checked) b.whatsapp = ''; else if (wa.value.trim()) b.whatsapp = wa.value.trim();
      if (cpfDel.checked) b.cpf3 = ''; else if (cpf.value.trim()) b.cpf3 = cpf.value.trim();
      if (!Object.keys(b).length) { toast('Nada foi alterado.'); return true; }
      return putUser(x, btn, b, 'Dados de atendimento salvos.');
    });
  }

  function removeUser(x) {
    formModal('Apagar usuário', [h('p', null, 'Apagar o usuário ', h('b', null, x.username), x.fullName ? ' (' + x.fullName + ')' : '', '?'),
      h('p', { class: 'hint' }, 'A sessão dele é encerrada e o acesso deixa de existir. Os equipamentos e a tag não são alterados.')],
    'Apagar', (btn) => act(btn, () => api('DELETE', '/users/' + encodeURIComponent(x.username)), 'Usuário apagado.'), true);
  }

  async function load() {
    try {
      const { users } = await api('GET', '/users');
      const rows = users.map((x) => [td(h('b', null, x.username)), td(x.role === 'admin' ? 'Administrador' : 'Cliente'),
        td(x.tag ? h('span', { class: 'tag' }, x.tag) : '—'),
        td(x.fullName || '—'), td(x.whatsapp || '—'), td(x.role === 'cliente' ? (x.hasCpf3 ? 'cadastrado' : '—') : ''),
        td(h('div', { class: 'row-actions' },
          h('button', { class: 'btn sm', onclick: () => editPassword(x) }, 'Trocar senha'),
          x.role === 'cliente' ? h('button', { class: 'btn sm', onclick: () => editTag(x) }, 'Mudar tag') : null,
          x.role === 'cliente' ? h('button', { class: 'btn sm', onclick: () => editContact(x) }, 'Atendimento') : null,
          x.username === me.username ? null : h('button', { class: 'btn sm danger', onclick: () => removeUser(x) }, 'Apagar')))]);
      body.replaceChildren(h('div', { class: 'card' },
        h('div', { class: 'card-h' }, h('h2', null, 'Usuários cadastrados'), newBtn),
        table(['Usuário', 'Papel', 'Tag', 'Nome', 'WhatsApp', 'CPF', 'Ações'], rows)));
    } catch (e) { body.replaceChildren(h('div', { class: 'banner err' }, e.message)); }
  }
  await load();
}

$('#logout').addEventListener('click', logout);
api('GET', '/me').then((r) => { me = r.user; return startApp(); }).catch(() => showLogin());
