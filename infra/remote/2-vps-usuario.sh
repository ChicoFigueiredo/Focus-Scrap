#!/bin/bash
# Passo 2 (roda daqui, age na VPS) — o usuário que recebe o túnel.
#
# Sem shell e com a chave trancada em DOIS encaminhamentos (painel e mídia das
# Aulas): mesmo de posse da chave privada não se abre sessão, não se encaminha
# outra porta, não se usa agente nem X11. As duas portas só escutam no loopback
# da VPS: o painel ainda pede senha no Caddy; a mídia não tem login e só chega à
# rede do Hub (passo 5).
#
# Idempotente: pode rodar de novo à vontade.
set -euo pipefail
cd "$(dirname "$0")" && source ./config.sh

[[ -f "$CHAVE.pub" ]] || { echo "rode ./1-chave-local.sh antes"; exit 1; }
PUB=$(cat "$CHAVE.pub")

ssh "$VPS" "TUNEL_USER='$TUNEL_USER' PORTA='$PORTA' PORTA_MIDIA_VPS='$PORTA_MIDIA_VPS' PUB='$PUB' bash -s" <<'REMOTO'
set -euo pipefail

id "$TUNEL_USER" >/dev/null 2>&1 || useradd -m -s /usr/sbin/nologin "$TUNEL_USER"
install -d -m 700 -o "$TUNEL_USER" -g "$TUNEL_USER" "/home/$TUNEL_USER/.ssh"

# 'restrict' desliga tudo e devolve só o encaminhamento; os três permitlisten
# de cada porta cobrem as formas como o cliente pode pedi-la (sem host, com
# 'localhost', com '127.0.0.1'). Exige OpenSSH 7.9+ no servidor.
# As DUAS portas têm de estar aqui: o cliente usa ExitOnForwardFailure, então
# uma porta recusada derruba o túnel inteiro, painel junto.
PERMITIDOS=""
for p in "$PORTA" "$PORTA_MIDIA_VPS"; do
  PERMITIDOS+=",permitlisten=\"$p\",permitlisten=\"localhost:$p\",permitlisten=\"127.0.0.1:$p\""
done
cat > "/home/$TUNEL_USER/.ssh/authorized_keys" <<EOF
restrict,port-forwarding${PERMITIDOS} ${PUB}
EOF
chown "$TUNEL_USER:$TUNEL_USER" "/home/$TUNEL_USER/.ssh/authorized_keys"
chmod 600 "/home/$TUNEL_USER/.ssh/authorized_keys"

# O sshd tem de perceber quando o cliente do túnel morre sem avisar. A máquina
# de casa some sem fechar o TCP a cada suspensão ou queda de luz, e com o padrão
# (ClientAliveInterval 0) a sessão morta segue segurando a porta $PORTA por até
# 2h — o tempo que o kernel leva para desconfiar sozinho. Enquanto isso todo
# túnel novo leva "remote port forwarding failed", o ssh do lado de cá morre por
# ExitOnForwardFailure, e o painel devolve 502 no tablet.
#
# 30/3 espelha o ServerAliveInterval/CountMax que o cliente já usa: os dois
# lados desistem no mesmo prazo (~90s) e a porta fica livre para a reconexão.
install -d -m 755 /etc/ssh/sshd_config.d
cat > /etc/ssh/sshd_config.d/60-tunel-keepalive.conf <<'EOF'
ClientAliveInterval 30
ClientAliveCountMax 3
EOF
chmod 644 /etc/ssh/sshd_config.d/60-tunel-keepalive.conf

# Valida ANTES de recarregar: um sshd_config quebrado aqui custa o acesso à
# máquina. O reload não derruba sessão aberta — inclusive a que roda isto.
sshd -t
systemctl reload ssh 2>/dev/null || systemctl reload sshd

echo "usuário $TUNEL_USER pronto, preso às portas $PORTA e $PORTA_MIDIA_VPS"
REMOTO
