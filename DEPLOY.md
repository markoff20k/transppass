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

## ia.Transppass (opcional)

Sem chave, o robô do cabeçalho aparece desligado e o resto do sistema funciona igual. Para ligar, acrescente ao `.env`:

```
ANTHROPIC_API_KEY=...            # chave do provedor de IA
IA_MODEL=claude-opus-5-5         # opcional; é o padrão
IA_READING_HOUR=3                # hora da leitura noturna do mês nos Indicadores
```

e reinicie a API: `docker compose -f docker-compose.prod.yml up -d api`.

- Para usar o modelo mais capaz, troque para `IA_MODEL=claude-fable-5-2`. Ele exige a retenção de dados padrão da conta do provedor (30 dias); numa conta com retenção zero a chamada é recusada. Nesse caso, volte para `claude-opus-5-5`.
- Se o modelo recusar uma pergunta, o servidor do provedor tenta de novo com outro modelo (fallback). Isso já vem ligado e não precisa de configuração.
- Cada resposta tem prazo de 2 minutos e até 16 mil tokens.
- O nome do modelo e do fornecedor nunca aparece na tela.

## Rotinas automáticas

A API roda sozinha, sem configuração: a cada 5 min marca janelas de reposição vencidas; a cada hora recalcula a projeção de km e escalona peças com prazo vencido; às 02:10 grava o snapshot mensal dos indicadores; a cada 2 h (aos 5 minutos das horas pares) refaz a análise das ações recomendadas da Preventiva. Os endpoints de disparo manual continuam existindo.

Também sobem com a API: a cada minuto, a reclassificação de PAM aberto há mais de 30 minutos como Socorro; a cada 30 min, a leitura de lentidão da CET (tabela `traffic_readings`; `TRAFFIC_DISABLED=true` desliga); a chuva da última hora e do dia vem da Open-Meteo (cache de 10 min, gravada em `rain_days`). As duas são usadas no letreiro e nas notas dos cartões de viagens perdidas e consumo diesel. O front guarda os arquivos das versões anteriores no volume `web_assets`, então quem está com a tela aberta durante um deploy não precisa apertar F5.

## Atualizar depois (nova versão no GitHub)

```bash
cd /opt/transppass/app
git pull
docker compose -f docker-compose.prod.yml up -d --build
docker compose -f docker-compose.prod.yml image prune -f
```

A API sincroniza o schema sozinha ao subir (`prisma db push`); os dados ficam no volume `pgdata`. **Quando o `db push` pede confirmação (aviso de perda de dados), ele para e a API não sobe**: o container fica reiniciando com o aviso no log. Nesse caso, leia o aviso no log e só então rode o push à mão (`docker compose -f docker-compose.prod.yml run --rm api npx prisma db push --skip-generate`, acrescentando `--accept-data-loss` apenas se o aviso for seguro).

### A tela aberta percebe a versão nova (21/12/2026)

Ninguém precisa mais de Ctrl+F5 depois de um deploy. O que mudou:

- **Servidor (`apps/web/nginx.conf`)**: a página, o `sw.js`, os manifestos e o `version.json` saem sempre com `Cache-Control: no-cache` (o navegador confere com o servidor antes de usar); só os arquivos de `/assets/`, que mudam de nome a cada build, ficam guardados (`immutable`). O volume `web_assets` e o repasse de `/api` seguem como estavam.
- **Identificador do build**: cada `vite build` grava o mesmo identificador dentro do app e em `/version.json` (ex.: `{"build":"20261221-183000-k3f9"}`). `APP_BUILD_ID` no ambiente do build fixa o valor, se for preciso.
- **Tela aberta**: compara o identificador dela com o do servidor ao abrir, ao voltar para a aba, a cada troca de tela, a cada 5 minutos e quando a conexão ao vivo reconecta.

O que a pessoa vê:

