# Transppass — Módulo PCM

Sistema de gestão de manutenção e operações da frota, conforme o PRD v1.0 (ProAero, agosto de 2026).

Monorepo React + TypeScript / NestJS, estruturado para que front e back possam ser separados em repositórios distintos sem refatoração.

## Estado atual

| Release | Escopo do PRD | Situação |
| --- | --- | --- |
| **R0 — Fundações** | Cadastros (E7), frota, permissões, entrada de km (RF-14/15), painel da frota | **Implementado** |
| **R1 — Corretivo e execução** | E1, E2, E4, E5 — evento → triagem → fila → OS → portões → liberação | **Implementado e validado contra Postgres** (e2e) |
| **R2 — Preventiva e Plantão** | E3, E6 — linha do tempo por km, escopo pacote + backlog, kit D-1, equipe, reprogramação com motivo; demanda de reposição, reserva habilitada, retorno ao vivo | **Implementado e validado contra Postgres** (e2e) |
| Fase 2 | RF-16, RF-40, RF-41 | Fora do MVP |

O schema Prisma cobre **os oito épicos**; todas as telas do MVP existem em `apps/web` e rodam em modo mock. O QA funcional automatizado (`node tools/qa-smoke.mjs`, 78 verificações de UI) e o relatório em [QA.md](QA.md) registram o que foi exercitado.

> **A API roda contra Postgres e passa no ciclo ponta a ponta.** `npm run test:e2e` (com a API no ar) exercita 78 verificações em `apps/api/test/r1-flow.e2e.ts`: RF-05/06/08, portões e relógio da OS, MKBF, preventiva com travas, plantão com habilitação, planos/kits, snapshots, recuperação de senha e o padrão de codificação de falhas. A primeira rodada real encontrou e corrigiu um bug (lookup de usuário com UUID vazio no detalhe da OS) que o modo mock nunca pegaria.

## Estrutura

```
apps/
  api/          NestJS + Prisma + JWT       → deploy independente
  web/          React 19 + Vite + TS        → deploy independente
mobile/
  abastecimento/ app Android (Capacitor)    → APK da bomba de diesel, fora dos workspaces
packages/
  shared/       schemas Zod + tipos         → único ponto de acoplamento
  design-kit/   tokens, temas, componentes  → sistema visual
  config/       tsconfig base compartilhado
```

**A regra que garante a separação futura:** `apps/web` e `apps/api` nunca se importam. Conversam por HTTP e compartilham apenas `@app/shared`. Para dividir, cada app vira um repo e `@app/shared` vira um pacote num registry privado.

## Como rodar

Para colocar em produção num servidor Ubuntu (DigitalOcean), siga [DEPLOY.md](DEPLOY.md).

O passo a passo completo — pré-requisitos, banco, `.env`, credenciais do seed, roteiro de verificação e problemas comuns — está em **[COMO-RODAR.md](COMO-RODAR.md)**.

O **roteiro de validação para o cliente** (versão 2.0, 12/12/2026) — 20 blocos de teste com resultado esperado (inclusive a Garagem com as caixinhas O A B L e as OS ligadas), a **validação dos indicadores** (19 indicadores com fórmula, consulta SQL e tolerância, e o teste de não regressão das OS ligadas), operação assistida de dez dias, matriz de rastreabilidade e termo de aceite — está em [docs/Roteiro-de-Validacao-Modulo-PCM.pdf](docs/Roteiro-de-Validacao-Modulo-PCM.pdf). A fonte é [docs/roteiro-validacao/roteiro.html](docs/roteiro-validacao/roteiro.html); `node tools/roteiro-validacao.mjs` refaz as capturas (web em :5173 com a API real) e o PDF, e `--pdf-only` só o PDF. Os PDFs de `docs/` só entram no git quando pedido.

Resumo, para quem já configurou o `.env` e o banco:

```bash
npm install
npm run db:push      # sincroniza o schema (o projeto não usa migrações versionadas)
npm run db:seed
npm run dev          # API :3000 e web :5173
```

Login inicial: `admin@transppass.local` / `admin123`. Swagger em `http://localhost:3000/api/docs`.

### Bases da Transppass e demonstração viva

