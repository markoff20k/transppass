import { iaName } from '../common/brand';
import { INTERNAL_NOTE } from './tools/common';
import type Anthropic from '@anthropic-ai/sdk';
import type {
  IaCompleteRequest,
  IaCompleteResult,
  IaImageRequest,
  IaProvider,
  IaTurnRequest,
  IaTurnResult,
} from './ia-provider';

/**
 * Provedor simulado (IA_PROVIDER=fake): sem chave e sem custo, segue o mesmo
 * contrato do provedor real para a pipeline inteira ser exercitada —
 * escolhe uma ferramenta pela pergunta, recebe o resultado e redige uma
 * resposta curta a partir dele, em streaming. A resposta diz que é simulada.
 */
export class FakeProvider implements IaProvider {
  readonly kind = 'fake' as const;
  readonly model = 'simulado';
  private seq = 0;

  async turn(req: IaTurnRequest): Promise<IaTurnResult> {
    const last = req.messages[req.messages.length - 1];
    const results = toolResultsOf(last);
    if (results.length === 0) {
      const asked = textOf(last);
      // A consulta da rua que o servidor faz antes da resposta chega junto da pergunta: a resposta sai dela.
      const street = /<contexto_da_rua>([\s\S]*)<\/contexto_da_rua>/.exec(asked);
      if (street) {
        const text = streetAnswer(parseObj(street[1] as string));
        await stream(text, req.onText, req.signal);
        return { content: [{ type: 'text', text, citations: null }], stopReason: 'end_turn', usage: { input: 2600, output: 180, cacheRead: 900, cacheWrite: 0 } };
      }
      const question = asked;
      const pick = pickTool(question, req.tools);
      if (pick) {
        this.seq += 1;
        const block: Anthropic.ToolUseBlock = {
          type: 'tool_use',
          id: `toolu_fake_${Date.now()}_${this.seq}`,
          name: pick.name,
          input: pick.input,
          caller: { type: 'direct' },
        };
        return {
          content: [block],
          stopReason: 'tool_use',
          usage: { input: 1200, output: 40, cacheRead: 900, cacheWrite: 0 },
        };
      }
      const text = `Resposta de teste. Entendi a pergunta "${clip(question, 80)}", mas não sei responder a essa pergunta no modo de teste. Pergunte sobre MKBF, quebras, fila, OS, consumo, frota, preventivas ou o quadro do mês.`;
      await stream(text, req.onText, req.signal);
      return {
        content: [{ type: 'text', text, citations: null }],
        stopReason: 'end_turn',
        usage: { input: 1200, output: 60, cacheRead: 900, cacheWrite: 0 },
      };
    }
    const text = chatAnswer(results);
    await stream(text, req.onText, req.signal);
    return {
      content: [{ type: 'text', text, citations: null }],
      stopReason: 'end_turn',
      usage: { input: 2600, output: 180, cacheRead: 900, cacheWrite: 0 },
    };
  }

  /** O simulado não enxerga a foto: responde "sem leitura", no formato certo, e vale a leitura do celular. */
  async readImage(_req: IaImageRequest): Promise<IaCompleteResult> {
    return { text: JSON.stringify({ value: null, confidence: 'low' }), usage: { input: 1600, output: 20, cacheRead: 0, cacheWrite: 0 } };
  }

