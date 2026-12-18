#!/usr/bin/env bash
# Cadastra no GenieACS (pela API NBI) as provisions que a interface usa.
# NAO instala o GenieACS: ele precisa ja estar rodando.
#
# Uso: ./import-provisions.sh [NBI_URL] [--com-preset-mercado] [--sobrescrever-inform]
#   NBI_URL                 padrao http://127.0.0.1:7557
#   --com-preset-mercado    cria o preset "mercado" (monta o identity MikroTik pelas tags loja-NNN e nome-XXXX)
#   --sobrescrever-inform   troca a provision "inform" pela desta pasta (Inform periodico de 30 s, que a
#                           interface usa para saber quem esta online). Sem isso a "inform" atual fica como esta.
#
# Provisions:
#   pppoe-client      obrigatoria para a aba PPPoE (cliente PPPoE em MikroTik)
#   mercado-identity  opcional (nome do equipamento pelas tags)
set -euo pipefail

NBI="http://127.0.0.1:7557"; PRESET=0; INFORM=0
for a in "$@"; do
  case "$a" in
    --com-preset-mercado) PRESET=1 ;;
    --sobrescrever-inform) INFORM=1 ;;
    http://*|https://*) NBI="${a%/}" ;;
    *) echo "opcao desconhecida: $a" >&2; exit 2 ;;
  esac
done
DIR="$(cd "$(dirname "$0")/provisions" && pwd)"

put() { # put <caminho> <arquivo|json> [content-type]
  local path="$1" data="$2" ct="${3:-}" code
  if [ -n "$ct" ]; then code=$(curl -s -o /dev/null -w '%{http_code}' -X PUT -H "Content-Type: $ct" -d "$data" "$NBI/$path")
  else code=$(curl -s -o /dev/null -w '%{http_code}' -X PUT --data-binary "@$data" "$NBI/$path"); fi
  [ "$code" = 200 ] && echo "  $path: ok" || { echo "  $path: ERRO http=$code" >&2; exit 1; }
}

echo "GenieACS NBI: $NBI"
put provisions/pppoe-client     "$DIR/pppoe-client.js"
put provisions/mercado-identity "$DIR/mercado-identity.js"
[ "$INFORM" = 1 ] && put provisions/inform "$DIR/inform.js"
[ "$PRESET" = 1 ] && put presets/mercado \
  '{"weight":0,"channel":"mercado","events":{},"precondition":"Tags.mercado = true","configurations":[{"type":"provision","name":"mercado-identity","args":[]}]}' \
  application/json
echo "Pronto."