> **Base atual: remessa de 10/12/2026, de janeiro de 2024 a dezembro de 2026** — 460 carros, 342.871 leituras de km (77,65 milhões de km), 111.929 ocorrências com 24.897 quebras A/S/T, 271.335 fichas e OS, 346.441 dias de consumo, 686.912 registros carro-linha-dia e 96.476 viagens-dia. O processo de geração (`CLIENTE_DIR`, `WINDOW_FROM`/`WINDOW_TO`) está em [tools/dados-reais/README.md](tools/dados-reais/README.md); a carga é `npm run db:seed:import`. Nas telas, o que vem dessa base é marcado como **Sistema legado** (só consulta). O parágrafo abaixo descreve a primeira carga (amostra de setembro de 2026) e fica como histórico.

`npm run db:seed` carrega, além do básico, os **dados reais que a Transppass enviou em 28/10/2026**: a tabela de modelos de chassi (52 códigos → fabricante, modelo, classe e tecnologia), a **frota** (460 carros do arquivo VBM0208 sem data de desligamento: 455 em operação, 2 guinchos e 3 de treinamento — STATUS 0, 7 e 17, como a Transppass orientou — com placa, chassi, carroceria, lotação, km e prefixo de operação; guincho e treinamento ficam como apoio e não entram no km do MKBF), o **km diário** (planilha VBM0406; na amostra de setembro/2026, 10.840 leituras e 2.434.679 km; o hodômetro de cada dia é o KM CHASSI do cadastro menos o que o carro rodou desde então, como a Transppass descreveu) e as **quebras e ocorrências**: as **fichas de tipo A, S e T** (625 em setembro) (recolhida anormal, socorro e troca de carro, o critério de quebra que a Transppass usa no MKBF) viram retornos não programados, casadas com o registro do CCO do mesmo carro e dia quando ele existe (584 das de setembro casam; de lá vêm viagens perdidas, local e linha); as demais ocorrências do CCO (3.038 em setembro) (CCOweb, grupos FRO, SOS, RAM, PAM, TRO e SUB) ficam registradas sem contar como quebra. Entram marcadas como importadas: o seed de demonstração não as apaga, só preenche os dias sem dado real. Também entram as **fichas de manutenção** (VBM0503: 10.399 OS em setembro, com defeito alegado, defeito constatado, providência, motorista, mecânico e custo), os **serviços e componentes por OS** (VBM0805: as OS sem ficha entram como preventiva por km quando algum item tem KM LIM > 0, regra da Transppass, ou como corretiva de oficina — 1.241 preventivas; o arquivo só cobre setembro de 2026, as 4.609 linhas de agosto estão datadas de 2021 e ficaram de fora), as **peças aplicadas por OS** (VBM0404: 9.660 peças em setembro, R$ 2,65 milhões ligados às OS), as **viagens por linha e dia** (SPTrans: programadas para operar × monitoradas; as reservadas não contam como perdidas) e o **km por carro, linha e dia** (VBR0306), além da **classificação de falhas da Transppass** (arquivo "Serviços": 215 defeitos alegados e 240 constatados, visível no Catálogo). Os arquivos gerados dos dados do cliente (`frota.json`, `km-real.json`, `cco.json`, `eventos.json`, `os-real.json`, `viagens.json`, `linhas-dia.json`, `codigos-transppass.json`, com placa, chassi, RENAVAM, matrícula de motorista e texto das ocorrências) ficam em `apps/api/prisma/data/` e **não são versionados por padrão**: gere-os a partir das planilhas (`tools/dados-reais/`) ou copie-os para a máquina; sem eles a carga segue com a frota de exemplo. **MKBF de setembro com dados reais: 2.430.114 km ÷ 625 quebras = 3.888 km**, conferido na API em 29/10/2026. **A amostra em uso é só setembro de 2026**: `python tools/dados-reais/so_setembro.py` recorta as bases para um mês e guarda as completas em `apps/api/prisma/data-full/` (fora do git); agosto volta quando a Transppass reexportar o VBM0805 e a carga completa for pedida. Dentro do mês carregado nada é inventado: dia sem leitura é dia em que o carro não rodou. O de-para do grupo do defeito constatado da Transppass para Modo × Subsistema é aproximado até a Manutenção refinar. Também carrega as bases que a Transppass entregou no Kaizen "Projeto MKBF" (`apps/api/prisma/data/*.json`, extraídas dos PDFs): **2.496 materiais** do Almoxarifado com classe, referência, prateleira, saldo e custo (os 380 da lista preventiva marcados), **907 motoristas** com categoria de CNH e classes permitidas, **864 cobradores** por lote, **47 ferramentas** da FR.168 e os **planos preventivos por modelo** (IT.MAN-01 diesel, IT.MAN-54 Scania, IT.MAN-60 VW, IT.MAN-16 Eletra) com gatilhos, tolerância dupla, tarefas e kits cruzados com o inventário. Pode rodar quantas vezes quiser (`npm run db:seed:import` só a carga).