  async complete(req: IaCompleteRequest): Promise<IaCompleteResult> {
    const usage = { input: 1500, output: 200, cacheRead: 0, cacheWrite: 0 };
    // Indicadores do Dashboard: monta a leitura a partir dos próprios números dos cartões.
    const ind = req.prompt.match(/<indicadores>([\s\S]*?)<\/indicadores>/);
    if (ind) {
      const all = JSON.parse(ind[1] as string) as (FakeCard | FakeBurndown | FakeCompareCard | FakeFixedCard)[];
      // O burndown das preventivas vem em fatos próprios (sem value/previous): sai à parte, com a sua frase.
      const burndown = all.find(isBurndown);
      // O cartão no modo Comparar vem com os dois lados; o que o recorte deixou sem par, com "fixo".
      const compares = all.filter(isCompareCard);
      const cards = all.filter((c): c is FakeCard => !isBurndown(c) && !isCompareCard(c) && !('fixo' in c));
      // Os cartões grandes (MKBF, Disponibilidade) vêm primeiro, como na tela.
      const big = (k: string) => (k === 'mkbf' || k === 'availability' ? 0 : 1);
      const withData = cards.filter((c) => !c.neverHadData && (c.value !== null || !!c.semQuebraNoPeriodo)).sort((a, b) => big(a.kind) - big(b.kind));
      const items: { kind: string; tone: string; title: string; text: string }[] = [
        ...compares.map((c) => ({
          kind: c.kind,
          tone: compareReading(c).tone,
          title: `${shortName(c.indicador)}: ${c.modo.replace(/^Comparar: /, '')}`.slice(0, 90),
          text: `Leitura de teste: ${compareReading(c).text.replace(`${SIM} `, '')}`.slice(0, 400),
        })),
        ...withData.map((c) => ({
          kind: c.kind,
          tone: c.semQuebraNoPeriodo ? 'good' : fakeTone(c),
          title: `${shortName(c.indicator)}${c.scope && c.scope !== 'frota inteira' ? ` (${c.scope.replace(/^recorte da frota: /, '').replace(/ \(.*$/, '')})` : ''}: ${c.semQuebraNoPeriodo ? 'sem quebra' : (c.noCartao?.valor ?? fmt(c.value))}`.slice(0, 90),
          text: c.semQuebraNoPeriodo ? noBreakLine(c) : fakeLine(c),
        })),
      ].slice(0, burndown ? 4 : 5);
      // Mudança na forma de lançar: o fato vem pronto do sistema e vai primeiro, como na leitura real.
      for (const c of cards.filter((x) => x.mudancaNaFormaDeLancar?.length).reverse())
        items.unshift({
          kind: c.kind,
          tone: 'warn',
          title: `${shortName(c.indicator)}: mudou a forma de lançar`,
          text: `Leitura de teste: ${c.mudancaNaFormaDeLancar![0]}`,
        });
      // Chuva forte no pico: parte das perdidas tem causa externa provável (fato pronto do sistema).
      for (const c of cards.filter((x) => x.chuvaForteNoPico?.length))
        items.push({
          kind: c.kind,
          tone: 'info',
          title: `${shortName(c.indicator)}: chuva forte no horário de pico`,
          text: `Leitura de teste: ${c.chuvaForteNoPico![0]}`,
        });
      if (burndown)
        items.push({
          kind: burndown.kind,
          tone: burndownTone(burndown),
          title: burndownTitle(burndown),
          text: `Leitura de teste: ${burndownLine(burndown)}`,
        });
      const never = cards.filter((c) => c.neverHadData);
      if (never.length)
        items.push({
          kind: never[0]!.kind,
          tone: 'info',
          title: 'Indicadores ainda sem dados',
          text: 'Começam a contar quando o sistema for usado no dia a dia (OS liberada, triagem, inspeção).',
        });
      return {
        text: JSON.stringify({
          summary: `Leitura de teste: ${withData.length + compares.length + (burndown ? 1 : 0)} cartões com dado; os números abaixo vêm dos próprios cartões.`,
          items,
        }),
        usage,
      };
    }
    const pageData = req.prompt.match(/<pagina>([\s\S]*?)<\/pagina>/);
    if (pageData) {
      const d = JSON.parse(pageData[1] as string) as { dataThrough: string | null };
      const items = [
        {
          tone: 'info',
          title: 'Leitura de teste',
          text: `Os números desta página vão até ${d.dataThrough ?? 'hoje'}; fora do modo de teste, estes pontos são redigidos a partir deles.`,
        },
      ];
      return {
        text: JSON.stringify({
          summary:
            `Leitura de teste da página: a ${iaName()} resume aqui os mesmos dados que a tela mostra.`,
          items,
        }),
        usage,
      };
    }
    // Análise de impacto: os três pontos saem dos fatos que o prompt já traz escritos.
    const impact = req.prompt.match(/<impacto>([\s\S]*?)<\/impacto>/);
    if (impact) {
      const d = JSON.parse(impact[1] as string) as FakeImpact;
      const top = d.maioresPesos;
      const first = d.grupos[0];
      const items = [
        {
          tone: 'warn',
          title: `${top.carros} carros concentram ${top.parteDaPerda ?? top.parteDasQuebras}`,
          text: `Leitura de teste: os carros ${d.carros
            .slice(0, 5)
            .map((c) => c.carro)
            .join(', ')} são os de maior peso no período.`,
        },
        ...(first
          ? [
              {
                tone: 'info',
                title: `${first.carros} carros: ${first.grupo}`.slice(0, 100),
                text: `Leitura de teste: este grupo responde por ${first.parteDaPerda ?? first.parteDasQuebras} do total.`,
              },
            ]
          : []),
        ...(d.simulacao
          ? [{ tone: 'good', title: 'Ganho possível', text: `Leitura de teste: ${d.simulacao}.` }]
          : []),
      ];
      return {
        text: JSON.stringify({
          summary: `Leitura de teste: resultado de ${d.resultado} em ${d.periodo}; fora do modo de teste, este texto é redigido a partir dos mesmos números.`,
          items,
        }),
        usage,
      };
    }
    // Leituras dos cartões grandes: o modo Comparar, as preventivas e os defeitos, cada um com os seus fatos.
    const cmp = req.prompt.match(/<comparacao>([\s\S]*?)<\/comparacao>/);
    if (cmp) return { text: JSON.stringify(compareReading(JSON.parse(cmp[1] as string) as FakeCompare)), usage };
    const prev = req.prompt.match(/<preventivas>([\s\S]*?)<\/preventivas>/);
    if (prev) return { text: JSON.stringify(burndownReading(JSON.parse(prev[1] as string) as FakeBurndownCard)), usage };
    const defects = req.prompt.match(/<defeitos>([\s\S]*?)<\/defeitos>/);
    if (defects) return { text: JSON.stringify(defectsReading(JSON.parse(defects[1] as string) as FakeDefects)), usage };
    const cost = req.prompt.match(/<custo>([\s\S]*?)<\/custo>/);
    if (cost) return { text: JSON.stringify(costReading(JSON.parse(cost[1] as string) as FakeCost)), usage };
    // Ações recomendadas: devolve o texto das regras (já conferido), como a IA real devolveria redigido.
    // Plano do dia da oficina: devolve a frase do sistema, marcada como teste.
    const plano = req.prompt.match(/<plano-do-dia>([\s\S]*?)<\/plano-do-dia>/);
    if (plano) {
      const f = JSON.parse(plano[1] as string) as { fraseAtual: string };
      return { text: JSON.stringify({ frase: `Leitura de teste: ${f.fraseAtual}` }), usage };
    }
    const acoes = req.prompt.match(/<acoes>([\s\S]*?)<\/acoes>/);
    if (acoes) {
      const list = JSON.parse(acoes[1] as string) as { key: string; tituloAtual: string; motivoAtual: string }[];
      return { text: JSON.stringify({ acoes: list.map((x) => ({ key: x.key, titulo: x.tituloAtual, motivo: x.motivoAtual })) }), usage };
    }
    const crit = req.prompt.match(/<criticos>([\s\S]*?)<\/criticos>/);
    if (crit) return { text: JSON.stringify(criticalReading(JSON.parse(crit[1] as string) as FakeCritical)), usage };
    const card = req.prompt.match(/<cartao>([\s\S]*?)<\/cartao>/);
    if (card) {
      const c = JSON.parse(card[1] as string) as FakeCard;
      // De quem é o número (frota inteira, recorte ou carro) abre a frase, como na leitura real.
      const who = c.scope ? `${cap(c.scope)}. ` : '';
      const meta = c.noCartao?.meta && c.situacaoDaMeta ? ` ${cap(c.situacaoDaMeta)} (meta ${c.noCartao.meta}).` : c.meta != null && c.situacaoDaMeta ? ` ${cap(c.situacaoDaMeta)} (meta ${fmt(c.meta)}).` : '';
      // MKBF com diesel e elétrico: sem meta única, cada tecnologia contra a meta dela.
      const byTechnology = c.metaPorTecnologia?.tecnologias.length
        ? ` Sem meta única: ${c.metaPorTecnologia.tecnologias.map((t) => `${t.tecnologia} ${t.mkbf} (meta ${t.meta}${t.situacaoDaMeta ? `, ${t.situacaoDaMeta}` : ''})`).join('; ')}.`
        : '';
      const scopeNote = `${byTechnology}${c.avisoDoEscopo ? ` ${c.avisoDoEscopo}` : ''}`;
      // "Sem registro" só para o indicador sem dado em data nenhuma; período vazio é "sem dados para este período".
      // Rodou sem quebrar não é período vazio: é o resultado, com os km rodados.
      const text = c.mudancaNaFormaDeLancar?.length
        ? `${SIM} ${who}${c.mudancaNaFormaDeLancar[0]}`
        : c.neverHadData
          ? `${SIM} Sem dados para este período; o indicador passa a contar quando a oficina usar o sistema.`
          : c.semQuebraNoPeriodo
            ? `${SIM} ${who}${noBreakLine(c)}`
          : c.value === null
            ? `${SIM} ${who}${shortName(c.indicator)}: sem dados para este período.`
            : c.chuvaForteNoPico?.length
              ? `${SIM} ${who}${fakeLine(c)}${meta} ${c.chuvaForteNoPico[0]}`
              : `${SIM} ${who}${fakeLine(c)}${meta}${scopeNote}`;
      return {
        text: JSON.stringify({
          text,
          tone: c.mudancaNaFormaDeLancar?.length ? 'warn' : c.neverHadData ? 'info' : c.semQuebraNoPeriodo ? 'good' : cardTone(c),
        }),
        usage,
      };
    }
    // A leitura do mês: devolve as leituras de regra embutidas no prompt, reescritas com a marca de simulação.
    const m = req.prompt.match(/<dados>([\s\S]*?)<\/dados>/);
    let insights: unknown[] = [];
    let month = '';
    try {
      const data = m
        ? (JSON.parse(m[1] as string) as { month?: string; insights?: unknown[] } & FakeDay)
        : {};
      // A frase do dia usa a mesma marca <dados>, sem mês: sai da foto da garagem e, quando vêm, das preventivas.
      if (data.month === undefined && data.weekday !== undefined)
        return { text: JSON.stringify({ summary: dayLine(data) }), usage };
      insights = Array.isArray(data.insights) ? data.insights : [];
      month = data.month ?? '';
    } catch {
      insights = [];
    }
    const out = {
      summary: `Leitura de teste de ${month || 'mês'}: a ${iaName()} repete aqui o que as regras do sistema apuraram; fora do modo de teste, este parágrafo e os itens abaixo são redigidos a partir dos mesmos números.`,
      insights: insights.slice(0, 8),
    };
    return {
      text: JSON.stringify(out),
      usage: { input: 3000, output: 400, cacheRead: 0, cacheWrite: 0 },
    };
  }
}

// ---------------------------------------------------------------------------

function textOf(m: Anthropic.MessageParam | undefined): string {
  if (!m) return '';
  if (typeof m.content === 'string') return m.content;
  return m.content
    .map((b) => (b.type === 'text' ? b.text : ''))
    .join(' ')
    .trim();
}

function toolResultsOf(m: Anthropic.MessageParam | undefined): { name: string; content: string }[] {
  if (!m || m.role !== 'user' || typeof m.content === 'string') return [];
  return m.content.flatMap((b) => {
    if (b.type !== 'tool_result') return [];
    const content =
      typeof b.content === 'string'
        ? b.content
        : (b.content ?? []).map((c) => (c.type === 'text' ? c.text : '')).join('');
    // O nome da ferramenta viaja no próprio resultado (a API devolve JSON com "tool").
    let name = 'consulta';
    try {
      const parsed = JSON.parse(content) as { tool?: string };
      if (parsed.tool) name = parsed.tool;
    } catch {
      /* texto livre */
    }
    return [{ name, content }];
  });
}

interface FakeImpact {
  periodo: string;
  resultado: string;
  simulacao: string | null;
  grupos: { grupo: string; carros: number; parteDaPerda?: string; parteDasQuebras?: string }[];
  maioresPesos: { carros: number; parteDaPerda?: string; parteDasQuebras?: string };
  carros: { carro: string }[];
}

const today = () => new Date().toISOString().slice(0, 10);
const monthKey = () => today().slice(0, 7);
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);

