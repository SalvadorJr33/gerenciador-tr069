'use strict';
/*
 * Login simples sem banco: usuarios em DATA_DIR/users.json (senha com scrypt), sessao por cookie assinado (HMAC).
 * Papeis: 'admin' (tudo) e 'cliente' (so os equipamentos que tem a tag do usuario).
 * Trocar a senha ou apagar o usuario invalida as sessoes dele (a assinatura inclui o hash da senha).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const COOKIE = 'tr069lab_session';
const SESSION_SECONDS = 12 * 3600;
const RE_USER = /^[a-z0-9._-]{3,32}$/;
const RE_TAG = /^[A-Za-z0-9._-]{1,64}$/;

// WhatsApp: guardado completo (so digitos, com 55), mostrado como "•••• 1234".
// Chave de comparacao: no Brasil o WhatsApp as vezes usa o numero SEM o 9 extra (55 DD 8 digitos),
// entao compara 55 + DDD + ultimos 8 digitos.
function normPhone(v) {
  let d = String(v == null ? '' : v).replace(/\D/g, '');
  if (!d) return '';
  if (d.length === 10 || d.length === 11) d = '55' + d; // DDD + numero, sem o 55
  return d;
}
function phoneKey(v) {
  const d = normPhone(v);
  if (/^55\d{10,11}$/.test(d)) return d.slice(0, 4) + d.slice(-8);
  return d;
}
const maskPhone = (d) => (d ? '•••• ' + d.slice(-4) : null);

module.exports = function createAuth(dataDir) {
  const usersFile = path.join(dataDir, 'users.json');
  const secretFile = path.join(dataDir, 'session.key');
  fs.mkdirSync(dataDir, { recursive: true });

  let secret;
  try { secret = fs.readFileSync(secretFile); } catch { secret = crypto.randomBytes(32); fs.writeFileSync(secretFile, secret, { mode: 0o600 }); }

  const hashPass = (pass, salt = crypto.randomBytes(16).toString('hex')) =>
    ({ salt, hash: crypto.scryptSync(String(pass), salt, 32).toString('hex') });
  const sameHash = (pass, u) => {
    const a = Buffer.from(hashPass(pass, u.salt).hash, 'hex'); const b = Buffer.from(u.hash, 'hex');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  };

  let users = [];
  const save = () => { const tmp = usersFile + '.tmp'; fs.writeFileSync(tmp, JSON.stringify({ users }, null, 2), { mode: 0o600 }); fs.renameSync(tmp, usersFile); };
  try { users = JSON.parse(fs.readFileSync(usersFile, 'utf8')).users || []; } catch { users = []; }
  if (!users.some((u) => u.role === 'admin')) {
    // senha inicial: ADMIN_PASSWORD (se definida) ou aleatoria, mostrada uma vez no log do servico
    const initial = process.env.ADMIN_PASSWORD || crypto.randomBytes(9).toString('base64url');
    users.push({ username: 'administrador', role: 'admin', tag: null, ...hashPass(initial), created: new Date().toISOString() });
    save();
    console.log(process.env.ADMIN_PASSWORD ? 'usuario inicial criado: administrador (senha de ADMIN_PASSWORD)'
      : `usuario inicial criado: administrador / senha: ${initial}  (troque na pagina Usuarios)`);
  }

  const bad = (m, http = 400) => Object.assign(new Error(m), { http });
  const pub = (u) => ({ username: u.username, role: u.role, tag: u.tag || null, created: u.created,
    fullName: u.fullName || null, whatsapp: maskPhone(u.whatsapp), hasCpf3: !!u.cpf3 }); // numero e CPF nunca saem completos
  const find = (name) => users.find((u) => u.username === String(name || '').toLowerCase());

  const sign = (payload, u) => crypto.createHmac('sha256', secret).update(payload + '|' + u.hash).digest('base64url');
  function makeToken(u) {
    const payload = Buffer.from(JSON.stringify({ u: u.username, e: Math.floor(Date.now() / 1000) + SESSION_SECONDS })).toString('base64url');
    return payload + '.' + sign(payload, u);
  }
  function userFromRequest(req) {
    const m = new RegExp('(?:^|;\\s*)' + COOKIE + '=([^;]+)').exec(req.headers.cookie || '');
    if (!m) return null;
    const [payload, sig] = m[1].split('.');
    if (!payload || !sig) return null;
    let p; try { p = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')); } catch { return null; }
    const u = find(p.u);
    if (!u || !(p.e > Date.now() / 1000)) return null;
    const want = Buffer.from(sign(payload, u)); const got = Buffer.from(sig);
    return want.length === got.length && crypto.timingSafeEqual(want, got) ? u : null;
  }
  const cookie = (v, age) => `${COOKIE}=${v}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${age}`;

  // freio simples contra tentativa em massa: 8 erros seguidos por usuario+IP = espera de 60 s
  const fails = new Map();
  function login(username, password, ip) {
    const key = String(username || '').toLowerCase() + '|' + ip;
    const f = fails.get(key);
    if (f && f.n >= 8 && Date.now() - f.t < 60000) throw bad('muitas tentativas; aguarde 1 minuto', 429);
    const u = find(username);
    const ok = u ? sameHash(password || '', u) : (hashPass(password || '', '00'.repeat(16)), false); // tempo parecido se o usuario nao existe
    if (!ok) { fails.set(key, { n: (f && Date.now() - f.t < 60000 ? f.n : 0) + 1, t: Date.now() }); throw bad('usuario ou senha incorretos', 401); }
    fails.delete(key);
    return { user: pub(u), setCookie: cookie(makeToken(u), SESSION_SECONDS) };
  }

  function validate(b, { creating }) {
    const username = String(b.username || '').trim().toLowerCase();
    if (creating && !RE_USER.test(username)) throw bad('usuario invalido: 3 a 32 caracteres (minusculas, numeros, ponto, hifen, sublinhado)');
    if (b.password != null && b.password !== '' && (typeof b.password !== 'string' || b.password.length < 6 || b.password.length > 128)) throw bad('senha: 6 a 128 caracteres');
    if (creating && !b.password) throw bad('informe a senha');
    if (b.role != null && !['admin', 'cliente'].includes(b.role)) throw bad('papel invalido');
    const role = b.role || 'cliente';
    const tag = b.tag == null ? null : String(b.tag).trim();
    if (role === 'cliente' && !RE_TAG.test(tag || '')) throw bad('cliente precisa de uma tag (letras, numeros, ponto, hifen, sublinhado)');
    const out = { username, role, tag: role === 'cliente' ? tag : null };
    if (b.fullName !== undefined) {
      const n = String(b.fullName || '').trim();
      if (n.length > 80 || /[\u0000-\u001f]/.test(n)) throw bad('nome completo: ate 80 caracteres');
      out.fullName = n || null;
    }
    if (b.whatsapp !== undefined) {
      const d = normPhone(b.whatsapp);
      if (d && !/^\d{12,15}$/.test(d)) throw bad('WhatsApp invalido: DDD + numero (ex.: 11 91234-5678)');
      if (d && users.some((x) => x.username !== username && x.whatsapp && phoneKey(x.whatsapp) === phoneKey(d))) throw bad('esse WhatsApp ja esta em outro usuario', 409);
      out.whatsapp = d || null;
    }
    if (b.cpf3 !== undefined) {
      const c = String(b.cpf3 == null ? '' : b.cpf3).replace(/\D/g, '');
      if (c && c.length !== 3) throw bad('CPF: informe so os 3 primeiros digitos');
      out.cpf3 = c || null;
    }
    return out;
  }
  const adminCount = () => users.filter((u) => u.role === 'admin').length;

  return {
    COOKIE, userFromRequest, login, cookie,
    logoutCookie: () => cookie('', 0),
    list: () => users.map(pub),
    create(b) {
      const v = validate(b, { creating: true });
      if (find(v.username)) throw bad('ja existe um usuario com esse nome', 409);
      users.push({ ...v, ...hashPass(b.password), created: new Date().toISOString() }); save();
      return pub(users[users.length - 1]);
    },
    update(name, b) {
      const u = find(name); if (!u) throw bad('usuario nao encontrado', 404);
      const v = validate({ role: u.role, tag: u.tag, ...b, username: u.username }, { creating: false });
      if (u.role === 'admin' && v.role !== 'admin' && adminCount() <= 1) throw bad('precisa existir ao menos um administrador', 409);
      u.role = v.role; u.tag = v.tag;
      for (const k of ['fullName', 'whatsapp', 'cpf3']) if (v[k] !== undefined) u[k] = v[k];
      if (b.password) Object.assign(u, hashPass(b.password));
      save(); return pub(u);
    },
    remove(name, self) {
      const u = find(name); if (!u) throw bad('usuario nao encontrado', 404);
      if (u.username === self) throw bad('voce nao pode apagar o proprio usuario', 409);
      if (u.role === 'admin' && adminCount() <= 1) throw bad('precisa existir ao menos um administrador', 409);
      users = users.filter((x) => x !== u); save(); return { username: u.username };
    },
    pub,
    // atendimento por WhatsApp: acha o cliente pelo numero de quem escreveu (JID ou digitos)
    findByPhone(jidOrDigits) {
      const k = phoneKey(String(jidOrDigits || '').split('@')[0].split(':')[0]);
      return k ? users.find((u) => u.whatsapp && phoneKey(u.whatsapp) === k) || null : null;
    },
    checkCpf3(username, v) {
      const u = find(username);
      return !!(u && u.cpf3 && String(v || '').replace(/\D/g, '') === u.cpf3);
    },
    maskPhone: (jid) => maskPhone(String(jid || '').split('@')[0]),
  };
};
