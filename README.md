# TR-069 Lab Web

Interface web para gerenciar roteadores por **TR-069 (CWMP)** usando o **GenieACS** como servidor ACS.
Feita para provedores (ISP): o técnico vê e configura os equipamentos; o cliente final entra com usuário
próprio e só enxerga o roteador dele. Opcionalmente, atende o cliente pelo **WhatsApp** (troca de senha/nome
do Wi-Fi, senha do sistema e redirecionamento de portas por link seguro).

- **Node.js 18+**, sem framework e sem etapa de build. O servidor usa só módulos nativos do Node.
- Front-end em JavaScript puro, instalável como app (PWA), com layout para celular.
- Dados em arquivos JSON (`data/`), sem banco próprio.

> Este repositório contém **só a interface**. GenieACS, MongoDB e GOWA (WhatsApp) são programas
> externos: instale cada um pelo projeto oficial (links abaixo). Nada deles vem junto aqui.

---

## Recursos

| Área | O que faz |
|---|---|
| Equipamentos | Lista com estado online/offline, modelo, versão, tags e filtro; página por equipamento com abas |
| Resumo | Estado, modelo, ligado há, CPU/memória/conntrack (MikroTik), tráfego por interface |
| Diagnóstico | Ping, traceroute e teste de velocidade (download/upload contra esta interface) executados pelo próprio roteador |
| Interfaces / Rede / Clientes DHCP | Leitura das tabelas TR-181 |
| Wi-Fi | Nome e senha da rede, ativar/desativar, canal e largura por rádio, clientes conectados |
| Portas | Redirecionamento de portas (TP-Link/Mercusys: `Device.X_TP_PortMapping` e `Device.NAT.PortMapping`) |
| PPPoE | Cliente PPPoE (MikroTik); servidor PPPoE: sessões ativas e gráfico de tráfego por cliente (até 7 dias) |
| Firmware | Envio de `.npk` e atualização de roteadores MikroTik por TR-069 (confere pacotes e arquitetura antes) |
| Nome e tags | Identity do MikroTik e tags do GenieACS |
| Usuários | Papéis **admin** (tudo) e **cliente** (só equipamentos com a tag dele; vê Resumo, Wi-Fi e Portas) |
| Atividade | Histórico das últimas ações feitas pela interface |
| WhatsApp (opcional) | Bot de atendimento: menu → confirmação pelos 3 primeiros dígitos do CPF → link de uso único (15 min) |

Fabricantes: **MikroTik** (RouterOS com o pacote `tr069-client`) tem todos os recursos. Outros fabricantes
(testado com **Mercusys AC12G e MR60X**) aparecem com os recursos genéricos de TR-181. Para incluir um novo
fabricante, adicione uma linha em `VENDORS` no `server.js`.

---

## O que precisa existir antes (não incluído)

| Pré-requisito | Para quê | Onde obter |
|---|---|---|
| **Node.js 18 ou superior** | Rodar a interface | https://nodejs.org |
| **GenieACS** (testado com 1.2.16) + **MongoDB** | Servidor TR-069 que conversa com os roteadores; a interface usa a API NBI (porta 7557) | https://genieacs.com / https://github.com/genieacs/genieacs |
| Roteadores apontando para o GenieACS | MikroTik: pacote `tr069-client` da mesma versão do RouterOS | Documentação do fabricante |
| **GOWA** *(opcional)* | Só para o atendimento por WhatsApp | https://github.com/aldinokemal/go-whatsapp-web-multidevice |

Sem o GOWA o sistema funciona normalmente; só o bot de WhatsApp fica desligado (`WA_BOT=0`).

---

## Instalação

Num servidor Linux com systemd (Debian/Ubuntu ou RHEL/Rocky/Alma), como root:

```bash
git clone https://github.com/SalvadorJr33/gerenciador-tr069.git
cd gerenciador-tr069
chmod +x install.sh
./install.sh
```

O `install.sh` faz tudo sozinho:

1. instala os pacotes básicos que faltarem (`curl`, `openssl`) e o **Node.js 22** se não houver Node 18+;
2. pergunta a senha do usuário `administrador` (**Enter = `tr069admin`**);
3. confere se o GenieACS responde em `http://127.0.0.1:7557` (se não, pergunta outra URL ou segue assim mesmo)
   e cadastra nele as provisions que a interface usa;
4. copia o sistema para `/opt/tr069-lab-web`, cria o usuário de serviço `tr069web`, a configuração
   `/etc/tr069-lab-web.env` e o serviço `tr069-lab-web` (sobe junto com o sistema);
5. libera a porta no firewall (ufw ou firewalld, se estiverem ativos);
6. no fim mostra o endereço de acesso:

```
   Acesse no navegador:
      http://192.0.2.10:8088
   Usuario: administrador
```

A interface escuta em todos os IPs da máquina (`0.0.0.0`). Para mudar, edite `/etc/tr069-lab-web.env` e rode
`systemctl restart tr069-lab-web`.

Opções (todas opcionais):

| Opção | Descrição |
|---|---|
| `--senha SENHA` | Senha do `administrador` sem perguntar (numa reinstalação, troca a senha) |
| `--porta N` | Porta da interface (padrão 8088) |
| `--nbi URL` | API NBI do GenieACS (padrão `http://127.0.0.1:7557`) |
| `--dir PASTA` / `--servico NOME` | Pasta e nome do serviço (padrão `/opt/tr069-lab-web` / `tr069-lab-web`) |
| `--sem-provisions` | Não cadastra as provisions no GenieACS |
| `-y` | Não pergunta nada (senha padrão `tr069admin`) |
| `--desinstalar` | Remove o serviço (mantém dados e configuração) |

Rodar o `./install.sh` de novo **atualiza** o sistema e mantém usuários, dados e configuração.

> Troque a senha padrão na página **Usuários** depois do primeiro acesso. Em **Configurações** (engrenagem),
> informe o IP/DNS do GenieACS que os roteadores alcançam e use "Testar".

Rodar sem instalar (teste rápido):

```bash
cp .env.example .env    # ajuste
set -a; . ./.env; set +a; DATA_DIR=./data ADMIN_PASSWORD=tr069admin node server.js
```

### Provisions do GenieACS

O instalador já cadastra as provisions quando o GenieACS responde. Para cadastrar à mão (ou em outro GenieACS):

```bash
./genieacs/import-provisions.sh http://127.0.0.1:7557
# opções: --sobrescrever-inform (Inform periódico de 30 s)  --com-preset-mercado (identity pelas tags)
```

O script só usa a API NBI; não instala nem altera o GenieACS além dessas provisions.

---

## Configuração (`/etc/tr069-lab-web.env`)

| Variável | Padrão | Descrição |
|---|---|---|
| `PORT` / `HOST` | `8088` / `0.0.0.0` | Onde a interface escuta |
| `DATA_DIR` | `./data` | Usuários, sessões, histórico, firmware enviado |
| `NBI_URL` | `http://127.0.0.1:7557` | API NBI do GenieACS |
| `ACS_HOST` | *(vazio)* | IP/DNS do GenieACS visto pelos roteadores (valor inicial da tela Configurações) |
| `FS_PUBLIC_URL` | `http://<ACS>:7567` | Servidor de arquivos do GenieACS visto pelos roteadores (firmware) |
| `REPORT_BASE` | `http://<IPv4 da máquina>:PORT` | Endereço desta interface visto pelos roteadores (relatórios do MikroTik) |
| `GENIEACS_MONGODB_URL` | `mongodb://127.0.0.1:27017/genieacs` | Banco do GenieACS (só para Portas em TP-Link) |
| `MONGODB_MODULE` | *(auto)* | Caminho do driver `mongodb`, se não estiver em `node_modules` nem no GenieACS |
| `ONLINE_SECONDS` | `60` | Sem Inform há mais que isso = offline (também ajustável na tela) |
| `ADMIN_PASSWORD` | *(aleatória)* | Senha do `administrador` criado na primeira execução |
| `WA_BOT` | `0` | `1` liga o bot de WhatsApp |
| `GOWA_URL` | `http://127.0.0.1:3001` | Endereço do GOWA |
| `GOWA_AUTH` | — | `usuario:senha` do Basic Auth do GOWA |
| `GOWA_DEVICE` | — | Device id do WhatsApp pareado no GOWA |
| `GOWA_WEBHOOK_SECRET` | — | Segredo HMAC do webhook (igual ao do GOWA) |
| `MAGIC_BASE` | `REPORT_BASE` | Endereço público dos links enviados ao cliente |