/**
 * Escolha de ferramenta por palavras-chave, na ordem do mais específico para o mais geral. É o
 * roteiro do provedor simulado: usa os nomes e os parâmetros das ferramentas registradas hoje
 * (ia-tools.service.ts). Só escolhe ferramenta que veio na lista do pedido.
 */
export function pickTool(
  q: string,
  tools: Anthropic.Tool[],
): { name: string; input: Record<string, unknown> } | null {
  const has = (name: string) => tools.some((t) => t.name === name);
  const s = q.toLowerCase();
  const car =
    s.match(/\b(?:carro|prefixo|ônibus|onibus|veículo|veiculo)\s*(\d{2,5})\b/) ??
    // Número solto só é carro quando tem cara de prefixo do CCO (80xxx ou 81xxx): "2026" e "500 km" não são.
    s.match(/\b(8[01]\d{3})\b/);
  const carro = car ? { carro: car[1] } : {};
  const period = { de: `${monthKey()}-01`, ate: today() };
  const pick = (name: string, input: Record<string, unknown> = {}) => (has(name) ? { name, input } : null);
  const rules: [RegExp, () => { name: string; input: Record<string, unknown> } | null][] = [
    // "E se eu segurar o 81759...?": a simulação "e se", com o carro citado, por 7 h a partir de agora.
    [/\be se\b|simula[cç][aã]o|simular/, () => (car ? pick('simular_e_se', { acoes: [{ tipo: 'segurar', carros: [car[1]], horas: 7 }] }) : null)],
    // "O que eu faço agora?": as ações recomendadas da Preventiva.
    [/recomend|o que (?:eu )?(?:fa[cç]o|fazer)|qual a[cç][aã]o|que a[cç][oõ]es/, () => pick('acoes_recomendadas')],
    // A rua: chuva, trânsito, feriado e "o que aconteceu" pedem o contexto do período antes de qualquer leitura.
    [/chuva|chove|choveu|tr[âa]nsito|lentid[ãa]o|feriado|extraordin[áa]ri|at[íi]pic|causa externa|o que aconteceu|o que houve/, () => pick('contexto_da_rua', period)],
    [/at[ée] que dia|remessa|dados? at[ée]|cobertura dos dados/, () => pick('cobertura_dos_dados')],
    [/sobre o indicador/, () => pick('indicador', { tipo: indicatorOf(s), ...period, ...carro })],
    [/abastec|bomba|hod[ôo]metro digitad/, () => pick('abastecimentos_app', period)],
    [/consumo de pe[cç]a|vai faltar|o que comprar/, () => pick('consumo_pecas', period)],
    [/consumo|diesel|km\/l|litros|kwh|rendimento/, () => pick('consumo_por_dia', { energia: /el[ée]tric|kwh|energia/.test(s) ? 'eletrico' : 'diesel', ...period, ...carro })],
    [/custo|gast(?:o|amos|ou)|reais|r\$/, () => pick('custo_pecas', { ...period, ...carro })],
    [/estoque|almoxarifado|balc[ãa]o|ferramenta/, () => pick('almoxarifado')],
    [/plano de hoje|plano do dia|libera hoje/, () => pick('plano_de_hoje')],
    [/diagn[óo]stico|causa prov[áa]vel|o que costuma ser|que pe[cç]a separar/, () => pick('diagnostico_falha', { falha: clip(q.trim(), 150), ...carro })],
    [/defeitos? constatad|fam[íi]lias? de defeito/, () => pick('defeitos_constatados', period)],
    [/impacto|tiraram da disponibilidade|tirou da disponibilidade/, () => pick('impacto_disponibilidade', period)],
    [/\bpor (modelo|classe|lote|tecnologia)\b/, () => pick('ranking_grupos', { indicador: /quebra/.test(s) ? 'quebras' : /disponibilidade/.test(s) ? 'disponibilidade' : 'mkbf', por: s.match(/\bpor (modelo|classe|lote|tecnologia)\b/)?.[1] ?? 'lote', ...period })],
    [/dia aberto|o dia de ontem|no dia de hoje/, () => pick('dia_da_operacao', { data: today() })],
    [/reincident|voltando|voltou com a mesma/, () => pick('falhas_reincidentes', carro)],
    [/em risco|risco de quebrar|chance de quebrar/, () => pick('carros_em_risco', carro)],
    [/cr[íi]ticos?|onde atacar|piores carros/, () => pick('carros_criticos')],
    [/raio-?x|full scan|varredura/, () => (car ? pick('raio_x_carro', carro) : null)],
    // Preventivas: um carro, a aderência do plano, ou a lista da tolerância (a única fonte de "vencida").
    [/preventiv|revis[ãa]o|plano de manuten|burndown/, () => {
      if (car && /em dia|carro|prefixo/.test(s)) return pick('preventiva_carro', carro);
      if (/burndown|planejad\w*\s+(?:x|vs\.?|versus|e|contra)\s+executad|ader[êe]ncia|herdad/.test(s)) {
        // O lote vem pelo nome (E8, AR9) ou pelo começo do prefixo do carro (81, 80).
        const lot = s.match(/\blote\s*(80|81|e8|ar9)\b/i)?.[1]?.toLowerCase();
        const lote = lot === '81' ? 'E8' : lot === '80' ? 'AR9' : lot?.toUpperCase();
        return pick('preventivas_aderencia', lote ? { lote } : {}) ?? pick('preventivas_na_tolerancia');
      }
      return pick('preventivas_na_tolerancia', /vencid/.test(s) ? { faixa: 'vencida' } : {});
    }],
    [/checklist/, () => pick('checklist_diario', carro)],
    [/auditoria|5s\b/, () => pick('auditorias')],
    [/laborat[óo]rio|fornecedor|garantia/, () => pick('laboratorio_pecas')],
    [/componente|vida [úu]til/, () => pick('componentes', carro)],
    [/t[ée]cnico|mec[âa]nico|treinamento|alta tens[ãa]o|equipe/, () => pick('equipe_tecnica')],
    [/retrabalho|reprovad/, () => pick('retrabalho', period)],
    [/daily/, () => pick('quadro_daily')],
    [/tempo de resposta/, () => pick('tempo_de_resposta', period)],
    [/pend[êe]ncia|sininho|escalad/, () => (car ? pick('pendencias_do_carro', carro) : pick('pendencias_abertas'))],
    [/tempo parado|indisponibilidade/, () => pick('tempo_parado', { ...period, ...carro })],
    [/socorro|pam\b|reboque|guincho/, () => pick('socorros', { ...period, ...carro })],
    [/viagens? perdid/, () => pick('viagens_perdidas', { ...period, ...carro })],
    [/viagens?|linha \d/, () => pick('viagens', period)],
    [/ficha|hist[óo]rico/, () => pick('fichas_manutencao', carro)],
    [/\bfila\b|valeta|esperando/, () => pick('fila')],
    [/\bos\b|ordens? de servi[cç]o|atrasad/, () => pick('os_lista', /atrasad/.test(s) ? { soAtrasadas: true, ...carro } : carro)],
    [/triagem|sla|processo da oficina/, () => pick('indicadores_oficina', period)],
    [/quebra|evento|falha|defeito/, () => pick('eventos', { de: daysAgo(7), ate: today(), ...carro })],
    [/mkbf/, () => pick('mkbf_cartao', period)],
    [/dia a dia|por dia/, () => pick('serie_diaria', period)],
    [/quadro|m[êe]s|indicadores/, () => pick('quadro_mes', { mes: monthKey() })],
    [/disponibilidade/, () => pick('indicador', { tipo: 'disponibilidade', ...period })],
    [/carro|prefixo|ônibus|onibus|veículo|veiculo/, () => (car ? pick('carro', carro) : null)],
    [/frota|garagem|dispon[íi]vel|rodando|agora|bacalhau|gargalo/, () => pick('frota_agora')],
  ];
  for (const [re, make] of rules) {
    if (!re.test(s)) continue;
    const chosen = make();
    if (chosen) return chosen;
  }
  return pick('frota_agora');
}