`npm run db:seed:demo` monta a garagem: **453 carros** nas proporções da Escala de Carros (lote E8 com 238, AR9 com 215; prefixos, placas e modelos por classe são mock até a base carro a carro chegar), seis meses de km e de falhas, OS em todas as etapas, preventivas programadas, plantão e notificações. Apaga e recria todo o movimento — rode antes de apresentar.

### O Kaizen no sistema

O Kaizen Estruturante (A3 de 03/06/2026) e os Fluxos de Processo PCM (Rev. 00, agosto/2026) são o desenho; o sistema é onde ele roda:

- **Daily de 15 min** (`/daily`, **pausada pelo Ajuste 6 do cliente**: fora do menu, o endereço volta ao Dashboard): os cinco KPIs do A3 — MKBF, disponibilidade, taxa de retrabalho, viagens perdidas e número de OS — lidos ontem, na semana e no mês, com as falhas da semana, os carros reincidentes e a rotina do dia. Viagens perdidas usam as janelas de reposição vencidas até a Operação apurar.
- **Checklist diário de conservação** (`/checklist`, Fluxos p.8): faróis, limpadores, iluminação, avarias, pneus, portas e rampa, níveis; no eBUS, BTMS e carga. Item reprovado abre evento corretivo no código composto e segue para a triagem. Na mesma tela o motorista reporta anomalia durante o dia.
- Cadastros que o Kaizen exige: **kit corretivo por falha** (Catálogo; a sub-OS pede o kit inteiro ao Estoque), **ferramental por tarefa** (FR.168 × plano), **técnicos e inspetores** por especialidade, tecnologia e nível 1–3 (Cadastros › Técnicos; sub-OS atribuída ao técnico) e **OS executada por terceiro** com fornecedor.
- **Laboratório de inspeção de peças e fornecedores** (`/qualidade-pecas`, **pausado pelo Ajuste 11**; Cadastros › Fornecedores segue no menu): toda peça reprovada no recebimento, com falha prematura ou em garantia é registrada com motivo, km em serviço e reclamação de garantia (aberta → aceita/negada); o material carrega fornecedor e garantia em meses/km; a tela mostra reincidência por fornecedor e o SLA de resposta.
- **Auditorias 5S mensal e de conformidade trimestral** (`/auditorias`, fora do menu desde 21/11/2026, A3 §9): dez critérios por auditoria, nota calculada (nunca digitada), plano de ação, próxima data pelo calendário e trajetória por área. O que está devendo aparece na Daily.
- **Matriz de treinamentos** (Cadastros › Técnicos › editar): o que cada técnico fez e quando vence; quem atua em eBUS sem treinamento de alta tensão vigente fica sinalizado.
- **Kanban do almoxarifado** (Almoxarifado › "Kanban — repor", A3): ponto de pedido e lote de reposição no cadastro do material; o que está no ponto ou abaixo aparece com fornecedor, SLA e pedidos abertos, e conta na rotina da Daily. Pontos e lotes atuais são ASSUMIDOS a partir do saldo até Suprimentos definir.
- **Carregadores eBUS como recurso** (Almoxarifado › Ferramentas, Fluxos p.8): as baias de recarga entram no ferramental com quantidade necessária × disponível, como qualquer recurso do FR.168 — a insuficiência fica visível antes de faltar carga de manhã.
- **Feedback e listas longas**: toda ação que grava no servidor responde com um toast no canto da tela (sucesso com o que aconteceu, erro com a mensagem da API) — o `MutationCache` do TanStack Query lê o `meta.success` de cada mutação, então nenhuma tela precisa cuidar disso. Listas de centenas de linhas (componentes, linha do tempo da preventiva, checklists do dia) abrem em blocos com "mostrar mais"; a lista de ferramentas rola dentro do cartão. O gráfico "Quebras por dia" do Dashboard conta só retornos não programados, com média móvel de 7 dias; o MKBF por mês mostra a média e o valor do mês corrente. Com dados reais carregados, a demonstração gera outubro no mesmo ritmo de quebras de agosto e setembro — o MKBF do mês corrente não dá salto artificial.
- **Vida de componentes por km** (`/componentes`, fora do menu desde 02/12/2026): compressor, turbina, bicos, cubos, motor de partida, alternador e baterias de tração, carro a carro, com vida usada contra a esperada. A troca (por falha, preventiva ou garantia) encerra o componente anterior com a vida real que fez e reinicia o relógio do novo — é a corretiva "zerando" o item. A vida média real nas trocas, comparada à esperada, diz se a preventiva está no km certo. Vidas esperadas ASSUMIDAS até a Manutenção fixar por modelo.

