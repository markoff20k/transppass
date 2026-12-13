# Relatório de QA — Transppass PCM (MVP: R0 + R1 + R2)

> **Última rodada registrada: 12/12/2026** (Garagem, OS ligadas e roteiro de validação 2.0) — seção [4k](#4k-rodada-12122026--garagem-da-oficina-os-ligadas-e-roteiro-de-validação-20). As seções abaixo ficam como histórico das rodadas anteriores.

**Rodada:** 20/10/2026 (madrugada da apresentação) · **Ambiente:** Microsoft Edge dirigido por puppeteer **contra a API real** no Postgres local — frota de 453 carros, bases da Transppass carregadas e simulador de demonstração ligado · **Resultado:** 87 verificações funcionais de UI, 87 aprovadas (`QA_API=1 node tools/qa-smoke.mjs`; rodada de 27/10 inclui Técnicos, Daily, Checklist diário, Qualidade de peças, Fornecedores, Auditorias, Vida de componentes e a página do carro); teste e2e da API 78/78 com a nova base; typecheck, lint e build de produção limpos. A rodada anterior (19/10, modo mock) continua válida e o roteiro ainda roda nos dois modos.

Este relatório é o que um analista de QA entregaria ao fim da sprint: o que foi testado, como, o que passou, o que foi corrigido no caminho e — mais importante — **o que ainda não foi exercitado** e por quê.

## 1. Escopo

| Release | Épicos | Cobertura desta rodada |
| --- | --- | --- |
| R0 — Fundações | E7 cadastros, frota, km, permissões | UI funcional (mock) + tipos |
| R1 — Corretivo e execução | E1, E2, E4, E5 | UI funcional (mock) + tipos; API com teste e2e pronto, **não executado** |
| R2 — Preventiva e Plantão | E3, E6 | UI funcional (mock) + tipos; API com teste e2e pronto, **não executado** |
| Fase 2 | RF-16, RF-40, RF-41 | Fora do MVP — não testado |

## 2. Como foi testado

1. **Estático** — `npm run typecheck` (api, web, shared, design-kit), `npx eslint .`, `npm run build`. Tudo limpo.
2. **Funcional de UI, automatizado** — `node tools/qa-smoke.mjs` dirige o Edge real (puppeteer-core) contra `npm run dev:mock`. Cada passo é uma asserção sobre o DOM, não sobre uma captura. Saída em `tools/QA-RESULTADO.json` e 26 capturas em `tools/qa-shots/`.
3. **Visual, manual** — capturas em 1440 px (claro e escuro) e 390 px de todas as telas, revisadas uma a uma para layout, contraste, alinhamento e badges.
4. **API contra Postgres** — `apps/api/test/r1-flow.e2e.ts`, **78 verificações, 78 aprovadas, zero erros no log do servidor**, contra o Postgres local (porta 5433) com o schema sincronizado por `db:push` e os seeds base + demonstração. Cobre R1 (portões, relógio, fila, MKBF), R2 (travas da preventiva, habilitação da reserva), planos/kits/materiais, snapshots, recuperação de senha e a codificação de falhas (posição validada contra o subsistema, regras de criticidade, alinhamento).

## 3. Resultado funcional (mock)

| Grupo | Verificações | Situação |
| --- | --- | --- |
| Autenticação | login renderiza; senha errada é recusada; login válido cai no dashboard | 3/3 |
| Shell | sidebar/header/subheader; recolher 264→72 px e expandir; interruptor de tema (ida e volta); bandeira de idioma (ida e volta); notificações; avatar abre Meu perfil (foto + senha); botão Sair no rodapé da sidebar | 9/9 |
| Dashboard | anel de disponibilidade + 3 KPIs; grade de ônibus ilustrados; gráficos Recharts; fichas de atenção; fluxo da garagem com 6 etapas clicáveis | 5/5 |
| Rotas | 14 telas renderizam com o título correto no subheader | 14/14 |
| Fila (RF-08) | painel lateral abre; histórico imutável; **mover sem motivo fica bloqueado**; Esc fecha | 4/4 |
| Triagem (RF-02/03) | painel com os três destinos (socorro, fila, deferir) | 1/1 |
| Estoque (RF-21) | painel da solicitação; **badges de status com largura uniforme** | 2/2 |
| Preventiva (RF-10/11/12) | painel programar parada; painel da parada com travas (kit + equipe) e escopo | 2/2 |
| Plantão (RF-29/31) | janela em contagem regressiva; painel da demanda | 2/2 |
| OS (RF-19/20) | portões e relógio de parada; painel de nova sub-OS | 2/2 |
| Frota (RF-35) | painel de novo carro; **placa inválida recusada na origem**; carro válido criado | 3/3 |
| Km (RF-15) | delta absurdo sinalizado antes do envio | 1/1 |
| Responsivo | 390 px sem rolagem horizontal; gaveta abre no celular; Esc fecha | 3/3 |
| Consistência | zero erros de JavaScript e zero respostas HTTP ≥ 400 inesperadas em todo o roteiro | 1/1 |

## 4. Defeitos encontrados e corrigidos nesta rodada

| # | Onde | Defeito | Correção |
| --- | --- | --- | --- |
| 1 | `packages/shared` (Zod) | Campo numérico **opcional** vazio (`Ano` do carro, `Tempo estimado` do catálogo) chegava como `''`, era coagido para `0` e reprovava no `min()`. Impedia criar carro sem informar o ano. | Helper `optionalNumber()` transforma `''`/`null` em `undefined` antes da coerção. Vale para tela e API. |
| 2 | `apps/web/index.html` | Sem favicon — 404 em toda carga de página. | Favicon SVG com a marca (grafite + laranja) e `theme-color`. |
| 3 | `apps/api/prisma/seed.ts` | Lookup de material podia retornar `undefined` e passar em silêncio para o Prisma. | Lookup estrito que falha com mensagem clara. |
| 4 | `tools/qa-smoke.mjs` | O roteiro clicava na primeira linha da fila (em execução, sem "Mover") e o 401 esperado do teste de senha errada contava como erro. | Escolhe uma linha aguardando; erros HTTP rastreados por URL, ignorando só o login negativo. |
| 5 | `work-orders.service.ts` (findOne) | `id: { in: [...assigneeIds, releasedById ?? ''] }` mandava string vazia como UUID; o Postgres recusava e **todo detalhe de OS com sub-OS respondia 500**. Invisível no mock. | Só ids reais entram na lista. |
| 6 | `packages/shared` (codificação) | Posição fora do tipo do subsistema (ex.: `FD` em Arrefecimento, que não tem posição) era aceita. | `positionRefinement` nos schemas de evento, triagem, desfecho e sub-OS. |
| 7 | Banco local | Tabelas do R2 nunca criadas; o agendador novo falhava a cada 5 min. `prisma` lia `apps/api/.env`, inexistente. | `scripts/with-env.cjs` carrega o `.env` da raiz para `db:push`, `db:seed`, `db:seed:demo`, `test:e2e`. |

Defeitos de UI corrigidos antes desta rodada (já em commits anteriores): layout do shell sobrescrito por CSS antigo, header no rodapé, rodas do ônibus orbitando, pneus invisíveis no escuro, badges de larguras diferentes, edição inline em vez de painel lateral.

## 4b. Rodada 20/10 — carga real, frota de 453 carros e simulador

O que mudou desde a rodada de 19/10 e foi exercitado nesta:

- **Carga das bases da Transppass** (`npm run db:seed`): 2.496 materiais com classe, referência, prateleira, saldo e custo; 907 motoristas (CNH e classes permitidas); 864 cobradores por lote; 47 ferramentas da FR.168; planos preventivos por modelo (IT.MAN-01, -54, -60, -16) com gatilho offset+intervalo, tolerância dupla, tarefas por seção e kits cruzados com o inventário.
- **Frota mock de 453 carros** (`npm run db:seed:demo`) nas proporções da Escala de Carros, com classe, lote e papel (operacional/reserva). Dashboard e painel da frota foram redesenhados para essa escala: os que rodam viram um cartão-resumo; a grade pagina de 60 em 60; filtros por classe e lote; seleção com busca para carros, operadores e materiais.
- **Simulador vivo** (`DEMO_SIMULATOR=true`): a cada 5 min, pela própria API de negócio, lança telemetria e km manual, abre falhas, tria, despacha socorro, tira OS da fila, pede material, inspeciona, limpa, libera e designa reserva. Validado em modo acelerado (`DEMO_SPEED=12`): o ciclo falha → triagem → socorro/oficina → liberação fechou ponta a ponta no log, sem exceções.

| # | Onde | Defeito | Correção |
| --- | --- | --- | --- |
| 8 | Painel da frota | "Projeção degradada" sem explicação; 13 carros em alerta porque o seed envelhecia. | Conceito renomeado para **odômetro atrasado**, tooltip "i" com a regra do RF-14, rodapé do card com a idade da leitura e atalho "lançar km"; o simulador mantém as leituras vivas. |
| 9 | `scheduling.service.ts` | Pacotes por tempo (intervalo 0) geravam `Invalid time value` e o `/scheduling/timeline` respondia 500. | Pacotes por dias ficam fora da linha do km; `daysToWindow` só quando finito. |
| 10 | KPI (`design-kit`) | `overflow: hidden` cortava o balão do "i" nos cartões de KPI. | Foco de cor passou a gradiente interno; card sem overflow. |
| 11 | Planos | Tabela de tarefas invadia a coluna do kit com descrições longas. | `table-layout: fixed` com larguras por coluna nas duas tabelas do pacote. |
| 12 | Seed de demonstração | Placas geradas por hash colidiam; a Escala repete a linha "ePadron 15M" e o total dava 554. | Placa única por índice; 71 + 30 ePadron divididos entre 13M e 15M (assumido) — total 238 + 215 = 453. |
| 13 | Importador | Filtros entravam como "L" por conter "OLEO" na descrição; classe grudada na descrição em 3 itens. | Unidade por prefixo (FILTRO, BOMBA…) e separação da classe no parse por coordenadas do PDF. |
| 14 | `tools/qa-smoke.mjs` | Roteiro assumia dados do mock (carro 10099, token de redefinição fixo, fila com a 1ª linha em espera, demanda aberta do seed). | Modo `QA_API=1`: prefixo/placa únicos e carro desativado ao final, link de redefinição real gerado pelo admin e senha devolvida, OS escolhida pelo estado, demanda criada e cancelada pelo próprio roteiro. |

## 4c. Rodada 27/10 — Kaizen MKBF como base do sistema

- **Modelo para os itens que estavam em lacuna**: kit corretivo por falha do catálogo (pedido inteiro ao Estoque a partir da sub-OS), ferramental por tarefa do plano (FR.168), OS executada por terceiro com fornecedor, técnicos e inspetores por especialidade, tecnologia e nível 1–3 com atribuição na sub-OS.
- **Carga**: 357 vínculos tarefa × ferramenta no diesel, 6 kits corretivos cruzados com o inventário, 16 técnicos (mock até a lista da Manutenção) e uma OS de terceiro de exemplo.
- **Tela da OS guiada** (20/10, noite): "próximo passo" com um botão e caminho de cinco etapas; o botão "Inspecionar" passou a aparecer também na sub-OS já encaminhada à inspeção.

## 4d. Rodada 27/10 (tarde) — o Kaizen rodando no sistema

Base: A3 "Kaizen Estruturante" (03/06/2026) e "Fluxos de Processo PCM" Rev. 00 (08/2026), p.8 "Manutenção diária".

- **Checklist diário** (`/checklist`): itens por tecnologia; reprovação abre evento corretivo no código composto (verificado: carro 82006, item Limpadores → EV-2026-002488 na triagem). Reporte de anomalia pelo motorista na mesma tela.
- **Daily 15 min** (`/daily`): `GET /metrics/daily` com os cinco KPIs do A3 §9, falhas da semana, carros reincidentes (≥ 2 retornos em 30 dias) e rotina do dia.
- Rotas novas no roteiro de QA; a tela Kaizen MKBF (painel sobre o Kaizen) foi removida a pedido: o Kaizen roda no sistema, não numa página.

## 4g. Rodada 28/10 — primeira entrega de dados reais

- Chegou o arquivo "1-MODELO DO CHASSI.xlsx" (item 1 do pedido ao CEO): 52 códigos de chassi com descrição e classe. Virou `apps/api/prisma/data/chassis.json`, a tabela `chassis_models` (`GET /vehicles/chassis-models`) e um seletor no cadastro do carro que preenche fabricante, modelo, classe e tecnologia pelo código. A classe "Padron 15m" (Scania K 250/270, K 94) não existia no sistema e foi criada (`PADRON_15M`, render com três eixos).
- **Frota real** (arquivo "1-VBM0208"): 460 carros sem desligamento com STATUS 0, 7 e 17 (455 frota, 2 guinchos e 3 de treinamento, como a carta da Transppass de 28/10 orienta); os de apoio ficam disponíveis fora da operação e fora do km do MKBF. Prefixo de operação ("8" + lote + carro) bate em 455 de 457 prefixos do CCO.
- **Km diário real** ("2-VBM0406_km", agosto e setembro): 22.015 leituras, 4.932.412 km. Âncora do hodômetro (KM CHASSI = hoje, subtraindo a rodagem) confirmada pela carta (2.1.8). Linhas de apoio (8004, 8102, 8114, 8115, PREDIA, TANQUE, TOTAL) não entram. Setembro da frota em operação soma 2.430.114 km, conferido no banco contra a planilha; o seed de demonstração não gera mais km dentro da janela real (antes inventava 21.943 km em setembro para carros cuja primeira leitura era depois de 1/8).
- **Quebras** (critério da carta, 3.1.5): fichas de tipo A, S e T do "3-VBM0503" = retorno não programado. 1.284 em agosto e setembro (659 + 625); 1.172 casam com um registro SOS/RAM/TRO do CCO no mesmo carro e dia, que entra no mesmo evento (viagens perdidas, local, linha, defeito). As 5.714 ocorrências do CCO sem ficha ("3-CCOweb", grupos FRO, SOS, RAM, PAM, TRO, SUB) ficam registradas com `isUnscheduledReturn = false`; sinistros, realocações, fiscalização e Maxtrack ficam de fora. Modo × Subsistema vem do grupo do defeito constatado (de-para aproximado) ou do defeito do CCO. **MKBF de setembro pela API: 2.430.114 ÷ 625 = 3.888 km** (pelo CCO seriam 2.297 km — o critério antigo estava errado).
- O seed de demonstração passou a rodar em cima da frota real: não apaga nada importado, preenche km só nos dias sem dado e não inventa falhas no período coberto pelo CCO. Reservas (~8%) e dias sem leitura são ASSUMIDOS para a demonstração.
- **Fichas e OS** ("3-VBM0503", "3-Códigos", "4-VBM0805", "8-VBM0404"): 15.693 fichas + 1.843 OS só da oficina viram `maintenance_records` (17.536; 1.241 preventivas por km pela regra KM LIM > 0 da carta, item 6) com 15.231 serviços (casados pela O.S. ou por RSOS = FICHA) e peças (17.149 ligadas à OS + 2.807 avulsas; R$ 4,7 mi). **Achado para o cliente:** o VBM0805 só traz setembro/2026 (série I); as 4.609 linhas de "agosto" estão datadas de 08/2021 (série D, RSOS série B que não existe nas fichas) — parece exportação do mês errado. Tabela da classificação da Transppass (215 alegados, 240 constatados, 13 tipos de ficha) no Catálogo. Página do carro mostra as fichas (alegado → constatado → providência → peças → mecânico) e as linhas em que rodou.
- **Viagens** ("7-Viagens"): 5.411 linha-dia-sentido; perdidas = programadas para operar (VPOpe) − monitoradas, sem contar as reservadas (agosto 5.588, setembro 6.008 — diferente das 2.018 de setembro apuradas pelo CCO, que são as atribuídas à manutenção). "7-VBR0306" traz o registro do motorista (00.000 = substituição, 2.142 linhas); o km dessa base é o de cadastro da linha, não o rodado. **Km por linha** ("7-VBR0306"): 46.563 carro-linha-dia.
- Pendente: refinar o de-para do grupo constatado da Transppass para Modo × Subsistema com a Manutenção; pedir ao cliente a reexportação do VBM0805 de agosto/2026.

## 4f. Rodada 28/10 — a frota como produto

- **Render do ônibus por classe** (`BusRender`): vista lateral em estilo de produto com variantes Básico 12M, Padron 13M, ePadron 13M/15M, Articulado 18M, Biarticulado 23M e elétricos; galeria no design kit. Capturas conferidas em 2x: adesivos no maior vão livre entre as portas, três eixos no 15M, sanfona nos articulados.
- **Cards da frota** com chip de estado, barra até a próxima preventiva (`nextPackageName`/`kmToNextPackage` no `GET /vehicles/panel`), motorista do checklist de hoje ou OS aberta; o card abre o carro.
- **Página do carro** (`/frota/:id`, `GET /vehicles/:id/overview`): KPIs de 30 dias, render grande com ficha, manutenção (preventiva + vida de componentes), km por dia, ocorrências e OS. Conferida em 1440 px e 390 px (overflow do render corrigido com `minmax(0, 1fr)`).
- Dashboard usa o mesmo render nos cards de "A frota agora". Novo check VEH-00 no roteiro.
- **Ordens de serviço como quadro** (`/os`): quatro colunas com cards (render, motivo, relógio, previsão, sub-OS); `GET /work-orders` passa a trazer classe, tecnologia e motivo (falha do evento ou pacote da preventiva). **Página da OS** com hero (render + ficha) ao lado do caminho até liberar. Checks OS-00 (quadro) e OS-01 (hero) no roteiro.

## 4e. Rodada 27/10 (noite) — laboratório de peças, fornecedores, auditorias e treinamentos

- **Qualidade de peças** (`/qualidade-pecas`) e **Fornecedores** (`/cadastros/fornecedores`): 19 fornecedores derivados da referência de fabricante do inventário (SLA de garantia ASSUMIDO), materiais vinculados, 5 inspeções de exemplo; reclamação de garantia muda na própria tabela (`PATCH /quality/part-inspections/:id`).
- **Auditorias** (`/auditorias`): `POST /audits` com os dez critérios → nota 80% na Ferramentaria, próxima data +30 dias, "auditorias devendo" caiu de 6 para 5 no resumo e na Daily. Seed com três meses de 5S nas quatro áreas do roadmap (trajetória de ~50% para ~75%) e conformidade trimestral nas três primeiras.
- **Treinamentos**: `POST /technicians/:id/trainings` (NR-10 + alta tensão) tirou o técnico 70093 da sinalização "sem alta tensão"; listagem de técnicos passa a trazer treinamentos, vencimentos em 30 dias e a lacuna de alta tensão.
- **Checklist diário no seed**: 292 dos 453 carros com checklist de hoje, para a Daily nascer preenchida.
- Capturas conferidas em 1440 px: laboratório (tabela em largura cheia, motivo com quebra de linha), fornecedores, auditorias (card por área com tendência, última e próxima data), técnicos e Daily.
- **Vida de componentes** (`/componentes`, `GET/POST /components`): carga inicial para toda a frota (compressor, turbina, bicos, cubos, motor de partida, alternador, baterias de tração), com histórico de trocas; registrar a troca encerra o anterior com a vida real e abre o novo no km do carro. Contagem "além da vida" na Daily.
- **Kanban** (`GET /materials/kanban`): ponto de pedido e lote no cadastro do material (ASSUMIDOS a partir do saldo); lista "Kanban — repor" no Estoque com fornecedor, SLA e pedidos abertos; contagem na Daily. **Carregadores eBUS** entram no ferramental (34 baias necessárias × 32 disponíveis, ASSUMIDO) e aparecem em vermelho na suficiência.

## 5. O que NÃO foi testado (e o risco)

| Lacuna | Risco | Como fechar |
| --- | --- | --- |
| Mock ≠ API | **Fechado em 20/10:** o roteiro de UI roda contra a API real (`QA_API=1`) e passa 78/78. | — |
| Base carro a carro | Prefixos, placas, modelos por classe e ano da frota são mock (a Escala só traz totais). Planos por modelo só casam com o campo "modelo" do carro. | Carregar a base real de veículos quando a Operação enviar. |
| Tarefas dos planos | Estrutura (pacotes, gatilhos, tolerâncias, kits) vem dos IT.MAN; a lista de tarefas é síntese das seções e precisa ser conferida item a item com a Manutenção. | Revisão conjunta com Manutenção antes de virar escopo de parada. |
| Valores de SLA e fórmula de criticidade | Médio. Marcados como ARBITRADO no código; o PRD não os fixa. | Definição com PCM + Manutenção. |
| Especificação MVP v1.1 (RN-01…16, P-01…10) | Médio. Não está no repositório; as regras RN foram implementadas pelo resumo do PRD. | Anexar o documento e revisar regra a regra. |
| Integração com telemetria / API do sistema legado (km) | Baixo no MVP. O lançamento manual e a importação das remessas estão exercitados; a integração por API (`/api/integracao`) existe, sem tráfego real ainda. | Fase seguinte. |
| Acessibilidade com leitor de tela | Baixo. Foco, Esc e contraste foram checados; navegação por leitor não. | Rodada dedicada com NVDA. |
| Carga / concorrência | Não avaliado. | Fora do MVP. |

## 6. Ambiente e reprodução

```bash
npm install
npm run dev:mock            # web em http://localhost:5173, sem banco
node tools/qa-smoke.mjs     # roteiro funcional (precisa do Edge)
node tools/screenshot.mjs 1440 dark   # capturas avulsas
```

Credenciais do mock: `admin@transppass.local` / `admin123` (demais personas em `COMO-RODAR.md`).

## 7. Parecer

Do ponto de vista de **interface e experiência**, o MVP está completo e consistente: todas as telas do PRD existem, seguem o design kit, respondem a 390 px sem quebrar, e os bloqueios de negócio visíveis ao usuário (motivo obrigatório, placa, km, travas da preventiva) acontecem na origem. Do ponto de vista de **regra de negócio no servidor**, o parecer passa a ser **favorável**: o ciclo completo rodou contra Postgres (78/78) sem erro no log. A rodada real revelou um defeito que o mock escondia — `findOne` da OS enviava `''` como UUID ao buscar quem liberou o carro (corrigido) — e um buraco de validação no padrão de codificação (posição fora do tipo do subsistema era aceita; agora recusada no Zod compartilhado, tela e API). Pendências restantes são de definição com o cliente (flags de criticidade, SLAs, Especificação MVP v1.1), não de código.

## 4h. Revisão de UI/UX (28/10/2026)

Capturas de todas as telas em 1440px (claro e escuro) e 390px, antes e depois.

- **Toasts**: `apps/web/src/lib/toast.ts` + `<Toaster/>` no shell; `MutationCache` global lê `meta.success` (string ou função do resultado) e mostra erro com a mensagem da API em qualquer mutação. 44 mutações receberam mensagem. Testado: "Escalonar prazos vencidos" no Estoque → toast "0 pendência(s) escalada(s)".
- **Alinhamento da Daily**: os cinco cards tinham rótulos de uma e duas linhas e os valores desciam; rótulo numa linha (ellipsis), linhas fixas (`grid-template-rows`), "Retrabalho · 30 dias".
- **Tabelas**: a coluna OS da lista de Eventos saía do cartão; célula "Falha" quebra (`td.is-wrap`). Eventos importados mostram o texto real da ficha (alegado → constatado) em vez do código genérico do de-para.
- **Listas longas**: Componentes (505 linhas → 60 + mostrar mais), Preventiva (460 carros → 40), Checklists de hoje (298 → 30), Ferramentas (rolagem no cartão). Página de 30 mil pixels virou página de uma tela.
- **Indicadores**: SLA de triagem e Resolução lado a lado; Alinhamento origem × diagnóstico virou cartão inteiro com estado vazio honesto quando não há constatação; aderência sem paradas vencidas diz isso em vez de "0 de 0".
- **Gráficos**: "Quebras por dia" (só retornos não programados) com barras, pico destacado e média móvel de 7 dias; MKBF por mês com linha de média rotulada e valor do mês corrente em destaque.
- **Continuidade dos dados**: o seed de demonstração calcula o ritmo real (21 quebras/dia em 61 dias) e gera o mês corrente no mesmo ritmo; o MKBF do mês corrente caiu de 8.791 km (salto artificial) para 3.842 km, coerente com agosto (3.785) e setembro (3.888).
- **Página do carro**: o gráfico de km ocupa a altura do cartão ao lado da ficha (antes sobrava meio cartão vazio). **Plantão**: "Pedir reposição" virou botão secundário visível. **Celular**: frota em duas colunas no Dashboard.
- QA: `QA_API=1 node tools/qa-smoke.mjs` 87/87 depois das mudanças.

## 4i. Rodada 28/10 (noite) — fonte única, paginação em todo o sistema e correções apontadas pelo cliente

Apontamentos recebidos nas capturas do Dashboard e da Fila, e o que mudou:

- **Fluxo da garagem × cartão "Na fila" (7 × 8)**: o cartão contava entradas da fila e o trilho contava carros por status; o carro 210 estava "aguardando peça" com a entrada da fila ainda em espera. Agora o status do carro é espelho do status da OS (`apps/api/src/common/vehicle-status.ts`, chamado em toda transição: execução, aguardando peça, encerramento técnico, limpeza, reprovação, liberação) e o cartão conta carros pela mesma fonte do trilho. Verificação: Dashboard fila 7, oficina 20 = 10 + 4 + 3 + 3; página Fila 7 aguardando, 20 em atendimento. `qa-smoke` ganhou DASH-01/02/03 para esse cruzamento.
- **Critério da cor da borda de cada etapa**: é a família do estado (laranja esperando, azul em serviço, vermelho parado por peça, cinza etapa vazia), igual à barra de baixo. A legenda agora aparece no cabeçalho do fluxo e a família entra no tooltip de cada etapa.
- **Notificação ilegível**: o título herdava a cor clara do cabeçalho escuro; o painel fixa a cor do texto.
- **Elétricos**: pintura verde no desenho do ônibus (teto, frente, traseira e friso) para EPADRON/EARTICULADO e tecnologia eBUS.
- **Paginação em todo o sistema**: `usePager`/`pagerOf` (`apps/web/src/lib/pager.ts`) + `<Pager/>` em 27 tabelas: 20 linhas por página, tamanho 10/20/50/100 à escolha e guardado por tabela no navegador. Eventos (9.947) e OS (877) passaram a ser paginados na API, com filtros no servidor (estado, "na liberação", busca por OS/prefixo/placa, só estouradas) e os KPIs do topo contados sobre a base inteira (`GET /events/summary`; OS abertas pelo total da consulta). "Mostrar mais" e rolagem interna de cartão foram removidos.
- Seed de demonstração: entradas da fila de inspeção e limpeza ficam "em atendimento" até a liberação (eram DONE com OS aberta); posições da fila começam em 1.
- Verificação: typecheck 0, lint 0, capturas em 1440 px (claro/escuro) e 390 px de Dashboard, Fila, Eventos (página 2 e 50 por página), OS (tabela e "na liberação"), Frota (tabela), Estoque, Catálogo, Preventiva e Carro.

## 4j. Rodada 29/10 — verso do card da frota (manutenção sem sair da tela)

**O que mudou.** Cada card do Painel da frota ganhou um verso. O botão com a chave (canto superior direito) gira o card em 3D e mostra o dossiê de manutenção do carro: OS aberta (código, estado, há quanto tempo, garagem) ou "sem OS aberta" com o último checklist; MKBF, retornos, OS e horas parado nos últimos 30 dias; disponibilidade de 30 dias; componentes perto do fim da vida; últimas OS; atalho para a ficha completa. O X ou a tecla Esc viram de volta.

**Como foi feito.** `apps/web/src/components/fleet/fleet-card.tsx` (frente e verso), CSS em `apps/web/src/styles.css` (`.fleet-card__inner` com `preserve-3d`, faces na mesma célula da grade, `backface-visibility: hidden`). O verso é carregado só ao virar, pela mesma consulta da página do carro (`/vehicles/:id/overview`), com pré-carga ao passar o mouse no botão. A face escondida fica `inert` e `aria-hidden`; o foco acompanha a face visível. Com `prefers-reduced-motion` o giro é instantâneo. A grade da frota deixou o "mostrar mais" e passou a usar o paginador padrão (20 por página, tamanho à escolha).

**Verificação.** Typecheck e lint sem erros. QA smoke 90/90. Capturas em 1440px (claro e escuro) e 390px: frente, hover do botão, meio do giro, verso com OS aberta e sem OS, dois cards virados ao mesmo tempo, Esc voltando com o foco no botão. Frente e verso com a mesma altura (345,5px em 1440; 342,5px em 390). Sem erros de console.

**Dashboard (mesma rodada, apontamento do cliente).** Os cards da garagem do Dashboard também viram: chave no canto superior esquerdo, verso compacto (OS aberta com código e estado, MKBF, retornos, OS e horas parado em 30 dias, atalho para a ficha). A frente do Dashboard tem altura fixa, então o verso é absoluto e cabe nela (222 px de conteúdo em 224 px): virar um card nunca estica a linha da grade. Mecânica compartilhada em `apps/web/src/components/fleet/use-flip.ts` e classes genéricas `.flip*` no CSS. Verificado em 1440 claro e escuro: 33 cards com botão, dois virados ao mesmo tempo sem mudar a grade, Esc volta com o foco no botão, sem erros de console.

**Risco.** `color-mix()` no tingimento do verso exige navegador de 2023 em diante (Edge/Chrome 111+, Safari 16.2+); em navegador mais antigo o verso fica sem o tom da família, sem quebrar nada.

## 4k. Rodada 12/12/2026 — Garagem da oficina, OS ligadas e roteiro de validação 2.0

**O que mudou desde a rodada de 29/10** (resumo; detalhe no `git log` e no roteiro 2.0, seção "O que mudou nesta versão"): Dashboard em duas seções (Agora e Indicadores por cartão, com período próprio, gráficos animados, dicas fixadas com um clique e análise de impacto por carro); triagem com quatro saídas (PAM, Socorro, Oficina, Segue na linha) e PAM que vira Socorro aos 30 min; Garagem como planilha da oficina com as caixinhas O A B L e confirmação pela senha de um Líder, Modo TV e aba Mecânicos; peça com saldo "A retirar" com "Confirmar recebimento"; Limpeza com tela própria e "Solicitar limpeza"; OS aberta à mão que nunca conta o carro como parado; burndown das preventivas; defeitos constatados por família; usuários com redefinição de senha pelo administrador; chuva e trânsito da CET no letreiro e nos cartões; telas ao vivo entre aparelhos; sininho por equipe; base real de jan/2024 a dez/2026 (remessa de 10/12).

**OS ligadas (mudança do schema, pede `db:push`).** A limpeza do encerramento técnico vira uma OS própria (tipo Limpeza) e "Encaixar preventiva" abre uma OS Preventiva ligada à corretiva (`work_orders.originWorkOrderId`). A OS ligada não tem relógio, não conta como carro parado, fica fora das contagens de OS e sai junto com a origem. Na Garagem, as tarefas da preventiva aparecem na linha do carro como P01, P02…; "Confirmar recebimento" e a caixinha B valem também para as peças delas.

**Verificação automatizada desta rodada.** `npx jest src/work-orders src/garage src/scheduling src/common` (apps/api): **11 suítes, 195 testes, 195 aprovados**, inclusive `work-orders.service.linked.spec.ts` (OS ligadas: encerramento, liberação conjunta, relógio), `garage.service.spec.ts`, `scheduling.service.seize.spec.ts` (encaixar preventiva) e `manual-work-order.spec.ts`.

**Roteiro de validação 2.0** (`docs/roteiro-validacao/roteiro.html` → `docs/Roteiro-de-Validacao-Modulo-PCM.pdf`, 47 páginas): blocos B17 (Garagem), B18 (OS ligadas), B19 (Limpeza) e B20 (avisos, ia.Transppass, chuva e trânsito); B1, B5, B6, B7 e B15 reescritos; B11 e B12 suspensos (telas pausadas), B13 e B14 opcionais; nova seção 5 "Validação dos indicadores" com 19 indicadores (fórmula como implementada, onde aparece, recálculo à mão e por SQL, tolerância, linha de OK/NOK) e o teste de não regressão das OS ligadas. PDF revisado em captura (sumário, B17, indicadores, não regressão, anexo A).

**Não exercitado nesta rodada (risco).** O percurso de interface dos blocos B17 a B19 contra a API real (não houve servidor no ar nesta rodada) e as capturas de tela do roteiro, que continuam as da versão 1.0. Achados de código registrados no roteiro para o cliente conferir: o cartão "Consumo eBUS" calcula kWh por km, mas o sufixo e a cor da variação podem estar tratando o número como km/kWh (seção 5, I16); o "Tempo parado por causa" soma trechos iniciados no período mesmo de OS ainda abertas, enquanto a dica fala em "OS liberadas" (I6); a tela antiga de "Mover na fila" com motivo não está mais no menu (roteiro, seção 9).

