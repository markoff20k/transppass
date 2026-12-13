# Instalação com Docker num droplet da DigitalOcean (Ubuntu 24.04 LTS)

Tudo em containers, a partir de [docker-compose.prod.yml](docker-compose.prod.yml):

| Serviço | Imagem | Faz o quê |
| --- | --- | --- |
| `postgres` | `postgres:16-alpine` | Banco, com os dados num volume (`pgdata`) |
| `api` | construída de [apps/api/Dockerfile](apps/api/Dockerfile) | API NestJS na porta 3000 (só na rede interna); sincroniza o schema ao subir |
| `web` | construída de [apps/web/Dockerfile](apps/web/Dockerfile) | nginx servindo o front e repassando `/api` para a API (rede interna) |
| `caddy` | `caddy:2-alpine` | Porta de entrada (80/443): HTTPS automático via Let's Encrypt para o domínio, repassando ao `web` |

Pré-requisito: um registro **A** do domínio (ex.: `transppass.online`) apontando para o IP do droplet — e, se quiser `www`, um CNAME `www` para o domínio (o Caddy emite o certificado dos dois e redireciona `www` para o endereço sem `www`). Substitua `SEU_IP` pelo IP público.

Cada bloco é para copiar e colar, na ordem. Linhas que começam com `#` são comentários.

---

## 1. Entrar no servidor e atualizar

No seu computador:

```bash
ssh root@SEU_IP
```

No servidor:

```bash
apt update && apt upgrade -y
apt install -y git curl ufw
```

## 2. Swap (o build das imagens precisa de memória; droplets de 1–2 GB agradecem)

```bash
fallocate -l 2G /swapfile
chmod 600 /swapfile
mkswap /swapfile
swapon /swapfile
echo '/swapfile none swap sw 0 0' >> /etc/fstab
```

## 3. Firewall

```bash
ufw allow OpenSSH
ufw allow 80/tcp
ufw allow 443/tcp
ufw --force enable
ufw status
```

## 4. Docker (repositório oficial)

```bash
curl -fsSL https://get.docker.com | sh
systemctl enable --now docker
docker --version
docker compose version
```

## 5. Código

```bash
mkdir -p /opt/transppass && cd /opt/transppass
git clone https://github.com/markoff20k/transppass.git app
cd app
```

## 6. Variáveis de ambiente

Gere a senha do banco e os dois segredos do JWT (guarde as três saídas):

```bash
openssl rand -hex 24        # POSTGRES_PASSWORD (só letras e números: ela entra numa URL)
openssl rand -base64 48     # JWT_ACCESS_SECRET
openssl rand -base64 48     # JWT_REFRESH_SECRET
```

Crie o `.env` a partir do exemplo e preencha `POSTGRES_PASSWORD`, os dois `JWT_*_SECRET`, `DOMAIN` e `CORS_ORIGIN` (`https://` + o domínio):

```bash
cp .env.prod.example .env
nano .env
```

## 7. Construir e subir

```bash
docker compose -f docker-compose.prod.yml up -d --build
```

O primeiro build leva alguns minutos. Acompanhe a API subindo (ela cria as tabelas e depois imprime `API em http://localhost:3000/api`):

```bash
docker compose -f docker-compose.prod.yml logs -f api
```

Saia do log com `Ctrl+C` e confira os quatro containers `running`/`healthy`:

```bash
docker compose -f docker-compose.prod.yml ps
```

## 8. Carga inicial (uma vez)

```bash
docker compose -f docker-compose.prod.yml exec api npm run db:seed
```

> O seed cria as personas com senha padrão (`admin@transppass.local` / `admin123` e as demais em `COMO-RODAR.md`). Troque as senhas assim que entrar — o sistema vai estar exposto na internet.

Para apresentar o sistema com uma garagem em movimento, prefira o interruptor **Simulação** do cabeçalho (Administrador e PCM): ele monta a demonstração sobre a frota real e apaga tudo ao desligar. O **seed de demonstração** antigo continua disponível, mas só para banco sem dados reais:

```bash
docker compose -f docker-compose.prod.yml exec api npm run db:seed:demo
```

> Ele apaga todo o movimento anterior (eventos, OS, fila, leituras, paradas, demandas) e recria o cenário. Cadastros e usuários ficam. Pode rodar de novo quando quiser "resetar" a demonstração — nunca com dados reais.

## 9. Conferir

```bash
docker compose -f docker-compose.prod.yml logs caddy | tail -20
curl -s -o /dev/null -w "%{http_code}\n" https://transppass.online/api/dashboard
```

No log do Caddy deve aparecer `certificate obtained successfully`; o `curl` responde `401` (rota protegida, API respondendo por trás do HTTPS). Abra no navegador: `https://transppass.online` — tela de login. `http://` redireciona para `https://` sozinho.

---

## E-mail de redefinição de senha (opcional)

Sem SMTP o sistema funciona: o administrador gera o link em **Cadastros › Usuários** e passa à pessoa. Para o "Esqueci minha senha" enviar e-mail sozinho, acrescente ao `.env`:

```
SMTP_URL=smtp://usuario:senha@smtp.seuprovedor.com:587
MAIL_FROM=Transppass PCM <no-reply@transppass.online>
APP_URL=https://transppass.online
```

e reinicie a API: `docker compose -f docker-compose.prod.yml up -d api`.

## Rotinas automáticas

A API roda sozinha, sem configuração: a cada 5 min marca janelas de reposição estouradas; a cada hora recalcula a projeção de km e escalona peças com prazo vencido; às 02:10 grava o snapshot mensal dos indicadores. Os endpoints de disparo manual continuam existindo.

