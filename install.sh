#!/usr/bin/env bash
# =============================================================================
#  Gerenciador TR-069 - instalador automatico
#
#  Uso (na pasta do projeto, como root):
#     chmod +x install.sh && ./install.sh
#
#  Faz tudo sozinho: instala o Node.js (se faltar), copia o sistema para /opt,
#  cria o usuario de servico, a configuracao, o servico systemd, libera a porta
#  no firewall (ufw/firewalld, se ativos) e mostra no fim o endereco de acesso.
#
#  NAO instala GenieACS, MongoDB nem GOWA (WhatsApp): sao programas externos.
#
#  Opcoes (todas opcionais):
#     --senha SENHA      senha do usuario "administrador" (padrao: pergunta; Enter = tr069admin)
#     --porta N          porta da interface web (padrao 8088)
#     --nbi URL          API NBI do GenieACS (padrao http://127.0.0.1:7557)
#     --dir PASTA        onde instalar (padrao /opt/tr069-lab-web)
#     --servico NOME     nome do servico systemd (padrao tr069-lab-web)
#     --sem-provisions   nao cadastra as provisions no GenieACS
#     -y, --sim          nao pergunta nada (usa os padroes)
#     --desinstalar      remove o servico (mantem dados e configuracao)
#
#  Rodar de novo atualiza o sistema e mantem usuarios, dados e configuracao.
#  Com --senha numa reinstalacao, a senha do "administrador" e trocada.
# =============================================================================
set -euo pipefail

DEFAULT_PASS="tr069admin"
PORT=8088
NBI="http://127.0.0.1:7557"
APP_DIR=/opt/tr069-lab-web
SVC=tr069-lab-web
PASS=""; ASSUME_YES=0; UNINSTALL=0; PROVISIONS=1; ACS_OK=0
NODE_MAJOR=22          # versao instalada quando o Node falta ou e antigo
NODE_MIN=18            # minimo aceito

c_ok()   { printf '\033[1;32m[ok]\033[0m %s\n' "$*"; }
c_info() { printf '\033[1;34m[..]\033[0m %s\n' "$*"; }
c_warn() { printf '\033[1;33m[!!]\033[0m %s\n' "$*"; }
die()    { printf '\033[1;31m[erro]\033[0m %s\n' "$*" >&2; exit 1; }

while [ $# -gt 0 ]; do
  case "$1" in
    --senha)       PASS="${2:?informe a senha}"; shift 2 ;;
    --porta)       PORT="${2:?informe a porta}"; shift 2 ;;
    --nbi)         NBI="${2:?informe a URL}"; shift 2 ;;
    --dir)         APP_DIR="${2:?informe a pasta}"; shift 2 ;;
    --servico)     SVC="${2:?informe o nome}"; shift 2 ;;
    --sem-provisions) PROVISIONS=0; shift ;;
    -y|--sim)      ASSUME_YES=1; shift ;;
    --desinstalar|--uninstall) UNINSTALL=1; shift ;;
    -h|--help)     sed -n '3,/^# =====/p' "$0" | sed '$d; s/^# \{0,1\}//'; exit 0 ;;
    *) die "opcao desconhecida: $1 (veja ./install.sh --help)" ;;
  esac
done

[ "$(id -u)" -eq 0 ] || die "execute como root:  sudo ./install.sh"
command -v systemctl >/dev/null || die "este instalador precisa de systemd"
case "$PORT" in ''|*[!0-9]*) die "porta invalida: $PORT" ;; esac
[ "$PORT" -ge 1 ] && [ "$PORT" -le 65535 ] || die "porta invalida: $PORT"
case "$SVC" in *[!A-Za-z0-9._-]*|'') die "nome de servico invalido: $SVC" ;; esac
UNIT="/etc/systemd/system/$SVC.service"
ENV_FILE="/etc/$SVC.env"
INTERACTIVE=0; [ "$ASSUME_YES" = 0 ] && [ -t 0 ] && INTERACTIVE=1