- **Modo TV** (`/fila/tv`, `/triagem/tv`, `/socorro/tv`, `/limpeza/tv`, `/estoque/tv`, `/fila/mecanicos/tv`): a tela recarrega sozinha, em até 5 minutos, sem aviso.
- **Demais telas**: aparece o aviso "Nova versão disponível", com o botão "Atualizar agora"; sem clicar, a versão nova abre sozinha na próxima troca de tela. Com gaveta ou diálogo aberto, gravação em andamento ou texto digitado, nada recarrega: fica só o aviso.
- **Servidor fora do ar** (durante o próprio deploy): nenhum aviso; a tela confere de novo depois.
- A recarga automática acontece no máximo uma vez por versão em cada aba.

Conferir depois do deploy (troque `SEU_DOMINIO`):

```bash
# página e rotas do sistema: tem de vir "cache-control: no-cache"
curl -sI https://SEU_DOMINIO/ | grep -i cache-control
curl -sI https://SEU_DOMINIO/fila | grep -i cache-control
curl -sI https://SEU_DOMINIO/sw.js | grep -i cache-control

# identificador publicado: muda a cada deploy; "cache-control: no-cache, no-store, must-revalidate"
curl -si https://SEU_DOMINIO/version.json | grep -iE "cache-control|build"

# arquivo com hash (pegue o nome no HTML): "cache-control: public, max-age=31536000, immutable"
ASSET=$(curl -s https://SEU_DOMINIO/ | grep -o '/assets/index-[^"]*\.js' | head -1)
curl -sI "https://SEU_DOMINIO$ASSET" | grep -i cache-control
```

Se o `version.json` responder 404 ou HTML, a imagem do front é anterior a esta versão: refaça o build (`up -d --build`). As telas que já estavam abertas **antes deste deploy** ainda não têm o vigia: nelas vale um último F5 (simples); daí em diante é automático.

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

### Nota das versões de 14 a 18/12/2026 (peça na triagem, disponibilidade, custo e Carros críticos) — `db:push` automático

Uma mudança no banco, aditiva:

| Tabela | Mudança |
| --- | --- |
| `material_requests` | coluna nova `eventId` (uuid, **nula**), com índice e chave estrangeira para `failure_events`. Guarda a peça pedida pelo PCM na triagem: o pedido nasce preso à falha e passa para a OS quando ela abre |

A coluna é nula e não tem restrição de unicidade, então o `db push` da subida da API aplica a mudança sem aviso de perda de dados. O deploy é o de sempre (backup antes, `build api web`, `up -d`, conferir no log "Your database is now in sync"). Para conferir no banco:

```sql
SELECT column_name, is_nullable FROM information_schema.columns
WHERE table_name = 'material_requests' AND column_name = 'eventId';
```

Também entram nessas versões, sem mudança no banco:

- a disponibilidade operacional pela diretriz da Transppass: 24 h menos abastecimento e manobra, limpeza e a preventiva apurada. A meta passa a ser 93% das horas exigidas;
- o modo Comparar e o filtro por grupo da frota;
- os cartões Custo de manutenção e Carros críticos;
- a aba Raio-x na página do carro;
- as novas consultas da ia.Transppass.

O Histórico mensal guarda fotos dos meses passados. A rotina das 02:10 regrava só o mês corrente e o anterior; os meses mais antigos continuam com a foto já gravada. Para conferir um número, use o cartão: ele calcula na hora.

### Nota da versão de 19/12/2026 (Ações recomendadas e On-Condition) — `db:push` automático

Duas tabelas novas, sem relação com as que existem:

| Tabela | Para quê |
| --- | --- |
| `recommended_actions` | As ações recomendadas da Preventiva: tipo, texto, carros, ganho, situação (aberta, feita, dispensada, expirada), quem decidiu e o que a confirmação criou |
| `recommended_action_runs` | Cada rodada da análise (a cada 2 h): a base da conta (MKBF e custo da frota nos 90 dias) |

Como são tabelas novas, o `db push` da subida da API cria as duas sem aviso de perda de dados. O deploy é o de sempre (backup antes, `build api web`, `up -d`, conferir no log "Your database is now in sync"). A primeira análise roda uns 30 segundos depois da subida; no log aparece `[Ações recomendadas] N ação(ões) aberta(s)`. Para conferir no banco:

```sql
SELECT table_name FROM information_schema.tables WHERE table_name LIKE 'recommended_action%';
SELECT status, count(*) FROM recommended_actions GROUP BY 1;
```

Também entra, sem mudança no banco, a categoria **On-Condition** no custo de manutenção: pneu e recapagem trocados pelo estado, fora de ficha de quebra, saem da corretiva.

Variável opcional: `ACTIONS_DISABLED=true` desliga a análise automática (o botão Atualizar continua rodando na hora).

**PIN do Líder (no lugar da senha).** A tabela `users` ganha duas colunas nulas, `pinHash` e `pinSetAt`, criadas pelo `db push` sem aviso. A partir desta versão as ações da Garagem pedem o **PIN do Líder**, não mais a senha. **Antes de liberar a Garagem para a oficina, cada Líder (Manutenção e administradores que confirmam) precisa cadastrar o PIN** em Meu perfil › PIN de confirmação (4 a 6 números, com a senha atual). Quem não cadastrou vê na Garagem o aviso de onde cadastrar. O administrador zera o PIN de alguém em Cadastros › Usuários. Para conferir quem já cadastrou:

```sql
SELECT name, role, "pinSetAt" FROM users WHERE "isActive" AND role IN ('MANUTENCAO', 'ADMIN') ORDER BY "pinSetAt" NULLS FIRST, name;
```

### Nota da versão de 19/12/2026 (aplicativo de abastecimento) — `db:push` automático

**Banco.** O `db push` da subida aplica três tabelas novas e um valor novo no tipo de perfil, todos sem aviso de perda de dados:

| Mudança | Para quê |
| --- | --- |
| `UserRole` ganha `ABASTECEDOR` | O perfil de quem usa o aplicativo da bomba |
| `fuel_device_keys` | A chave de cada abastecedor em cada celular: o PIN abre a chave, e a chave assina os registros |
| `fuel_shifts` | Turnos da bomba: encerrante na abertura e no fechamento, a soma dos carros e a diferença |
| `fuel_records` | Cada abastecimento: carro, hodômetro, litros, o que o celular leu nas fotos e o caminho das fotos |

**Fotos.** As fotos ficam no volume novo `fuel_photos`, montado em `/data/fuel` no contêiner da API (`FUEL_PHOTO_DIR`, já no `docker-compose.prod.yml`). O `up -d` cria o volume sozinho. Cada abastecimento leva três fotos de uns 150 KB; inclua o volume no backup do servidor.

**Bombas.** Se a garagem não tiver três bombas, ponha `FUEL_PUMPS` no `.env` com os números delas, separados por vírgula (padrão `1,2,3`).

**Consumo.** O consumo diário que chega pelo aplicativo vira a fonte oficial: a integração (`/api/integracao`) passa a ignorar os dias de carro que já vieram da bomba e conta esses dias como "ignorados" no resumo da remessa.

**APK.** O aplicativo não vai no deploy do servidor. O APK é gerado à parte (`mobile/abastecimento`, `npm run apk`) e instalado nos celulares da bomba. Ele já aponta para `https://transppass.online/api`. Nada muda no CORS: as chamadas do app saem pelo Android.

**Antes de entregar os celulares:**
1. Em Cadastros › Usuários, crie cada abastecedor com o perfil **Abastecedor**.
2. Cada um entra uma vez no app com e-mail e senha: troca a senha provisória e cria o PIN ali mesmo.

Para conferir:

```sql
SELECT pump, "openedAt", "closedAt", "pumpLiters", "recordsLiters", "divergencePct" FROM fuel_shifts ORDER BY "openedAt" DESC LIMIT 10;
SELECT name, "pinSetAt" FROM users WHERE role = 'ABASTECEDOR' ORDER BY name;
```

### Nota da versão de 22/12/2026 (aplicativo 1.1.0: bomba no início e no fim) — `db:push` automático

