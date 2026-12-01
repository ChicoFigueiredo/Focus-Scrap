# Acesso remoto ao painel

Como **https://focus.chicofigueiredo.com.br** existe, e como refazer isso do zero.

O painel continua rodando só na máquina de casa. Nada do acervo é copiado para
servidor nenhum: o vídeo sai do disco daqui no instante em que você aperta play
no tablet. O que existe lá fora é um cano com senha na ponta.

```
tablet ──HTTPS──▶ Caddy na VPS ──▶ 127.0.0.1:17788 (ponta do túnel)
                  (TLS + senha)              ▲
                                             │ túnel SSH reverso
                        casa ── ssh -R ──────┘   (focus-tunel.service)
                         │
                         └─ painel em 127.0.0.1:17788 ── acervo em /mnt/e
```

Quem disca é o PC de casa, saindo pela porta 22. Não há porta aberta no
roteador, não há IP fixo para manter, e por isso funciona atrás do NAT da
operadora.

## A porta é fixa, e isso importa

**Não basta dar `bun run panel` em qualquer porta.** O túnel é um par de portas
decidido de antemão: `ssh -R 17788:127.0.0.1:17788`. O Caddy da VPS faz
proxy para a `17788` **daquela ponta**, e a ponta despeja na `17788` **desta**.
Painel em qualquer outra porta = o túnel entrega numa porta vazia = **502 no
tablet**.

Por isso a porta está fixada no `.env`:

```bash
FOCUS_PANEL_PORT=17788
```

Com isso, `bun run panel` — sem flag nenhuma — já abre na porta certa e o acesso
de fora funciona. Foi para isso que o `.env` mudou; antes o padrão era 7788 e
`bun run panel` puro não aparecia no tablet.

**A pegadinha que sobra:** quando a `17788` está ocupada, o painel *não* falha —
ele pula para a `17789` e avisa só no terminal (`porta 17788 em uso — tentando
17789…`). Local funciona, remoto vira 502. Quase sempre é um painel antigo ainda
rodando. Para ver quem está lá:

```bash
ss -lntp 'sport = :17788'
```

O `./verificar.sh` detecta esse caso e diz em qual porta o painel foi parar.

Mudar a porta: troque nos **dois** lugares (`.env` e `config.sh`) e rode
`./3-vps-caddy.sh` (e o `reverse_proxy` em `infra/caddy/focus.chicofigueiredo.com.br.caddy`)
e `./4-servico-local.sh` de novo.

## Refazer do zero

Pré-requisitos — na VPS: Caddy no host (instalado pelo repo da VPS, com o
Caddyfile base e seus snippets), `apache2-utils` (só para gerar o hash bcrypt),
OpenSSH 7.9+. No DNS: o nome já resolvendo para o IP da VPS (o passo 3
confere e recusa seguir se não estiver). Aqui: systemd de usuário.

Ajuste `config.sh` e rode na ordem:

```bash
cd infra/remote
./1-chave-local.sh      # par de chaves exclusivo do túnel
./2-vps-usuario.sh      # usuário 'tunel' na VPS, sem shell, chave trancada
./3-vps-caddy.sh        # site e senha no Caddy — imprime a senha no fim
./4-servico-local.sh    # túnel e painel como serviços do systemd
./5-vps-midia-hub.sh    # só para o Chico Hub: mídia das Aulas até o Gateway
./verificar.sh          # confere a corrente inteira
```

Todos são idempotentes: rodar de novo não estraga o que já existe. O passo 3
imprime a senha uma única vez — depois dela só resta o bcrypt na VPS.

| Arquivo | O quê |
|---|---|
| `config.sh` | domínio, servidor, porta, usuário — a única coisa a editar |
| `1-chave-local.sh` | gera `~/.ssh/focus_tunel` |
| `2-vps-usuario.sh` | cria o usuário `tunel` com a chave restrita |
| `3-vps-caddy.sh` | copia o site para o Caddy, grava a senha (`focus.auth`), valida e recarrega |
| `4-servico-local.sh` | escreve e liga o `focus-tunel` e o `focus-painel` |
| `5-vps-midia-hub.sh` | units `hub-aulas-midia` e regra do `ufw` (mídia das Aulas) |
| `verificar.sh` | diagnóstico elo por elo |
| `../caddy/focus.chicofigueiredo.com.br.caddy` | o site do Caddy, copiado para `/etc/caddy/sites/` pelo passo 3 (sem segredo) |

## Mídia das Aulas (Chico Hub)

Com `HUB_ATIVO=1`, o Gateway do Hub busca vídeo, legenda e PDF neste PC:

```
container do Hub ─▶ 10.89.51.1:17791 ─▶ 127.0.0.1:17791 (túnel) ─▶ 127.0.0.1:7789 aqui
                    hub-aulas-midia      focus-tunel.service       servidor de mídia
                    (systemd + ufw)
```

**O servidor de mídia não tem login.** Ele só entrega arquivo de item que o banco
do curso tem como capturado, e o que o protege é o alcance: loopback aqui,
loopback na ponta do túnel e, dali em diante, só a rede Docker do Hub
(`10.89.51.0/24`). Não troque o endereço por `0.0.0.0`.

