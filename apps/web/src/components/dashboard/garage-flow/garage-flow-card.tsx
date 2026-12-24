import { Fragment, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { RefreshCw, X } from 'lucide-react';
import {
  GARAGE_FLOW_STAGES,
  GARAGE_FLOW_TONE,
  garageFlowDeferred,
  garageFlowDistribution,
  garageFlowDuration,
  garageFlowReading,
  garageFlowRunningPct,
  garageFlowStageLine,
  litGarageFlowChannels,
  type GarageFlow,
  type GarageFlowChannel,
  type GarageFlowStage,
  type GarageFlowStageKey,
  type GarageFlowTone,
} from '@app/shared';
import { ApiError } from '@/lib/api-client';
import { formatNumber } from '@/lib/format';
import { formatDelta } from '@/lib/figures';
import { useI18n } from '@/i18n/i18n.context';
import { CollapsibleCard } from '@/components/ui/collapsible-card';
import { LiveBadge } from '@/components/ui/live-badge';
import { RefreshVeil } from '@/components/ui/refresh-veil';
import { CarCode } from '@/components/ui/car-code';
import { drawFlow, type FlowNodeId } from './flow-draw';
import { useGarageFlow } from './use-garage-flow';
import './garage-flow.css';

/**
 * Fluxo da garagem agora (Dashboard, seção Agora): painel sinóptico do caminho real de um carro
 * fora da rua. O anel diz quanto da frota está em operação; cada peça é uma etapa com o número
 * de carros nela neste instante; os canais mostram por onde há carro passando; o gargalo (a etapa
 * que mais segura carro, escolhida pela API) pulsa em roxo.
 *
 * O sistema conta (GET /dashboard/flow) e a tela desenha: nada aqui é calculado pela IA.
 *  - mouse parado (ou foco de teclado) numa etapa abre o quadro com os carros dela e o botão que
 *    leva à tela de trabalho; o quadro fica aberto enquanto o mouse vai até ele;
 *  - o "i" explica a etapa;
 *  - Esc e mouse fora fecham; Enter ou Espaço abrem o quadro e levam o foco ao botão.
 *
 * Atualização ao vivo: a consulta entra na invalidação geral dos avisos do servidor (lib/live.ts)
 * e ainda repete a cada minuto. Dado novo troca os números sem fechar o quadro aberto.
 */

/** A tela de trabalho de cada etapa. */
const STAGE_ROUTE: Record<GarageFlowStageKey, string> = {
  triage: '/triagem',
  field: '/socorro',
  queue: '/fila?aba=garagem',
  shop: '/fila?aba=garagem',
  inspection: '/fila?aba=garagem',
  release: '/fila?aba=garagem',
  cleaning: '/limpeza',
  part: '/estoque',
};

/** Onde cada peça fica na grade de 43 colunas do painel. */
const STAGE_CELL: Record<GarageFlowStageKey, { column: string; row: string; band: '' | 'is-t' | 'is-m' | 'is-b' }> = {
  triage: { column: '9 / 14', row: '1', band: '' },
  field: { column: '17 / 22', row: '1', band: '' },
  inspection: { column: '32 / 37', row: '2', band: 'is-t' },
  queue: { column: '17 / 22', row: '3', band: 'is-m' },
  shop: { column: '25 / 30', row: '3', band: 'is-m' },
  release: { column: '39 / 44', row: '3', band: 'is-m' },
  cleaning: { column: '32 / 37', row: '4', band: 'is-b' },
  part: { column: '21 / 26', row: '4', band: 'is-b' },
};

const TONE_ATTR: Record<GarageFlowTone, 'wait' | 'blue' | 'amber' | 'green'> = { waiting: 'wait', working: 'blue', stopped: 'amber', ready: 'green' };
/** A cor do fluido que sai e chega de cada etapa (a espera usa um cinza que se lê dentro do sulco). */
const TONE_FLUID: Record<GarageFlowTone, string> = {
  waiting: 'var(--gfx-flow-wait)',
  working: 'var(--color-state-working)',
  stopped: 'var(--color-state-stopped)',
  ready: 'var(--color-state-running)',
};
const TONE_DOT: Record<GarageFlowTone, string> = {
  waiting: 'var(--gfx-wait)',
  working: 'var(--color-state-working)',
  stopped: 'var(--color-state-stopped)',
  ready: 'var(--color-state-running)',
};
const NECK_TONE = 'var(--color-pending-solid)';
/** A cor do tubo do anel (e do fluido que sai e chega nele): verde na meta, âmbar perto dela, vermelho longe. */
const RING_FLUID = { good: 'var(--color-state-running)', warn: 'var(--color-warning)', danger: 'var(--color-danger)' } as const;

const EMPTY_STAGE = (key: GarageFlowStageKey): GarageFlowStage => ({ key, count: 0, late: 0, oldestMinutes: null, maxLateMinutes: null, cars: [] });
/** O desenho antes do primeiro dado: as peças no lugar, sem número. */
const EMPTY_FLOW: GarageFlow = {
  generatedAt: '',
  fleet: 0,
  running: 0,
  out: 0,
  runningWithOpenOrder: { count: 0, deferred: 0, cars: [] },
  releasedToday: 0,
  stages: Object.fromEntries(GARAGE_FLOW_STAGES.map((k) => [k, EMPTY_STAGE(k)])) as Record<GarageFlowStageKey, GarageFlowStage>,
  bottleneck: null,
};

/** Altura da lista de carros do quadro (a mesma do CSS) e o mínimo quando a janela é baixa: passou disso, rola. */
const LIST_MAX = 200;
const LIST_MIN = 72;

const fill = (text: string, values: Record<string, string | number>) => text.replace(/\{(\w+)\}/g, (_, key: string) => String(values[key] ?? ''));
const clamp = (v: number, min: number, max: number) => Math.min(Math.max(v, min), Math.max(min, max));
/** O número não se separa da palavra que ele conta ("7 carros", "14 dias"): a linha quebra em outro ponto. */
const keepCount = (text: string) => text.replace(/(\d) (?=\p{L})/gu, '$1\u00a0');

/** Texto do dicionário com o tempo ({t}) em destaque. */
function withTime(template: string, values: Record<string, string | number>, time: string): ReactNode {
  const [before, after] = fill(template.replace('{t}', '\u0000'), values).split('\u0000');
  if (after === undefined) return before;
  return (
    <>
      {before}
      <em>{time}</em>
      {after}
    </>
  );
}

/**
 * Até onde o cabeçalho preso da página cobre a janela (barra do topo + subcabeçalho que gruda ao
 * rolar): o quadro e o tooltip nunca abrem para cima por baixo dele.
 */
function stickyBottom(): number {
  const header = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--shell-header-h')) || 0;
  let bottom = header;
  document.querySelectorAll('.subheader').forEach((el) => {
    const r = el.getBoundingClientRect();
    if (r.height > 0 && r.top <= header + 1) bottom = Math.max(bottom, r.bottom);
  });
  return bottom;
}

type TipTarget = { kind: 'stage'; key: GarageFlowStageKey } | { kind: 'ring' } | { kind: 'out' };
interface PopPlace {
  left: number;
  top: number;
  down: boolean;
  ax: number;
  bridge: number;
  /** Altura da lista de carros quando o quadro inteiro não cabe na janela; nulo = a altura normal. */
  list: number | null;
}
interface TipPlace {
  left: number;
  top: number;
  mode: '' | 'is-up' | 'is-side';
  ax: number;
  ay: number;
}

interface CardProps {
  /** Alça de arrastar do SortableCards. */
  grip?: ReactNode;
  /** Meta do "em operação agora", em %. */
  target: number;
  /** Variação do "em operação agora" contra 7 dias atrás, em pontos percentuais (da consulta principal do Dashboard). */
  delta?: number | null;
  /** A página já avisa que a atualização falhou: o cartão não repete o aviso. */
  pageStale?: boolean;
}

export function GarageFlowCard({ grip, target, delta, pageStale }: CardProps) {
  const { t } = useI18n();
  return (
    <CollapsibleCard
      id="dash.flow"
      grip={grip}
      className="dash-hero dash-glass gfx-card"
      headClassName="gfx-head"
      label={t.dash.flowTitle}
      head={
        <>
          <div>
            <h3>
              {t.dash.flowTitle} <LiveBadge />
            </h3>
            <span className="chart__hint">{t.dash.flowHint}</span>
          </div>
          <ul className="gfx-legend" aria-label={t.dash.flowLegendLabel}>
            <li style={{ '--c': 'var(--color-state-waiting)' } as CSSProperties}>{t.dash.flowLegend.waiting}</li>
            <li style={{ '--c': 'var(--color-state-working)' } as CSSProperties}>{t.dash.flowLegend.working}</li>
            <li style={{ '--c': 'var(--color-state-stopped)' } as CSSProperties}>{t.dash.flowLegend.stopped}</li>
            <li style={{ '--c': 'var(--color-state-running)' } as CSSProperties}>{t.dash.flowLegend.ready}</li>
            <li style={{ '--c': NECK_TONE } as CSSProperties}>{t.dash.flowLegend.late}</li>
            <li className="is-empty">{t.dash.flowLegend.empty}</li>
          </ul>
        </>
      }
    >
      <GarageFlowPanel target={target} delta={delta} pageStale={pageStale} />
    </CollapsibleCard>
  );
}

function GarageFlowPanel({ target, delta, pageStale }: Pick<CardProps, 'target' | 'delta' | 'pageStale'>) {
  const { t } = useI18n();
  const f = t.dash.flowChart;
  const uid = useId().replace(/[^a-zA-Z0-9]/g, '');
  const { data, isError, error, refetch, isFetching } = useGarageFlow();

  const loading = !data;
  const flow = data ?? EMPTY_FLOW;
  // A resposta já chega conferida (normalizeGarageFlow): gargalo só é etapa conhecida e com carro.
  const neck = flow.bottleneck;
  const pct = garageFlowRunningPct(flow);
  const ringTone = loading || flow.fleet === 0 || pct >= target ? 'good' : pct >= target - 10 ? 'warn' : 'danger';

  const canvasRef = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const tagsRef = useRef<HTMLDivElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const tipRef = useRef<HTMLDivElement>(null);

  const [open, setOpen] = useState<GarageFlowStageKey | null>(null);
  const [popPlace, setPopPlace] = useState<PopPlace | null>(null);
  const [tip, setTip] = useState<TipTarget | null>(null);
  const [tipPlace, setTipPlace] = useState<TipPlace | null>(null);
  /** Muda quando o quadro muda de tamanho sem mudar de largura: o quadro aberto se reposiciona. */
  const [geometry, setGeometry] = useState(0);

  const openRef = useRef<GarageFlowStageKey | null>(null);
  const openTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Foco devolvido à peça pelo código: não reabre o quadro. */
  const quiet = useRef(false);
  /** Aberto por Enter ou Espaço: o foco vai para o botão do quadro. */
  const focusGo = useRef(false);

  /* ---- Textos calculados ---------------------------------------------------- */
  const duration = useCallback(
    (minutes: number) => {
      const d = garageFlowDuration(minutes);
      if (d.unit === 'min') return fill(f.minutes, { n: Math.max(1, d.n) });
      if (d.unit === 'h') return fill(f.hours, { n: formatNumber(d.n) });
      return d.n === 1 ? f.dayOne : fill(f.days, { n: formatNumber(d.n) });
    },
    [f],
  );

  /** A linha de situação da peça, na forma completa e na curta. */
  const stageLine = (key: GarageFlowStageKey): { long: string; short: string; late: boolean; kind: 'default' | 'oldest' | 'late' } => {
    const line = garageFlowStageLine(flow.stages[key]);
    if (loading) return { ...f.sub[key], late: false, kind: 'default' };
    if (line.kind === 'oldest') {
      const time = duration(line.minutes);
      return { long: fill(line.single ? f.oldest.short : f.oldest.long, { t: time }), short: fill(f.oldest.short, { t: time }), late: true, kind: line.kind };
    }
    if (line.kind === 'late') {
      const text = line.count === 1 ? f.lateOne : fill(f.lateMany, { n: formatNumber(line.count) });
      return { long: text, short: text, late: true, kind: line.kind };
    }
    return { ...f.sub[key], late: false, kind: line.kind };
  };

  /* ---- Canais: desenhados pela medida das peças ------------------------------ */
  const lit = useMemo(() => litGarageFlowChannels(flow), [flow]);
  const labels = useMemo<Partial<Record<GarageFlowChannel, { text: string; short?: string }>>>(() => {
    // O número do canal é só o dos deferidos pela Triagem; sem essa origem na resposta, fica sem número.
    const open = garageFlowDeferred(flow) ?? 0;
    return {
      failure: { text: f.edges.failure },
      field: { text: f.edges.field },
      recall: { text: f.edges.recall },
      deferred: { text: open > 0 ? fill(f.edges.deferredCount, { n: formatNumber(open) }) : f.edges.deferred },
      towed: { text: f.edges.towed },
      solved: { text: f.edges.solved },
      bay: { text: f.edges.bay, short: f.edges.bayShort },
      noPart: { text: f.edges.noPart },
      partIn: { text: f.edges.partIn },
      released: { text: f.edges.released },
    };
  }, [f, flow]);

  const drawRef = useRef<(force?: boolean) => void>(() => undefined);
  drawRef.current = (force = false) => {
    const canvas = canvasRef.current;
    const svg = svgRef.current;
    const tags = tagsRef.current;
    if (!canvas || !svg || !tags) return;
    // O fluido que sai e chega no anel tem a cor do tubo dele; "Volta a rodar" é sempre verde.
    const tone = { start: RING_FLUID[ringTone], end: 'var(--color-state-running)' } as Record<FlowNodeId, string>;
    for (const key of GARAGE_FLOW_STAGES) tone[key] = key === neck ? NECK_TONE : TONE_FLUID[GARAGE_FLOW_TONE[key]];
    drawFlow({ canvas, svg, tags, uid, lit, tone, labels, force });
  };

  // O desenho só é refeito quando muda o que ele mostra (números, gargalo, canais acesos, textos):
  // abrir um quadro ou um tooltip não redesenha nem reinicia o brilho dos canais. Entra o TEXTO da
  // linha de cada peça, não os minutos: a espera anda a cada minuto, o texto ("há 22 dias") não.
  const lines = GARAGE_FLOW_STAGES.map((k) => {
    const line = stageLine(k);
    return [flow.stages[k].count, line.long, line.short, line.kind];
  });
  const drawKey = JSON.stringify([loading, neck, ringTone, [...lit], labels, lines, flow.releasedToday]);
  useLayoutEffect(() => {
    drawRef.current();
  }, [drawKey]);

  const hasData = Boolean(data);
  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || typeof ResizeObserver === 'undefined') return;
    let width = canvas.getBoundingClientRect().width;
    // O quadro muda de tamanho quando o cartão muda (janela, menu lateral, recolher e expandir):
    // redesenha na hora. O desenho não mexe no tamanho de nada, então não há laço.
    const observer = new ResizeObserver(() => {
      drawRef.current();
      const next = canvas.getBoundingClientRect().width;
      if (Math.abs(next - width) > 0.5) {
        width = next;
        clearTimer(openTimer);
        openRef.current = null;
        setOpen(null);
        setTip(null);
      } else setGeometry((g) => g + 1);
    });
    observer.observe(canvas);
    // A fonte muda a largura dos rótulos: desenha de novo quando ela chega.
    let alive = true;
    void document.fonts?.ready.then(() => {
      if (alive) drawRef.current(true);
    });
    return () => {
      alive = false;
      observer.disconnect();
    };
    // O quadro só existe com dado ou carregando; no erro sem dado ele sai da tela e volta depois.
  }, [hasData, isError]);

  /* ---- Quadro e tooltip: abrir, manter, fechar -------------------------------- */
  const hideTip = useCallback(() => setTip(null), []);
  const closePop = useCallback(() => {
    openRef.current = null;
    setOpen(null);
  }, []);
  const cancelClose = useCallback(() => clearTimer(closeTimer), []);
  const show = useCallback((key: GarageFlowStageKey, toButton = false) => {
    // Já aberto (o foco na peça abriu): Enter só leva o foco ao botão.
    if (toButton && openRef.current === key && popRef.current) {
      popRef.current.querySelector<HTMLElement>('.gfx-go')?.focus({ preventScroll: true });
      return;
    }
    focusGo.current = toButton;
    openRef.current = key;
    setTip(null);
    setOpen(key);
  }, []);
  const openPop = useCallback(
    (key: GarageFlowStageKey) => {
      cancelClose();
      if (openRef.current === key) return;
      clearTimer(openTimer);
      // Mouse parado: quem só atravessa a peça não abre nada.
      openTimer.current = setTimeout(() => show(key), 90);
    },
    [cancelClose, show],
  );
  const laterClose = useCallback(() => {
    cancelClose();
    clearTimer(openTimer);
    // Dá tempo de o mouse ir da peça até o quadro. Com o foco de teclado dentro do quadro, ele fica.
    closeTimer.current = setTimeout(() => {
      const pop = popRef.current;
      const active = document.activeElement;
      if (pop && active && pop.contains(active) && active.matches(':focus-visible')) return;
      closePop();
    }, 220);
  }, [cancelClose, closePop]);
  const nodeOf = (key: GarageFlowStageKey) => canvasRef.current?.querySelector<HTMLElement>(`[data-node="${key}"]`) ?? null;
  /** Devolve o foco à peça sem reabrir o quadro. */
  const backTo = (key: GarageFlowStageKey | null) => {
    const node = key ? nodeOf(key) : null;
    if (!node) return;
    quiet.current = true;
    node.focus();
    quiet.current = false;
  };

  useEffect(() => {
    // Esc fecha o quadro e o tooltip e devolve o foco à peça.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      clearTimer(openTimer);
      const pop = popRef.current;
      if (pop && pop.contains(document.activeElement)) backTo(openRef.current);
      closePop();
      hideTip();
    };
    // Clique fora fecha.
    const onClick = (e: MouseEvent) => {
      const target = e.target as Element | null;
      if (!target?.closest?.('.gfx-pop, .gfx-node')) closePop();
      if (!target?.closest?.('.gfx-info, .gfx-lk')) hideTip();
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('click', onClick);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('click', onClick);
      clearTimer(openTimer);
      clearTimer(closeTimer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- os ouvintes leem refs; closePop e hideTip são estáveis
  }, []);

  // Onde o quadro abre: acima da peça; perto do topo, para baixo. Pode ser empurrado para caber no
  // painel, e a seta continua apontando para a peça.
  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    const pop = popRef.current;
    const node = open ? nodeOf(open) : null;
    if (!canvas || !pop || !node) {
      setPopPlace(null);
      return;
    }
    const c = canvas.getBoundingClientRect();
    const r = node.getBoundingClientRect();
    const half = pop.offsetWidth / 2 + 15;
    // A altura natural do quadro (a lista pode estar encurtada por uma medida anterior).
    const list = pop.querySelector('ul');
    const listFull = list ? Math.min(list.scrollHeight, LIST_MAX) : 0;
    const height = pop.offsetHeight - (list?.clientHeight ?? 0) + listFull;
    const cx = r.left - c.left + r.width / 2;
    const x = clamp(cx, half, c.width - half);
    const extra = node.classList.contains('is-neck') ? 12 : 0; // o halo do gargalo
    const card = canvas.closest('.ccard')?.getBoundingClientRect();
    const upTop = r.top - extra - 12 - height;
    const downBottom = r.bottom + 12 + height;
    // Cabe em cima sem passar muito do painel; ou embaixo sairia do cartão e em cima ainda fica dentro dele.
    let down = upTop < c.top - 40 && !(card && downBottom > card.bottom && upTop >= card.top + 4);
    // O lado escolhido ficou fora da janela (ou debaixo do cabeçalho preso) e o outro aparece inteiro: troca.
    const header = stickyBottom();
    const upSeen = upTop >= header + 4;
    const downSeen = downBottom <= window.innerHeight - 4;
    if (!down && !upSeen && downSeen) down = true;
    else if (down && !downSeen && upSeen) down = false;
    // Inteiro não cabe em nenhum dos dois: abre para o lado com mais espaço livre (a lista encurta menos e
    // o quadro não entra por baixo do cabeçalho preso).
    else if (!upSeen && !downSeen) down = window.innerHeight - 8 - (r.bottom + 12) > r.top - extra - 12 - (header + 8);
    // Nem assim cabe na janela: a lista encurta (rola por dentro) para o botão ficar à vista.
    const room = down ? window.innerHeight - 8 - (r.bottom + 12) : r.top - extra - 12 - (header + 8);
    const short = list && height > room ? Math.max(LIST_MIN, Math.round(listFull - (height - room))) : null;
    const next: PopPlace = down
      ? { left: x, top: r.bottom - c.top, down: true, ax: cx - x, bridge: 12, list: short }
      : { left: x, top: r.top - c.top - extra, down: false, ax: cx - x, bridge: 12 + extra, list: short };
    setPopPlace((prev) =>
      prev && prev.left === next.left && prev.top === next.top && prev.down === next.down && prev.ax === next.ax && prev.list === next.list ? prev : next,
    );
  }, [open, drawKey, geometry, flow]);
  // Aberto por Enter ou Espaço: com o quadro já no lugar (e visível), o foco vai para o botão.
  useLayoutEffect(() => {
    if (!popPlace || !focusGo.current) return;
    focusGo.current = false;
    popRef.current?.querySelector<HTMLElement>('.gfx-go')?.focus({ preventScroll: true });
  }, [popPlace]);

  // Tooltip: abaixo da âncora; sem espaço no painel, inverte para cima (o do anel abre ao lado, para
  // não cobrir o próprio indicador). A seta acompanha o alvo.
  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    const el = tipRef.current;
    if (!canvas || !el || !tip) {
      setTipPlace(null);
      return;
    }
    const target =
      tip.kind === 'stage' ? nodeOf(tip.key) : canvas.querySelector<HTMLElement>(tip.kind === 'ring' ? '[data-ring-info]' : '[data-ring-out]');
    if (!target) {
      setTipPlace(null);
      return;
    }
    const below = tip.kind === 'stage' ? target : (canvas.querySelector<HTMLElement>('[data-ring-foot]') ?? target);
    const c = canvas.getBoundingClientRect();
    const r = target.getBoundingClientRect();
    const a = below.getBoundingClientRect();
    const half = el.offsetWidth / 2;
    const height = el.offsetHeight;
    const cx = r.left - c.left + r.width / 2;
    const x = clamp(cx, half + 8, c.width - half - 8);
    let next: TipPlace = { left: x, top: a.bottom - c.top, mode: '', ax: clamp(cx - x, -half + 16, half - 16), ay: 0 };
    if (a.bottom - c.top + height + 10 > c.height + 6) {
      if (tip.kind === 'ring') {
        const cy = r.top - c.top + r.height / 2;
        const y = clamp(cy, height / 2 + 6, c.height - height / 2 - 6);
        next = { left: r.right - c.left + 10, top: y, mode: 'is-side', ax: 0, ay: clamp(cy - y, -height / 2 + 16, height / 2 - 16) };
      } else {
        // Para cima só se não ficar debaixo do cabeçalho preso; aí, cabendo na janela, segue para baixo.
        const hidden = r.top - 10 - height < stickyBottom() + 4;
        const fitsBelow = a.bottom + 10 + height <= window.innerHeight - 4;
        if (!(hidden && fitsBelow)) next = { ...next, top: r.top - c.top, mode: 'is-up' };
      }
    }
    setTipPlace((prev) => (prev && prev.left === next.left && prev.top === next.top && prev.mode === next.mode && prev.ax === next.ax && prev.ay === next.ay ? prev : next));
  }, [tip, drawKey, geometry]);

  /* ---- Erro sem dado nenhum --------------------------------------------------- */
  if (!data && isError) {
    return (
      <div className="gfx">
        <div className="gfx-state tp-alert tp-alert--danger dash-error" role="alert">
          <span>
            {f.error} {describeError(error, t)}
          </span>
          <button type="button" className="tp-btn tp-btn--secondary tp-btn--sm" onClick={() => void refetch()} disabled={isFetching}>
            <RefreshCw size={14} className={isFetching ? 'is-spinning' : undefined} /> {t.dash.retry}
          </button>
        </div>
      </div>
    );
  }

  /* ---- Números ---------------------------------------------------------------- */
  const reading = garageFlowReading(flow);
  const dist = garageFlowDistribution(flow);
  const bars = [
    { key: 'running', label: t.dash.running, n: dist.running, color: 'var(--color-state-running)' },
    { key: 'waiting', label: t.dash.waiting, n: dist.waiting, color: 'var(--color-state-waiting)' },
    { key: 'working', label: t.dash.working, n: dist.working, color: 'var(--color-state-working)' },
    { key: 'stopped', label: t.dash.partStopped, n: dist.stopped, color: 'var(--color-state-stopped)' },
    { key: 'ready', label: t.dash.readyToRelease, n: dist.ready, color: 'var(--color-state-running)' },
    ...(dist.out > 0 ? [{ key: 'out', label: t.dash.outOfOperation, n: dist.out, color: 'color-mix(in srgb, var(--color-state-waiting) 45%, transparent)' }] : []),
  ];

  const hasDelta = delta !== null && delta !== undefined;
  // "0,0 pp" não é variação: a linha diz que está igual.
  const change = delta ?? 0;
  const deltaZero = formatDelta(change, '') === formatDelta(0, '');
  /** Gargalo numa etapa de serviço: quantos atrasaram e o maior atraso, o mesmo relógio da lista do quadro. */
  const leadLate = (n: NonNullable<typeof reading.neck>): ReactNode => {
    const forms = n.count === 1 ? f.leadLate.single : n.late === n.count ? f.leadLate.all : n.late === 1 ? f.leadLate.one : f.leadLate.other;
    const values = { n: formatNumber(n.late) };
    return n.maxLateMinutes !== null ? withTime(forms.sized, values, duration(n.maxLateMinutes)) : fill(forms.plain, values);
  };

  const popTitle = (key: GarageFlowStageKey) => {
    const count = flow.stages[key].count;
    const forms = f.popTitle[key];
    // Quebra só depois do " · ": o nome da etapa e a contagem ficam inteiros, cada um na sua linha.
    const stage = t.dash.stages[key].replace(/ /g, '\u00a0');
    const total = (count === 0 ? forms.zero : count === 1 ? forms.one : fill(forms.other, { n: formatNumber(count) })).replace(/ /g, '\u00a0');
    return `${stage}\u00a0· ${total}`;
  };
  const popText = (key: GarageFlowStageKey) => {
    const stage = flow.stages[key];
    if (stage.late === 0) return key === neck ? f.popNeck : f.popText[key];
    // Na Oficina com atraso, o quadro vai direto ao atraso (o título já diz que os carros estão em manutenção).
    const base = key === neck ? f.popNeck : key === 'shop' ? '' : f.popText[key];
    const what = stage.late === 1 ? f.lateWhat[key].one : f.lateWhat[key].other;
    const late =
      stage.count === 1
        ? f.popLate.single
        : stage.late === stage.count
          ? stage.count === 2
            ? f.popLate.both
            : f.popLate.all
          : stage.late === 1
            ? f.popLate.one
            : f.popLate.other;
    return `${base} ${fill(late, { n: formatNumber(stage.late), what })}`.trim();
  };
  const tipCount = (key: GarageFlowStageKey) => {
    const count = flow.stages[key].count;
    const unit = key === 'triage' ? f.tipUnit.triage : key === 'field' ? f.tipUnit.field : f.tipUnit.car;
    return count === 0 ? fill(f.tipNone, { u: unit.one }) : fill(f.tipSome, { n: formatNumber(count), u: count === 1 ? unit.one : unit.other });
  };

  const stageTip = (key: GarageFlowStageKey) => {
    clearTimer(openTimer);
    cancelClose();
    closePop();
    setTip({ kind: 'stage', key });
  };

  const piece = (key: GarageFlowStageKey) => {
    const stage = flow.stages[key];
    const cell = STAGE_CELL[key];
    const label = t.dash.stages[key];
    const line = stageLine(key);
    const isNeck = key === neck;
    const isOpen = open === key;
    const number = loading ? '' : formatNumber(stage.count);
    const tipId = `${uid}-tip`;
    return (
      // A peça e o quadro dela, um depois do outro na página: o Tab sai da peça e entra no quadro.
      <Fragment key={key}>
        <div
          className={`gfx-node${cell.band ? ` ${cell.band}` : ''}${isNeck ? ' is-neck' : ''}`}
          style={{ gridColumn: cell.column, gridRow: cell.row }}
          data-node={key}
          data-piece=""
          data-line={line.kind}
          data-t={TONE_ATTR[GARAGE_FLOW_TONE[key]]}
          data-on={stage.count > 0 ? '' : undefined}
          role="button"
          tabIndex={0}
          aria-haspopup="dialog"
          aria-expanded={isOpen}
          aria-label={loading ? label : `${label}: ${number}. ${line.long}`}
          onMouseEnter={(e) => {
            if (!e.currentTarget.querySelector('.gfx-info')?.matches(':hover')) openPop(key);
          }}
          onMouseLeave={() => {
            hideTip();
            laterClose();
          }}
          onFocus={(e) => {
            // Só pelo teclado: o clique no "i" não troca a explicação pelo quadro.
            if (e.target === e.currentTarget && !quiet.current && e.currentTarget.matches(':focus-visible')) openPop(key);
          }}
          onKeyDown={(e) => {
            if (e.target !== e.currentTarget) return;
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              clearTimer(openTimer);
              cancelClose();
              show(key, true);
            }
          }}
          onClick={(e) => {
            if (!(e.target as Element).closest('.gfx-info')) openPop(key);
          }}
        >
          {isNeck && (
            <span className="gfx-neck" aria-hidden>
              {f.neck}
            </span>
          )}
          <span className="gfx-n gfx-num" data-digits={number.length >= 3 ? '3' : undefined} aria-hidden>
            {number}
          </span>
          <span className="gfx-txt" aria-hidden>
            <span className="gfx-nm">{label}</span>
            <span className={`gfx-sb${line.late ? ' is-late' : ''}`}>
              <span className="gfx-lt">{line.long}</span>
              <span className="gfx-st">{line.short}</span>
            </span>
          </span>
          <button
            type="button"
            className="gfx-info"
            aria-label={`${t.dash.whatIs} ${label}`}
            aria-describedby={tip?.kind === 'stage' && tip.key === key ? tipId : undefined}
            onMouseEnter={() => stageTip(key)}
            onMouseLeave={(e) => {
              hideTip();
              const node = e.currentTarget.parentElement;
              if (node && e.relatedTarget instanceof Node && node.contains(e.relatedTarget)) openPop(key);
            }}
            onClick={() => stageTip(key)}
            onFocus={(e) => {
              if (e.currentTarget.matches(':focus-visible')) stageTip(key);
            }}
            onBlur={hideTip}
          >
            i
          </button>
        </div>
        {isOpen && (
          <div
            ref={popRef}
            className={`gfx-pop${popPlace?.down ? ' is-down' : ''}`}
            role="dialog"
            aria-label={popTitle(key)}
            style={
              popPlace
                ? ({ left: popPlace.left, top: popPlace.top, '--ax': `${popPlace.ax}px`, '--bridge': `${popPlace.bridge}px` } as CSSProperties)
                : { left: 0, top: 0, visibility: 'hidden' }
            }
            onMouseEnter={cancelClose}
            onMouseLeave={laterClose}
          >
            <button
              type="button"
              className="gfx-x"
              aria-label={f.close}
              onClick={() => {
                backTo(key);
                closePop();
              }}
            >
              <X size={16} aria-hidden />
            </button>
            <h4>{popTitle(key)}</h4>
            <p>{keepCount(popText(key))}</p>
            {stage.cars.length > 0 && (
              <ul
                className={stage.cars.length > 5 ? 'is-long' : undefined}
                style={popPlace?.list ? { maxHeight: popPlace.list } : undefined}
                aria-label={f.carsLabel}
                tabIndex={stage.cars.length > 5 || popPlace?.list ? 0 : undefined}
              >
                {stage.cars.map((car) => (
                  <li key={car.vehicleId} className={car.late ? 'is-late' : undefined}>
                    <CarCode code={car.vehicleCode} />
                    <span>{car.note}</span>
                  </li>
                ))}
              </ul>
            )}
            <Link to={STAGE_ROUTE[key]} className="tp-btn tp-btn--primary gfx-go">
              {fill(f.open, { dest: f.dest[key] })}
            </Link>
          </div>
        )}
      </Fragment>
    );
  };

  const tipStage = tip?.kind === 'stage' ? tip.key : null;
  const tipStyle: CSSProperties = tipPlace
    ? ({ left: tipPlace.left, top: tipPlace.top, '--ax': `${tipPlace.ax}px`, '--ay': `${tipPlace.ay}px` } as CSSProperties)
    : { left: 0, top: 0, visibility: 'hidden' };

  const ringTip = (kind: 'ring' | 'out') => ({
    onMouseEnter: () => setTip({ kind }),
    onMouseLeave: hideTip,
    onFocus: (e: React.FocusEvent<HTMLButtonElement>) => {
      if (e.currentTarget.matches(':focus-visible')) setTip({ kind });
    },
    onBlur: hideTip,
  });

  return (
    <RefreshVeil active={loading || (isError && isFetching)} label={f.loading} delay={0}>
      <div className={`gfx${loading ? ' is-loading' : ''}`}>
        {isError && !isFetching && !pageStale && (
          <div className="gfx-stale tp-alert tp-alert--warning dash-error" role="status">
            <span>
              {f.stale} {describeError(error, t)}
            </span>
            <button type="button" className="tp-btn tp-btn--secondary tp-btn--sm" onClick={() => void refetch()}>
              <RefreshCw size={14} /> {t.dash.retry}
            </button>
          </div>
        )}

        {/* Frase de leitura: o sistema calcula, a tela escreve. */}
        <p className={`gfx-lead${reading.empty ? ' is-plain' : reading.out === 0 ? ' is-clear' : reading.neck ? '' : ' is-plain'}`}>
          <i aria-hidden />
          <span>
            {reading.empty ? (
              f.leadEmpty
            ) : reading.out === 0 ? (
              <>
                <b>{f.leadNone}</b> {f.leadNoneText}
              </>
            ) : (
              <>
                <b>{reading.out === 1 ? f.leadOut.one : fill(f.leadOut.other, { n: formatNumber(reading.out) })}</b>
                {reading.neck && (
                  <>
                    {' '}
                    {f.leadNeck[reading.neck.key]} <em>{t.dash.stages[reading.neck.key]}</em>
                    {': '}
                    {/* Todos atrasados: o atraso já diz quantos são, no lugar da contagem da etapa. */}
                    {!(reading.neck.clock === 'late' && reading.neck.late === reading.neck.count) &&
                      (reading.neck.count === 1 ? f.leadCount[reading.neck.key].one : fill(f.leadCount[reading.neck.key].other, { n: formatNumber(reading.neck.count) }))}
                    {reading.neck.clock === 'late' ? (
                      <>
                        {reading.neck.late < reading.neck.count && ', '}
                        {leadLate(reading.neck)}
                      </>
                    ) : reading.neck.oldestMinutes !== null && (
                      <>
                        {', '}
                        {reading.neck.count === 1 ? f.leadOldest.one : f.leadOldest.other} <em>{duration(reading.neck.oldestMinutes)}</em>
                      </>
                    )}
                    .
                  </>
                )}
                {reading.outOfFlow > 0 && <> {reading.outOfFlow === 1 ? f.leadOutOfFlow.one : fill(f.leadOutOfFlow.other, { n: formatNumber(reading.outOfFlow) })}</>}
              </>
            )}
          </span>
        </p>

        <div className="gfx-scroll">
          <div
            className="gfx-canvas"
            ref={canvasRef}
            data-ready={loading ? undefined : ''}
            onBlur={(e) => {
              // O foco saiu da peça e do quadro: fecha (a não ser que o mouse esteja em cima).
              const current = openRef.current;
              if (!current) return;
              const to = e.relatedTarget as Element | null;
              if (to?.closest?.('.gfx-pop') || to?.closest?.('.gfx-node')?.getAttribute('data-node') === current) return;
              if (popRef.current?.matches(':hover') || nodeOf(current)?.matches(':hover')) return;
              clearTimer(openTimer);
              closePop();
            }}
          >
            <svg className="gfx-edges" ref={svgRef} aria-hidden>
              <defs />
            </svg>
            <div className="gfx-tags" ref={tagsRef} aria-hidden />

            <div className="gfx-ringwrap">
              <div className="gfx-ring" data-node="start" data-tone={ringTone}>
                <Ring uid={uid} pct={loading ? 0 : pct} target={target} />
                <div className="gfx-rc">
                  <b className="gfx-num">
                    {loading ? '' : flow.fleet === 0 ? '–' : formatNumber(pct)}
                    {flow.fleet > 0 && <small>%</small>}
                  </b>
                  <span>{t.dash.nowInOperation}</span>
                </div>
                <span className="gfx-meta" data-obstacle="">
                  {t.dash.target}
                  <br />
                  {target}%
                </span>
              </div>
              <p className="gfx-rl" data-obstacle="" data-ring-foot={hasDelta ? undefined : ''}>
                <span>
                  <b>{loading ? '' : formatNumber(flow.running)}</b> {t.dash.inOperationShort}
                  {flow.out > 0 && (
                    <>
                      {' · '}
                      {/* O que está fora leva direto para A frota agora, onde cada carro diz o que falta. */}
                      <button
                        type="button"
                        className="gfx-lk"
                        data-ring-out=""
                        aria-describedby={tip?.kind === 'out' ? `${uid}-tip` : undefined}
                        onClick={() => {
                          closePop();
                          document.querySelector('.fx-root')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                        }}
                        {...ringTip('out')}
                      >
                        {formatNumber(flow.out)} {t.dash.outShort}
                      </button>
                    </>
                  )}
                </span>
                <button
                  type="button"
                  className="gfx-info"
                  data-ring-info=""
                  aria-label={`${t.dash.whatIs} ${t.dash.nowInOperation}`}
                  aria-describedby={tip?.kind === 'ring' ? `${uid}-tip` : undefined}
                  onClick={() => {
                    closePop();
                    setTip({ kind: 'ring' });
                  }}
                  {...ringTip('ring')}
                >
                  i
                </button>
              </p>
              {/* A linha existe sempre que a variação é conhecida (a altura não muda); o texto só entra com o dado. */}
              {hasDelta && (
                <p className={`gfx-rd${loading || deltaZero ? '' : change > 0 ? ' is-up' : ' is-down'}`} data-obstacle="" data-ring-foot="">
                  {loading ? (
                    '\u00a0'
                  ) : deltaZero ? (
                    f.sameAs7d
                  ) : (
                    <>
                      <span>
                        {change > 0 ? '↗' : '↘'} {formatDelta(change, ' pp')}
                      </span>{' '}
                      {t.dash.vs7d}
                    </>
                  )}
                </p>
              )}
            </div>

            {GARAGE_FLOW_STAGES.map(piece)}

            <div className="gfx-end" style={{ gridColumn: '39 / 44', gridRow: '1' }} data-node="end" data-piece="" data-on={flow.releasedToday > 0 ? '' : undefined}>
              <span className="gfx-n gfx-num" data-digits={flow.releasedToday >= 100 ? '3' : undefined}>
                {loading ? '' : formatNumber(flow.releasedToday)}
              </span>
              <span className="gfx-txt">
                <span className="gfx-nm">{f.end}</span>
                <span className="gfx-sb">
                  <span className="gfx-lt">{f.endSub.long}</span>
                  <span className="gfx-st">{f.endSub.short}</span>
                </span>
              </span>
            </div>

            {tip && (
              <div
                ref={tipRef}
                id={`${uid}-tip`}
                role="tooltip"
                className={`gfx-tip${tipPlace?.mode ? ` ${tipPlace.mode}` : ''}${tip.kind === 'out' ? ' is-small' : ''}${tip.kind === 'ring' ? ' is-wide' : ''}`}
                style={tipStage ? ({ ...tipStyle, '--tone': tipStage === neck ? NECK_TONE : TONE_DOT[GARAGE_FLOW_TONE[tipStage]] } as CSSProperties) : tipStyle}
              >
                {tipStage ? (
                  <>
                    <b className="gfx-tip__t">
                      <i aria-hidden />
                      {t.dash.stages[tipStage]}
                      <span>{tipCount(tipStage)}</span>
                    </b>
                    <span>{t.dash.stageHelp[tipStage]}</span>
                  </>
                ) : tip.kind === 'ring' ? (
                  <>
                    <b className="gfx-tip__t">{t.dash.nowInOperation}</b>
                    <span>
                      {t.dash.nowInOperationHelp} {fill(f.targetHelp, { v: target })}
                    </span>
                  </>
                ) : (
                  <span>
                    {flow.out === 1 ? f.outTip.one : fill(f.outTip.other, { n: formatNumber(flow.out) })} <b>{t.dash.fleetNow}</b>
                  </span>
                )}
              </div>
            )}
          </div>
        </div>

        {/* A frota inteira numa barra, nas mesmas famílias da legenda: rodando, esperando, em serviço, bacalhau e pronto. */}
        <footer className="gfx-dist">
          <div className="gfx-dbar" aria-hidden>
            {bars.map((b) => (b.n > 0 && flow.fleet > 0 ? <i key={b.key} style={{ width: `${(b.n / flow.fleet) * 100}%`, background: b.color }} /> : null))}
          </div>
          <ul>
            {bars.map((b) => (
              <li key={b.key} style={{ '--c': b.color } as CSSProperties}>
                {b.label}
                <b>{loading ? '' : formatNumber(b.n)}</b>
              </li>
            ))}
          </ul>
        </footer>
      </div>
    </RefreshVeil>
  );
}

