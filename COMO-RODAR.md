# Como rodar o sistema

Guia de primeira execução do Transppass — Módulo PCM. Se você já rodou uma vez, pule para [Rotina do dia a dia](#rotina-do-dia-a-dia).

> **Ambiente atual (12/12/2026).** O `.env` desta máquina aponta para o **banco único do servidor** (homologação), já com a base real de janeiro/2024 a dezembro/2026. Para testes que gravam dados (QA, ensaio de carga, `db:push` novo), use o PostgreSQL 18 local na porta **5433** (banco `transppass_real`) trocando o `DATABASE_URL`. **Nunca rode `db:push` contra o banco do servidor sem ler o aviso do Prisma** (veja [DEPLOY.md](DEPLOY.md), nota da versão de 12/12/2026).

## Atalho: rodar sem banco (modo mock)

Para ver o sistema funcionando **agora**, sem PostgreSQL, sem Docker e sem backend:

```bash
npm install        # se ainda não rodou
npm run dev:mock
```

Abra http://localhost:5173 e entre com `admin@transppass.local` / `admin123`. As mesmas credenciais da tabela do passo 4 valem aqui.

### O que o mock faz

Um service worker ([MSW](https://mswjs.io)) intercepta as chamadas HTTP dentro do navegador e responde com dados em memória. O front roda inteiro: **dashboard**, painel da frota com os ônibus animados, lançamento de km, eventos, triagem, fila, socorro, ordens de serviço, estoque e indicadores.

A carga inicial espelha o seed, com uma diferença proposital: os carros já têm histórico de quilometragem, e o carro **10003 está sem leitura há 5 dias** — é o caso de projeção degradada do RF-14, para a tela ter o que destacar.

### O que o mock NÃO cobre

Importante antes de tirar conclusões do que você vê na tela:

- **A API não roda.** Nada de NestJS, Prisma ou Postgres. Bugs de serviço, de query ou de transação não aparecem aqui.
- **Nada persiste.** Recarregar a página descarta tudo e volta à carga inicial.
- **A autenticação é de mentira.** O token é uma string opaca, sem assinatura, sem expiração e sem rotação de refresh. Toda a lógica real de JWT está na API e não é exercitada.
- **Autorização por perfil só muda o menu.** No mock não há `RolesGuard` recusando chamada.

O que **é** genuinamente exercitado: os schemas Zod de `@app/shared` validam a entrada nos handlers, e a classificação de delta de quilometragem chama a mesma `classifyOdometerDelta` que a API chama. Se a validação passar no mock, ela passa na API — é o benefício de manter o contrato num pacote compartilhado.

O MSW é dependência de desenvolvimento e fica **fora do bundle de produção**: o import só acontece quando `VITE_MOCK=true`, definido em `.env.mock` e carregado apenas com `--mode mock`.

### Quando o banco estiver de pé

Volte para `npm run dev`, que sobe a API de verdade contra o Postgres. O modo mock é um atalho para desenvolver telas sem depender da infra, não um substituto do ambiente completo.

---

## Pré-requisitos

| Requisito | Versão | Como conferir |
| --- | --- | --- |
| Node.js | 20 ou superior | `node -v` |
| npm | 10 ou superior | `npm -v` |
| PostgreSQL | 14 ou superior | local ou via Docker — veja o passo 2 |

Git e Docker são opcionais: o Docker só é necessário se você escolher o caminho do container para o banco.

---

## Passo 1 — Instalar dependências

```bash
cd C:\Users\jefer\transppass-pcm
npm install
```

O monorepo usa npm workspaces: um único `npm install` na raiz instala `apps/api`, `apps/web`, `packages/shared` e `packages/config` de uma vez. **Não rode `npm install` dentro das pastas dos apps.**

---

## Passo 2 — Preparar o banco

Escolha **um** dos dois caminhos.

### Caminho A — PostgreSQL instalado na máquina (recomendado nesta máquina)

Esta máquina já tem um `postgresql-x64-17` rodando como serviço do Windows na porta **5432**. Usar ele evita depender do Docker.

Crie o banco (vai pedir a senha definida na instalação do PostgreSQL):

```bash
& "C:\Program Files\PostgreSQL\17\bin\createdb.exe" -U postgres -h localhost transppass_pcm
```

> Se `createdb` não existir nesse caminho, confira a pasta de instalação em `C:\Program Files\PostgreSQL\`. Alternativa pelo psql:
> `& "C:\Program Files\PostgreSQL\17\bin\psql.exe" -U postgres -h localhost -c "CREATE DATABASE transppass_pcm;"`

### Caminho B — PostgreSQL via Docker

Abra o **Docker Desktop** e espere o ícone da baleia ficar verde (na primeira execução ele pode pedir elevação de administrador ou aceite de termos — sem isso o serviço `com.docker.service` não sobe e o `docker` na linha de comando falha). Depois:

```bash
npm run db:up
```

O container sobe na porta **5433**, de propósito: a 5432 já está ocupada pelo PostgreSQL local desta máquina.

---

## Passo 3 — Configurar o `.env`

```bash
cp .env.example .env
```

Abra o `.env` e ajuste o `DATABASE_URL` conforme o caminho escolhido no passo 2:

```bash
# Caminho A — PostgreSQL local (porta 5432)
DATABASE_URL="postgresql://postgres:SUA_SENHA@localhost:5432/transppass_pcm?schema=public"

# Caminho B — Docker (porta 5433)
DATABASE_URL="postgresql://app:app@localhost:5433/app?schema=public"
```

**Gere segredos JWT de verdade** antes de qualquer ambiente que não seja a sua máquina:

```bash
node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"
```

Rode duas vezes e cole os valores em `JWT_ACCESS_SECRET` e `JWT_REFRESH_SECRET`. Os valores do `.env.example` são placeholders e a API recusa segredos com menos de 16 caracteres.

Outras variáveis do `.env.example`: `DEMO_SIMULATOR` (simulador ligado por padrão ou não), `ANTHROPIC_API_KEY` / `IA_PROVIDER` / `IA_MODEL` / `IA_READING_HOUR` (ia.Transppass; `IA_PROVIDER=fake` para testar sem chave), `INTEGRACAO_CHAVE_SHA256` / `INTEGRACAO_IPS` (integração de dados por API), `VAPID_*` (aviso no celular), e `TRAFFIC_DISABLED=true` para não buscar o trânsito da CET.

O `.env` fica na raiz e é lido pelos dois apps: a API pelo `ConfigModule` e o front pelo Vite (só as variáveis com prefixo `VITE_`). Ele está no `.gitignore` — nunca comite.

---

## Passo 4 — Criar as tabelas e a carga inicial

```bash
npm run db:push       # cria/sincroniza as tabelas do modelo com o .env da raiz
npm run db:seed       # carga inicial
```

Os comandos de banco (`db:push`, `db:seed`, `db:seed:demo`, `test:e2e`) leem o `.env` da raiz — não precisa de `.env` dentro de `apps/api`.

O seed cria:

- **Garagem** `G01`
- **Usuários** — veja as credenciais abaixo
- **5 especialidades** de manutenção (mecânica, elétrica, funilaria, pneus, ar-condicionado)
- **Catálogo de falhas v1 (rascunho)** com 6 itens partindo dos campeões do ranking IIO citados no PRD
- **14 códigos de motivo** distribuídos nas cinco listas do RF-33
- **5 carros de exemplo** — 3 diesel (km manual) e 2 eBUS (telemetria)
- **Plano preventivo diesel** com os pacotes de 7.500 e 15.000 km

> As flags de fast-track/segurança do catálogo e o conteúdo das listas de códigos são **propostas**, não verdade. São questões abertas da seção 12 do PRD, a fechar com PCM, Manutenção, Estoque e Operação antes do R1.

### Bases reais e demonstração

`npm run db:seed:import` carrega as bases reais da Transppass a partir de `apps/api/prisma/data/*.json` (gerados por `tools/dados-reais/`, fora do git; processo em [tools/dados-reais/README.md](tools/dados-reais/README.md)). A remessa atual é a de 10/12/2026 (jan/2024 a dez/2026); a carga pede memória: `NODE_OPTIONS=--max-old-space-size=12288 TZ=America/Sao_Paulo npm run db:seed:import`. Faça `pg_dump` antes.

Para ver a garagem em movimento, use o interruptor **Simulação** do cabeçalho (Administrador e PCM): ele monta a demonstração sobre a frota real e apaga tudo ao desligar. `npm run db:seed:demo` (o cenário antigo) apaga o movimento e recria — só em banco sem dados reais.

### Credenciais do seed

| E-mail | Senha | Perfil |
| --- | --- | --- |
| `admin@transppass.local` | `admin123` | Administrador |
| `pcm@transppass.local` | `transppass123` | PCM |
| `cco@transppass.local` | `transppass123` | CCO |
| `plantao@transppass.local` | `transppass123` | Plantão |
| `manutencao@transppass.local` | `transppass123` | Manutenção |
| `estoque@transppass.local` | `transppass123` | Estoque |

Cada perfil enxerga um menu diferente — é assim que a autoridade de área vira permissão de sistema (RF-36). A senha de qualquer conta de Manutenção ou Administrador (o "Líder") confirma as ações da Garagem; conta com senha provisória precisa trocá-la antes. O administrador redefine a senha de alguém em **Cadastros › Usuários › Redefinir senha** (a pessoa troca no próximo acesso).

---

## Passo 5 — Subir o sistema

```bash
npm run dev
```

Sobe os três processos em paralelo, com log colorido por origem:

| Processo | Endereço |
| --- | --- |
| `web` — front React | http://localhost:5173 |
| `api` — backend NestJS | http://localhost:3000/api |
| `shared` — compilação dos contratos em watch | — |

Documentação interativa da API (Swagger) em **http://localhost:3000/api/docs**, disponível fora de produção.

Em desenvolvimento o Vite faz proxy de `/api` para a API, então o front não lida com CORS nem precisa de URL absoluta.

Acesse http://localhost:5173 e entre com `admin@transppass.local` / `admin123`.

---

## Roteiro para conferir que está funcionando

1. **Dashboard** (tela inicial) — seção **Agora** (fluxo da garagem, MKBF do mês, Na fila, OS abertas, letreiro de avisos, a frota carro a carro) e seção **Indicadores** (cartões com período próprio; clique num ponto do gráfico de disponibilidade ou de MKBF para fixar a dica e abrir os carros). Experimente recolher a sidebar (ícone no topo dela) e trocar o tema no header.
1. **Garagem / Fila** (`/fila`) — a planilha da oficina com as caixinhas O A B L; toda ação pede a senha de um Líder. O **Modo TV** abre em `/fila/tv`.
1. **Ordens de serviço** (`/os`) — Quadro ou Tabela; na Tabela, o período (padrão: últimos 30 dias) traz também as OS do sistema legado.
1. **Painel da frota** — 5 carros do seed em grade de ônibus ou tabela. Os KPIs do topo mostram frota total, disponíveis e disponibilidade.
2. **Lançamento de km** — só os 3 carros diesel aparecem; os eBUS são lidos por telemetria (RF-15), não por digitação. Preencha e envie.
3. **Volte ao painel** — o km atual aparece preenchido nos carros lançados.
4. **Teste a validação** — volte ao lançamento, escolha a data de amanhã e digite um valor absurdo (uns 5.000 km acima do anterior). A linha fica vermelha e o botão avisa antes do envio: é o `classifyOdometerDelta` rodando no navegador com exatamente o mesmo critério que o servidor aplicaria.
5. **Cadastros → Catálogo de falhas** — os 6 itens com as flags de segurança e fast-track, mais as cinco listas de códigos de motivo.
6. **Saia e entre como `pcm@`** — o menu muda conforme o perfil.

---

## QA funcional automatizado (modo mock)

Com o mock no ar (`npm run dev:mock`, porta 5173) e o Microsoft Edge instalado:

```bash
node tools/qa-smoke.mjs
```

O roteiro entra no sistema, percorre as 14 telas, abre os painéis laterais, tenta as ações que devem ser bloqueadas (mover a fila sem motivo, placa inválida, delta de km absurdo, confirmar parada sem kit e equipe) e verifica responsividade a 390 px. Gera `tools/QA-RESULTADO.json` e uma captura de cada passo em `tools/qa-shots/`. O relatório de QA da última rodada está em [QA.md](QA.md).

Capturas avulsas (largura e tema opcionais):

```bash
node tools/screenshot.mjs 1440 dark
```

## Rotina do dia a dia

```bash
npm run dev            # sobe tudo
npm run build          # build de produção (shared → api → web)
npm run typecheck      # tsc em todos os workspaces
npm run lint           # ESLint no monorepo inteiro
npm run db:studio      # Prisma Studio, para inspecionar o banco no navegador
```

Rodar só um dos apps:

```bash
npm run dev:api
npm run dev:web
```

### Depois de mexer no schema do Prisma

```bash
npm run db:push        # sincroniza o schema com o banco do .env (o projeto não usa migrações versionadas)
npm run db:generate    # regenera o client
```

Se o Prisma avisar perda de dados, pare e leia o aviso: ele só aparece quando a mudança pode apagar algo (remover coluna ou tabela, ou criar regra de valor único). A versão de 12/12/2026 não tem nenhum desses casos e sincroniza sem aviso.

Se precisar regenerar o client sem sincronizar (após um `git pull`, por exemplo):

```bash
npm run db:generate
```

### Depois de mexer em `packages/shared`

Nada — o `npm run dev` mantém o pacote em watch e recompila sozinho. Fora do modo dev, rode `npm run build -w @app/shared`.

---

## Problemas comuns

**`docker compose up` falha com "error during connect ... dockerDesktopLinuxEngine"**
O Docker Desktop não está rodando ou o serviço `com.docker.service` está parado. Abra o Docker Desktop e espere ficar verde. Se o serviço continuar parado, ele provavelmente precisa de elevação de administrador na primeira execução. Alternativa: use o Caminho A do passo 2.

**`port is already allocated` ao subir o container**
A porta 5433 está ocupada. Mude o mapeamento no [docker-compose.yml](docker-compose.yml) e ajuste o `DATABASE_URL` no `.env` para a mesma porta.

**`Can't reach database server` no `db:push`**
Confira se o serviço do PostgreSQL está de pé e se a porta do `DATABASE_URL` bate com a do passo 2 — 5432 para o local, 5433 para o Docker. Os dois podem coexistir; é fácil apontar para o errado.

**`password authentication failed for user "postgres"`**
Senha errada no `DATABASE_URL`. É a senha definida na instalação do PostgreSQL, não a do Windows.

**`File '@app/config/tsconfig.base.json' not found`**
Os links dos workspaces quebraram — acontece se a pasta do projeto for renomeada ou movida, porque no Windows os junctions guardam caminho absoluto. Corrija com:

```bash
rm -rf node_modules && npm install
```

**`"isApiErrorBody" is not exported by "packages/shared/dist/..."`**
O pacote compartilhado não foi compilado, ou foi compilado só num dos formatos. Ele gera CommonJS (consumido pelo Nest) e ESM (consumido pelo Vite):

```bash
npm run build -w @app/shared
```

**A API sobe mas toda rota devolve 401**
Esperado: todas as rotas são protegidas por padrão. Autentique em `POST /api/auth/login` e mande o `accessToken` no header `Authorization: Bearer ...`. No Swagger, use o botão **Authorize**.

**`JWT_ACCESS_SECRET muito curto` ao subir a API**
Os segredos do `.env` precisam de no mínimo 16 caracteres. Gere os seus conforme o passo 3.

---

## Estrutura, em uma olhada

```
transppass-pcm/
├─ apps/
│  ├─ api/          NestJS + Prisma + JWT        → :3000
│  │  ├─ prisma/    schema.prisma e seed
│  │  └─ src/       auth, users, vehicles, odometer, catalog
│  └─ web/          React 19 + Vite + TS         → :5173
│     └─ src/       pages, features, components, lib
├─ packages/
│  ├─ shared/       schemas Zod + tipos (a ponte entre os dois)
│  └─ config/       tsconfig base
├─ .env             configuração local (não versionado)
└─ docker-compose.yml
```

`apps/web` e `apps/api` **nunca se importam** — conversam por HTTP e compartilham apenas `@app/shared`. É o que permite separá-los em repositórios distintos mais adiante sem refatoração.

Para as decisões de arquitetura e o estado do backlog por release, veja o [README.md](README.md).