Com `DEMO_SIMULATOR=true` no `.env` a garagem **anda sozinha** a cada minuto pela própria API de negócio: telemetria dos eBUS, lançamento de km diesel de manhã (alguns atrasam), falhas na proporção do MKBF, triagem, socorro, fila, material, inspeção, limpeza, liberação e reposição com reserva habilitada. `POST /api/demo/pulse` (admin ou PCM) avança um ciclo na hora; `DEMO_SPEED=12` acelera os tempos de espera e `DEMO_ALL_HOURS=true` ignora o horário de operação (só para testes). Nunca ligue o simulador num banco com dados reais.

## ia.Transppass — o agente de PCM

O robô no cabeçalho abre a **ia.Transppass** (apelido Tipê): um agente que responde, em português, perguntas sobre a frota, a fila, as OS, as quebras, o consumo e os indicadores. O front nunca fala com o modelo: a API (`apps/api/src/ia`) monta o contexto, dá ao modelo **ferramentas só de leitura** sobre os mesmos serviços que alimentam as telas (frota agora, carro, quadro do mês, MKBF, oficina, consumo, fila, OS, eventos, preventivas) e devolve a resposta em streaming (SSE). O agente não executa ações e só fala a partir do que as ferramentas devolveram, citando período e fonte. As conversas ficam por usuário (`ai_conversations`, `ai_messages`), com os blocos exatos trocados com o modelo, e o painel aberto e a conversa atual ficam salvos na conta.

**Fase 2**: a leitura do mês dos Indicadores ("IA da Transppass - Insights") pode ser redigida pelo modelo a partir dos números do quadro e da leitura de regras (`ai_readings`): toda noite na hora `IA_READING_HOUR` para o mês corrente, ou na hora pelo botão "Redigir agora" (ADMIN, PCM, GESTÃO). Sem leitura redigida, a tela mostra a leitura de regras; o cartão diz quem escreveu.

**Analista de PCM** (dezembro de 2026). Além das consultas acima, o agente tem estas ferramentas:

- `raio_x_carro`: full scan de um carro;
- `carros_criticos`: ranking por custo corretivo, quebras, horas paradas e reincidência;
- `almoxarifado` e `consumo_pecas`: saldo, ponto de pedido, pedidos abertos e consumo;
- `diagnostico_falha` e `defeitos_constatados`: alegado × constatado e peças mais usadas;
- `impacto_disponibilidade`: quais carros mais pesaram;
- `custo_manutencao`: preventiva, On-Condition e corretiva;
- `acoes_recomendadas`: as ações do cartão da Preventiva (abaixo), com o mesmo ganho.

Também há o ranking por grupo da frota. As instruções pedem que o agente cruze as fontes (custo, quebras, eventos, estoque, preventiva) e proponha ações, com até 6 consultas por pergunta.

As ferramentas usam a mesma conta das telas: `apps/api/src/dashboard/critical-cars.ts`, `maintenance-cost.ts` e `apps/api/src/ia/tools/`. O verso dos cartões grandes (Disponibilidade, MKBF, Preventivas, Defeitos) traz a leitura do cartão.

### Ações recomendadas (Preventiva)

O cartão **Ações recomendadas**, no topo da Preventiva, diz o que o PCM deveria fazer agora para subir o MKBF e baixar o custo da corretiva. Cada ação traz o motivo em números, o ganho estimado (MKBF da frota e custo de peças de corretiva por mês) e um botão. O botão abre a confirmação, e a confirmação dispara o fluxo de sempre em nome de quem confirmou:

| Ação | Quando aparece | O que a confirmação faz |
| --- | --- | --- |
| Encaixar preventiva | Carros parados na oficina com a preventiva na faixa | "Encaixar preventiva" em cada carro marcado (`POST /scheduling/seize`) |
| Preventiva antecipada | Carros com 3 quebras ou mais em 90 dias, acima da frota no mesmo km, e a janela a até 3.000 km | Parada programada no dia escolhido (`POST /scheduling`) |
| Inspeção dirigida | O mesmo sistema quebrando de novo no carro (2 voltas ou mais) | OS avulsa de inspeção, em "Aguarda atuação" (`POST /work-orders`) |
| Inspeção em grupo | O sistema quebra no modelo 1,5 vez ou mais que na frota, em 3 carros ou mais | Uma OS avulsa de inspeção por carro marcado |
| Peça antecipada | Peças do kit sem saldo para as preventivas dos próximos 7 dias | Aviso no sininho do time do Almoxarifado, com as peças e as quantidades |

