#!/usr/bin/env bash
# Instala/atualiza a interface como servico systemd (tr069-lab-web).
# NAO instala GenieACS, MongoDB nem GOWA: eles sao pre-requisitos externos (ver README).
#
# Uso (como root, a partir da raiz do projeto):
#   ./deploy/install.sh [--port 8088] [--nbi http://127.0.0.1:7557] [--dir /opt/tr069-lab-web]
#   ./deploy/install.sh --uninstall      (remove o servico; mantem dados e configuracao)
set -euo pipefail

APP_DIR=/opt/tr069-lab-web
UNIT=/etc/systemd/system/tr069-lab-web.service
ENV_FILE=/etc/tr069-lab-web.env
PORT=8088; NBI=http://127.0.0.1:7557

die() { printf '\033[1;31m[x]\033[0m %s\n' "$*" >&2; exit 1; }
log() { printf '\033[1;32m[+]\033[0m %s\n' "$*"; }
[ "$(id -u)" -eq 0 ] || die "Execute como root (sudo)."

while [ $# -gt 0 ]; do
  case "$1" in
    --port) PORT="${2:?}"; shift 2 ;;
    --nbi)  NBI="${2:?}"; shift 2 ;;
    --dir)  APP_DIR="${2:?}"; shift 2 ;;
    --uninstall)
      systemctl disable --now tr069-lab-web >/dev/null 2>&1 || true
      rm -f "$UNIT"; systemctl daemon-reload
      log "Servico removido. Dados em $APP_DIR/data e $ENV_FILE foram mantidos."; exit 0 ;;
    *) die "Opcao desconhecida: $1" ;;
  esac
done
case "$PORT" in ''|*[!0-9]*) die "Porta invalida: $PORT" ;; esac

SRC="$(cd "$(dirname "$0")/.." && pwd)"
[ -f "$SRC/server.js" ] && [ -d "$SRC/public" ] || die "Estrutura do projeto nao encontrada em $SRC."
command -v node >/dev/null || die "Node.js nao encontrado (precisa do 18 ou superior)."
[ "$(node -p 'process.versions.node.split(".")[0]')" -ge 18 ] || die "Precisa do Node 18 ou superior."
for f in server.js auth.js portmap.js whatsapp.js public/app.js public/magic.js public/sw.js; do
  node --check "$SRC/$f" || die "$f com erro de sintaxe."
done

id tr069web >/dev/null 2>&1 || useradd --system --no-create-home --user-group --shell /usr/sbin/nologin tr069web
mkdir -p "$APP_DIR/data"
if [ "$SRC" != "$APP_DIR" ]; then
  rm -rf "$APP_DIR/public"
  cp "$SRC"/{server,auth,portmap,whatsapp}.js "$SRC/package.json" "$APP_DIR/"
  cp -r "$SRC/public" "$APP_DIR/public"
  [ -d "$SRC/node_modules" ] && { rm -rf "$APP_DIR/node_modules"; cp -r "$SRC/node_modules" "$APP_DIR/"; }
fi
chown -R root:root "$APP_DIR"
chown -R tr069web:tr069web "$APP_DIR/data"
chmod 750 "$APP_DIR/data"

if [ ! -f "$ENV_FILE" ]; then
  sed -e "s|^PORT=.*|PORT=$PORT|" -e "s|^NBI_URL=.*|NBI_URL=$NBI|" -e "s|^DATA_DIR=.*|DATA_DIR=$APP_DIR/data|" \
    "$SRC/.env.example" > "$ENV_FILE"
  log "Configuracao criada em $ENV_FILE (revise ACS_HOST, REPORT_BASE e, se usar, o WhatsApp)."
else
  log "Mantida a configuracao existente em $ENV_FILE."
fi
chmod 600 "$ENV_FILE"

NODE_BIN="$(command -v node)"
sed -e "s|/usr/bin/node /opt/tr069-lab-web/server.js|$NODE_BIN $APP_DIR/server.js|" \
    -e "s|/opt/tr069-lab-web/data|$APP_DIR/data|" "$SRC/deploy/tr069-lab-web.service" > "$UNIT"

systemctl daemon-reload
systemctl enable tr069-lab-web >/dev/null 2>&1
systemctl restart tr069-lab-web
sleep 2
systemctl is-active --quiet tr069-lab-web || die "Servico nao subiu (veja: journalctl -u tr069-lab-web -n 50)"
PORT_NOW="$(grep '^PORT=' "$ENV_FILE" | cut -d= -f2)"
log "Interface no ar: http://$(hostname -I | awk '{print $1}'):${PORT_NOW:-8088}"
journalctl -u tr069-lab-web -n 20 --no-pager | grep -q 'usuario inicial criado' && \
  log "Usuario inicial: veja a senha com: journalctl -u tr069-lab-web | grep 'usuario inicial'"
exit 0
