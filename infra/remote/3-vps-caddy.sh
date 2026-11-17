#!/bin/bash
# Passo 3 (roda daqui, age na VPS) — senha e site no Caddy, com proxy para a
# ponta do túnel.
#
#   ./3-vps-caddy.sh               # sorteia a senha e mostra no fim
#   ./3-vps-caddy.sh 'minha-senha' # usa a que você passar
#
# Esta VPS hospeda outros sites, então o script é aditivo por princípio: copia
# infra/caddy/$DOMINIO.caddy para /etc/caddy/sites/, passa por `caddy validate`
# e recarrega o Caddy. Não edita nem lê configuração de outro site. O certificado
# o Caddy emite sozinho (HTTP-01) e o redirect 80→443 também é dele: não há
# passo de certbot.
#
# Pré-requisitos na VPS: Caddy no host (vps/caddy/instalar.sh, no repo da VPS) e
# apache2-utils (htpasswd, só para gerar o hash bcrypt). Pré-requisito no DNS:
# $DOMINIO já resolvendo para o IP da VPS.
set -euo pipefail
cd "$(dirname "$0")" && source ./config.sh

SITE_CADDY="../caddy/$DOMINIO.caddy"
[[ -s "$SITE_CADDY" ]] || { echo "falta $SITE_CADDY"; exit 1; }
SENHA="${1:-$(printf 'focus-%s-%s-%s' "$(openssl rand -hex 3)" "$(openssl rand -hex 3)" "$(openssl rand -hex 3)")}"

echo "conferindo o DNS de $DOMINIO…"
IP_DOM=$(getent hosts "$DOMINIO" | awk '{print $1}' | head -1)
IP_VPS=$(ssh "$VPS" 'curl -s -4 ifconfig.me')
[[ "$IP_DOM" == "$IP_VPS" ]] || {
  echo "  $DOMINIO → ${IP_DOM:-nada} mas a VPS é $IP_VPS"
  echo "  Acerte o DNS antes: o Let's Encrypt valida batendo na porta 80 deste nome."
  exit 1
}
echo "  ok: $IP_DOM"

# O site vai para um arquivo provisório; o remoto só o promove depois de validar.
# (Começa com '.', então o 'import /etc/caddy/sites/*.caddy' não o enxerga.)
ssh "$VPS" 'mkdir -p /etc/caddy/sites && cat > /etc/caddy/sites/.focus.novo' < "$SITE_CADDY"

ssh "$VPS" "DOMINIO='$DOMINIO' USUARIO='$USUARIO_PAINEL' SENHA='$SENHA' bash -s" <<'REMOTO'
set -euo pipefail
SEG=/etc/caddy/segredos
SITE="/etc/caddy/sites/$DOMINIO.caddy"
mkdir -p "$SEG"

# Uma linha 'usuario hash-bcrypt'. O hash sai do htpasswd lendo a senha por
# stdin (nunca por argumento) e o ':' dele vira espaço.
printf '%s\n' "$SENHA" | htpasswd -niB "$USUARIO" | sed 's/:/ /' > "$SEG/focus.auth.novo"
[[ -s "$SEG/focus.auth.novo" ]] || { echo "htpasswd não gerou o hash"; exit 1; }
mv "$SEG/focus.auth.novo" "$SEG/focus.auth"
chown caddy:caddy "$SEG/focus.auth"
chmod 600 "$SEG/focus.auth"

# Promove o site e valida. Se o Caddy recusar, devolve o que havia antes.
[[ -e "$SITE" ]] && cp -p "$SITE" "$SITE.anterior"
mv /etc/caddy/sites/.focus.novo "$SITE"
if ! caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile; then
  if [[ -e "$SITE.anterior" ]]; then mv "$SITE.anterior" "$SITE"; else rm -f "$SITE"; fi
  echo "caddy validate recusou o site; mantive a configuração anterior"
  exit 1
fi
rm -f "$SITE.anterior"

# A senha é lida ao carregar a configuração, então reload basta.
systemctl reload caddy
REMOTO

echo
echo "───────────────────────────────────────────────"
echo " https://$DOMINIO"
echo " usuário: $USUARIO_PAINEL"
echo " senha:   $SENHA"
echo "───────────────────────────────────────────────"
echo "Anote a senha: ela só existe em bcrypt na VPS daqui para a frente."
