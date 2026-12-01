#!/bin/bash
# Passo 5 (roda daqui, age na VPS) — leva a mídia das "Aulas do Chico" até o
# container do Gateway do Chico Hub. Só é preciso para quem usa HUB_ATIVO=1.
#
#   container do Hub ─▶ $HUB_REDE_GATEWAY:$PORTA_MIDIA_VPS ─▶ 127.0.0.1:$PORTA_MIDIA_VPS (túnel) ─▶ PC
#
# O túnel só escuta no loopback da VPS, que o container não alcança. Aqui entram
# um repasse do systemd e uma regra do ufw, os dois restritos à rede do Hub.
#
# ATENÇÃO: o servidor de mídia NÃO TEM LOGIN (só atende arquivo de item que o
# banco do curso tem como capturado). Nunca troque o endereço por 0.0.0.0 nem
# abra a porta para outra origem.
#
# Não mexe no sshd. Pré-requisito: o Gateway do Hub já instalado (é ele que cria
# a rede Docker). Idempotente.
#
# Desfazer (na VPS):
#   systemctl disable --now hub-aulas-midia.socket
#   rm /etc/systemd/system/hub-aulas-midia.{socket,service} && systemctl daemon-reload
#   ufw delete allow proto tcp from $HUB_REDE to $HUB_REDE_GATEWAY port $PORTA_MIDIA_VPS
set -euo pipefail
cd "$(dirname "$0")" && source ./config.sh

ssh "$VPS" "HUB_REDE='$HUB_REDE' HUB_REDE_GATEWAY='$HUB_REDE_GATEWAY' PORTA_MIDIA_VPS='$PORTA_MIDIA_VPS' bash -s" <<'REMOTO'
set -euo pipefail
UNITS=/etc/systemd/system

cat > "$UNITS/hub-aulas-midia.socket" <<EOF
# Ponte entre o container do Chico Hub (staging) e o túnel SSH reverso da mídia
# das "Aulas do Chico".
#
# ATENÇÃO: o servidor de mídia do outro lado (Focus-Scrap, no PC de casa) NÃO TEM
# LOGIN: só atende arquivo de item que o banco do curso tem como capturado. Por
# isso este socket escuta SOMENTE em ${HUB_REDE_GATEWAY} (gateway da rede Docker do Hub),
# nunca em 0.0.0.0, e só aceita origem dessa rede.
#
# Desfazer: systemctl disable --now hub-aulas-midia.socket; apagar este arquivo e o .service.
[Unit]
Description=Mídia das Aulas do Chico (${HUB_REDE_GATEWAY}:${PORTA_MIDIA_VPS}, sem login: só rede do Hub)

[Socket]
ListenStream=${HUB_REDE_GATEWAY}:${PORTA_MIDIA_VPS}
# A rede do Docker pode ainda não existir no boot.
FreeBind=true
IPAddressDeny=any
IPAddressAllow=${HUB_REDE}

[Install]
WantedBy=sockets.target
EOF

cat > "$UNITS/hub-aulas-midia.service" <<EOF
# Repasse de ${HUB_REDE_GATEWAY}:${PORTA_MIDIA_VPS} para a ponta do túnel em 127.0.0.1:${PORTA_MIDIA_VPS}.
# O servidor de mídia no fim do caminho NÃO TEM LOGIN (só atende itens capturados
# do banco): não exponha este repasse em outro endereço. Ver hub-aulas-midia.socket.
[Unit]
Description=Repasse da mídia das Aulas do Chico para o túnel (127.0.0.1:${PORTA_MIDIA_VPS})
Requires=hub-aulas-midia.socket
After=hub-aulas-midia.socket

[Service]
ExecStart=/usr/lib/systemd/systemd-socket-proxyd 127.0.0.1:${PORTA_MIDIA_VPS}
DynamicUser=yes
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
IPAddressDeny=any
IPAddressAllow=${HUB_REDE} localhost
MemoryMax=64M
EOF

chmod 644 "$UNITS/hub-aulas-midia.socket" "$UNITS/hub-aulas-midia.service"
systemctl daemon-reload
systemctl enable --now hub-aulas-midia.socket

# A entrada da VPS é negada por padrão: sem esta regra o container dá timeout.
ufw allow proto tcp from "$HUB_REDE" to "$HUB_REDE_GATEWAY" port "$PORTA_MIDIA_VPS" comment 'Hub: midia das Aulas'

echo "mídia das Aulas em http://$HUB_REDE_GATEWAY:$PORTA_MIDIA_VPS (só para $HUB_REDE)"
REMOTO

echo
echo "Falta, uma vez, na admin do Hub: media-upstream do plugin br.chico.aulas = http://$HUB_REDE_GATEWAY:$PORTA_MIDIA_VPS"
