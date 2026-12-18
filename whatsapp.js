'use strict';
/*
 * Atendimento por WhatsApp (GOWA) para TROCA DE WI-FI e da SENHA DO SISTEMA (portal 8088): menu -> 3 primeiros digitos do CPF -> link magico.
 * Fora isso o bot fica calado: grupos, contatos nao cadastrados e conversas com atendente sao ignorados.
 *
 * Fluxo por conversa (chat do WhatsApp):
 *   (qualquer msg de cliente cadastrado) -> menu (lista "Ver opcoes" + numeros)
 *   1 senha / 2 nome -> pede CPF (3 digitos; 3 erros = bloqueio 1 h) -> escolhe equipamento (se tiver mais de 1)
 *   -> link magico (15 min, uso unico) -> roteador confirma -> "Conseguiu conectar?" (Sim encerra / Nao = atendente)
 *   3 senha do sistema -> CPF -> link magico (sem equipamento) -> nova senha do usuario (derruba sessoes) -> aviso no WhatsApp
 *   4 redirecionar porta -> "Pelo link" ou "Por aqui" -> CPF -> equipamento (se tiver mais de 1)
 *     link: pagina /m/<token> lista/cria/altera/ativa/apaga regras (vale 15 min, varias alteracoes; cada uma avisa aqui)
 *     por aqui: cliente manda numa mensagem "PROTOCOLO IP PORTA-EXTERNA PORTA-INTERNA [nome]" (ordem fixa; o IP e
 *     sempre o cliente quem informa) -> cria a regra ativa -> "Posso te ajudar em algo mais?"
 *   5 atendente, 2a resposta invalida ou "Nao" -> bot calado 2 h nessa conversa (atendente humano assume).
 *   Mensagem enviada pelo celular do atendente (is_from_me) tambem cala o bot por 2 h.
 *   Fim de qualquer opcao -> "Posso te ajudar em algo mais?" (Sim = menu de novo / Nao = encerra; proxima msg = menu).
 *   Encerrar na hora: atendente manda "encerrar" ou "sair" pelo celular (bot volta a atender a conversa);
 *   cliente manda "sair"/"encerrar"/"cancelar" -> "Deseja mesmo encerrar?" (Sim encerra e invalida link pendente /
 *   Nao volta para a etapa em que estava, repetindo a pergunta) ou "menu" (menu de novo) em qualquer etapa.
 *
 * Estado das conversas e bloqueios de CPF em DATA_DIR/wa-state.json (sobrevive a reinicio).
 * Variaveis de ambiente: GOWA_URL, GOWA_AUTH (usuario:senha), GOWA_DEVICE, GOWA_WEBHOOK_SECRET, MAGIC_BASE, WA_BOT (1 liga)
 * Numero de telefone NUNCA vai para log/atividade completo: so "•••• 1234".
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MIN = 60e3;
const LINK_TTL = 15 * MIN;
const LINK_REMIND_BEFORE = 5 * MIN;
const LINKS_PER_HOUR = 3;
const FLOW_IDLE = 10 * MIN;        // menu/CPF/equipamento sem resposta: recomeca
const CONFIRM_IDLE = 30 * MIN;     // "Conseguiu conectar?" sem resposta: encerra
const HUMAN_PAUSE = 120 * MIN;     // atendente assumiu: bot calado
const MORE_IDLE = 30 * MIN;        // "Posso te ajudar em algo mais?" sem resposta: encerra
const CPF_TRIES = 3; const CPF_BLOCK = 60 * MIN;

// o que o link faz (texto das mensagens)
const ACTIONS = { senha: 'trocar a senha do Wi-Fi', nome: 'trocar o nome do Wi-Fi', portal: 'trocar a senha de acesso ao sistema', portas: 'gerenciar o redirecionamento de portas' };
const PORT_TRIES = 3;      // mensagens fora do formato antes de chamar o atendente
const PORT_OPS_MAX = 20;   // alteracoes por link de portas

module.exports = function createWhatsApp({ auth, logActivity, dataDir, devicesOf, deviceWifi, applyWifi, portmap }) {
  const GOWA = (process.env.GOWA_URL || 'http://127.0.0.1:3001').replace(/\/$/, '');
  const GOWA_AUTH = 'Basic ' + Buffer.from(process.env.GOWA_AUTH || '').toString('base64');
  const DEVICE = process.env.GOWA_DEVICE || '';
  const SECRET = process.env.GOWA_WEBHOOK_SECRET || '';
  const BASE = (process.env.MAGIC_BASE || 'http://127.0.0.1:8088').replace(/\/$/, '');
  const enabled = process.env.WA_BOT === '1' && !!SECRET && !!DEVICE;

  const linksFile = path.join(dataDir, 'wa-links.json');
  let links = [];
  try { links = JSON.parse(fs.readFileSync(linksFile, 'utf8')).links || []; } catch { links = []; }
  const saveLinks = () => {
    const cut = Date.now() - 24 * 3600e3;
    links = links.filter((l) => l.created > cut);
    try { fs.writeFileSync(linksFile + '.tmp', JSON.stringify({ links }, null, 1), { mode: 0o600 }); fs.renameSync(linksFile + '.tmp', linksFile); } catch (e) { console.error('wa: links sem disco:', e.message); }
  };
  const sha = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');

  const sessions = new Map(); // chat -> { state, user, action, tries, until, t, devices, linkH }
  const cpfBlock = new Map(); // username -> ate quando
  // conversas em disco: reiniciar o servico (publicacao) nao pode "esquecer" quem esta no meio do atendimento
  const stateFile = path.join(dataDir, 'wa-state.json');
  try {
    const st = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    for (const [k, v] of st.sessions || []) sessions.set(k, v);
    for (const [k, v] of st.cpfBlock || []) if (v > Date.now()) cpfBlock.set(k, v);
  } catch { /* primeira vez */ }
  function saveStateNow() {
    try {
      const now = Date.now();
      for (const [k, v] of sessions) if (now - (v.t || 0) > 24 * 3600e3 && !(v.until > now)) sessions.delete(k); // sobras antigas
      for (const [k, v] of cpfBlock) if (v <= now) cpfBlock.delete(k);
      fs.writeFileSync(stateFile + '.tmp', JSON.stringify({ sessions: [...sessions], cpfBlock: [...cpfBlock] }), { mode: 0o600 });
      fs.renameSync(stateFile + '.tmp', stateFile);
    } catch (e) { console.error('wa: estado sem disco:', e.message); }
  }
  let saveTimer = null;
  const saveState = () => { if (!saveTimer) saveTimer = setTimeout(() => { saveTimer = null; saveStateNow(); }, 500); };
  process.on('exit', () => { if (saveTimer) saveStateNow(); });
  const seen = new Map();     // X-Webhook-Request-Id ja processado

  const log = (user, chat, detail, result = 'ok', device = '-') =>
    logActivity({ device, action: 'whatsapp', detail: `${user ? user.username : '?'} (${auth.maskPhone(chat)}): ${detail}`, result });

  // ---------- envio ----------
  async function gowa(p, body) {
    const r = await fetch(GOWA + p, { method: 'POST', headers: { Authorization: GOWA_AUTH, 'X-Device-Id': DEVICE, 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(20000) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.code !== 'SUCCESS') throw new Error(`GOWA ${p}: HTTP ${r.status} ${String(j.message || '').replace(/\d{8,}/g, '<num>').slice(0, 120)}`);
    return j;
  }
  const sendText = (chat, message) => gowa('/send/message', { phone: chat, message }).catch((e) => console.error('wa:', e.message));
  // lista "Ver opcoes" (janela de escolha); se o GOWA recusar, manda o mesmo conteudo em texto numerado
  async function sendList(chat, text, rows, button = 'Ver opções') {
    const numbered = rows.map((r, i) => `${i + 1} – ${r.title}`).join('\n');
    try {
      await gowa('/send/interactive', { phone: chat, body: text + '\n_(ou responda com o número)_',
        buttons: [{ name: 'single_select', params: { title: button, sections: [{ title: 'Opções', rows: rows.map((r) => ({ id: r.id, title: r.title.slice(0, 24), description: r.description })) }] } }] });
    } catch (e) { console.error('wa: lista recusada, mandando texto:', e.message); await sendText(chat, text + '\n\n' + numbered); }
  }

  // ---------- menus ----------
  const firstName = (u) => String(u.fullName || u.username).split(/\s+/)[0];
  const MENU = [
    { id: 'wifi_senha', title: 'Trocar senha do Wi-Fi' },
    { id: 'wifi_nome', title: 'Trocar nome do Wi-Fi' },
    { id: 'portal_senha', title: 'Senha do sistema', description: 'Trocar a senha de acesso ao site' },
    { id: 'portas', title: 'Redirecionar porta', description: 'Abrir porta para câmera, jogo, servidor' },
    { id: 'atendente', title: 'Falar com atendente' },
  ];
  const sendMenu = (chat, u, prefix = '') => sendList(chat, `${prefix}Olá, ${firstName(u)}! Como posso ajudar?`, MENU);
  const YESNO = [{ id: 'conectou_sim', title: 'Sim, conectei' }, { id: 'conectou_nao', title: 'Não consegui' }];
  const MORE = [{ id: 'mais_sim', title: 'Sim' }, { id: 'mais_nao', title: 'Não, obrigado' }];
  const MORE_PORTAL = [...MORE, { id: 'nao_fui_eu', title: 'Não fui eu' }];
  const PMODE = [{ id: 'pm_link', title: 'Pelo link', description: 'Formulário: criar, alterar e apagar regras' }, { id: 'pm_chat', title: 'Por aqui', description: 'Mandando os dados numa mensagem' }];
  const BYE = 'Atendimento encerrado. Quando precisar, é só mandar uma mensagem. 👋';
  // palavras de controle (mensagem inteira): cliente ou atendente
  const RE_END = /^(sair|encerrar|encerra|cancelar|finalizar|fim)$/;
  const RE_MENU = /^(menu|voltar|inicio)$/;
  const ENDASK = [{ id: 'fim_sim', title: 'Sim, encerrar' }, { id: 'fim_nao', title: 'Não, continuar' }];
  // fim de uma opcao: pergunta se precisa de mais alguma coisa (substitui o "bot calado 30 min")
  function askMore(chat, user, text, extra = {}) {
    const portal = extra.portal;
    sessions.set(chat, { state: 'more', user, t: Date.now(), portal, ...extra });
    return sendList(chat, `${text}${text ? '\n\n' : ''}Posso te ajudar em algo mais?`, portal ? MORE_PORTAL : MORE, 'Responder');
  }

  // resposta -> id da opcao (aceita toque na lista, numero ou palavra)
  const norm = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
  function pick(msg, rows, words = []) {
    if (msg.selId && rows.some((r) => r.id === msg.selId)) return msg.selId;
    const t = norm(msg.text);
    const n = /^\s*(\d{1,2})\s*[).-]?\s*$/.exec(t);
    if (n && rows[Number(n[1]) - 1]) return rows[Number(n[1]) - 1].id;
    for (const [re, id] of words) if (re.test(t)) return id;
    return null;
  }

  function human(chat, u, why, say) {
    sessions.set(chat, { state: 'human', user: u.username, until: Date.now() + HUMAN_PAUSE, t: Date.now() });
    if (say) sendText(chat, say);
    log(u, chat, 'atendente: ' + why, 'atendente');
  }

  // ---------- link magico ----------
  function issueLink(chat, u, s, dev) {
    const now = Date.now();
    const recent = links.filter((l) => l.user === u.username && now - l.created < 3600e3).length;
    if (recent >= LINKS_PER_HOUR) return human(chat, u, 'limite de links por hora', 'Você já pediu vários links na última hora. Um atendente vai continuar o atendimento por aqui.');
    for (const l of links) if (l.user === u.username && !l.usedAt && l.exp > now) l.exp = now; // so 1 link valido por cliente
    const token = crypto.randomBytes(24).toString('base64url');
    const l = { h: sha(token), user: u.username, chat, device: dev ? dev.id : null, devName: dev ? dev.name || null : null, action: s.action, created: now, exp: now + LINK_TTL };
    links.push(l); saveLinks();
    sessions.set(chat, { state: 'link', user: u.username, linkH: l.h, t: now, until: l.exp });
    const hhmm = new Date(l.exp).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', timeZone: 'America/Sao_Paulo' });
    sendText(chat, `Pronto! Toque no link para ${ACTIONS[s.action]}${dev && dev.name ? ` (${dev.name})` : ''}:\n${BASE}/m/${token}\n\n` +
      (s.action === 'portas' ? `Vale até ${hhmm}. Nesse tempo você pode criar, alterar, ativar e apagar regras.` : `Vale até ${hhmm} e só pode ser usado uma vez.`));
    log(u, chat, `link ${s.action} enviado`, 'ok', dev ? dev.id : '-');
  }

  async function chooseDevice(chat, u, s) {
    let devs = [];
    const kind = s.action === 'portas' ? 'portas' : 'wifi';
    try { devs = await devicesOf(u.tag, kind); } catch (e) { console.error('wa: equipamentos:', e.message); }
    if (!devs.length) return human(chat, u, `sem equipamento (${kind})`, kind === 'portas' ? 'Não encontrei no seu cadastro um equipamento que permita redirecionar portas por aqui. Um atendente vai te ajudar.' : 'Não encontrei um equipamento com Wi-Fi no seu cadastro. Um atendente vai te ajudar por aqui.');
    if (devs.length === 1) return deviceChosen(chat, u, s, devs[0]);
    sessions.set(chat, { ...s, state: 'device', devices: devs.map((d) => ({ id: d.id, name: d.name, lan: d.lan })), t: Date.now() });
    return sendList(chat, 'Qual equipamento?', devs.map((d, i) => ({ id: 'dev_' + i, title: d.name || d.id })), 'Escolher');
  }

  // depois do "Nao, continuar": repete a pergunta da etapa em que o cliente estava
  function resume(chat, u, p, say) {
    switch (p.state) {
      case 'menu': return sendMenu(chat, u, say + ' ');
      case 'cpf': return sendText(chat, `${say} Digite os *3 primeiros dígitos do seu CPF*.`);
      case 'device': return sendList(chat, `${say} Qual equipamento?`, p.devices.map((d, i) => ({ id: 'dev_' + i, title: d.name || d.id })), 'Escolher');
      case 'confirm': return sendList(chat, `${say} Conseguiu conectar?`, YESNO, 'Responder');
      case 'more': return sendList(chat, `${say} Posso te ajudar em algo mais?`, p.portal ? MORE_PORTAL : MORE, 'Responder');
      case 'pmode': return sendList(chat, `${say} Como prefere fazer o redirecionamento de porta?`, PMODE, 'Escolher');
      case 'pmdata': return sendText(chat, `${say}\n\n` + portFormat({ lan: p.lan }));
      case 'link': return sendText(chat, `${say} Seu link continua valendo; é só tocar nele.`);
      case 'human': return sendText(chat, `${say} O atendente continua com você por aqui.`);
      default: return sendMenu(chat, u, say + ' ');
    }
  }

  function deviceChosen(chat, u, s, dev) {
    if (s.action === 'portas' && s.mode === 'chat') return askPortData(chat, u, s, dev);
    return issueLink(chat, u, s, dev);
  }
  function askCpf(chat, u, s, now) {
    const blk = cpfBlock.get(u.username);
    if (blk && blk > now) { sessions.delete(chat); return sendText(chat, 'Por segurança, a troca está bloqueada por algumas tentativas erradas. Tente de novo mais tarde ou peça um atendente.'); }
    if (!u.cpf3) return human(chat, u, 'cadastro sem CPF', 'Seu cadastro está incompleto para fazer a troca por aqui. Um atendente vai te ajudar.');
    s.state = 'cpf'; s.tries = 0;
    return sendText(chat, 'Para sua segurança, digite os *3 primeiros dígitos do seu CPF*.');
  }

  // ---------- redirecionamento de portas pela conversa (formato fixo, sem interpretar texto livre) ----------
  const netOf = (lan) => (lan && lan.network ? lan.network.replace(/\.\d+$/, '.') : '192.168.0.');
  function portFormat(dev) {
    const net = netOf(dev && dev.lan);
    return `Mande *numa mensagem só*, nesta ordem, separado por espaço:\n*PROTOCOLO  IP  PORTA-EXTERNA  PORTA-INTERNA*\n\n` +
      `Exemplo:\nTCP ${net}10 8080 80\n\n• Protocolo: TCP, UDP ou AMBOS\n• IP: o endereço do aparelho na sua rede (${net}…)\n` +
      `• Porta externa: a que fica aberta para a internet\n• Porta interna: a porta do aparelho\n\nSe quiser dar um nome, coloque no final (ex.: ... 80 Câmera).`;
  }
  function askPortData(chat, u, s, dev) {
    sessions.set(chat, { state: 'pmdata', user: u.username, action: 'portas', device: dev.id, devName: dev.name, lan: dev.lan || null, tries: 0, t: Date.now() });
    log(u, chat, 'portas: pedindo os dados pela conversa', 'ok', dev.id);
    return sendText(chat, `Vamos criar o redirecionamento${dev.name ? ` no ${dev.name}` : ''}.\n\n` + portFormat(dev));
  }
  // "TCP 192.168.0.10 8080 80 Camera da frente" -> campos na ordem fixa (quem valida IP/LAN/portas e o portmap)
  function parsePortMsg(text) {
    const t = String(text || '').trim().split(/[\s,;]+/).filter(Boolean);
    if (t.length < 4) return null;
    const protocol = portmap.canonProto(t[0]);
    if (!protocol) return { error: `o protocolo "${t[0].slice(0, 12)}" não vale; o 1º item deve ser TCP, UDP ou AMBOS` };
    if (!/^\d{1,5}$/.test(t[2]) || !/^\d{1,5}$/.test(t[3])) return { error: 'as portas (3º e 4º itens) precisam ser números de 1 a 65535' };
    return { rule: { protocol, internalClient: t[1], externalPort: Number(t[2]), internalPort: Number(t[3]), name: t.slice(4).join(' ').slice(0, 32), enabled: true } };
  }
  async function onPortData(chat, u, s, msg) {
    if (s.busy && Date.now() - s.busy < 120e3) return sendText(chat, 'Ainda estou aplicando no roteador, aguarde um instante…');
    const retry = (why) => {
      s.tries = (s.tries || 0) + 1;
      if (s.tries >= PORT_TRIES) return human(chat, u, 'portas: dados fora do formato', 'Não consegui usar os dados. Um atendente vai continuar por aqui.');
      return sendText(chat, `${why}\n\nEnvie de novo neste formato:\n*PROTOCOLO IP PORTA-EXTERNA PORTA-INTERNA*\nEx.: TCP ${netOf(s.lan)}10 8080 80`);
    };
    const p = parsePortMsg(msg.text);
    if (!p) return retry('Faltam dados: preciso de 4 itens (protocolo, IP, porta externa e porta interna).');
    if (p.error) return retry('Não deu: ' + p.error + '.');
    s.busy = Date.now(); saveState();
    await sendText(chat, 'Aplicando no roteador, aguarde (até 1 minuto)…');
    try {
      const r = await portmap.create(s.device, p.rule, `WhatsApp de ${u.username}`);
      log(u, chat, `portas: criada pela conversa: ${r.rule}`, 'executada', s.device);
      return askMore(chat, u.username, `✅ Redirecionamento criado${s.devName ? ` no ${s.devName}` : ''}:\n${r.rule}\n\nPara alterar ou apagar, escolha *Redirecionar porta* → *Pelo link* no menu.`);
    } catch (e) {
      s.busy = 0; s.t = Date.now();
      if (e.http === 400 || (e.http === 409 && !e.router)) return retry('Não deu: ' + e.message + '.');
      log(u, chat, `portas: falhou: ${e.message}`, 'falhou', s.device);
      if (e.http === 503) return sendText(chat, 'O roteador não respondeu agora. Tente mandar a mesma mensagem de novo em alguns minutos, ou responda *sair*.');
      return human(chat, u, 'portas: erro ao aplicar', 'Não consegui aplicar no roteador. Um atendente vai verificar e falar com você por aqui.');
    } finally { s.busy = 0; }
  }

  // ---------- conversa ----------
  async function onMessage(chat, u, msg) {
    const now = Date.now();
    let s = sessions.get(chat);
    const idle = s && ({ menu: FLOW_IDLE, cpf: FLOW_IDLE, device: FLOW_IDLE, pmode: FLOW_IDLE, pmdata: FLOW_IDLE, confirm: CONFIRM_IDLE, more: MORE_IDLE, endask: FLOW_IDLE }[s.state]);
    if (s && (s.user !== u.username || (s.until && now > s.until) || (idle && now - s.t > idle))) { sessions.delete(chat); s = null; }
    const t0 = norm(msg.text);
    if (!s && RE_END.test(t0)) return sendText(chat, BYE); // nada aberto: so confirma que esta encerrado
    if (s && s.state === 'endask') { // "Deseja mesmo encerrar?"
      const id = RE_END.test(t0) ? 'fim_sim' : pick(msg, ENDASK, [[/^(s|sim|pode|isso|encerr)/, 'fim_sim'], [/^(n|nao|continu|volta)/, 'fim_nao']]);
      if (id === 'fim_sim') {
        sessions.delete(chat);
        let dirty = false; // link de troca ainda nao usado deixa de valer
        for (const l of links) if (l.chat === chat && !l.usedAt && l.exp > now) { l.exp = now; dirty = true; }
        if (dirty) saveLinks();
        log(u, chat, 'cliente encerrou o atendimento', 'encerrado');
        return sendText(chat, BYE);
      }
      sessions.set(chat, { ...s.prev, t: now });
      return resume(chat, u, s.prev, id ? 'Certo, vamos continuar.' : 'Não entendi, então vamos continuar.');
    }
    if (s && RE_END.test(t0)) { // cliente pediu para sair (inclusive esperando atendente): confirma antes
      sessions.set(chat, { state: 'endask', user: u.username, t: now, prev: s });
      return sendList(chat, 'Deseja mesmo encerrar o atendimento?', ENDASK, 'Responder');
    }
    if (s && s.state !== 'menu' && RE_MENU.test(t0)) { sessions.set(chat, { state: 'menu', user: u.username, t: now, bad: 0 }); return sendMenu(chat, u); }
    if (s && s.state === 'human') return; // atendente cuidando: calado

    if (!s || s.state === 'link') {
      const prefix = s && s.state === 'link' ? 'Seu link anterior ainda vale. ' : '';
      sessions.set(chat, { state: 'menu', user: u.username, t: now, bad: 0 });
      return sendMenu(chat, u, prefix);
    }
    s.t = now;

    if (s.state === 'menu') {
      const id = pick(msg, MENU, [[/porta|redirecion|encaminh/, 'portas'], [/sistema|portal|site|login|acesso|usuario/, 'portal_senha'], [/senha/, 'wifi_senha'], [/nome|ssid/, 'wifi_nome'], [/atendente|humano|pessoa/, 'atendente']]);
      if (!id) {
        if (s.bad++ >= 1) return human(chat, u, 'resposta fora do menu', 'Certo, um atendente vai continuar por aqui.');
        return sendText(chat, `Não entendi. Toque em *Ver opções* ou responda com o número (1 a ${MENU.length}).`);
      }
      if (id === 'atendente') return human(chat, u, 'pediu atendente', 'Certo! Um atendente vai responder por aqui.');
      s.action = { wifi_senha: 'senha', wifi_nome: 'nome', portal_senha: 'portal', portas: 'portas' }[id];
      if (id === 'portas') { s.state = 'pmode'; s.bad = 0; return sendList(chat, 'Como prefere fazer o redirecionamento de porta?', PMODE, 'Escolher'); }
      return askCpf(chat, u, s, now);
    }

    if (s.state === 'pmode') {
      const id = pick(msg, PMODE, [[/link|formulario|navegador/, 'pm_link'], [/aqui|whats|conversa|mensagem|chat/, 'pm_chat']]);
      if (!id) {
        if (s.bad++ >= 1) return human(chat, u, 'resposta fora das opcoes (portas)', 'Certo, um atendente vai continuar por aqui.');
        return sendText(chat, 'Não entendi. Responda *1* para receber o link ou *2* para mandar os dados por aqui.');
      }
      s.mode = id === 'pm_link' ? 'link' : 'chat';
      return askCpf(chat, u, s, now);
    }

    if (s.state === 'pmdata') return onPortData(chat, u, s, msg);

    if (s.state === 'cpf') {
      if (auth.checkCpf3(u.username, msg.text)) { log(u, chat, 'CPF conferido'); return s.action === 'portal' ? issueLink(chat, u, s, null) : chooseDevice(chat, u, s); }
      s.tries++;
      if (s.tries >= CPF_TRIES) {
        cpfBlock.set(u.username, now + CPF_BLOCK); sessions.delete(chat);
        log(u, chat, `CPF errado ${CPF_TRIES}x: bloqueado 1 h`, 'bloqueado');
        return sendText(chat, 'Os dígitos não conferem. Por segurança, a troca ficou bloqueada por 1 hora. Se precisar, peça um atendente.');
      }
      return sendText(chat, `Não confere. Digite de novo os 3 primeiros dígitos do CPF (tentativa ${s.tries + 1} de ${CPF_TRIES}).`);
    }

    if (s.state === 'device') {
      const rows = s.devices.map((d, i) => ({ id: 'dev_' + i, title: d.name || d.id }));
      const id = pick(msg, rows);
      if (!id) return sendText(chat, 'Escolha o equipamento em *Escolher* ou responda com o número.');
      return deviceChosen(chat, u, s, s.devices[Number(id.slice(4))]);
    }

    if (s.state === 'confirm') {
      const id = pick(msg, YESNO, [[/^(s|sim|consegui|conectei|ok|deu certo)\b/, 'conectou_sim'], [/^(n|nao)\b|nao consegui|nao conect/, 'conectou_nao']]);
      if (id === 'conectou_sim') {
        log(u, chat, 'cliente confirmou que conectou', 'concluido', s.device);
        return askMore(chat, u.username, 'Que bom! 👍');
      }
      return human(chat, u, id ? 'cliente NAO conseguiu conectar' : 'resposta fora da confirmacao', id ? 'Certo, um atendente vai falar com você por aqui para resolver.' : 'Certo, um atendente vai continuar por aqui.');
    }

    if (s.state === 'more') {
      const rows = s.portal ? MORE_PORTAL : MORE;
      const id = pick(msg, rows, [[/nao fui eu|nao fui|nao pedi|nao reconhec/, 'nao_fui_eu'], [/^(s|sim|quero|preciso)\b/, 'mais_sim'],
        [/^(n|nao|obrigad|valeu|vlw|tchau|so isso|era so|blz|beleza|ok|show|top|perfeito)/, 'mais_nao']]);
      if (id === 'nao_fui_eu' && s.portal) return human(chat, u, 'senha do sistema: cliente diz que NAO foi ele', 'Certo! Um atendente vai verificar sua conta e falar com você por aqui.');
      if (id === 'mais_nao') { sessions.delete(chat); log(u, chat, 'atendimento encerrado pelo cliente', 'encerrado'); return sendText(chat, 'Obrigado! ' + BYE); }
      // "sim" ou outra coisa qualquer (ja e um pedido novo): menu
      sessions.set(chat, { state: 'menu', user: u.username, t: now, bad: 0 });
      return sendMenu(chat, u);
    }
  }

  // chamado pela pagina do link depois que o roteador aplicou
  function afterApplied(l, result) {
    const u = auth.findByPhone(l.chat) || { username: l.user };
    if (l.action === 'portal') {
      saveState(); askMore(l.chat, l.user, `✅ Sua senha de acesso ao sistema foi trocada.\nUsuário: *${l.user}*\nEntre em ${BASE}/ com a nova senha.\n\nSe não foi você, escolha *Não fui eu*.`, { portal: true });
      return log(u, l.chat, 'senha do sistema trocada pelo link', 'executada');
    }
    const what = l.action === 'senha' ? 'A senha do Wi-Fi foi alterada' : 'O nome do Wi-Fi foi alterado';
    const extra = l.action === 'senha' ? 'Conecte seus aparelhos de novo usando a nova senha.' : 'Procure a rede com o novo nome e conecte de novo (a senha continua a mesma).';
    sessions.set(l.chat, { state: 'confirm', user: l.user, device: l.device, t: Date.now() }); saveState();
    sendList(l.chat, `✅ ${what}${result.names && result.names.length ? ` (${result.names.join(', ')})` : ''}.\n${extra}\n\nConseguiu conectar?`, YESNO, 'Responder');
    log(u, l.chat, `${l.action} aplicada pelo link`, 'executada', l.device);
  }

  // lembrete antes de vencer; vencido = fim da conversa do link
  setInterval(() => {
    const now = Date.now(); let dirty = false;
    for (const l of links) {
      if (l.usedAt || l.reminded || l.exp <= now || l.exp - now > LINK_REMIND_BEFORE) continue;
      const s = sessions.get(l.chat);
      if (!s || s.state !== 'link' || s.linkH !== l.h) continue;
      l.reminded = now; dirty = true;
      sendText(l.chat, `Seu link para ${ACTIONS[l.action]} vence em ${Math.ceil((l.exp - now) / MIN)} minutos. Se precisar de outro, é só mandar uma mensagem.`);
    }
    if (dirty) saveLinks();
  }, 30e3).unref();

  // ---------- webhook do GOWA ----------
  function verify(raw, hd) {
    const ts = Number(hd['x-webhook-timestamp']);
    if (!SECRET || !Number.isFinite(ts) || Math.abs(Date.now() / 1000 - ts) > 300) return false;
    const want = crypto.createHmac('sha256', SECRET).update(`${ts}.`).update(raw).digest('hex');
    const got = String(hd['x-webhook-signature-256'] || '').replace(/^sha256=/, '');
    return got.length === want.length && crypto.timingSafeEqual(Buffer.from(want), Buffer.from(got));
  }
  function readRaw(req, max) {
    return new Promise((resolve, reject) => {
      const chunks = []; let n = 0;
      req.on('data', (c) => { n += c.length; if (n > max) { reject(Object.assign(new Error('grande demais'), { http: 413 })); req.destroy(); } else chunks.push(c); });
      req.on('end', () => resolve(Buffer.concat(chunks))); req.on('error', reject);
    });
  }
  async function handleWebhook(req, res) {
    const raw = await readRaw(req, 512 * 1024);
    if (!verify(raw, req.headers)) { res.writeHead(401); return res.end(); }
    res.writeHead(200); res.end(); // responde logo; o GOWA nao precisa esperar o atendimento
    if (!enabled) return;
    const rid = req.headers['x-webhook-request-id'];
    if (rid) { if (seen.has(rid)) return; seen.set(rid, Date.now()); if (seen.size > 1000) for (const k of [...seen.keys()].slice(0, 500)) seen.delete(k); }
    let ev; try { ev = JSON.parse(raw.toString('utf8')); } catch { return; }
    if (ev.event !== 'message' || (ev.device_id && ev.device_id !== DEVICE)) return;
    const p = ev.payload || {};
    const chat = String(p.chat_id || '');
    if (!chat.endsWith('@s.whatsapp.net') && !chat.endsWith('@lid')) return; // grupos, canais, status: fora
    // quem e: o numero pode vir em from, chat_id ou no endereco alternativo (contatos migrados para LID)
    const cands = [p.from, p.chat_id, p.sender_alt, p.recipient_alt].filter((j) => typeof j === 'string' && j.endsWith('@s.whatsapp.net'));
    let u = null; for (const j of cands) { u = auth.findByPhone(j); if (u) break; }
    if (!u || u.role !== 'cliente') return; // nao cadastrado: calado (o atendente responde)
    if (p.is_from_me) { // atendente escreveu pelo celular: bot sai da conversa ("encerrar"/"sair" = devolve a conversa ao bot)
      if (p.source === 'api') return; // mensagem do proprio bot
      if (RE_END.test(norm(p.body))) { sessions.delete(chat); saveState(); log(u, chat, 'atendente encerrou o atendimento', 'encerrado'); return sendText(chat, BYE); }
      sessions.set(chat, { state: 'human', user: u.username, until: Date.now() + HUMAN_PAUSE, t: Date.now() });
      return saveState();
    }
    const sel = p.selection || p.interactive_reply || {};
    const msg = { text: typeof p.body === 'string' ? p.body : '', selId: sel.selected_id || sel.id || null };
    try { await onMessage(chat, u, msg); } catch (e) { console.error('wa: erro no atendimento:', e.message); } finally { saveState(); }
  }

  // ---------- pagina do link (sem login) ----------
  function linkOf(token) {
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{20,64}$/.test(token)) return null;
    const h = sha(token);
    const l = links.find((x) => x.h === h);
    if (!l || l.usedAt || l.exp <= Date.now()) return null;
    return l;
  }
  const gone = () => Object.assign(new Error('Este link venceu ou já foi usado. Peça um novo pelo WhatsApp.'), { http: 410 });
  async function magicInfo(token) {
    const l = linkOf(token); if (!l) throw gone();
    if (!l.openedAt) { l.openedAt = Date.now(); saveLinks(); }
    if (l.action === 'portal') return { action: 'portal', username: l.user, expiresAt: new Date(l.exp).toISOString() };
    if (l.action === 'portas') { // le a tabela na hora; roteador sem resposta = mostra a ultima leitura com aviso
      let pmv; let stale = false;
      try { pmv = await portmap.list(l.device, { read: true }); } catch (e) { if (e.http !== 503) throw e; pmv = await portmap.list(l.device); stale = true; }
      return { action: 'portas', device: l.devName || 'roteador', stale, ...pmv, opsLeft: PORT_OPS_MAX - (l.ops || 0), expiresAt: new Date(l.exp).toISOString() };
    }
    const w = await deviceWifi(l.device);
    return { action: l.action, device: w.name, networks: w.networks, expiresAt: new Date(l.exp).toISOString() };
  }
  const busy = new Set();
  async function magicApply(token, body) {
    const l = linkOf(token); if (!l) throw gone();
    if (busy.has(l.h)) throw Object.assign(new Error('a troca ja esta sendo aplicada; aguarde'), { http: 409 });
    busy.add(l.h);
    try {
      if (l.action === 'portal') { // senha do sistema: grava direto (trocar a senha derruba as sessoes abertas desse usuario)
        const pw = body.password;
        if (typeof pw !== 'string' || pw.length < 6 || pw.length > 128) throw Object.assign(new Error('A senha precisa ter de 6 a 128 caracteres.'), { http: 400 });
        if (pw.toLowerCase() === l.user) throw Object.assign(new Error('A senha não pode ser igual ao usuário.'), { http: 400 });
        auth.update(l.user, { password: pw });
        l.usedAt = Date.now(); saveLinks();
        logActivity({ device: '-', action: 'usuario-senha', detail: `${l.user}: senha trocada pelo link do WhatsApp`, result: 'ok' });
        afterApplied(l, {});
        return { ok: true };
      }
      if (l.action === 'portas') { // varias alteracoes enquanto o link valer; cada uma avisa no WhatsApp
        if ((l.ops || 0) >= PORT_OPS_MAX) throw Object.assign(new Error('Limite de alterações deste link atingido. Peça um novo pelo WhatsApp.'), { http: 429 });
        const who = `link WhatsApp de ${l.user}`;
        let r;
        if (body.op === 'create') r = await portmap.create(l.device, body.rule, who);
        else if (body.op === 'update') r = await portmap.update(l.device, body.orig, body.rule, who);
        else if (body.op === 'delete') r = await portmap.remove(l.device, body.orig, who);
        else throw Object.assign(new Error('operação inválida'), { http: 400 });
        l.ops = (l.ops || 0) + 1; saveLinks();
        const verb = { create: 'criado', update: 'alterado', delete: 'apagado' }[body.op];
        sendText(l.chat, `✅ Redirecionamento ${verb} pelo link:\n${r.rule}`);
        log(auth.findByPhone(l.chat) || { username: l.user }, l.chat, `portas: ${verb} pelo link: ${r.rule}`, 'executada', l.device);
        return { ...r, opsLeft: PORT_OPS_MAX - l.ops };
      }
      const items = Array.isArray(body.changes) ? body.changes.slice(0, 8) : [];
      if (!items.length) throw Object.assign(new Error('nada para alterar'), { http: 400 });
      // o link so permite a acao pedida no WhatsApp
      const clean = items.map((c) => (l.action === 'senha' ? { ap: c.ap, password: c.password } : { ap: c.ap, ssid: c.ssid }));
      const r = await applyWifi(l.device, clean, `link WhatsApp de ${l.user}`);
      if (r.ok) { l.usedAt = Date.now(); saveLinks(); afterApplied(l, r); }
      return r;
    } finally { busy.delete(l.h); }
  }

  return { enabled, handleWebhook, magicInfo, magicApply };
};
