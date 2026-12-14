import type Anthropic from '@anthropic-ai/sdk';
import type {
  IaCompleteRequest,
  IaCompleteResult,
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
      const question = textOf(last);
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
      const text = `Resposta de teste. Entendi a pergunta "${clip(question, 80)}", mas nenhuma das ferramentas do agente se aplica a ela. Pergunte sobre MKBF, quebras, fila, OS, consumo, frota, preventivas ou o quadro do mês.`;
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

  async complete(req: IaCompleteRequest): Promise<IaCompleteResult> {
    const usage = { input: 1500, output: 200, cacheRead: 0, cacheWrite: 0 };
    // Indicadores do Dashboard: monta a leitura a partir dos próprios números dos cartões.
    const ind = req.prompt.match(/<indicadores>([\s\S]*?)<\/indicadores>/);
    if (ind) {
      const all = JSON.parse(ind[1] as string) as (FakeCard | FakeBurndown)[];
      // O burndown das preventivas vem em fatos próprios (sem value/previous): sai à parte, com a sua frase.
      const burndown = all.find(isBurndown);
      const cards = all.filter((c): c is FakeCard => !isBurndown(c));
      const withData = cards.filter((c) => !c.neverHadData && c.value !== null);
      const items: { kind: string; tone: string; title: string; text: string }[] = withData
        .slice(0, burndown ? 4 : 5)
        .map((c) => ({
          kind: c.kind,
          tone: fakeTone(c),
          title: `${shortName(c.indicator)}: ${fmt(c.value)}`,
          text: fakeLine(c),
        }));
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
          title: `${never.length} indicador(es) ainda sem registro`,
          text: 'Começam a contar quando o sistema for usado no dia a dia (OS liberada, triagem, inspeção).',
        });
      return {
        text: JSON.stringify({
          summary: `Leitura de teste: ${withData.length + (burndown ? 1 : 0)} cartões com dado; os números abaixo vêm dos próprios cartões.`,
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
            'Leitura de teste da página: a ia.Transppass resume aqui os mesmos dados que a tela mostra.',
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
    const card = req.prompt.match(/<cartao>([\s\S]*?)<\/cartao>/);
    if (card) {
      const c = JSON.parse(card[1] as string) as FakeCard;
      // "Sem registro" só para o indicador sem dado em data nenhuma; período vazio é "sem dados para este período".
      const text = c.mudancaNaFormaDeLancar?.length
        ? `Leitura de teste: ${c.mudancaNaFormaDeLancar[0]}`
        : c.neverHadData
          ? `Leitura de teste: ${c.indicator} ainda não tem registro no sistema; começa a contar com o uso do fluxo.`
          : c.value === null
            ? `Leitura de teste: ${c.indicator} sem dados para este período.`
            : c.chuvaForteNoPico?.length
              ? `Leitura de teste: ${fakeLine(c)} ${c.chuvaForteNoPico[0]}`
              : `Leitura de teste: ${fakeLine(c)}`;
      return {
        text: JSON.stringify({
          text,
          tone: c.mudancaNaFormaDeLancar?.length ? 'warn' : c.neverHadData ? 'info' : fakeTone(c),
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
      summary: `Leitura de teste de ${month || 'mês'}: a ia.Transppass repete aqui o que as regras do sistema apuraram; fora do modo de teste, este parágrafo e os itens abaixo são redigidos a partir dos mesmos números.`,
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

/** Escolha de ferramenta por palavras-chave, na ordem do mais específico para o mais geral. */
function pickTool(
  q: string,
  tools: Anthropic.Tool[],
): { name: string; input: Record<string, unknown> } | null {
  const has = (name: string) => tools.some((t) => t.name === name);
  const s = q.toLowerCase();
  const car =
    s.match(/\b(?:carro|prefixo|ônibus|onibus|veículo|veiculo)\s*(\d{3,5})\b/) ??
    s.match(/\b(\d{3,5})\b/);
  if (/consumo|diesel|km\/l|litros|kwh|rendimento/.test(s) && has('consumo_frota')) {
    return {
      name: 'consumo_frota',
      input: {
        energy: /el[ée]tric|kwh|energia/.test(s) ? 'EBUS' : 'DIESEL',
        from: `${monthKey()}-01`,
        to: today(),
      },
    };
  }
  if (car && has('carro') && /carro|prefixo|ônibus|onibus|veículo|veiculo/.test(s))
    return { name: 'carro', input: { code: car[1] } };
  if (/tempo de resposta|pend[êe]ncia|escalad|prazo estourado/.test(s) && has('tempo_de_resposta'))
    return { name: 'tempo_de_resposta', input: { from: `${monthKey()}-01`, to: today() } };
  if (/\bfila\b|valeta|esperando/.test(s) && has('fila')) return { name: 'fila', input: {} };
  if (/\bos\b|ordens? de servi[cç]o|atrasad/.test(s) && has('os_lista'))
    return { name: 'os_lista', input: { onlyOpen: true } };
  // Antes da regra geral de preventivas: aderência, burndown e planejadas x executadas são do plano do mês.
  if (
    /burndown|planejad\w*\s+(?:x|vs\.?|versus|e|contra)\s+executad|ader[êe]ncia\b.*preventiv|preventiv.*\bader[êe]ncia/.test(
      s,
    ) &&
    has('aderencia_preventivas')
  ) {
    // O lote vem pelo nome (E8, AR9) ou pelo começo do prefixo do carro (81, 80).
    const lot = s.match(/\blote\s*(80|81|e8|ar9)\b/i)?.[1]?.toLowerCase();
    const code = lot === 'e8' ? '81' : lot === 'ar9' ? '80' : lot;
    return { name: 'aderencia_preventivas', input: code ? { lote: code } : {} };
  }
  if (/preventiv|revis[ãa]o|plano de manuten/.test(s) && has('preventivas'))
    return { name: 'preventivas', input: {} };
  if (
    /oficina|retrabalho|triagem|sla|indisponibilidade|tempo parado/.test(s) &&
    has('indicadores_oficina')
  ) {
    return { name: 'indicadores_oficina', input: { from: `${monthKey()}-01`, to: today() } };
  }
  if (/quebra|evento|socorro|falha|defeito/.test(s) && has('eventos'))
    return { name: 'eventos', input: { from: daysAgo(7), to: today() } };
  if (/mkbf|quadro|m[êe]s|indicador/.test(s) && has('quadro_mes'))
    return { name: 'quadro_mes', input: { month: monthKey() } };
  if (/frota|garagem|dispon[íi]vel|rodando|agora/.test(s) && has('frota_resumo'))
    return { name: 'frota_resumo', input: {} };
  if (has('frota_resumo')) return { name: 'frota_resumo', input: {} };
  return null;
}

function describe(json: string): string {
  try {
    const v = JSON.parse(json) as Record<string, unknown>;
    const keys = Object.keys(v).filter((k) => k !== 'tool');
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
 * devolveram; quando o resultado não tem o bastante, entram exemplos coerentes.
 */
function chatAnswer(results: { name: string; content: string }[]): string {
  const parsed = results.map((r) => parseObj(r.content));
  const consulted = results.map((r) => `${r.name} (${describe(r.content)})`).join('; ');
  const intro = `Resposta simulada (modo de teste), montada a partir das consultas: ${clip(consulted, 220)}. Fora do modo de teste, a ia.Transppass redige a leitura destes mesmos números.`;

  const nums = parsed.flatMap(numericLeaves).slice(0, 4);
  const numRows =
    nums.length >= 2
      ? nums.map((n) => `${cell(n.label)} | ${fmtBr(n.value)}`)
      : ['Km rodados | 644 mil | −3% | neutro', 'Quebras | 275 | +61% | ruim', 'MKBF | 2.342 km | −40% | ruim'];

  const bars = parsed.flatMap(categoryBars).slice(0, 6);
  const visual =
    bars.length >= 2
      ? ['```barras', 'titulo: O que as consultas devolveram', ...bars.map((b) => `${cell(b.label)} | ${fmtBr(b.value)}`), '```']
      : [
          '```serie',
          'titulo: MKBF por dia, em km (exemplo)',
          'meta: 4000',
          '01/12 | 3900',
          '02/12 | 3950',
          '03/12 | 4120',
          '04/12 | 3780',
          '05/12 | 4060',
          '```',
        ];

  return [
    intro,
    '',
    '```numeros',
    ...numRows,
    '```',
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
}
const fmt = (v: number | null) =>
  v === null ? '—' : v.toLocaleString('pt-BR', { maximumFractionDigits: 1 });
/** O nome do indicador sem a explicação entre parênteses: o título da leitura tem limite de tamanho. */
const shortName = (indicator: string) => indicator.replace(/\s*\(.*$/, '');
function fakeTone(c: FakeCard): 'good' | 'bad' | 'info' {
  if (c.value === null || c.previous === null || c.previous === 0) return 'info';
  return c.value > c.previous === c.higherIsBetter ? 'good' : 'bad';
}

/** O cartão das preventivas como a leitura dos indicadores manda (burndownFacts): só o que a frase de teste usa. */
interface FakeBurndown {
  kind: 'preventiveBurndown';
  recorte?: { lote: string | null; pacote: string | null };
  fechado: boolean;
  aderenciaAteHoje?: number | null;
  aderencia?: number | null;
  meta: number;
  situacaoDaMeta: string | null;
  planejadas: number;
  executadas: number;
  vencidas: number;
  herdadas: { emAberto: number; mes?: string };
}
const isBurndown = (c: { kind: string }): c is FakeBurndown => c.kind === 'preventiveBurndown';
const burndownRate = (b: FakeBurndown) => (b.fechado ? b.aderencia : b.aderenciaAteHoje) ?? null;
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
  const cut = [b.recorte?.lote ? `lote ${b.recorte.lote}` : null, b.recorte?.pacote ?? null]
    .filter(Boolean)
    .join(', ');
  const name = cut ? `Preventivas (${cut})` : 'Preventivas';
  return rate === null
    ? `${name}: nenhuma janela venceu ainda`
    : `${name}: aderência ${fmt(rate)}%${b.fechado ? '' : ' até hoje'} (meta ${fmt(b.meta)}%)`;
}
function burndownLine(b: FakeBurndown): string {
  return `${b.executadas} de ${b.planejadas} preventivas do mês executadas, ${b.vencidas} vencidas e ${b.herdadas.emAberto} herdadas em aberto${b.herdadas.mes ? ` em ${b.herdadas.mes}` : ''}${b.situacaoDaMeta ? `; ${b.situacaoDaMeta}` : ''}.`;
}

/** A frase do dia como o serviço manda: só o que a frase de teste usa. */
interface FakeDay {
  weekday?: string;
  fleet?: { total: number; ready: number };
  preventivas?: {
    aderenciaAteHoje: number | null;
    meta: number;
    situacaoDaMeta: string | null;
    vencidas: number;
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
    p && p.aderenciaAteHoje !== null && (p.situacaoDaMeta === 'abaixo da meta' || p.vencidas > 0);
  const prev =
    p && heavy
      ? ` Preventivas do mês com aderência de ${fmt(p.aderenciaAteHoje)}% (meta ${fmt(p.meta)}%) e ${p.vencidas} vencidas.`
      : '';
  return `Leitura de teste: ${fleet}.${prev}`;
}

function fakeLine(c: FakeCard): string {
  const vs =
    c.previous === null || c.previous === 0 || c.value === null
      ? 'sem período anterior para comparar'
      : `${(((c.value - c.previous) / Math.abs(c.previous)) * 100).toLocaleString('pt-BR', { maximumFractionDigits: 1 })}% contra o período anterior (${fmt(c.previous)})`;
  return `${shortName(c.indicator)} em ${fmt(c.value)}, ${vs}${c.fellBack ? `; dados até ${c.used.to.slice(8, 10)}/${c.used.to.slice(5, 7)}` : ''}.`;
}