---

## WhatsApp (opcional, via GOWA)

O GOWA é um serviço separado (não faz parte deste repositório). Configure nele o webhook para esta interface:

```ini
# no .env do GOWA
WHATSAPP_WEBHOOK=http://127.0.0.1:8088/hook/whatsapp
WHATSAPP_WEBHOOK_SECRET=<mesmo valor de GOWA_WEBHOOK_SECRET>
WHATSAPP_WEBHOOK_EVENTS=message
WHATSAPP_WEBHOOK_IGNORE_JIDS=@g.us,status@broadcast
```

E nesta interface: `WA_BOT=1`, `GOWA_URL`, `GOWA_AUTH`, `GOWA_DEVICE`, `GOWA_WEBHOOK_SECRET` e `MAGIC_BASE`
(endereço que o celular do cliente consegue abrir).

Como funciona:

- O bot só responde a **usuários do tipo cliente com WhatsApp cadastrado** (página Usuários → Atendimento:
  nome, WhatsApp e 3 primeiros dígitos do CPF). Grupos e números desconhecidos são ignorados.
- Menu: **1** senha do Wi-Fi · **2** nome do Wi-Fi · **3** senha do sistema · **4** redirecionar porta · **5** atendente.
- Confirmação pelos 3 primeiros dígitos do CPF (3 erros = bloqueio de 1 h), depois um link `/m/<token>`
  (15 min, uso único, no máximo 3 por hora; só o hash fica salvo).
- Mensagem enviada pelo celular da empresa (atendente) cala o bot por 2 h naquela conversa;
  `encerrar`/`sair` pelo atendente devolve a conversa ao bot. O cliente pode mandar `menu` ou `sair` a qualquer momento.
- Webhook assinado (HMAC SHA-256 com timestamp de até 5 min). Telefones nunca vão completos para log/tela.

---

## Estrutura

```
server.js              servidor HTTP + API (/api/*), relatórios do roteador (/report/*), speedtest, webhook
auth.js                usuários (scrypt), sessões por cookie assinado, papéis admin/cliente
portmap.js             redirecionamento de portas (TP-Link/Mercusys)
whatsapp.js            bot de atendimento (GOWA)
public/                front-end (index.html, app.js, app.css, magic.* = página dos links, PWA)
genieacs/              provisions que a interface usa + script de importação via NBI
install.sh             instalador automático (Node.js, serviço systemd, firewall, provisions)
scripts/gen-icons.py   gera os ícones do PWA (sem dependências)
.env.example           todas as variáveis de configuração
```

Rotas sem login: a casca do site (HTML/JS/CSS/ícones), `/report/*` e `/speedtest/*` (chamadas pelos
roteadores), `/hook/whatsapp` (assinado) e `/m/<token>` (link do cliente). Todo o resto de `/api/*` exige sessão.

---

## Segurança e limitações

- Não há HTTPS embutido: em produção, coloque atrás de um proxy reverso com TLS (nginx, Caddy).
  O PWA (instalar como app) só funciona em HTTPS ou `localhost`.
- O GenieACS (NBI 7557, CWMP 7547, FS 7567) e esta interface não devem ficar expostos à internet sem filtro.
- Algumas funções foram testadas só em laboratório (CHR MikroTik, Mercusys AC12G/MR60X):
  - testado em roteador real: leitura geral, firmware MikroTik por XML, nome do Wi-Fi (AC12G),
    redirecionamento de portas no MR60X;
  - ainda sem teste em roteador real: canal/largura/ativar Wi-Fi, portas no AC12G (`Device.NAT.PortMapping`),
    bot de WhatsApp com mensagens reais (testado com webhook simulado).
- O histórico de atividade ainda não registra qual usuário fez cada ação.