/**
 * Anel 3D do "em operação agora": trilho em baixo-relevo, tubo com luz e sombra, disco em relevo
 * e a marca da meta. O arco usa pathLength 100: o traço é o próprio percentual.
 */
function Ring({ uid, pct, target }: { uid: string; pct: number; target: number }) {
  const id = (name: string) => `${uid}-${name}`;
  const dash = `${Math.max(0, Math.min(100, pct))} 100`;
  const arc = { cx: 110, cy: 110, fill: 'none', pathLength: 100, strokeDasharray: dash, transform: 'rotate(-90 110 110)' } as const;
  return (
    <svg viewBox="0 0 220 220" aria-hidden>
      <defs>
        <linearGradient id={id('trk')} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" style={{ stopColor: 'var(--gfx-trk-a)' }} />
          <stop offset="1" style={{ stopColor: 'var(--gfx-trk-b)' }} />
        </linearGradient>
        <linearGradient id={id('tube')} x1=".1" y1="0" x2=".9" y2="1">
          <stop offset="0" style={{ stopColor: 'var(--gfx-tube-a)' }} />
          <stop offset=".5" style={{ stopColor: 'var(--gfx-tube)' }} />
          <stop offset="1" style={{ stopColor: 'var(--gfx-tube-c)' }} />
        </linearGradient>
        <linearGradient id={id('spec')} x1=".15" y1="0" x2=".75" y2=".9">
          <stop offset="0" stopColor="#fff" stopOpacity=".75" />
          <stop offset=".55" stopColor="#fff" stopOpacity="0" />
        </linearGradient>
        <linearGradient id={id('shade')} x1=".2" y1=".1" x2=".85" y2="1">
          <stop offset=".45" stopColor="#000" stopOpacity="0" />
          <stop offset="1" stopColor="#000" stopOpacity=".34" />
        </linearGradient>
        <radialGradient id={id('plate')} cx=".36" cy=".28" r=".9">
          <stop offset="0" style={{ stopColor: 'var(--gfx-tile-a)' }} />
          <stop offset="1" style={{ stopColor: 'var(--gfx-plate-b)' }} />
        </radialGradient>
        <filter id={id('drop')} x="-30%" y="-30%" width="160%" height="170%">
          <feGaussianBlur in="SourceAlpha" stdDeviation="5" />
          <feOffset dy="7" />
          <feComponentTransfer>
            <feFuncA type="linear" slope=".34" />
          </feComponentTransfer>
          <feMerge>
            <feMergeNode />
            <feMergeNode in="SourceGraphic" />
          </feMerge>
        </filter>
        <filter id={id('soft')} x="-30%" y="-30%" width="160%" height="170%">
          <feGaussianBlur in="SourceAlpha" stdDeviation="4" />
          <feOffset dy="5" />
          <feComponentTransfer>
            <feFuncA type="linear" slope=".2" />
          </feComponentTransfer>
          <feMerge>
            <feMergeNode />
            <feMergeNode in="SourceGraphic" />
          </feMerge>
        </filter>
      </defs>
      <circle cx="110" cy="110" r="92" fill="none" stroke={`url(#${id('trk')})`} strokeWidth="18" />
      {pct > 0 && (
        <>
          <g filter={`url(#${id('drop')})`}>
            <circle {...arc} r="92" stroke={`url(#${id('tube')})`} strokeWidth="18" />
          </g>
          <circle {...arc} r="97" stroke={`url(#${id('spec')})`} strokeWidth="3.5" />
          <circle {...arc} r="86.5" stroke={`url(#${id('shade')})`} strokeWidth="5" />
        </>
      )}
      <circle cx="110" cy="110" r="76" fill={`url(#${id('plate')})`} filter={`url(#${id('soft')})`} />
      <circle cx="110" cy="110" r="75.5" fill="none" style={{ stroke: 'var(--gfx-groove-hi)' }} strokeWidth="1" />
      <line x1="110" y1="3" x2="110" y2="31" style={{ stroke: 'var(--color-text)' }} strokeWidth="2.5" strokeLinecap="round" transform={`rotate(${target * 3.6} 110 110)`} />
    </svg>
  );
}

function clearTimer(ref: { current: ReturnType<typeof setTimeout> | null }) {
  if (ref.current) clearTimeout(ref.current);
  ref.current = null;
}

/** Motivo curto do erro, para quem lê saber se é cota, servidor ou rede. */
function describeError(error: unknown, t: ReturnType<typeof useI18n>['t']): string {
  if (!(error instanceof ApiError)) return '';
  if (error.body.statusCode === 429) return t.dash.errorRate;
  if (error.body.statusCode >= 500) return t.dash.errorServer;
  return error.message ? `(${error.message})` : '';
}