O sistema acha as ações e calcula o ganho pelos últimos 90 dias (`apps/api/src/ia/actions/recommend.ts`). Inspeções valem as quebras que voltaram no mesmo sistema; preventivas valem o quanto o carro quebra e gasta acima da média da frota no mesmo km; a peça antecipada não promete quebra. A ia.Transppass só reescreve título e motivo: o texto dela entra se cada número já estiver nos fatos, senão fica o texto das regras. A análise roda a cada 2 h (aos 5 minutos das horas pares), ao subir a API se a última tiver mais de 2 h, e no botão Atualizar. Mostra até 6 ações, no máximo 2 do mesmo tipo; a feita ou dispensada não volta por 30 dias (a peça, por 7). Qualquer perfil confirma, por enquanto. Os três visuais (Lista, Destaque e Cartões) ficam lado a lado no seletor do cartão até o cliente escolher um. Tabelas `recommended_actions` e `recommended_action_runs`; rotas `GET /actions`, `POST /actions/refresh`, `POST /actions/:id/confirm` e `POST /actions/:id/dismiss`. `ACTIONS_DISABLED=true` desliga a análise automática.

Quando o modelo recusa uma pergunta, o servidor do provedor tenta de novo com outro modelo (fallback `default`). Na tela aparece só "A ia.Transppass não pode responder a esta pergunta. Tente perguntar de outro jeito.".

Configuração no `.env`: `ANTHROPIC_API_KEY` (chave do provedor de IA) liga o agente com o modelo `IA_MODEL` (padrão definido em `apps/api/src/ia`; o nome do modelo e do fornecedor nunca aparece na tela); `IA_PROVIDER=fake` liga um provedor simulado, sem chave e sem custo, que exercita toda a pipeline com respostas de mentira (desenvolvimento e QA); sem nenhum dos dois o agente aparece desligado. Rotas: `GET /api/ia/status`, `GET|POST /api/ia/conversations`, `POST /api/ia/conversations/:id/messages` (SSE), `GET|POST|DELETE /api/ia/readings/month/:AAAA-MM`. Testes: `npm test -w @app/api` (provedor simulado, ferramentas, loop de resposta, leitura do mês).

## Aplicativo de abastecimento

APK Android para o celular da bomba de diesel (`mobile/abastecimento`; como gerar e instalar, no [README do app](mobile/abastecimento/README.md)). O abastecedor entra uma vez e, a cada carro:

1. tira a foto do ônibus e a do hodômetro, que o celular lê sozinho;
2. tira a foto do visor da bomba antes de abastecer e outra depois; os litros são a leitura do fim menos a do início;
3. confere os dados e confirma com o PIN.

Cada abastecimento vale sozinho: desde o aplicativo 1.2.0 (22/12/2026) não há abertura nem fechamento de turno, escolha de bomba ou encerrante. Sem sinal, tudo fica numa fila no celular e sobe depois. Os envios vão assinados com a chave que o PIN libera no aparelho, então o servidor confere quem registrou mesmo sem sessão válida.

- **Fonte oficial do consumo.** O registro do app é o dado oficial: a soma do dia de cada carro vira a linha de consumo daquele dia (fonte "Aplicativo"), e a remessa da integração deixa de sobrescrever esse dia.
- **Conferência no sistema.** Em **Consumo › Abastecimentos do aplicativo** ficam os abastecimentos do período: data e hora, carro, quem abasteceu, hodômetro, bomba no início, bomba no fim, litros e as quatro fotos, com a marca do que foi digitado no lugar da leitura da foto.
- **Aplicativos 1.0.0 e 1.1.0.** O servidor continua aceitando o envio com turno desses aplicativos; os turnos antigos ficam só no banco, sem tela.
- **Perfil Abastecedor.** No sistema web, o abastecedor vê só Meu perfil (senha e PIN).
- **Tabelas:** `fuel_device_keys`, `fuel_shifts` e `fuel_records`.
- **Rotas:**
  - `GET /fuel/setup` e `POST /fuel/device-keys`, para o celular, com login;
  - `POST /fuel/sync/shifts`, `/fuel/sync/shifts/close` e `/fuel/sync/records`, assinadas, sem login;
  - `GET /fuel/records?from&to` (abastecimentos do período, com ou sem turno) e `/fuel/photos/:tipo/:id`, para a leitura do PCM; `GET /fuel/shifts` e `/fuel/shifts/:id` seguem respondendo para o histórico dos turnos.