Também sobem com a API: a cada minuto, a reclassificação de PAM aberto há mais de 30 minutos como Socorro; a cada 30 min, a leitura de lentidão da CET (tabela `traffic_readings`; `TRAFFIC_DISABLED=true` desliga); a chuva da última hora e do dia vem da Open-Meteo (cache de 10 min, gravada em `rain_days`). As duas são usadas no letreiro e nas notas dos cartões de viagens perdidas e consumo diesel. O front guarda os arquivos das versões anteriores no volume `web_assets`, então quem está com a tela aberta durante um deploy não precisa apertar F5.

## Atualizar depois (nova versão no GitHub)

```bash
cd /opt/transppass/app
git pull
docker compose -f docker-compose.prod.yml up -d --build
docker compose -f docker-compose.prod.yml image prune -f
```

A API sincroniza o schema sozinha ao subir (`prisma db push`); os dados ficam no volume `pgdata`. **Quando o `db push` pede confirmação (aviso de perda de dados), ele para e a API não sobe**: o container fica reiniciando com o aviso no log. Nesse caso, leia o aviso no log e só então rode o push à mão (`docker compose -f docker-compose.prod.yml run --rm api npx prisma db push --skip-generate`, acrescentando `--accept-data-loss` apenas se o aviso for seguro).

### Nota da versão de 12/12/2026 (Garagem, OS ligadas e limpeza como OS) — `db:push` automático

Mudanças no banco, todas aditivas (colunas novas, nulas, e índices comuns):

| Tabela | Mudança |
| --- | --- |
| `work_orders` | coluna nova `originWorkOrderId` (uuid, **nula**), com índice: aponta a OS ligada (limpeza do encerramento técnico, preventiva encaixada) para a OS de origem |
| `cleanings` | coluna nova `cleaningWorkOrderId` (uuid, nula), com índice: a OS de limpeza ligada |
| `work_order_tasks` | coluna nova `confirmedFoundCode` (nula): defeito constatado escolhido pelo Líder na Garagem |

Nenhuma delas tem restrição de unicidade: o `db push` da subida da API aplica tudo **sem aviso de perda de dados** (testado numa cópia do banco sem as colunas, com o comando sem nenhuma flag). O deploy é o de sempre; faça o backup antes, como em toda atualização:

```bash
cd /opt/transppass/app
git pull
docker compose -f docker-compose.prod.yml build api web
docker compose -f docker-compose.prod.yml up -d
docker compose -f docker-compose.prod.yml logs --tail=40 api   # deve mostrar "Your database is now in sync"
```

Para conferir no banco:

```sql
SELECT column_name, is_nullable FROM information_schema.columns
WHERE table_name IN ('work_orders','cleanings','work_order_tasks')
  AND column_name IN ('originWorkOrderId','cleaningWorkOrderId','confirmedFoundCode');
```

As OS abertas antes da atualização continuam funcionando e terminam do jeito antigo (preventiva como serviço da corretiva, limpeza registrada na própria OS); só as novas nascem como OS ligadas. Nenhum indicador muda por causa disso (teste de não regressão na seção 5.3 do roteiro de validação).

## Levar o banco da máquina de desenvolvimento para o servidor

O código vai pelo git; o banco não. Para o servidor ficar igual ao local (frota real, km, fichas, OS, movimento da garagem), o banco local viaja no repositório como `deploy/banco-transppass.sql.gz.enc`: um `pg_dump` em SQL puro, gzip, cifrado com AES-256 porque leva placa, chassi, RENAVAM e nome de motorista. A senha fica fora do git.

Na máquina de desenvolvimento, gerar o arquivo (Postgres local na porta 5433):

```bash
"/c/Program Files/PostgreSQL/18/bin/pg_dump.exe" -h localhost -p 5433 -U postgres -d transppass_pcm   --clean --if-exists --no-owner --no-privileges -Fp   | sed -E '/^SET transaction_timeout/d; /^\restrict /d; /^\unrestrict /d'   | gzip   | openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -salt -out deploy/banco-transppass.sql.gz.enc
```

O `sed` tira as linhas que só o Postgres 18 entende; o servidor roda o 16. O `openssl` pede a senha duas vezes. Depois `git add deploy/banco-transppass.sql.gz.enc`, commit e push.

No servidor, depois do `git pull` e do `up -d --build`:

```bash
bash deploy/restaurar-banco.sh
```

O script pede a senha, apaga e recria as tabelas com o conteúdo do dump, reinicia a API e imprime a contagem de carros e OS. Os usuários e senhas passam a ser os do banco local. O `.env` do servidor deve ter `DEMO_SIMULATOR=false` na homologação.

## Backup e restauração do banco

```bash
# backup (arquivo no host)
docker compose -f docker-compose.prod.yml exec -T postgres pg_dump -U transppass transppass_pcm > backup-$(date +%F).sql

# restaurar
cat backup-2026-09-11.sql | docker compose -f docker-compose.prod.yml exec -T postgres psql -U transppass transppass_pcm
```

## Comandos úteis

```bash
docker compose -f docker-compose.prod.yml ps                 # estado dos containers
docker compose -f docker-compose.prod.yml logs -f api        # log da API
docker compose -f docker-compose.prod.yml logs -f web        # log do nginx
docker compose -f docker-compose.prod.yml restart api        # reiniciar só a API
docker compose -f docker-compose.prod.yml down               # parar tudo (mantém os dados)
docker compose -f docker-compose.prod.yml exec postgres psql -U transppass transppass_pcm   # abrir o banco
```

## Trocar o domínio depois

Aponte o novo registro A para o IP, edite `DOMAIN` e `CORS_ORIGIN` no `.env` e suba de novo:

```bash
cd /opt/transppass/app
nano .env
docker compose -f docker-compose.prod.yml up -d
```

O Caddy emite o certificado novo sozinho.