# ---------------------------------------------------------------- desinstalar
if [ "$UNINSTALL" = 1 ]; then
  systemctl disable --now "$SVC" >/dev/null 2>&1 || true
  rm -f "$UNIT"; systemctl daemon-reload
  c_ok "servico $SVC removido. Mantidos: $APP_DIR (dados) e $ENV_FILE (configuracao)."
  echo "     Para apagar tudo: rm -rf $APP_DIR $ENV_FILE"
  exit 0
fi

SRC="$(cd "$(dirname "$0")" && pwd)"
[ -f "$SRC/server.js" ] && [ -d "$SRC/public" ] || die "rode o install.sh de dentro da pasta do projeto"

echo
echo "  Gerenciador TR-069 - instalacao"
echo "  ------------------------------------------------------------"

# ---------------------------------------------------------------- pacotes basicos
PM=""
if command -v apt-get >/dev/null; then PM=apt
elif command -v dnf >/dev/null; then PM=dnf
elif command -v yum >/dev/null; then PM=yum
fi
pkg_install() {
  case "$PM" in
    apt) DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "$@" >/dev/null ;;
    dnf) dnf install -y -q "$@" >/dev/null ;;
    yum) yum install -y -q "$@" >/dev/null ;;
    *)   return 1 ;;
  esac
}
need=()
for b in curl:curl openssl:openssl; do command -v "${b%%:*}" >/dev/null || need+=("${b#*:}"); done
if [ ${#need[@]} -gt 0 ]; then
  c_info "instalando pacotes basicos: ${need[*]}"
  [ "$PM" = apt ] && apt-get update -qq >/dev/null
  pkg_install "${need[@]}" ca-certificates || die "nao consegui instalar: ${need[*]} (instale manualmente)"
fi
c_ok "pacotes basicos"

# ---------------------------------------------------------------- Node.js
node_major() { command -v node >/dev/null && node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0; }
if [ "$(node_major)" -lt "$NODE_MIN" ]; then
  c_info "instalando Node.js $NODE_MAJOR (NodeSource)..."
  case "$PM" in
    apt) curl -fsSL "https://deb.nodesource.com/setup_${NODE_MAJOR}.x" | bash - >/dev/null 2>&1 \
           || die "falha ao configurar o repositorio do Node.js"
         pkg_install nodejs || die "falha ao instalar o Node.js" ;;
    dnf|yum) curl -fsSL "https://rpm.nodesource.com/setup_${NODE_MAJOR}.x" | bash - >/dev/null 2>&1 \
           || die "falha ao configurar o repositorio do Node.js"
         pkg_install nodejs || die "falha ao instalar o Node.js" ;;
    *) die "instale o Node.js $NODE_MIN ou superior manualmente (https://nodejs.org) e rode de novo" ;;
  esac
  [ "$(node_major)" -ge "$NODE_MIN" ] || die "Node.js instalado e menor que $NODE_MIN"
fi
c_ok "Node.js $(node -v)"

for f in server.js auth.js portmap.js whatsapp.js public/app.js public/magic.js public/sw.js; do
  node --check "$SRC/$f" || die "arquivo com erro: $f"
done