São quatro ajustes, todos nos passos acima (valores em `config.sh`):

| Onde | O quê | Passo |
|---|---|---|
| VPS, `authorized_keys` do `tunel` | `permitlisten` também para a 17791 | 2 |
| PC, `focus-tunel.service` | `-R 17791:127.0.0.1:7789` | 4 |
| VPS, `hub-aulas-midia.socket` e `.service` | repasse de `10.89.51.1:17791` ao loopback | 5 |
| VPS, `ufw` | entrada na 17791 só da rede do Hub | 5 |

Rode o passo 2 antes do 4: com `ExitOnForwardFailure`, pedir uma porta que a
chave não libera derruba o túnel inteiro, **painel junto**. O endereço
`http://10.89.51.1:17791` é gravado na admin do Hub (`media-upstream` do plugin
`br.chico.aulas`).

Conferir, de dentro do container (404 quer dizer que a corrente está de pé):

```bash
ssh root@ssh.chico-figueiredo.com.br \
  'docker exec chico-hub-staging wget -S -T 8 -O /dev/null http://10.89.51.1:17791/'
```

Timeout é o `ufw`; conexão cortada é o PC desligado ou o painel sem `HUB_ATIVO=1`.
A publicação dos cursos usa o endereço público do Hub, que limita pedidos por IP;
o Focus-Scrap envia um por vez e para no primeiro 429.

## As três decisões que valem explicar

**Por que Caddy no host, e não Docker.** A borda da VPS é um Caddy instalado no
host, sob systemd, que emite o certificado de cada site sozinho (HTTP-01) e
serve vários sites nas portas 80/443. A configuração de cada site mora no repo
do app (`infra/caddy/<host>.caddy`); o passo 3 a copia para `/etc/caddy/sites/`,
roda `caddy validate` e recarrega. Os scripts são aditivos: não leem nem editam
a configuração de outro site. A decisão está no ADR 0003 do repo da VPS.

**Por que um usuário sem shell.** A chave do túnel fica guardada num serviço que
reconecta sozinho a noite toda. Ela é um par novo (não a sua chave de root) e no
`authorized_keys` vai com `restrict,port-forwarding` e `permitlisten` só para a
17788 e a 17791: sem shell, sem agente, sem X11, sem TTY, e sem poder escutar em
outra porta. De posse dela, dá para ocupar essas duas portas no loopback da VPS,
e mais nada.

**Por que só leitura de fora.** O painel dispara scrape, transcrição e abre
arquivo no Explorer. Nada disso faz sentido a partir do tablet, e tudo isso é
poder sobre a máquina de casa. Estas respondem 403 no Caddy:

```
/api/run  /api/requeue  /api/revelar  /api/abrir  /api/sincronizar
```

Assistir, ler transcrição, marcar aula como vista e anotar continuam
funcionando: tudo isso passa por `POST /api/sync`, que é escrita de progresso,
anotação e preferência — nada que rode processo nesta máquina. Se a senha
vazar, o estrago é alguém ver o acervo, não rodar processo aqui dentro.

Ao mexer na lista de bloqueio, lembre que `/api/sync` **tem de continuar
liberada**: é por ela que o tablet grava o que você marcou e anotou. Bloqueá-la
não deixa o painel "só leitura" — deixa ele quebrado, com a fila de escrita
enchendo para sempre e o aviso `⇅ N por enviar` preso no cabeçalho.

## Diagnóstico

```bash
./verificar.sh                  # elo por elo, com a dica de conserto em cada um
SENHA='...' ./verificar.sh      # inclui as conferências autenticadas

systemctl --user status focus-tunel
journalctl --user -u focus-tunel -n 50
systemctl --user restart focus-tunel
```

| Sintoma | Quase sempre é |
|---|---|
| **502** | túnel de pé, painel não. PC suspenso, painel parado, ou painel que pulou de porta |
| **401 que não passa** | senha errada — veja [Trocar a senha](#trocar-a-senha) |
| **503 / conexão recusada** | Caddy fora do ar na VPS (`systemctl status caddy`) |
| **tudo lento** | é o upload da sua internet: o vídeo sai do disco de casa em tempo real |

**PC desligado ou suspenso = 502.** Não tem contorno: o acervo está aqui. O que
o passo 4 garante é que, com o PC ligado, o painel já está de pé sem ninguém
abrir terminal: ele instala `focus-painel.service` junto com o túnel.

Só que serviço de usuário sem **linger** espera alguém abrir sessão. Para eles
subirem no boot:

```bash
sudo loginctl enable-linger $USER
```

## Trocar a senha

```bash
cd infra/remote && ./3-vps-caddy.sh 'a-senha-nova'   # ou sem argumento, para sortear
```

O script regrava `/etc/caddy/segredos/focus.auth` (`usuario hash-bcrypt`) e
recarrega o Caddy. Não edite o arquivo à mão sem recarregar: o Caddy lê as
senhas ao carregar a configuração (`systemctl reload caddy`).

## Certificado

O Caddy emite e renova o certificado sozinho (HTTP-01), sem agendamento nosso.
Conferir:

```bash
ssh root@ssh.chico-figueiredo.com.br 'journalctl -u caddy --no-pager | grep -i focus | tail'
```