- **Configuração:**
  - `FUEL_PUMPS` (bombas, padrão `1,2,3`);
  - `FUEL_PHOTO_DIR` (pasta das fotos; em produção, o volume `fuel_photos`).

## Interface

Shell com **sidebar recolhível** (trilho de 72px no desktop, gaveta abaixo de 1024px), **header** com atalhos de idioma, tema, contraste, notificações e perfil, e **subheader** controlado por cada tela. A tela inicial é o **dashboard**, em duas seções: **Agora** (fluxo da garagem com o Bacalhau, cartões MKBF do mês, Na fila e OS abertas que viram, letreiro de avisos com chuva e trânsito, a frota carro a carro) e **Indicadores** (cartões com período e escopo próprios, gráficos animados, dicas que se fixam com um clique e abrem os carros, análise de impacto por carro). Mais recursos dos Indicadores:

- **Filtro por grupo da frota** (lote, tecnologia, classe, fabricante/modelo, carro; botão "Toda a frota"), que vale em todas as telas.
- **Modo Comparar** (Diesel × Elétrico, E8 × AR9) nos cartões Disponibilidade, MKBF e Quebras.
- **Custo de manutenção** (peças): preventiva, On-Condition (pneu e recapagem trocados pelo estado, fora de ficha de quebra) e corretiva, com a fatia da preventiva, R$/km até o último dia com km e os grupos de peça da corretiva.
- **Carros críticos**, em Resumo e Ranking: os 10 carros que mais pesam em custo corretivo, quebras, horas paradas e reincidência. O clique abre o Raio-x do carro.

A **disponibilidade operacional** segue a diretriz da Transppass (dezembro de 2026). A base é 24 h por carro, menos:

- abastecimento e manobra: 30 min no diesel, 2 h 30 no elétrico;
- limpeza: 10 min;
- a preventiva apurada.

A meta é 93% das horas exigidas. Todos os números da regra ficam em `packages/shared/src/metrics/availability-rules.ts`. As fórmulas estão na seção 5 do roteiro de validação, e o método está em `docs/disponibilidade/metodo.html`.

O elemento de assinatura é o **render do ônibus** (`BusRender`): o carro da Transppass como um produto em estúdio, vista lateral com volumes, vidro com reflexo, rodas com aro e sombra no chão, na pintura da frota de São Paulo. A carroceria muda com a classe da Escala (Básico 12M, Padron 13M, ePadron 13M/15M, Articulado 18M, Biarticulado 23M e os elétricos com baterias no teto e tomada de recarga). O estado nunca pinta a carroceria: vira um instrumento, um por estado — asfalto e rodas correndo em linha, pisca-alerta âmbar quando espera, elevador com luz de trabalho na manutenção, lanterna vermelha piscando aguardando peça, scanner azul na inspeção, brilho e bolhas na lavagem, giroflex no socorro, luz de prontidão no pátio e cinza apagado fora de operação. Com `prefers-reduced-motion` nada se move e o chip do card continua dizendo o estado.

O **Painel da frota** mostra cada carro num card com o render, o chip de estado, a barra até a próxima preventiva, km, média e o motorista ou a OS aberta. O card abre a **página do carro** (`/frota/:id`): disponibilidade, km, retornos e MKBF dos últimos 30 dias, o render grande com a ficha ao lado, o que vence primeiro (preventiva e vida dos componentes), km por dia e o histórico de ocorrências e OS. A aba **Raio-x** (`?aba=raio-x`, `GET /vehicles/:id/scan`) faz o full scan do carro no período:

- KPIs contra o grupo e a frota;
- alertas e a situação agora, com o próximo passo;
- quebras, custo, reincidência (o mesmo sistema de novo em até 30 dias) e preventiva.

A **Triagem** deixa o PCM pedir peça já na decisão, com o kit da falha, as peças mais usadas no mesmo defeito e busca livre. O pedido nasce preso à falha (`material_requests.eventId`) e passa para a OS quando ela abre. Antes disso, o Almoxarifado separa e reserva, mas só entrega com OS. Se a falha fecha sem OS, o pedido é cancelado e o saldo volta.