/** O tipo do cartão citado em "Sobre o indicador X (...)" (o botão Perguntar mais). */
function indicatorOf(s: string): string {
  const map: [RegExp, string][] = [
    [/mkbf/, 'mkbf'],
    [/quebras/, 'quebras'],
    [/km rodad/, 'km_rodados'],
    [/frota apta/, 'frota_apta_na_saida'],
    [/disponibilidade/, 'disponibilidade'],
    [/viagens perdidas/, 'viagens_perdidas'],
    [/viagens cumpridas/, 'viagens_cumpridas'],
    [/tempo parado/, 'tempo_parado'],
    [/os liberadas/, 'os_liberadas'],
    [/os abertas/, 'os_abertas'],
    [/socorros/, 'socorros'],
    [/resolvidos na rua/, 'resolvidos_na_rua'],
    [/triagem/, 'sla_de_triagem'],
    [/retrabalho/, 'retrabalho'],
    [/el[ée]tric|ebus|kwh/, 'consumo_eletrico'],
    [/diesel|consumo/, 'consumo_diesel'],
    [/maiores falhas/, 'maiores_falhas'],
  ];
  return map.find(([re]) => re.test(s))?.[1] ?? 'mkbf';
}

function describe(json: string): string {
  try {
    const v = JSON.parse(json) as Record<string, unknown>;
    // O que é nota interna ou frase pronta da data não entra na descrição: a nota nunca vai ao usuário e a frase sai uma vez, no fim.
    const keys = Object.keys(v).filter((k) => k !== 'tool' && k !== 'fraseParaOUsuario' && !(typeof v[k] === 'string' && (v[k] as string).includes(INTERNAL_NOTE)));
    const parts = keys.slice(0, 6).map((k) => {
      const x = v[k];
      if (Array.isArray(x)) return `${k} (${x.length} itens)`;
      if (x && typeof x === 'object')
        return `${k} {${Object.keys(x as object)
          .slice(0, 5)
          .join(', ')}}`;
      return `${k} = ${String(x)}`;
    });
    return parts.join('; ');
  } catch {
    return clip(json, 160);
  }
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/**
 * A resposta simulada do chat no contrato dos blocos que o painel desenha:
 * um parágrafo curto, um bloco de números, um de barras ou de série, o próximo
 * passo e as perguntas de continuação. Os números saem do que as consultas
 * devolveram; quando o resultado não tem o bastante, a resposta diz isso, sem número de exemplo.
 */
function chatAnswer(results: { name: string; content: string }[]): string {
  const street = results.find((r) => r.name === 'contexto_da_rua');
  if (street) return streetAnswer(parseObj(street.content));
  const sim = results.map((r) => parseObj(r.content)).find((v) => typeof v?.blocoSimulacao === 'string');
  if (sim) return simulationAnswer(sim);
  const parsed = results.map((r) => parseObj(r.content));
  const consulted = results.map((r) => `${r.name} (${describe(r.content)})`).join('; ');
  const intro = `Resposta simulada (modo de teste), montada a partir das consultas: ${clip(consulted, 220)}. Fora do modo de teste, a ${iaName()} redige a leitura destes mesmos números.`;

  // Até quando há dado: só a frase da data que a consulta devolveu, uma vez, no fim do texto.
  const through = parsed.map((p) => p?.fraseParaOUsuario).find((x): x is string => typeof x === 'string' && x.trim() !== '');

  const nums = parsed.flatMap(numericLeaves).slice(0, 4);
  const numRows =
    nums.length >= 2
      ? nums.map((n) => `${cell(n.label)} | ${fmtBr(n.value)}`)
      : null;

  const bars = parsed.flatMap(categoryBars).slice(0, 6);
  const visual =
    bars.length >= 2
      ? ['```barras', 'titulo: O que as consultas devolveram', ...bars.map((b) => `${cell(b.label)} | ${fmtBr(b.value)}`), '```']
      : [];

  return [
    through ? `${intro} ${through}` : intro,
    '',
    // Sem número na consulta, a resposta simulada diz isso: nunca inventa número de exemplo.
    ...(numRows ? ['```numeros', ...numRows, '```'] : ['As consultas não devolveram número para mostrar aqui.']),
    '',
    ...visual,
    '',
    '```passo',
    'Abrir a tela correspondente e conferir os números com os dados reais, fora do modo de teste.',
    '```',
    '',
    '```perguntas',
    'Quais carros mais quebraram?',
    'Comparar E8 e AR9',
    '```',
  ].join('\n');
}

/**
 * A resposta simulada de simular_e_se: o bloco que o sistema montou, a comparação com a saída das
 * 4h quando vier, o passo e as perguntas. Nenhum número é escrito aqui.
 */
function simulationAnswer(v: Record<string, unknown>): string {
  const comparison = (v.comparacaoDepoisDaSaida ?? null) as { frase?: string } | null;
  return [
    `${SIM} O efeito no mês, pela simulação do sistema:`,
    '',
    String(v.blocoSimulacao),
    '',
    ...(comparison?.frase ? [comparison.frase, ''] : []),
    '```passo',
    'Programar a parada na Preventiva, se o efeito servir.',
    '```',
    '',
    '```perguntas',
    'E se for por 2 dias?',
    'Quais carros estão em risco?',
    '```',
  ].join('\n');
}

/**
 * A resposta simulada de contexto_da_rua: só o que a consulta devolveu (dias atípicos, cobertura
 * e o que o sistema não registra), sem número de exemplo. Nunca nega a chuva nem o trânsito.
 */
function streetAnswer(v: Record<string, unknown> | null): string {
  const resumo = (v?.resumo ?? {}) as { dias?: number; diasComChuvaMedida?: number; diasComTransitoMedido?: number; diasAtipicos?: { dia: string; motivos: string[] }[]; semDiaAtipico?: string };
  const cobertura = (v?.cobertura ?? {}) as { aviso?: string | null; chuva?: { ate?: string }; transito?: { ate?: string } };
  const br = (iso?: string) => (iso ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}` : 'sem dado');
  const atypical = resumo.diasAtipicos ?? [];
  const erro = typeof v?.erro === 'string' ? v.erro : null;
  const lines = [
    erro
      ? `${SIM} ${erro}`
      : `${SIM} O sistema mede a chuva na região da garagem e a lentidão do trânsito da CET: no período consultado, ${resumo.diasComChuvaMedida ?? 0} de ${resumo.dias ?? 0} dias têm chuva medida e ${resumo.diasComTransitoMedido ?? 0} têm trânsito medido (chuva gravada até ${br(cobertura.chuva?.ate)}, trânsito até ${br(cobertura.transito?.ate)}).`,
    atypical.length ? `Dias atípicos, do mais forte para o mais fraco: ${atypical.slice(0, 4).map((d) => `${br(d.dia)} (${d.motivos.join('; ')})`).join(' · ')}.` : (resumo.semDiaAtipico ?? ''),
    cobertura.aviso ?? '',
    'Greve, paralisação, obra e manifestação o sistema não registra.',
  ].filter(Boolean);
  return [
    lines.join(' '),
    '',
    '```passo',
    'Cruzar os dias atípicos com os piores dias do quadro do mês.',
    '```',
    '',
    '```perguntas',
    'Quais foram os piores dias de quebras do mês?',
    'Como ficaram as viagens perdidas nos dias de chuva forte?',
    '```',
  ].join('\n');
}