# ---------------------------------------------------------------- senha do administrador
FIRST_INSTALL=1; [ -f "$APP_DIR/data/users.json" ] && FIRST_INSTALL=0
if [ -z "$PASS" ] && [ "$FIRST_INSTALL" = 1 ]; then
  if [ "$INTERACTIVE" = 1 ]; then
    while :; do
      read -r -s -p "  Senha do usuario 'administrador' [Enter = $DEFAULT_PASS]: " PASS; echo
      [ -z "$PASS" ] && { PASS="$DEFAULT_PASS"; break; }
      [ ${#PASS} -ge 6 ] || { c_warn "minimo 6 caracteres"; continue; }
      read -r -s -p "  Repita a senha: " P2; echo
      [ "$PASS" = "$P2" ] && break; c_warn "as senhas nao conferem"
    done
  else
    PASS="$DEFAULT_PASS"
  fi
fi
[ -z "$PASS" ] || [ ${#PASS} -ge 6 ] || die "a senha precisa de no minimo 6 caracteres"

# ---------------------------------------------------------------- GenieACS (so confere)
NBI="${NBI%/}"
if curl -fsS -m 5 -o /dev/null "$NBI/devices/?projection=_id&limit=1" 2>/dev/null; then
  c_ok "GenieACS respondendo em $NBI"; ACS_OK=1
else
  c_warn "GenieACS NAO respondeu em $NBI"
  if [ "$INTERACTIVE" = 1 ]; then
    read -r -p "  URL da API NBI do GenieACS [Enter = manter $NBI]: " ans
    if [ -n "$ans" ]; then
      NBI="${ans%/}"
      curl -fsS -m 5 -o /dev/null "$NBI/devices/?projection=_id&limit=1" 2>/dev/null && { ACS_OK=1; c_ok "GenieACS respondendo em $NBI"; }
    fi
  fi
  c_warn "a interface sobe assim mesmo; ajuste depois em Configuracoes (engrenagem) ou em $ENV_FILE"
fi

# provisions que a interface usa (pppoe-client, mercado-identity). Nao aplicam nada sozinhas: so com preset.
if [ "$PROVISIONS" = 1 ] && [ "$ACS_OK" = 1 ]; then
  if "$SRC/genieacs/import-provisions.sh" "$NBI" >/dev/null; then c_ok "provisions cadastradas no GenieACS"
  else c_warn "nao consegui cadastrar as provisions (rode depois: ./genieacs/import-provisions.sh $NBI)"; fi
fi

# ---------------------------------------------------------------- copia dos arquivos
id tr069web >/dev/null 2>&1 || useradd --system --no-create-home --user-group --shell /usr/sbin/nologin tr069web
mkdir -p "$APP_DIR/data"
if [ "$SRC" != "$APP_DIR" ]; then
  rm -rf "$APP_DIR/public"
  cp "$SRC"/server.js "$SRC"/auth.js "$SRC"/portmap.js "$SRC"/whatsapp.js "$SRC"/package.json "$APP_DIR/"
  cp -r "$SRC/public" "$APP_DIR/public"
fi
c_ok "arquivos copiados para $APP_DIR"

# driver do MongoDB (opcional: so para "Portas" em TP-Link/Mercusys). Falha aqui nao impede a instalacao.
if command -v npm >/dev/null; then
  if (cd "$APP_DIR" && npm install --omit=dev --no-audit --no-fund --loglevel=error >/dev/null 2>&1); then
    c_ok "dependencias npm"
  else
    c_warn "npm install falhou (opcional: so afeta 'Portas' em TP-Link/Mercusys, que tenta usar o driver do GenieACS)"
  fi
fi
chown -R root:root "$APP_DIR"
chown -R tr069web:tr069web "$APP_DIR/data"
chmod 750 "$APP_DIR/data"

# ---------------------------------------------------------------- configuracao
if [ ! -f "$ENV_FILE" ]; then
  sed -e "s|^PORT=.*|PORT=$PORT|" -e "s|^HOST=.*|HOST=0.0.0.0|" -e "s|^NBI_URL=.*|NBI_URL=$NBI|" \
      -e "s|^DATA_DIR=.*|DATA_DIR=$APP_DIR/data|" -e "s|^ADMIN_PASSWORD=.*|ADMIN_PASSWORD=|" \
      "$SRC/.env.example" > "$ENV_FILE"
  c_ok "configuracao criada: $ENV_FILE"
else
  # reinstalacao: so atualiza o que foi pedido na linha de comando
  sed -i -e "s|^PORT=.*|PORT=$PORT|" -e "s|^NBI_URL=.*|NBI_URL=$NBI|" "$ENV_FILE"
  c_ok "configuracao mantida: $ENV_FILE"
fi
chmod 600 "$ENV_FILE"

# ---------------------------------------------------------------- usuario administrador
# cria (1a instalacao) ou troca a senha (reinstalacao com --senha) sem guardar a senha em arquivo
if [ -n "$PASS" ]; then
  # a senha vai pela entrada padrao (nao aparece na lista de processos)
  printf '%s' "$PASS" | runuser -u tr069web -- node -e '
    const pass = require("fs").readFileSync(0, "utf8");
    process.env.ADMIN_PASSWORD = pass; // 1a execucao: o auth.js ja cria o administrador com ela
    const a = require(process.argv[1])(process.argv[2]);
    if (!a.list().some((u) => u.username === "administrador")) a.create({ username: "administrador", password: pass, role: "admin" });
    else a.update("administrador", { password: pass });
  ' "$APP_DIR/auth.js" "$APP_DIR/data" >/dev/null || die "nao consegui definir a senha do administrador"
  c_ok "usuario administrador pronto"
fi

# ---------------------------------------------------------------- servico systemd
NODE_BIN="$(command -v node)"
cat > "$UNIT" <<UNIT
[Unit]
Description=Gerenciador TR-069 (interface web sobre o GenieACS)
After=network-online.target genieacs-nbi.service
Wants=network-online.target

[Service]
User=tr069web
EnvironmentFile=$ENV_FILE
ExecStart=$NODE_BIN $APP_DIR/server.js
Restart=always
RestartSec=3
NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths=$APP_DIR/data
PrivateTmp=true

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable "$SVC" >/dev/null 2>&1
systemctl restart "$SVC"
c_ok "servico $SVC ativo e iniciando com o sistema"

# ---------------------------------------------------------------- firewall
if command -v ufw >/dev/null && ufw status 2>/dev/null | grep -q 'Status: active'; then
  ufw allow "$PORT/tcp" >/dev/null && c_ok "porta $PORT liberada no ufw"
elif command -v firewall-cmd >/dev/null && firewall-cmd --state >/dev/null 2>&1; then
  firewall-cmd -q --permanent --add-port="$PORT/tcp" && firewall-cmd -q --reload && c_ok "porta $PORT liberada no firewalld"
fi

# ---------------------------------------------------------------- confere e mostra o acesso
PORT_NOW="$(grep '^PORT=' "$ENV_FILE" | cut -d= -f2)"; PORT_NOW="${PORT_NOW:-8088}"
ok=0
for _ in $(seq 1 15); do
  [ "$(curl -s -m 2 -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT_NOW/" 2>/dev/null)" = 200 ] && { ok=1; break; }
  sleep 1
done
[ "$ok" = 1 ] || die "a interface nao respondeu. Veja o log: journalctl -u $SVC -n 50"

IPS="$(hostname -I 2>/dev/null | tr ' ' '\n' | grep -E '^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$' || true)"
[ -n "$IPS" ] || IPS="127.0.0.1"
echo
echo "  ============================================================"
echo "   Instalacao concluida!"
echo
echo "   Acesse no navegador:"
for ip in $IPS; do echo "      http://$ip:$PORT_NOW"; done
echo
echo "   Usuario: administrador"
if [ -n "$PASS" ]; then
  if [ "$PASS" = "$DEFAULT_PASS" ]; then echo "   Senha:   $DEFAULT_PASS   (padrao: troque na pagina Usuarios)"
  else echo "   Senha:   a que voce definiu"; fi
else
  echo "   Senha:   a mesma de antes (reinstalacao; use --senha para trocar)"
fi
echo
echo "   Configuracao: $ENV_FILE   (depois de editar: systemctl restart $SVC)"
echo "   Log:          journalctl -u $SVC -f"
echo "  ============================================================"
echo