As **ordens de serviço** abrem em **Quadro** ou **Tabela** (escolha salva na conta): KPIs (OS abertas, em execução, aguardando peça, prazo vencido, relógio acumulado) contados só sobre a OS que segura o carro, "Ações pendentes da oficina" no topo, filtro por tipo (Corretiva, Preventiva, Limpeza), selo "Atrasada" e, na Tabela, o mesmo botão de período do Dashboard (padrão: últimos 30 dias) com as OS importadas do sistema legado (selo "Sistema legado", só consulta). A **página da OS** mostra a faixa do carro, os serviços (S01…) e o painel do próximo passo; uma OS ligada diz "Ligada à OS-x" e a de origem lista as "OS ligadas".

A **Garagem** (menu "Garagem / Fila", `/fila`) é a planilha da oficina: uma linha por ficha aberta, caixinhas **O** (carro na rua com a ficha aberta), **A** (aguardando peça, sem travar), **B** (Bacalhau, carro parado por peça) e **L** (liberação), serviços da ficha na própria linha (as tarefas da preventiva encaixada aparecem como P01, P02…), "Iniciar serviço", "Concluir", "Confirmar recebimento" da peça a retirar e liberação pela caixinha L. Toda ação é confirmada com o PIN de um Líder (qualquer conta ativa de Manutenção ou Administrador, com o PIN cadastrado em Meu perfil; `POST /auth/confirm`, token de 120 s) e fica registrada no nome dele. O PIN tem de 4 a 6 números, sem repetição nem sequência; cadastrar pede a senha atual (`POST /users/me/pin`) e o administrador zera (`DELETE /users/:id/pin`). Erros: 5 em 5 minutos por aparelho e 15 em 30 minutos somados travam a confirmação. Período e filtros por coluna (com as fichas do sistema legado em datas passadas), **Modo TV** (`/fila/tv`, segue os filtros da planilha) e a aba **Mecânicos** (alocação, TV em `/fila/mecanicos/tv`). Almoxarifado e Limpeza também têm a fila de trabalho na TV (`/estoque/tv`, `/limpeza/tv`), com as ações na própria linha. O passo a passo para o cliente está em `docs/fluxos-os/fluxos.html` (PDF: `node tools/fluxos-os.mjs`). Código em `apps/api/src/garage` e `apps/web/src/components/queue/garage-sheet.tsx`.

**OS ligadas** (`work_orders.originWorkOrderId`): a limpeza que nasce no encerramento técnico é uma OS própria do tipo Limpeza, e "Encaixar preventiva" abre uma OS Preventiva ligada à corretiva que segura o carro. A OS ligada não tem relógio (o tempo corre na OS de origem), não conta como segundo carro parado, fica fora de todas as contagens de OS e sai junto com a origem, na mesma hora. Regras em `apps/api/src/common/linked-work-order.ts` e `manual-work-order.ts`; OS abertas antes da mudança terminam do jeito antigo.

Responsivo em três faixas: ≥ 1024px sidebar fixa; < 1024px gaveta sobre o conteúdo; < 640px header compacto, subheader empilha e toda ação vira alvo de largura cheia.

## Design kit

O sistema visual vive em [`packages/design-kit`](packages/design-kit/README.md). As duas cores saíram do logo institucional da Transppass — grafite `#444544` e laranja `#f87509` — e viram quatro camadas de tokens com tema claro e escuro.

