#!/bin/bash
# Um lugar só para as decisões. Os quatro passos leem daqui — trocar de domínio
# ou de servidor é mexer neste arquivo, e nada mais.

# Endereço público do painel. Precisa resolver para o IP da VPS ANTES de
# rodar o passo 3: o Let's Encrypt confirma o domínio batendo na porta 80.
#
# O nome é SEM hífen (chicofigueiredo, não chico-figueiredo) porque a zona
# chicofigueiredo.com.br tem DNS curinga para a VPS — este nome já resolve sem
# cadastrar registro nenhum. O hífen aparece só no nome de administração,
# ssh.chico-figueiredo.com.br, que é outra zona e cai na mesma máquina.
DOMINIO=focus.chicofigueiredo.com.br

# Acesso administrativo à VPS (Locaweb, São Paulo) — usado só na instalação
# (passos 2 e 3).
VPS=root@ssh.chico-figueiredo.com.br

# Para onde o túnel disca no dia a dia. Mesmo servidor, outro usuário: o do
# dia a dia é o 'tunel', que não tem shell.
#
# ATENÇÃO: o passo 2 SOBRESCREVE o authorized_keys deste usuário. A mesma VPS
# hospeda os túneis do ia-monitor ('tunel-ia') e do ensinantes-digitais
# ('tunel-ensinantes'); apontar isto para um deles derrubaria aquele túnel em
# silêncio. Cada painel com o seu usuário e a sua porta.
TUNEL_HOST=ssh.chico-figueiredo.com.br
TUNEL_USER=tunel

# A porta do painel. Vale dos dois lados do túnel e TEM de bater com o
# FOCUS_PANEL_PORT do .env — é o pareamento que faz a coisa toda funcionar.
PORTA=17788

# Mídia das "Aulas do Chico" (Chico Hub): segunda porta do mesmo túnel. Na VPS
# ela só escuta no loopback, e o hub-aulas-midia.socket (passo 5) a leva à rede
# Docker do Gateway do Hub. ATENÇÃO: o servidor do lado de cá NÃO TEM LOGIN.
PORTA_MIDIA_VPS=17791
PORTA_MIDIA_LOCAL=7789          # tem de bater com o HUB_MIDIA_PORT do .env
HUB_REDE=10.89.51.0/24          # rede Docker do Gateway (compose.yml do chico-hub)
HUB_REDE_GATEWAY=10.89.51.1     # onde o container enxerga o host

# Quem digita a senha no navegador.
USUARIO_PAINEL=chico
# (EMAIL_CERT, que só servia ao certbot, saiu: o Caddy emite o certificado sozinho.)

# Par de chaves exclusivo do túnel, gerado no passo 1.
CHAVE="$HOME/.ssh/focus_tunel"

# As rotas que executam coisa na máquina de casa (run, requeue, revelar, abrir,
# sincronizar) ficam em 403 no site do Caddy, em ../caddy/$DOMINIO.caddy: do
# tablet se assiste e se marca aula como vista, não se dispara processo daqui.