**Banco.** A tabela `fuel_records` ganha quatro colunas nulas, criadas pelo `db push` sem aviso de perda de dados:

| Coluna | Para quê |
| --- | --- |
| `pumpStart` (`numeric(10,2)`) | Leitura do visor da bomba antes de abastecer, conferida pela pessoa |
| `pumpEnd` (`numeric(10,2)`) | Leitura do visor depois de abastecer |
| `ocrPumpStart` (`varchar(24)`) | O que o celular leu na foto do início |
| `pumpStartPhoto` (`varchar(160)`) | Caminho da foto do início |

`liters` continua sendo o total abastecido (agora a leitura do fim menos a do início); `pumpPhoto` e `ocrLiters` são a foto e a leitura do fim. Os registros anteriores ficam com as colunas novas vazias e continuam valendo.

**Ordem.** Suba o servidor **antes** de instalar o APK 1.1.0 nos celulares. O servidor novo aceita os dois aplicativos (o 1.0.0 envia só os litros, com a assinatura de antes). O contrário não vale: o envio do 1.1.0 leva as duas leituras dentro da assinatura, e um servidor antigo recusaria os registros.

**Fotos.** Cada abastecimento passa a levar quatro fotos (ônibus, hodômetro, bomba no início e bomba no fim): o volume `fuel_photos` cresce cerca de um terço mais rápido.

### Nota da versão de 22/12/2026 (aplicativo 1.2.0: abastecimento sem turno) — `db:push` automático

**Banco.** Uma mudança só, sem aviso de perda de dados: a coluna `fuel_records."shiftId"` deixa de ser obrigatória (`ALTER TABLE "fuel_records" ALTER COLUMN "shiftId" DROP NOT NULL`). Nenhuma tabela ou coluna é criada ou apagada; a chave estrangeira para `fuel_shifts` e o índice continuam. Os registros já gravados ficam como estão, com o turno deles.

**O que muda.** O aplicativo 1.2.0 não abre nem fecha turno, não escolhe bomba e não pede encerrante: cada abastecimento sobe sozinho e é gravado com `shiftId` vazio. O servidor continua aceitando os aplicativos 1.0.0 e 1.1.0, que ainda mandam o turno. Os turnos antigos ficam no banco (`fuel_shifts`), sem tela. O aviso de diferença no fechamento do turno deixa de ser enviado ao PCM. `FUEL_PUMPS` só importa para os aplicativos antigos.

**Tela.** Em Consumo, o cartão passa a se chamar **Abastecimentos do aplicativo** e lista os abastecimentos do período (`GET /api/fuel/records?from&to`).

**Ordem.** Suba o servidor (com o `db push`) **antes** de instalar o APK 1.2.0 nos celulares: o servidor antigo exige o turno e recusaria os registros do aplicativo novo.

Para conferir:

```sql
SELECT is_nullable FROM information_schema.columns WHERE table_name = 'fuel_records' AND column_name = 'shiftId';
SELECT "recordedAt", liters, "pumpStart", "pumpEnd", "shiftId" FROM fuel_records ORDER BY "recordedAt" DESC LIMIT 10;
```

**Limpeza única, junto com o `db push`.** O aviso de diferença no fechamento não é mais gerado, mas os que já estiverem no banco continuam no sininho, com um link que hoje abre o Consumo sem o detalhe. Só existem se algum turno de teste fechou com diferença acima de 0,5%. Para apagar (as marcas de leitura saem junto):

```sql
SELECT count(*) FROM notifications WHERE kind = 'fuel-divergence';
DELETE FROM notifications WHERE kind = 'fuel-divergence';
```

**Regras do registro.** O servidor recusa (422, "Carro não abastece diesel") o abastecimento em carro que não é diesel, para o consumo do dia de um elétrico não ser trocado por litros. Carro desativado depois do abastecimento continua aceito. Em Consumo, o lápis marca o valor digitado também quando a foto não foi lida pelo celular.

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