Referência visual: **[artifact compartilhável](https://claude.ai/code/artifact/0beb3e1d-8f90-4dcb-ada4-f98154f6fcef)** · referência viva: rota `/design` no sistema.

**Achado que mudou o desenho:** branco sobre o laranja da marca dá 2,79:1 e reprova em AA. Por isso o kit separa `--color-brand` (preenche) de `--color-brand-text` (escreve), e o texto sobre o laranja é grafite escuro (6,45:1), nunca branco.

## Padrão de codificação de falhas

O registro, a triagem e a constatação (socorro e sub-OS) usam o código composto **Modo de Falha × Sistema/Subsistema (VMRS) × Posição** — ex. `IN-174-011-FD` — do documento [docs/Codificacao-de-Falhas_Proposta.pdf](docs/Codificacao-de-Falhas_Proposta.pdf) (Eng. de Confiabilidade, Garagem Jaguaré). As três listas (32 modos, 13 sistemas / 52 subsistemas, posições por tipo) vivem em `packages/shared/src/catalog/failure-codes.ts`, versionadas com o código; o PCM administra as **regras de criticidade** por combinação (fast-track, segurança, deferível) em Cadastros › Catálogo. Os itens do catálogo antigo viraram atalhos que pré-preenchem o código. O indicador "alinhamento origem × diagnóstico" (seção 8.2 do documento) é medido pelo sistema.

## Decisões de arquitetura ligadas ao PRD

**A OS que segura o carro é o único relógio de indisponibilidade** (RN-02); OS aberta à mão e OS ligada não têm relógio. Tudo que prende o carro vira um `DowntimeSegment` com causa (fila, material, execução, inspeção, limpeza), então a decomposição do RF-39 e o MKBF do RF-38 saem dos próprios estados do processo — nunca de apuração manual.

**Autoridade vira permissão de sistema.** Não há auto-cadastro: perfis carregam autoridade de processo, contas são criadas pelo administrador e toda troca de perfil vira registro de auditoria (RF-36). Trocar a senha ou desativar a conta revoga as sessões abertas na hora. O administrador pode redefinir a senha de uma pessoa (Cadastros › Usuários › "Redefinir senha"): ela vira provisória e a troca é obrigatória no próximo acesso.

**Registros de decisão são append-only.** `QueueChangeLog` (RF-08) e `AuditLog` (seção 8) só têm caminho de escrita — nenhum endpoint atualiza ou apaga. Códigos de motivo são desativados, nunca excluídos (RF-33), para que registros antigos continuem legíveis.

**O catálogo é versionado e a versão publicada é imutável** (RF-32). Um evento registrado sob a versão 3 continua apontando para a versão 3 mesmo depois da 4 entrar. Edição só acontece na versão rascunho.

**A validação de km mora no pacote compartilhado.** `classifyOdometerDelta` roda igual na tela e na API: o digitador vê a recusa antes de enviar, com o mesmo critério que o servidor aplicaria depois. O PRD trata a disciplina do lançamento diesel como o principal risco do R0 (seção 10), e a resposta é validar na origem.

**Ausência de lançamento gera sinal.** Sem leitura há mais de 2 dias, a projeção continua publicada mas marcada como degradada, e o PCM recebe notificação automática (RF-14). A degradação aparece no painel da frota, no mesmo lugar onde o PCM já olha.

**O offset de hodômetro preserva a série histórica.** A leitura crua fica gravada como está no painel do carro; `adjustedKm` aplica o offset. Trocar hodômetro não quebra o histórico nem a projeção.

## Autenticação

JWT próprio: access token de 15 min no header `Authorization`, refresh de 7 dias **hasheado com SHA-256** no banco e **rotativo** — cada uso revoga o anterior, e reapresentar um token já revogado derruba todas as sessões do usuário. Senhas em Argon2id. Toda rota é protegida por padrão (guard global); rotas abertas usam `@Public()`, autorização por perfil usa `@Roles()`.

No front, o `api-client.ts` intercepta 401, faz um único refresh compartilhado entre requisições concorrentes e repete o request.

## Pendências herdadas do PRD

Questões abertas (seção 12) e dependências (seção 9) que afetam o código:

- **Flags de fast-track e segurança do catálogo** — a estrutura existe e o seed traz uma proposta partindo do ranking IIO, mas a definição é de Manutenção + PCM antes do R1. Bloqueia RF-05 e RF-06.
- **Conteúdo das cinco listas de códigos de motivo** — o seed traz exemplos estruturais. O PRD registra que isso bloqueia as telas 6.3 e 6.4.
- **Valores de SLA** de triagem e socorro — `Triage.slaSeconds` já é gravado; falta o limite contra o qual comparar.
- **Escopo de espelhamento no sistema legado** — um campo da OS já reserva o número da OS no sistema legado; o que espelhar é decisão da controladoria.
- **Infraestrutura de hospedagem e backup** — o refresh de projeções está exposto como endpoint (`POST /api/odometer/projections/refresh`) em vez de agendador interno, justamente porque a plataforma ainda não foi definida.

Além disso, a **Especificação do MVP v1.1** (14 telas, regras RN-01 a RN-16, princípios P-01 a P-10) é referenciada pelo PRD mas não faz parte deste repositório. Ela é necessária para o R1: as regras RN definem os comportamentos exatos que o PRD só resume.

## Onde o R1 e o R2 entram

- `apps/api/src/events/`, `triage/`, `queue/`, `work-orders/`, `materials/` — módulos Nest sobre os modelos já existentes
- `packages/shared/src/<módulo>/` — schemas do módulo
- `apps/web/src/features/<módulo>/` — telas; as do chão (sub-OS, socorro, inspeção, limpeza) são mobile-first por exigência da seção 8
- `apps/web/src/routes.tsx` — rotas protegidas
