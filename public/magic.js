'use strict';
/* Pagina do link magico (sem login). O codigo no endereco autoriza so a acao pedida no WhatsApp. */
const app = document.getElementById('app');
const token = (location.pathname.match(/^\/m\/([A-Za-z0-9_-]{20,64})$/) || [])[1];
const api = '/magic/api/' + token;

function h(tag, attrs, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === false || v == null) continue;
    if (k.startsWith('on')) e.addEventListener(k.slice(2), v); else e.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat()) if (k != null && k !== false) e.append(k.nodeType ? k : document.createTextNode(String(k)));
  return e;
}
function fail(msg) { app.replaceChildren(h('h1', null, 'Link indisponível'), h('p', { class: 'err' }, msg)); }
const bandName = (b) => (/5/.test(b || '') ? '5 GHz' : /2\.4/.test(b || '') ? '2,4 GHz' : b || '');
const bytes = (s) => new TextEncoder().encode(s).length;

async function load() {
  if (!token) return fail('Endereço inválido.');
  let d;
  try {
    const r = await fetch(api, { cache: 'no-store' });
    d = await r.json().catch(() => ({}));
    if (!r.ok) return fail(d.error || 'Não foi possível abrir o link.');
  } catch { return fail('Sem conexão com o servidor.'); }
  if (d.action === 'portal') return portalForm(d);
  if (d.action === 'portas') return portasPage(d);
  const senha = d.action === 'senha';
  const nets = d.networks.filter((n) => (senha ? n.canPassword : n.canSsid));
  if (!nets.length) return fail('Este equipamento não permite essa troca por aqui. Responda no WhatsApp para falar com um atendente.');
  const until = new Date(d.expiresAt).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
  const err = h('p', { class: 'err', hidden: true });
  const btn = h('button', { type: 'submit' }, senha ? 'Trocar senha' : 'Trocar nome');
  const form = h('form', null);
  let fields;
  if (senha) {
    // com mais de uma rede o cliente escolhe qual(is) trocar (nenhuma vem marcada)
    const checks = nets.map((n) => h('input', { type: 'checkbox', checked: nets.length === 1, value: n.ap }));
    const p1 = h('input', { type: 'password', autocomplete: 'new-password', minlength: 8, maxlength: 63, required: true });
    const p2 = h('input', { type: 'password', autocomplete: 'new-password', minlength: 8, maxlength: 63, required: true });
    const sh = h('input', { type: 'checkbox', onchange: () => { p1.type = p2.type = sh.checked ? 'text' : 'password'; } });
    form.append(...(nets.length > 1
      ? [h('label', null, 'Em qual rede trocar a senha?'),
        ...nets.map((n, i) => h('label', { class: 'net' }, checks[i], h('span', null, h('b', null, n.ssid), h('br'), h('span', { class: 'band' }, 'Rede ' + bandName(n.band))))),
        h('p', { class: 'hint' }, 'Marque uma ou as duas.')]
      : [h('p', { class: 'muted' }, 'Rede: ', h('b', null, nets[0].ssid))]),
      h('label', null, 'Nova senha', p1), h('p', { class: 'hint' }, 'De 8 a 63 caracteres, sem acentos.'),
      h('label', null, 'Repita a nova senha', p2),
      h('label', { class: 'show' }, sh, 'Mostrar senha'),
      h('p', { class: 'warn' }, 'Ao trocar, os aparelhos conectados no Wi-Fi vão desconectar. Conecte de novo com a nova senha.'));
    fields = () => {
      if (p1.value !== p2.value) throw new Error('As senhas não são iguais.');
      if (!/^[\x20-\x7e]{8,63}$/.test(p1.value)) throw new Error('A senha precisa ter de 8 a 63 caracteres, sem acentos.');
      const aps = checks.filter((c) => c.checked).map((c) => Number(c.value));
      if (!aps.length) throw new Error('Marque em qual rede quer trocar a senha.');
      return aps.map((ap) => ({ ap, password: p1.value }));
    };
  } else {
    const inputs = nets.map((n) => h('input', { type: 'text', value: n.ssid, maxlength: 32, autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false' }));
    form.append(...nets.map((n, i) => h('label', null, nets.length > 1 ? `Nome da rede ${bandName(n.band)}` : 'Novo nome da rede', inputs[i])),
      h('p', { class: 'hint' }, nets.length > 1 ? 'Altere só a rede que quiser; a outra fica como está. Até 32 caracteres. A senha continua a mesma.' : 'Até 32 caracteres. A senha continua a mesma.'),
      h('p', { class: 'warn' }, 'Ao trocar, os aparelhos vão desconectar. Procure a rede com o novo nome e conecte de novo.'));
    fields = () => {
      const ch = [];
      nets.forEach((n, i) => {
        const v = inputs[i].value.trim();
        if (!v || bytes(v) > 32) throw new Error('O nome precisa ter de 1 a 32 caracteres (acentos contam mais).');
        if (v !== n.ssid) ch.push({ ap: n.ap, ssid: v });
      });
      if (!ch.length) throw new Error('O nome é igual ao atual.');
      return ch;
    };
  }
  form.append(err, btn);
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault(); err.hidden = true;
    let changes; try { changes = fields(); } catch (e) { err.textContent = e.message; err.hidden = false; return; }
    btn.disabled = true; btn.textContent = 'Aplicando no roteador… (até 30 s)';
    try {
      const r = await fetch(api, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ changes }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || 'Não foi possível aplicar.');
      app.replaceChildren(h('div', { class: 'ok' }, h('div', { class: 'big' }, '✅'), h('h1', null, senha ? 'Senha alterada' : 'Nome alterado'),
        h('p', { class: 'muted' }, senha ? 'Conecte seus aparelhos de novo usando a nova senha.' : 'Procure a rede com o novo nome e conecte de novo.'),
        h('p', { class: 'muted' }, 'Mandamos a confirmação no WhatsApp. Responda por lá se conseguiu conectar.')));
    } catch (e) {
      // trocando a senha pelo proprio Wi-Fi a conexao cai antes da resposta: a confirmacao chega pelo WhatsApp
      err.textContent = e instanceof TypeError ? 'A conexão caiu (normal ao trocar o Wi-Fi que você está usando). Veja a confirmação no WhatsApp.' : e.message;
      err.hidden = false; btn.disabled = false; btn.textContent = senha ? 'Trocar senha' : 'Trocar nome';
    }
  });
  app.replaceChildren(h('h1', null, senha ? 'Trocar senha do Wi-Fi' : 'Trocar nome do Wi-Fi'),
    h('p', { class: 'muted' }, `${d.device} · link válido até ${until}`), form);
}
// senha de acesso ao sistema (portal): mostra o usuario e pede a nova senha duas vezes
function portalForm(d) {
  document.title = 'Senha do sistema';
  const until = new Date(d.expiresAt).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
  const err = h('p', { class: 'err', hidden: true });
  const btn = h('button', { type: 'submit' }, 'Trocar senha');
  const p1 = h('input', { type: 'password', autocomplete: 'new-password', minlength: 6, maxlength: 128, required: true });
  const p2 = h('input', { type: 'password', autocomplete: 'new-password', minlength: 6, maxlength: 128, required: true });
  const sh = h('input', { type: 'checkbox', onchange: () => { p1.type = p2.type = sh.checked ? 'text' : 'password'; } });
  // campo de usuario escondido: ajuda o gerenciador de senhas do celular a salvar a senha nova no login certo
  const form = h('form', null,
    h('input', { type: 'text', name: 'username', autocomplete: 'username', value: d.username, hidden: true, readonly: true }),
    h('p', { class: 'muted' }, 'Usuário: ', h('b', null, d.username)),
    h('label', null, 'Nova senha', p1), h('p', { class: 'hint' }, 'Pelo menos 6 caracteres.'),
    h('label', null, 'Repita a nova senha', p2),
    h('label', { class: 'show' }, sh, 'Mostrar senha'),
    h('p', { class: 'warn' }, 'Ao trocar, quem estiver conectado com esse usuário (no celular ou no computador) precisa entrar de novo.'),
    err, btn);
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault(); err.hidden = true;
    const fail2 = (m) => { err.textContent = m; err.hidden = false; };
    if (p1.value !== p2.value) return fail2('As senhas não são iguais.');
    if (p1.value.length < 6) return fail2('A senha precisa ter pelo menos 6 caracteres.');
    btn.disabled = true; btn.textContent = 'Salvando…';
    try {
      const r = await fetch(api, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: p1.value }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || 'Não foi possível trocar a senha.');
      app.replaceChildren(h('div', { class: 'ok' }, h('div', { class: 'big' }, '✅'), h('h1', null, 'Senha trocada'),
        h('p', { class: 'muted' }, 'Use a nova senha para entrar no sistema com o usuário ', h('b', null, d.username), '.'),
        h('p', null, h('a', { class: 'btnlink', href: '/' }, 'Ir para o login'))));
    } catch (e) {
      fail2(e instanceof TypeError ? 'Sem conexão com o servidor. Tente de novo.' : e.message);
      btn.disabled = false; btn.textContent = 'Trocar senha';
    }
  });
  app.replaceChildren(h('h1', null, 'Trocar senha do sistema'), h('p', { class: 'muted' }, `Link válido até ${until}`), form);
}
// redirecionamento de portas: lista as regras do roteador e deixa criar, alterar, ativar/desativar e apagar
const PROTOS = [['TCP', 'TCP'], ['UDP', 'UDP'], ['ALL', 'TCP e UDP (ambos)']];
function portasPage(d) {
  document.title = 'Redirecionamento de portas';
  const until = new Date(d.expiresAt).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
  let state = d;
  const listBox = h('div', null);
  const msg = h('p', { class: 'err', hidden: true });
  const okMsg = h('p', { class: 'okmsg', hidden: true });
  const formBox = h('div', null);
  const say = (m, ok) => { msg.hidden = true; okMsg.hidden = true; const el = ok ? okMsg : msg; el.textContent = m; el.hidden = false; };
  async function send(op, body, btn, label) {
    msg.hidden = true; okMsg.hidden = true;
    const old = btn.textContent; btn.disabled = true; btn.textContent = label || 'Aplicando no roteador…';
    document.querySelectorAll('button').forEach((b) => { b.disabled = true; });
    try {
      const r = await fetch(api, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ op, ...body }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || 'Não foi possível aplicar.');
      state = { ...state, ...j, stale: false };
      say('✅ Pronto: ' + j.rule + '. A confirmação também foi enviada no WhatsApp.', true);
      return true;
    } catch (e) {
      say(e instanceof TypeError ? 'Sem conexão com o servidor. Tente de novo.' : e.message);
      return false;
    } finally {
      document.querySelectorAll('button').forEach((b) => { b.disabled = false; });
      btn.textContent = old; render();
    }
  }
  const ruleText = (r) => `${r.externalRange || r.externalPort} → ${r.internalClient}:${r.internalRange || r.internalPort}`;
  const origOf = (r) => ({ protocol: r.protocol, externalPort: r.externalPort, internalClient: r.internalClient, internalPort: r.internalPort });
  function form(r) { // r = regra em edicao (ou null = nova)
    const lan = state.lan;
    const name = h('input', { type: 'text', maxlength: 32, value: r ? r.name || '' : '', placeholder: 'ex.: Câmera, Jogo, Servidor', autocomplete: 'off' });
    const proto = h('select', null, PROTOS.map(([v, t]) => h('option', { value: v, selected: (r ? r.protocol : 'TCP') === v }, t)));
    const ip = h('input', { type: 'text', inputmode: 'decimal', value: r ? r.internalClient : '', placeholder: lan ? `ex.: ${lan.network.replace(/\.\d+$/, '.')}10` : 'ex.: 192.168.0.10', autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false' });
    const ext = h('input', { type: 'text', inputmode: 'numeric', value: r ? String(r.externalPort) : '', placeholder: 'ex.: 8080', autocomplete: 'off' });
    const int = h('input', { type: 'text', inputmode: 'numeric', value: r ? String(r.internalPort) : '', placeholder: 'ex.: 80', autocomplete: 'off' });
    const en = h('input', { type: 'checkbox', checked: r ? r.enabled : true });
    const btn = h('button', { type: 'submit' }, r ? 'Salvar alteração' : 'Criar redirecionamento');
    const cancel = r ? h('button', { type: 'button', class: 'ghost', onclick: () => { formBox.replaceChildren(form(null)); } }, 'Cancelar edição') : null;
    const f = h('form', { class: 'pmform' },
      h('h2', null, r ? 'Alterar regra' : 'Nova regra'),
      h('label', null, 'Nome (opcional)', name),
      h('label', null, 'Protocolo', proto),
      h('label', null, 'IP do aparelho na sua rede', ip),
      h('p', { class: 'hint' }, lan ? `Digite o IP do aparelho (de ${lan.first} a ${lan.last}).` : 'Digite o IP do aparelho na sua rede.'),
      h('div', { class: 'two' }, h('label', null, 'Porta externa', ext), h('label', null, 'Porta interna', int)),
      h('p', { class: 'hint' }, 'Externa: a porta aberta para a internet. Interna: a porta do aparelho (normalmente igual).'),
      h('label', { class: 'show' }, en, 'Regra ativa'),
      btn, cancel);
    f.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const P = (v) => (/^\d{1,5}$/.test(v.trim()) ? Number(v.trim()) : NaN);
      const rule = { name: name.value.trim(), protocol: proto.value, internalClient: ip.value.trim(), externalPort: P(ext.value), internalPort: P(int.value), enabled: en.checked };
      if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(rule.internalClient)) return say('Digite o IP do aparelho (ex.: 192.168.0.10).');
      if (!(rule.externalPort >= 1 && rule.externalPort <= 65535)) return say('Porta externa: número de 1 a 65535.');
      if (!(rule.internalPort >= 1 && rule.internalPort <= 65535)) return say('Porta interna: número de 1 a 65535.');
      const ok = await send(r ? 'update' : 'create', r ? { orig: origOf(r), rule } : { rule }, btn);
      if (ok) formBox.replaceChildren(form(null));
    });
    return f;
  }
  function render() {
    const rules = state.rules || [];
    listBox.replaceChildren(
      state.stale ? h('p', { class: 'warn' }, 'O roteador não respondeu agora: esta é a última lista lida. As alterações só funcionam com ele ligado.') : null,
      h('h2', null, `Regras (${rules.length})`),
      rules.length ? null : h('p', { class: 'muted' }, 'Nenhum redirecionamento ainda.'),
      ...rules.map((r) => {
        const tg = h('button', { type: 'button', class: 'sm' }, r.enabled ? 'Desativar' : 'Ativar');
        tg.addEventListener('click', () => send('update', { orig: origOf(r), rule: { enabled: !r.enabled } }, tg, '…'));
        const ed = h('button', { type: 'button', class: 'sm ghost' }, 'Alterar');
        ed.addEventListener('click', () => { formBox.replaceChildren(form(r)); formBox.scrollIntoView({ behavior: 'smooth' }); });
        const del = h('button', { type: 'button', class: 'sm danger' }, 'Apagar');
        del.addEventListener('click', () => {
          if (del.dataset.sure) return send('delete', { orig: origOf(r) }, del, '…');
          del.dataset.sure = '1'; del.textContent = 'Confirmar?';
          setTimeout(() => { if (del.isConnected) { delete del.dataset.sure; del.textContent = 'Apagar'; } }, 4000);
        });
        return h('div', { class: 'rule' + (r.enabled ? '' : ' off') },
          h('div', { class: 'rt' }, h('b', null, r.name || 'Sem nome'), h('span', { class: 'pill' + (r.enabled ? ' on' : '') }, r.enabled ? 'Ativa' : 'Desativada')),
          h('div', { class: 'rd' }, `${r.protocolText} · ${ruleText(r)}`),
          h('div', { class: 'rb' }, tg, ed, del));
      }));
  }
  render();
  formBox.replaceChildren(form(null));
  app.replaceChildren(h('h1', null, 'Redirecionamento de portas'),
    h('p', { class: 'muted' }, `${d.device} · link válido até ${until}`),
    msg, okMsg, listBox, formBox,
    h('p', { class: 'warn' }, 'Abrir uma porta deixa o aparelho acessível pela internet. Só redirecione para aparelhos que você conhece e com senha forte.'));
}
load();