function parseObj(json: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(json) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Números soltos do resultado (topo e um nível abaixo), com o caminho como rótulo. */
function numericLeaves(v: Record<string, unknown> | null): { label: string; value: number }[] {
  if (!v) return [];
  const out: { label: string; value: number }[] = [];
  for (const [k, x] of Object.entries(v)) {
    if (k === 'tool') continue;
    if (typeof x === 'number' && Number.isFinite(x)) out.push({ label: k, value: x });
    else if (x && typeof x === 'object' && !Array.isArray(x))
      for (const [k2, y] of Object.entries(x as Record<string, unknown>))
        if (typeof y === 'number' && Number.isFinite(y)) out.push({ label: `${k} ${k2}`, value: y });
  }
  return out;
}

/** Barras: a primeira lista de objetos com um texto e um número; senão, o tamanho de cada lista. */
function categoryBars(v: Record<string, unknown> | null): { label: string; value: number }[] {
  if (!v) return [];
  const lists = Object.entries(v).filter((e): e is [string, unknown[]] => Array.isArray(e[1]));
  for (const [, list] of lists) {
    const rows = list.flatMap((item) => {
      if (!item || typeof item !== 'object') return [];
      const vals = Object.values(item as Record<string, unknown>);
      const label = vals.find((x): x is string => typeof x === 'string' && x.trim() !== '');
      const value = vals.find((x): x is number => typeof x === 'number' && Number.isFinite(x));
      return label !== undefined && value !== undefined ? [{ label, value }] : [];
    });
    if (rows.length >= 2) return rows;
  }
  return lists.map(([k, list]) => ({ label: k, value: list.length }));
}

/** Rótulo seguro para a célula do bloco: sem barra vertical, sem quebra de linha. */
const cell = (s: string) => clip(s.replace(/[|\r\n]+/g, ' ').trim(), 40);
const fmtBr = (v: number) => v.toLocaleString('pt-BR', { maximumFractionDigits: 1 });

async function stream(
  text: string,
  onText: (d: string) => void,
  signal?: AbortSignal,
): Promise<void> {
  for (let i = 0; i < text.length; i += 14) {
    if (signal?.aborted) return;
    onText(text.slice(i, i + 14));
    await new Promise((r) => setTimeout(r, 12));
  }
}

interface FakeCard {
  kind: string;
  indicator: string;
  value: number | null;
  previous: number | null;
  higherIsBetter: boolean;
  neverHadData: boolean;
  fellBack: boolean;
  used: { from: string; to: string };
  mudancaNaFormaDeLancar?: string[];
  chuvaForteNoPico?: string[];
  transitoPesadoNoPico?: string[];
  /** De quem é o número: "frota inteira", "recorte da frota: ...", "carro 81759". */
  scope?: string;
  meta?: number;
  situacaoDaMeta?: string | null;
  avisoDoEscopo?: string;
  /** Os números escritos como o cartão mostra (unidade, casas e sinal do cartão). */
  noCartao?: { valor: string; anterior: string | null; variacao: string; meta?: string; horasPorCarroDia?: string; metaHorasPorCarroDia?: string };
  /** MKBF de quem rodou sem quebrar: os km rodados, já escritos. */
  semQuebraNoPeriodo?: { kmRodados: string };
  /** MKBF de escopo com diesel e elétrico: o resultado de cada tecnologia contra a meta dela. */
  metaPorTecnologia?: { tecnologias: { tecnologia: string; mkbf: string; meta: string; situacaoDaMeta: string | null }[] };
}
const fmt = (v: number | null) =>
  v === null ? '—' : v.toLocaleString('pt-BR', { maximumFractionDigits: 1 });
/** O nome do indicador sem a explicação entre parênteses: o título da leitura tem limite de tamanho. */
const shortName = (indicator: string) => indicator.replace(/\s*\(.*$/, '');
function fakeTone(c: FakeCard): 'good' | 'bad' | 'info' {
  if (c.value === null || c.previous === null || c.previous === 0) return 'info';
  // Variação que o cartão mostra como 0,0% (traço neutro): nem melhora nem piora.
  if (Math.abs(((c.value - c.previous) / Math.abs(c.previous)) * 100) < 0.05) return 'info';
  return c.value > c.previous === c.higherIsBetter ? 'good' : 'bad';
}

/**
 * O tom da leitura de um cartão: com meta, a meta e a variação juntas (na meta e sem piora = good;
 * abaixo e sem melhora = bad; lados opostos = warn); sem meta, só a variação.
 */
function cardTone(c: FakeCard): 'good' | 'bad' | 'warn' | 'info' {
  const trend = fakeTone(c);
  // Sem meta única (MKBF com as duas tecnologias): com uma delas abaixo da meta, a leitura nunca é boa.
  if (c.metaPorTecnologia?.tecnologias.some((t) => t.situacaoDaMeta === 'abaixo da meta')) return trend === 'bad' ? 'bad' : 'warn';
  if (!c.situacaoDaMeta) return trend;
  if (c.situacaoDaMeta === 'na meta') return trend === 'bad' ? 'warn' : 'good';
  return trend === 'good' ? 'warn' : 'bad';
}

/** O cartão das preventivas como a leitura dos indicadores manda (burndownFacts): só o que a frase de teste usa. */
interface FakeBurndown {
  kind: 'preventiveBurndown';
  recorte?: { lote: string | null; frota?: string; pacote: string | null };
  fechado: boolean;
  aderenciaAteHoje?: number | null;
  aderencia?: number | null;
  meta: number;
  situacaoDaMeta: string | null;
  planejadas: number;
  executadas: number;
  atrasadas: number;
  herdadas: { emAberto: number; mes?: string; texto?: string };
  periodoDeVariosMeses?: string;
}
const isBurndown = (c: { kind: string }): c is FakeBurndown => c.kind === 'preventiveBurndown';
const burndownRate = (b: Pick<FakeBurndown, 'fechado' | 'aderencia' | 'aderenciaAteHoje'>) => (b.fechado ? b.aderencia : b.aderenciaAteHoje) ?? null;
const metaTone = (situacao: string | null | undefined): 'good' | 'warn' | 'bad' | 'info' =>
  situacao === 'na meta'
    ? 'good'
    : situacao === 'perto da meta'
      ? 'warn'
      : situacao === 'abaixo da meta'
        ? 'bad'
        : 'info';
const burndownTone = (b: FakeBurndown) => metaTone(b.situacaoDaMeta);
function burndownTitle(b: FakeBurndown): string {
  const rate = burndownRate(b);
  // Com recorte na tela, o título diz de que lote ou pacote é o número.
  const cut = [b.recorte?.frota ?? null, b.recorte?.lote ? `lote ${b.recorte.lote}` : null, b.recorte?.pacote ?? null]
    .filter(Boolean)
    .join(', ');
  const name = `Preventivas${cut ? ` (${cut})` : ''}${b.periodoDeVariosMeses ? `, ${b.periodoDeVariosMeses}` : ''}`;
  return rate === null
    ? `${name}: nenhuma janela venceu ainda`
    : `${name}: aderência ${pct1(rate)}${b.fechado ? '' : ' até hoje'} (meta ${fmt(b.meta)}%)`;
}
function burndownLine(b: FakeBurndown): string {
  const carried = b.herdadas.texto ?? `${int(b.herdadas.emAberto)} herdadas em aberto`;
  return `${int(b.executadas)} de ${int(b.planejadas)} preventivas ${b.periodoDeVariosMeses ? 'do período' : 'do mês'} executadas e ${int(b.atrasadas)} atrasadas; ${carried}${b.situacaoDaMeta ? `; ${b.situacaoDaMeta}` : ''}.`;
}

/** A frase do dia como o serviço manda: só o que a frase de teste usa. */
interface FakeDay {
  weekday?: string;
  fleet?: { total: number; ready: number };
  preventivas?: {
    aderenciaAteHoje: number | null;
    meta: number;
    situacaoDaMeta: string | null;
    atrasadas: number;
    herdadasEmAberto: number;
  };
}
function dayLine(d: FakeDay): string {
  const fleet = d.fleet
    ? `${d.fleet.ready} de ${d.fleet.total} carros prontos`
    : 'a foto da garagem como o Dashboard mostra';
  const p = d.preventivas;
  // As preventivas só entram quando pesam: abaixo da meta ou com janela vencida.
  const heavy =
    p && p.aderenciaAteHoje !== null && (p.situacaoDaMeta === 'abaixo da meta' || p.atrasadas > 0);
  const prev =
    p && heavy
      ? ` Preventivas do mês com aderência de ${fmt(p.aderenciaAteHoje)}% (meta ${fmt(p.meta)}%) e ${int(p.atrasadas)} atrasadas.`
      : '';
  return `Leitura de teste: ${fleet}.${prev}`;
}

/** Rodou sem quebrar: é o resultado do período, com os km rodados, nunca "sem dados". */
const noBreakLine = (c: FakeCard) =>
  `${shortName(c.indicator)}: sem quebra no período, ${c.semQuebraNoPeriodo!.kmRodados} rodados${c.fellBack ? `; dados até ${c.used.to.slice(8, 10)}/${c.used.to.slice(5, 7)}` : ''}.`;

function fakeLine(c: FakeCard): string {
  const n = c.noCartao;
  const through = c.fellBack ? `; dados até ${c.used.to.slice(8, 10)}/${c.used.to.slice(5, 7)}` : '';
  // Com os números escritos pelo sistema, a frase os copia: as mesmas casas, o mesmo sinal e a mesma unidade do cartão.
  if (n) {
    const hours = n.horasPorCarroDia ? ` Em horas: ${n.horasPorCarroDia}${n.metaHorasPorCarroDia ? `, meta ${n.metaHorasPorCarroDia}` : ''}.` : '';
    const vs = n.anterior === null || n.variacao.startsWith('sem ') ? n.variacao : `${n.variacao} contra o período anterior (${n.anterior})`;
    return `${shortName(c.indicator)} em ${n.valor}, ${vs}${through}.${hours}`;
  }
  const vs =
    c.previous === null || c.previous === 0 || c.value === null
      ? 'sem período anterior para comparar'
      : `${fakeDelta(((c.value - c.previous) / Math.abs(c.previous)) * 100)} contra o período anterior (${fmt(c.previous)})`;
  return `${shortName(c.indicator)} em ${fmt(c.value)}, ${vs}${through}.`;
}

/** Variação como o cartão escreve (formatDelta): sinal, uma casa abaixo de 10%, "0,0%" quando nula. */
function fakeDelta(value: number): string {
  const abs = Math.abs(value);
  const digits = abs < 9.95 ? 1 : 0;
  const text = abs.toLocaleString('pt-BR', { minimumFractionDigits: digits, maximumFractionDigits: digits });
  if (Number(text.replace(/\./g, '').replace(',', '.')) === 0) return '0,0%';
  return `${value > 0 ? '+' : '−'}${text}%`;
}
/** Percentual com uma casa, como o cartão das preventivas: "42,0%". */
const pct1 = (v: number) => `${v.toLocaleString('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 1 })}%`;
/** Inteiro com ponto de milhar, como o cartão: "2.692". */
const int = (n: number) => Math.round(n).toLocaleString('pt-BR');

// ---------------------------------------------------------------------------
// Leituras simuladas dos cartões grandes: o texto sai só dos fatos que o serviço montou.

/** Abertura de toda leitura simulada de cartão: a QA sabe que não é a redação de verdade. */
const SIM = 'Leitura simulada (modo de teste).';
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
type Tone = 'good' | 'bad' | 'warn' | 'info';

/** O modo Comparar como o serviço manda (compareFacts): só o que a frase de teste usa. */
interface FakeCompare {
  modo: string;
  recorteNosDoisLados?: string | null;
  comparacaoNoCartao: string;
  melhor: string | null;
  lados: { lado: string; valor?: string; variacao?: string; meta?: string; situacaoDaMeta?: string; semDados?: true; semQuebraNoPeriodo?: { kmRodados: string }; avisoDoPeriodo?: string; horasPorCarroDia?: string; metaHorasPorCarroDia?: string }[];
}
/** O cartão no modo Comparar dentro da leitura da seção: os fatos do Comparar com o kind e o nome do indicador. */
interface FakeCompareCard extends FakeCompare {
  kind: string;
  indicador: string;
}
/** O cartão cujo recorte já fixa um lado do par: não há o que comparar. */
interface FakeFixedCard {
  kind: string;
  fixo: string;
}
const isCompareCard = (c: object): c is FakeCompareCard => 'modo' in c && 'lados' in c;
function compareReading(c: FakeCompare): { text: string; tone: Tone } {
  const sides = c.lados.map((l) =>
    l.semQuebraNoPeriodo
      ? `${l.lado}: sem quebra no período, ${l.semQuebraNoPeriodo.kmRodados} rodados.`
      : l.semDados
        ? `${l.lado}: sem dados para este período.`
        : `${l.lado}: ${l.valor} (${l.variacao}${l.meta ? `; meta ${l.meta}, ${l.situacaoDaMeta}` : ''})${l.horasPorCarroDia ? `, ${l.horasPorCarroDia}${l.metaHorasPorCarroDia ? `, meta ${l.metaHorasPorCarroDia}` : ''}` : ''}${l.avisoDoPeriodo ? `; ${l.avisoDoPeriodo}` : ''}.`,
  );
  const withGoal = c.lados.filter((l) => l.situacaoDaMeta);
  const ok = withGoal.filter((l) => l.situacaoDaMeta === 'na meta').length;
  // Os dois abaixo da meta, mas os dois subindo (MKBF e disponibilidade: maior é melhor): atenção, não piora.
  const bothUp = withGoal.every((l) => l.variacao?.startsWith('+'));
  const tone: Tone = withGoal.length < 2 ? 'info' : ok === 2 ? 'good' : ok === 0 ? (bothUp ? 'warn' : 'bad') : 'warn';
  const cut = c.recorteNosDoisLados ? ` Recorte ${c.recorteNosDoisLados} nos dois lados.` : '';
  return { text: `${SIM} ${c.modo}.${cut} ${c.comparacaoNoCartao} ${sides.join(' ')}`, tone };
}

/** O cartão das preventivas como o serviço manda (burndownCardFacts): só o que a frase de teste usa. */
interface FakeBurndownCard extends FakeBurndown {
  recorte?: { lote: string | null; frota?: string; pacote: string | null };
  /** "frota inteira · pacote Inspeção — 5.000 km · nov/2026": de quem são os números, com o período. */
  escopo: string;
  executadasNoPrazo: number;
  executadasComAtraso: number;
  /** O que o cartão mostra como "Atrasadas". */
  atrasadas: number;
  herdadas: { emAberto: number; mes?: string; texto?: string };
  proximos7dias: number | null;
  atrasadasPorPacote: { pacote: string; atrasadas: number }[];
  atrasadasSemParadaProgramada: number;
  carrosMaisAlemDoLimite: { carro: string; pacote: string; kmAlemDoLimite: number }[];
}
function burndownReading(b: FakeBurndownCard): { text: string; tone: Tone } {
  const who = cap(b.escopo);
  if (b.planejadas === 0) return { text: `${SIM} ${who}: sem dados para este período.`, tone: 'info' };
  const rate = burndownRate(b);
  const head =
    rate === null
      ? 'nenhuma janela venceu ainda'
      : `aderência ${pct1(rate)}${b.fechado ? '' : ' até hoje'} (meta ${fmt(b.meta)}%), ${b.situacaoDaMeta ?? 'sem meta'}`;
  const done = `${int(b.executadas)} de ${int(b.planejadas)} executadas (${int(b.executadasNoPrazo)} no prazo, ${int(b.executadasComAtraso)} com atraso) e ${int(b.atrasadas)} atrasadas`;
  const carried = b.herdadas.texto ? ` ${cap(b.herdadas.texto)}.` : '';
  // Com um pacote escolhido, a lista por pacote vem vazia: o passo cita os carros e as sem parada.
  const steps = [
    b.atrasadasPorPacote[0] ? `${b.atrasadasPorPacote[0].pacote} concentra ${int(b.atrasadasPorPacote[0].atrasadas)} atrasadas` : null,
    b.carrosMaisAlemDoLimite.length ? `carros mais além do limite: ${b.carrosMaisAlemDoLimite.slice(0, 3).map((c) => c.carro).join(', ')}` : null,
    b.atrasadasSemParadaProgramada > 0 ? `${int(b.atrasadasSemParadaProgramada)} atrasadas sem parada programada` : null,
  ].filter(Boolean);
  const next = steps.length
    ? `Próximo passo: ${steps.join('; ')}.`
    : `Próximo passo: manter o ritmo${b.proximos7dias ? `; ${int(b.proximos7dias)} vencem nos próximos 7 dias` : ''}.`;
  return { text: `${SIM} ${who}: ${head}; ${done}.${carried} ${next}`, tone: rate === null ? 'info' : metaTone(b.situacaoDaMeta) };
}

/** O cartão do custo de manutenção como o serviço manda (costFacts): só o que a frase de teste usa. */
interface FakeCost {
  escopo: string;
  periodo: string;
  avisoDoPeriodo?: string;
  semDados?: string;
  fatiaDaPreventiva?: string | null;
  variacaoDaFatia?: string;
  periodoAnterior?: string;
  preventiva?: { valor: string; porKm?: string };
  corretiva?: { valor: string; porKm?: string };
  ondeACorretivaMaisGasta?: { grupo: string; fatiaDaCorretiva: string }[];
}
function costReading(d: FakeCost): { text: string; tone: Tone } {
  const who = cap(d.escopo);
  if (d.semDados || !d.preventiva || !d.corretiva) return { text: `${SIM} ${who}: sem dados para este período.`, tone: 'info' };
  const notice = d.avisoDoPeriodo ? ` ${cap(d.avisoDoPeriodo)}.` : '';
  const side = (name: string, s: { valor: string; porKm?: string }) => `${name} ${s.valor}${s.porKm ? ` (${s.porKm})` : ''}`;
  const top = (d.ondeACorretivaMaisGasta ?? []).slice(0, 3).map((c) => `${c.grupo} (${c.fatiaDaCorretiva})`);
  const delta = d.variacaoDaFatia ?? '';
  const pts = Number(delta.replace('−', '-').replace(' pp', '').replace(',', '.'));
  const tone: Tone = Number.isFinite(pts) && pts >= 2 ? 'good' : Number.isFinite(pts) && pts <= -2 ? 'bad' : 'info';
  return {
    text: `${SIM}${notice} ${who}, ${d.periodo}: ${d.fatiaDaPreventiva ?? '—'} do custo de peças foi para a preventiva (${delta} contra ${d.periodoAnterior ?? 'o período anterior'}). ${side('Preventiva', d.preventiva)}; ${side('corretiva', d.corretiva)}.${top.length ? ` Próximo passo: olhar ${top.join(', ')}.` : ''}`,
    tone,
  };
}

/** O cartão dos defeitos como o serviço manda (defectsFacts): só o que a frase de teste usa. */
interface FakeDefectFamily {
  familia: string;
  fichas: number;
  antes: number;
  variacao: string;
  carrosQueMaisRepetem: string[];
  aMais?: number;
}
interface FakeDefects {
  escopo: string;
  recorte?: string;
  periodo: string;
  avisoDoPeriodo?: string;
  periodoAnterior: string;
  fichasComDefeito: number;
  fichasComDefeitoAntes: number;
  variacao: string;
  familias: number;
  maioresFamilias: FakeDefectFamily[];
  queMaisCresceram: FakeDefectFamily[];
  familiasNovas: FakeDefectFamily[];
  semDefeito: { fichas: number };
  semCodigo: number;
}
function defectsReading(d: FakeDefects): { text: string; tone: Tone } {
  const who = `${cap(d.escopo)}${d.recorte ? `, recorte ${d.recorte}` : ''}`;
  if (d.fichasComDefeito === 0) return { text: `${SIM} ${who}: sem dados para este período.`, tone: 'info' };
  // O período recuou: diz só até quando há dado, como o cartão.
  const notice = d.avisoDoPeriodo ? ` ${cap(d.avisoDoPeriodo)}.` : '';
  const grew = d.queMaisCresceram[0];
  const top = grew ?? d.familiasNovas[0] ?? d.maioresFamilias[0];
  const families = grew
    ? `Mais cresceu: ${grew.familia}, de ${int(grew.antes)} para ${int(grew.fichas)} fichas (${grew.variacao}).`
    : top
      ? `Maior família: ${top.familia}, com ${int(top.fichas)} fichas.`
      : '';
  const out = [d.semDefeito.fichas > 0 ? `${int(d.semDefeito.fichas)} fichas sem defeito ficam fora do total` : null, d.semCodigo > 0 ? `${int(d.semCodigo)} sem código de defeito` : null].filter(Boolean);
  const next = top ? ` Próximo passo: olhar ${top.familia}${top.carrosQueMaisRepetem.length ? ` nos carros ${top.carrosQueMaisRepetem.join(', ')}` : ''}.` : '';
  const change = d.fichasComDefeitoAntes > 0 ? (d.fichasComDefeito - d.fichasComDefeitoAntes) / d.fichasComDefeitoAntes : 0;
  const tone: Tone = change >= 0.05 ? 'bad' : change <= -0.05 ? 'good' : grew ? 'warn' : 'info';
  return {
    text: `${SIM}${notice} ${who}, ${d.periodo}: ${int(d.fichasComDefeito)} fichas com defeito (${d.variacao} contra ${d.periodoAnterior}) em ${int(d.familias)} famílias. ${families}${out.length ? ` ${cap(out.join('; '))}.` : ''}${next}`,
    tone,
  };
}

/** O cartão Carros críticos como o serviço manda (criticalOut): só o que a frase de teste usa. */
interface FakeCritical {
  escopo: string;
  aviso?: string;
  recorte?: { carrosQueRodaram: number };
  concentracao?: { carros: number; fatiaDoCustoCorretivo: string | null; fatiaDasQuebras: string | null };
  carros?: { carro: string; motivoPrincipal: string; quebras: number; custoCorretivo: string }[];
}

function criticalReading(d: FakeCritical): { text: string; tone: Tone } {
  const who = cap(d.escopo);
  if (d.aviso || !d.concentracao || !d.carros?.length) return { text: `${SIM} ${who}: sem dados para este período.`, tone: 'info' };
  const c = d.concentracao;
  const first = d.carros.slice(0, 2).map((x) => `${x.carro} (${x.motivoPrincipal}: ${x.quebras} quebras, ${x.custoCorretivo})`);
  return {
    text: `${SIM} ${who}: ${c.carros} carros concentram ${c.fatiaDoCustoCorretivo ?? '—'} do custo corretivo de peças e ${c.fatiaDasQuebras ?? '—'} das quebras (${d.recorte?.carrosQueRodaram ?? 0} carros rodaram). Lideram ${first.join(' e ')}. Próximo passo: abrir o raio-x do ${d.carros[0]?.carro}.`,
    tone: 'info',
  };
}
