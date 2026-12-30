import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import {
  Area,
  AreaChart,
  Bar,
  CartesianGrid,
  Cell,
  ComposedChart,
  LabelList,
  Line,
  Pie,
  PieChart,
  ReferenceArea,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import {
  DOWNTIME_CAUSE_LABELS,
  type AvailabilityDayPoint,
  type DowntimeByCause,
  type HourAvailability,
  type MetricHistoryPoint,
  type MetricKey,
  type DayCount,
  type MaintenanceCostBucket,
  type MaintenanceCostPoint,
  type MkbfSeriesPoint,
  type PreventiveBurndownMonth,
  type PreventiveBurndownPoint,
  type WidgetBucket,
  type WidgetSeries,
  type WidgetUnit,
} from '@app/shared';
import { formatMinutes, formatNumber } from '@/lib/format';
import { canHover, useChartZoom } from './use-chart-zoom';
import { ZoomTools } from './chart-zoom';
import { CHART_ANIM } from './chart-anim';

/**
 * Gráficos do dashboard sobre Recharts.
 *
 * Cor sempre por variável CSS do kit, nunca literal — o tema troca sem
 * re-render. Cada gráfico tem tooltip próprio porque o padrão do Recharts é
 * branco fixo e quebra no escuro.
 */

const MONTHS_PT = [
  'jan',
  'fev',
  'mar',
  'abr',
  'mai',
  'jun',
  'jul',
  'ago',
  'set',
  'out',
  'nov',
  'dez',
];

function monthLabel(iso: string): string {
  const d = new Date(iso);
  return `${MONTHS_PT[d.getMonth()]}/${String(d.getFullYear()).slice(2)}`;
}

// --- Tooltip -----------------------------------------------------------------

interface TipRow {
  label: string;
  value: string;
  color?: string;
}

function Tip({ title, rows, children }: { title: string; rows: TipRow[]; children?: ReactNode }) {
  return (
    <div className="chart-tip">
      <div className="chart-tip__label">{title}</div>
      {rows.map((r) => (
        <div key={r.label} className="chart-tip__row">
          <span>
            {r.color && <i className="chart-tip__swatch" style={{ background: r.color }} />}
            {r.label}
          </span>
          <b>{r.value}</b>
        </div>
      ))}
      {children}
    </div>
  );
}

const TIP_GAP = 16;
const TIP_EDGE = 8;
/** Parada no ponto que arma a dica para o mouse ir até ela: só uma parada de propósito. */
const TIP_ARM_MS = 600;
const TIP_LEAVE_MS = 240;
/**
 * Presa pelo mouse, a dica só fica se ele entrar de fato nela (`TIP_REACH_DEPTH` px para dentro)
 * logo depois de prender: quem vai até a dica vai direto, num movimento só; quem anda pela linha,
 * devagar ou de ponto em ponto, não chega tão fundo nesse tempo e a dica volta a seguir o ponto.
 */
const TIP_REACH_MS = 450;
const TIP_REACH_DEPTH = 36;
/** Dentro da dica presa pelo mouse, sem ir a um link ou botão nesse tempo, ela fecha (seguiu varrendo). */
const TIP_DWELL_MS = 2500;

/**
 * Onde o mouse está e se a página rolou depois do último movimento dele. O Recharts só sabe do
 * mouse dentro do gráfico: rolando a página com o mouse parado ele segue achando que o ponto está
 * ativo, e a dica ficaria no ar, longe do gráfico.
 */
// `softAt`: a hora (do evento) do movimento que prendeu a dica, para medir se o mouse chegou a ela a tempo.
const pointer = { x: 0, y: 0, stale: false, at: 0, idle: 0, softAt: 0 };
if (typeof window !== 'undefined') {
  window.addEventListener(
    'pointermove',
    (e) => {
      // Quanto tempo o mouse ficou parado antes deste movimento, pela hora do próprio evento
      // (com a página ocupada, os movimentos chegam em fila e o relógio da página engana).
      pointer.idle = e.timeStamp - pointer.at;
      pointer.at = e.timeStamp;
      pointer.x = e.clientX;
      pointer.y = e.clientY;
      pointer.stale = false;
    },
    true,
  );
  window.addEventListener(
    'scroll',
    (e) => {
      // Rolar a lista de dentro da dica fixada não conta.
      if (!(e.target instanceof Element && e.target.closest('.chart-float'))) pointer.stale = true;
    },
    true,
  );
}

/** A dica flutuante aberta agora. Só existe uma na página: a que abre fecha a anterior. */
let shownTip: { close: () => void } | null = null;

/**
 * Tooltip grande (uma lista por ponto): sai do gráfico e flutua sobre a
 * página, ao lado do cursor, sem passar da borda da tela. O do Recharts fica
 * preso ao cartão e cortaria a lista. `x` e `y` são a posição que o Recharts
 * dá, dentro do gráfico; a âncora acha o gráfico na tela.
 *
 * Só existe uma dica flutuante na página. A solta some ao rolar a página e quando o mouse sai do
 * gráfico; a fixada fecha no X, no Esc, num clique fora, ao rolar a página e quando o mouse vai
 * para outro gráfico.
 *
 * `pinned`: a dica fixada. Para de seguir o mouse e aceita clique (os carros viram link). Fixa-se
 * de dois jeitos: pelo clique no ponto (fica até fechar), ou levando o mouse até a dica. Para isso
 * a dica solta "arma" depois de o mouse parar um instante no mesmo ponto (`armKey`): o primeiro
 * movimento na direção dela chama `onEnter`, que a prende onde está (`soft`), com uma ponte
 * invisível até o cursor. A solta nunca recebe o mouse: clicar e arrastar no gráfico seguem
 * valendo. A presa pelo mouse só fica se ele entrar de fato na caixa logo em seguida
 * (`TIP_REACH_MS`); fecha sozinha pouco depois de o mouse sair dela, ou se ele ficar nela sem ir a
 * um link ou botão (`TIP_DWELL_MS`). Um clique na ponte ou no texto dela a fixa de vez (`onPin`).
 * Fixada pelo clique, o foco vai para o X da dica e volta ao gráfico quando ela fecha.
 */
function FloatingTip({
  x,
  y,
  pinned,
  soft,
  armKey,
  onEnter,
  onPin,
  onClose,
  children,
}: {
  x: number;
  y: number;
  pinned?: boolean;
  soft?: boolean;
  armKey?: string;
  onEnter?: () => void;
  onPin?: () => void;
  onClose?: () => void;
  children: ReactNode;
}) {
  const anchor = useRef<HTMLSpanElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number; side: 'right' | 'left' } | null>(null);
  // Solta: escondida depois de uma rolagem ou com o mouse fora do gráfico, até ele voltar.
  const [gone, setGone] = useState(() => !pinned && pointer.stale);
  const [armed, setArmed] = useState(false);
  const [rearm, setRearm] = useState(0);
  const armFrom = useRef<{ x: number; y: number } | null>(null);
  const enter = useRef(onEnter);
  enter.current = onEnter;
  const canArm = !pinned && !!onEnter;
  // Arma com o mouse parado no mesmo ponto: qualquer mudança de posição recomeça a espera.
  useEffect(() => {
    if (!canArm) return;
    setArmed(false);
    const id = window.setTimeout(() => {
      armFrom.current = { x: pointer.x, y: pointer.y };
      setArmed(true);
    }, TIP_ARM_MS);
    return () => window.clearTimeout(id);
  }, [armKey, x, y, canArm, rearm]);
  // Armada: o mouse andou na direção da dica (e não está arrastando para aproximar): ela fica.
  useEffect(() => {
    if (!canArm || !armed || gone) return;
    // O primeiro movimento depois de armar diz se o mouse parou mesmo: se ele vinha andando
    // (movimentos em fila, com a página ocupada), a dica desarma e espera a próxima parada.
    let checked = false;
    const onMove = (e: PointerEvent) => {
      const from = armFrom.current;
      const el = box.current;
      if (!from || !el || e.buttons !== 0) return;
      if (!checked) {
        checked = true;
        if (pointer.idle < TIP_ARM_MS * 0.7) {
          setArmed(false);
          setRearm((n) => n + 1);
          return;
        }
      }
      const r = el.getBoundingClientRect();
      const toward = r.left >= from.x ? e.clientX - from.x : from.x - e.clientX;
      if (toward >= 2 && e.clientY >= r.top && e.clientY <= r.bottom) {
        pointer.softAt = e.timeStamp;
        enter.current?.();
      }
    };
    document.addEventListener('pointermove', onMove, true);
    return () => document.removeEventListener('pointermove', onMove, true);
  }, [canArm, armed, gone]);
  // Solta: some ao rolar a página e com o mouse fora do gráfico; volta quando ele se mexe lá dentro.
  useEffect(() => {
    if (pinned) return;
    const chart = anchor.current?.closest('.recharts-wrapper');
    const onScroll = () => setGone(true);
    const onMove = (e: PointerEvent) => setGone(!(e.target instanceof Node && !!chart?.contains(e.target)));
    window.addEventListener('scroll', onScroll, true);
    document.addEventListener('pointermove', onMove, true);
    return () => {
      window.removeEventListener('scroll', onScroll, true);
      document.removeEventListener('pointermove', onMove, true);
    };
  }, [pinned]);
  useLayoutEffect(() => {
    const el = box.current;
    const a = anchor.current;
    const chart = a?.closest('.recharts-wrapper') ?? a?.closest('.chart')?.querySelector('.recharts-wrapper');
    if (!el || !chart) return;
    const place = () => {
      const c = chart.getBoundingClientRect();
      const w = el.offsetWidth;
      const h = el.offsetHeight;
      // A largura útil é a do corpo: com o vão da barra de rolagem reservado, a do documento inclui o vão.
      const vw = document.body.clientWidth;
      const vh = document.documentElement.clientHeight;
      const cx = c.left + x;
      const cy = c.top + y;
      // O ponto saiu da tela: a dica não fica grudada na borda, some.
      if (cx < 0 || cx > vw || cy < 0 || cy > vh) {
        setPos(null);
        return;
      }
      let left = cx + TIP_GAP;
      // De que lado do cursor a dica ficou: a ponte invisível até o mouse vai nesse lado.
      let side: 'right' | 'left' = 'right';
      if (left + w > vw - TIP_EDGE) {
        left = cx - TIP_GAP - w;
        side = 'left';
      }
      left = Math.max(TIP_EDGE, Math.min(left, vw - TIP_EDGE - w));
      const top = Math.max(TIP_EDGE, Math.min(cy - h / 2, vh - TIP_EDGE - h));
      setPos((p) => (p && p.left === left && p.top === top && p.side === side ? p : { left, top, side }));
    };
    place();
    // A lista chega depois do tooltip abrir: o tamanho muda e a posição acompanha.
    const ro = new ResizeObserver(place);
    ro.observe(el);
    return () => ro.disconnect();
  }, [x, y, gone]);
  // Presa pelo mouse: fecha pouco depois de o mouse sair dela (voltando a tempo, fica).
  const leave = useRef<number | null>(null);
  const stay = () => {
    if (leave.current !== null) window.clearTimeout(leave.current);
    leave.current = null;
  };
  useEffect(() => stay, []);
  useEffect(() => {
    if (!pinned || !onClose) return;
    const inside = (t: EventTarget | null) => t instanceof Node && !!box.current?.contains(t);
    const own = anchor.current?.closest('.chart');
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    const onDown = (e: PointerEvent) => !inside(e.target) && onClose();
    const onScroll = (e: Event) => !inside(e.target) && onClose();
    const onMove = (e: PointerEvent) => {
      if (inside(e.target)) {
        stay();
        return;
      }
      // O mouse foi para outro gráfico: a dica de lá abre, esta fecha.
      const other = e.target instanceof Element ? e.target.closest('.recharts-wrapper') : null;
      if (other && !own?.contains(other)) onClose();
      else if (soft && leave.current === null) leave.current = window.setTimeout(onClose, TIP_LEAVE_MS);
    };
    // O mouse saiu da janela: a presa pelo mouse não fica esperando por ele.
    const onOut = () => soft && onClose();
    document.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('pointermove', onMove, true);
    document.documentElement.addEventListener('pointerleave', onOut);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onClose);
    return () => {
      stay();
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('pointermove', onMove, true);
      document.documentElement.removeEventListener('pointerleave', onOut);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onClose);
    };
  }, [pinned, soft, onClose]);
  // Presa pelo mouse: fica só se o mouse entrar de fato na caixa logo depois de prender (a ponte
  // não conta), e fecha se ele ficar nela sem ir a um link ou botão (estava varrendo a linha).
  useEffect(() => {
    if (!pinned || !soft || !onClose) return;
    let reached = false;
    let dwell: number | null = null;
    // O prazo conta pela hora dos próprios eventos: com a página ocupada eles chegam em fila, e o
    // relógio da página daria o mouse por atrasado quando ele foi direto.
    const softAt = pointer.softAt;
    const check = () => {
      if (reached) return;
      // Passou do prazo sem chegar, ou o mouse parou no caminho (na ponte).
      if (pointer.at - softAt > TIP_REACH_MS || performance.now() - pointer.at > TIP_REACH_MS) onClose();
      else late = window.setTimeout(check, 100);
    };
    let late = window.setTimeout(check, TIP_REACH_MS);
    const wait = () => {
      if (dwell === null) dwell = window.setTimeout(onClose, TIP_DWELL_MS);
    };
    const onMove = (e: PointerEvent) => {
      const el = box.current;
      if (!el) return;
      const r = el.getBoundingClientRect();
      const inBox = e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
      if (!reached) {
        if (e.timeStamp - softAt > TIP_REACH_MS) {
          onClose();
          return;
        }
        const depth = el.classList.contains('on-left') ? r.right - e.clientX : e.clientX - r.left;
        if (!inBox || depth < TIP_REACH_DEPTH) return;
        reached = true;
        window.clearTimeout(late);
      }
      if (inBox && e.target instanceof Element && e.target.closest('a,button')) {
        if (dwell !== null) window.clearTimeout(dwell);
        dwell = null;
      } else wait();
    };
    document.addEventListener('pointermove', onMove, true);
    return () => {
      window.clearTimeout(late);
      if (dwell !== null) window.clearTimeout(dwell);
      document.removeEventListener('pointermove', onMove, true);
    };
  }, [pinned, soft, onClose]);
  // Fixada pelo clique: o foco vai para a dica (o X; o Tab segue pelos links dela) e volta ao fechar.
  // Aqui só se guarda quem tinha o foco; ele passa ao X quando a dica aparece (escondida não recebe foco).
  useEffect(() => {
    if (!pinned || soft) return;
    const prev = document.activeElement instanceof HTMLElement || document.activeElement instanceof SVGElement ? document.activeElement : null;
    return () => {
      const now = document.activeElement;
      // Só devolve se o foco ficou sem dono (a dica saiu); um clique em outro lugar já o levou.
      if (prev?.isConnected && (!now || now === document.body || !now.isConnected)) prev.focus({ preventScroll: true });
    };
  }, [pinned, soft]);
  // Uma dica por vez: esta, ao aparecer, fecha a que estava aberta (em outro gráfico).
  const visible = !!pos && !gone;
  useEffect(() => {
    if (pinned && !soft && visible) box.current?.querySelector<HTMLElement>('.chart-float__close')?.focus({ preventScroll: true });
  }, [pinned, soft, visible]);
  const self = useRef({ close: () => {} });
  self.current.close = pinned ? (onClose ?? (() => {})) : () => setGone(true);
  useEffect(() => {
    if (!visible) return;
    const me = self.current;
    if (shownTip && shownTip !== me) shownTip.close();
    shownTip = me;
    return () => {
      if (shownTip === me) shownTip = null;
    };
  }, [visible]);
  return (
    <>
      <span ref={anchor} hidden />
      {createPortal(
        <div
          ref={box}
          className={`chart-float${pinned ? ' is-pinned' : ''}${pinned && soft ? ' is-soft' : ''}${!pinned && armed ? ' is-armed' : ''}${pos ? ` on-${pos.side}` : ''}`}
          role={pinned ? 'dialog' : undefined}
          tabIndex={pinned ? -1 : undefined}
          style={pos && !gone ? { left: pos.left, top: pos.top } : { left: 0, top: 0, visibility: 'hidden' }}
          // Clique na ponte (em cima do ponto) ou no texto da dica, fora de link e botão: fixa a dica de vez.
          onClick={pinned && soft && onPin ? (e) => !(e.target instanceof Element && e.target.closest('a,button')) && onPin() : undefined}
        >
          {pinned && onClose && (
            <button type="button" className="chart-float__close" onClick={onClose} aria-label="Fechar" title="Fechar (Esc)">
              <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden>
                <path d="M6 6l12 12M18 6L6 18" />
              </svg>
            </button>
          )}
          {children}
        </div>,
        document.body,
      )}
    </>
  );
}

/** O que a lista da dica precisa saber: se está fixada (carros clicáveis) e como fechar. */
export interface TipEventsCtx {
  pinned: boolean;
  close: () => void;
}

/**
 * Dica fixada. Passando o mouse, a dica segue o cursor; ela se prende no lugar, para o usuário
 * escolher o carro ou o evento, pelo clique no ponto ou levando o mouse até ela (`pinSoft`, que
 * fecha sozinha quando o mouse sai). Sem lista na dica (toque, ou lista desligada), o clique
 * segue para `fallback`.
 */
function usePinnedTip(enabled: boolean) {
  const [pin, setPin] = useState<{ key: string; x: number; y: number; soft?: boolean } | null>(null);
  const last = useRef<{ x: number; y: number } | null>(null);
  useEffect(() => {
    if (!enabled) setPin(null);
  }, [enabled]);
  const close = useRef(() => setPin(null)).current;
  return {
    pin: enabled ? pin : null,
    close,
    /** Guarda onde o cursor está (o Recharts só dá a posição no tooltip). */
    track: (c: { x?: number; y?: number } | undefined) => {
      if (c && c.x !== undefined && c.y !== undefined) last.current = { x: c.x, y: c.y };
    },
    pinAt: (key: string) => {
      const c = last.current;
      // Clique no ponto: prende; na dica já presa pelo mouse, o clique a torna fixa de vez.
      if (c) setPin((p) => (p?.key === key && !p.soft ? null : { key, x: c.x, y: c.y }));
    },
    /** O mouse foi para a dica solta: ela fica onde está e passa a aceitar clique. */
    pinSoft: (key: string) => {
      const c = last.current;
      if (c) setPin({ key, x: c.x, y: c.y, soft: true });
    },
    /** Clique em cima do ponto com a dica presa pelo mouse: fica onde está, fixa de vez. */
    pinHard: () => setPin((p) => (p ? { key: p.key, x: p.x, y: p.y } : p)),
  };
}

const WEEKDAYS_PT = ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sáb'];
/** "qua, 18/11": no dia a dia da garagem o dia da semana explica metade do número. */
function weekdayLabel(iso: string): string {
  const wd = new Date(`${iso}T12:00:00Z`).getUTCDay();
  return `${WEEKDAYS_PT[wd]}, ${iso.slice(8, 10)}/${iso.slice(5, 7)}`;
}

// --- Legenda curta acima do gráfico -----------------------------------------

function Legend({
  items,
  note,
  noteTitle,
  tools,
  oneLine = false,
}: {
  items: { kind: 'line' | 'dash' | 'bar' | 'area' | 'hatch'; color: string; label: string }[];
  note?: ReactNode;
  /** A nota por extenso, para o title: numa linha só ela pode terminar em reticências. */
  noteTitle?: string;
  tools?: ReactNode;
  /** Legenda de altura fixa (uma linha): os gráficos da mesma linha de cartões ficam da mesma altura. */
  oneLine?: boolean;
}) {
  return (
    <div className={`chart__legend${oneLine ? ' chart__legend--line' : ''}`}>
      {items.map((it) => (
        <span key={it.label} className="chart__legend-item">
          <i
            className={`chart__key chart__key--${it.kind}`}
            style={{ '--key-color': it.color } as CSSProperties}
          />
          {it.label}
        </span>
      ))}
      {note && (
        <span className="chart__legend-note" title={noteTitle}>
          {note}
        </span>
      )}
      {tools && <span className="chart__legend-tools">{tools}</span>}
    </div>
  );
}

function niceStep(span: number): number {
  const raw = span / 4;
  const mag = 10 ** Math.floor(Math.log10(Math.max(raw, 1)));
  const norm = raw / mag;
  const f = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10;
  return f * mag;
}

/** Margem direita de todo gráfico de série: cabe metade do último rótulo do eixo X ("08/12", "dez/26") sem cortar. */
const CHART_RIGHT = 20;

interface NiceAxis {
  lo: number;
  hi: number;
  ticks: number[];
  /** Casas decimais do passo: todas as marcas do eixo saem com as mesmas. */
  decimals: number;
}

/**
 * Eixo de valor com passos redondos (1, 2, 2,5 ou 5 vezes uma potência de dez) e 4 a 5 marcas.
 * Nunca desce de zero nem passa de `cap` (100 nos percentuais); `fromZero` prende a base em zero
 * (barras). `decimals` é o máximo de casas que o passo pode ter (0 em contagem, 1 em percentual,
 * 2 em consumo).
 */
function niceAxis(min: number, max: number, { fromZero = false, cap = Infinity, decimals = 0 }: { fromZero?: boolean; cap?: number; decimals?: number } = {}): NiceAxis {
  let a = fromZero ? 0 : Math.max(0, Math.min(min, max));
  let b = Math.min(cap, Math.max(min, max, a));
  // Série chata (um ponto, ou todos iguais): abre um pouco em volta, para o passo não virar a menor casa.
  const least = Math.max(10 ** -decimals, Math.abs(b) * 0.02);
  if (b - a < least) {
    if (!fromZero) a = Math.max(0, a - least / 2);
    b = Math.min(cap, Math.max(b + least / 2, a + least));
  }
  for (let exp = -decimals; exp < 16; exp += 1) {
    for (const m of [1, 2, 2.5, 5]) {
      const d = Math.max(0, (m === 2.5 ? 1 : 0) - exp);
      if (d > decimals) continue;
      const step = m * 10 ** exp;
      let lo = Math.floor(a / step + 1e-9) * step;
      let hi = Math.ceil(b / step - 1e-9) * step;
      let n = Math.round((hi - lo) / step);
      if (n > 4) continue;
      // Poucas marcas: abre o eixo, uma para cima e outra para baixo, sem passar do teto nem de zero.
      for (let up = true; n < 3; up = !up) {
        const canUp = hi + step <= cap + 1e-9;
        const canDown = !fromZero && lo - step >= -1e-9;
        if (!canUp && !canDown) break;
        if ((up && canUp) || !canDown) hi += step;
        else lo -= step;
        n += 1;
      }
      const round = (v: number) => Math.round(v * 10 ** (d + 2)) / 10 ** (d + 2);
      const ticks = Array.from({ length: n + 1 }, (_, i) => round(lo + i * step));
      return { lo: ticks[0]!, hi: ticks[n]!, ticks, decimals: d };
    }
  }
  return { lo: a, hi: b, ticks: [a, b], decimals };
}

/**
 * Rótulo de km no eixo, um formato só para todas as marcas: o número inteiro ("2.000") nos eixos
 * pequenos e nos de MKBF (`full`); "95 mil" e "2,5 mi" nos grandes, com as mesmas casas em todas.
 */
function kmTickFormat(ticks: number[], full: boolean): (v: number) => string {
  const top = Math.max(0, ...ticks.map((t) => Math.abs(t)));
  const fits = (size: number, d: number) => ticks.every((t) => Math.abs((t / size) * 10 ** d - Math.round((t / size) * 10 ** d)) < 1e-6);
  const by = (size: number, d: number, suffix: string) => (v: number) => (v === 0 ? '0' : `${(v / size).toLocaleString('pt-BR', { minimumFractionDigits: d, maximumFractionDigits: d })} ${suffix}`);
  if (!full && top >= 1_000_000) return by(1_000_000, fits(1_000_000, 0) ? 0 : fits(1_000_000, 1) ? 1 : 2, 'mi');
  if (!full && top >= 10_000 && fits(1000, 0)) return by(1000, 0, 'mil');
  return (v) => formatNumber(v);
}

/** Máximo de rótulos no eixo X: cartões pequenos e cartões grandes (MKBF, Disponibilidade). */
const X_TICKS = 8;
/** Largura reservada a cada rótulo do eixo X ("08/12" em 12 px com respiro). */
const X_TICK_WIDTH = 48;
/**
 * Quantos rótulos cabem no eixo X: um a cada 48 px da área do gráfico (largura do cartão menos o eixo Y
 * e a margem direita). Em 1280 px dá os mesmos 8 de antes; em tela larga o eixo ganha rótulos em vez de
 * deixar vãos de 100 px entre eles. Antes de medir vale o 8.
 */
function useXTickMax(axisWidth: number) {
  const ref = useRef<HTMLDivElement>(null);
  const [max, setMax] = useState(X_TICKS);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      const plot = el.clientWidth - axisWidth - CHART_RIGHT;
      if (plot > 0) setMax(Math.max(4, Math.floor(plot / X_TICK_WIDTH)));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [axisWidth]);
  return [ref, max] as const;
}
const X_TICKS_LARGE = 10;

/**
 * Rótulos do eixo X de categoria: contados do último ponto para trás, com passo fixo, para o último
 * ponto (o dia ou o mês mais recente) ter sempre o rótulo e os cartões do mesmo período terem o mesmo
 * ritmo. O passo sai de uma lista curta (1, 2, 4, 7, 14, 28): cartões com 24 ou 26 dias no eixo (cada
 * fonte tem dado até um dia) ficam com o mesmo passo. Usar com `interval={0}`.
 */
const X_STEPS = [1, 2, 4, 7, 14, 28];
function xTicks(labels: string[], max: number): string[] {
  const n = labels.length;
  const step = X_STEPS.find((s) => Math.ceil(n / s) <= max) ?? Math.ceil(n / max);
  const out: string[] = [];
  for (let i = n - 1; i >= 0; i -= step) out.unshift(labels[i]!);
  return out;
}

/** "08/12" de uma data AAAA-MM-DD. */
const dayMonth = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;

/** O último mês da série está em curso: o dado vai só até `through` (AAAA-MM-DD), antes do fim do mês. */
function partialMonth(lastKey: string | undefined, through: string | undefined): boolean {
  if (!lastKey || !through || through.slice(0, 7) !== lastKey.slice(0, 7)) return false;
  const y = Number(through.slice(0, 4));
  const m = Number(through.slice(5, 7));
  return Number(through.slice(8, 10)) < new Date(Date.UTC(y, m, 0)).getUTCDate();
}

// --- MKBF por mês ----------------------------------------------------------

/** Um dia só, hora a hora: barras de quebras por hora; o MKBF do dia fica na legenda. */
export function MkbfHourChart({
  points,
  dayTotal,
}: {
  points: MkbfSeriesPoint[];
  dayTotal: { kmTraveled: number; unscheduledReturns: number; mkbf: number | null } | null;
}) {
  const rows = points.map((p) => ({ ...p, label: `${p.key}h` }));
  const axis = niceAxis(0, Math.max(1, ...rows.map((r) => r.unscheduledReturns)), { fromZero: true });
  const [tickRef, tickMax] = useXTickMax(36);
  return (
    <div className="chart chart--fill" ref={tickRef}>
      <Legend
        oneLine
        items={[{ kind: 'bar', color: 'var(--chart-1)', label: 'Quebras na hora' }]}
        noteTitle={dayTotal ? `MKBF do dia ${dayTotal.mkbf === null ? '—' : `${formatNumber(dayTotal.mkbf)} km`} · ${formatNumber(dayTotal.kmTraveled)} km ÷ ${dayTotal.unscheduledReturns} quebras` : undefined}
        note={
          dayTotal ? (
            <>
              MKBF do dia{' '}
              <b>{dayTotal.mkbf === null ? '—' : `${formatNumber(dayTotal.mkbf)} km`}</b> ·{' '}
              {formatNumber(dayTotal.kmTraveled)} km ÷ {dayTotal.unscheduledReturns} quebras
            </>
          ) : undefined
        }
      />
      <ResponsiveContainer>
        <ComposedChart data={rows} margin={{ top: 12, right: CHART_RIGHT, left: 0, bottom: 0 }}>
          <CartesianGrid vertical={false} />
          <XAxis dataKey="label" axisLine={false} tickLine={false} ticks={xTicks(rows.map((r) => r.label), tickMax)} interval={0} />
          <YAxis axisLine={false} tickLine={false} width={36} allowDecimals={false} domain={[axis.lo, axis.hi]} ticks={axis.ticks} />
          <Tooltip
            cursor={{ fill: 'var(--color-surface-hover)' }}
            content={({ active, payload }) => {
              if (!active || !payload?.length) return null;
              const p = payload[0]!.payload as (typeof rows)[number];
              return (
                <Tip
                  title={`Faixa ${p.label}`}
                  rows={[
                    {
                      label: 'Quebras',
                      value: String(p.unscheduledReturns),
                      color: 'var(--chart-1)',
                    },
                    ...(p.kmTraveled > 0
                      ? [{ label: 'Km lidos', value: formatNumber(p.kmTraveled) }]
                      : []),
                  ]}
                />
              );
            }}
          />
          <Bar
            dataKey="unscheduledReturns"
            fill="var(--chart-1)"
            radius={[4, 4, 0, 0]}
            {...CHART_ANIM}
          />
        </ComposedChart>
      </ResponsiveContainer>
    </div>
  );
}

export function MkbfTrendChart({
  points,
  bucket,
  target,
  events,
  onPick,
  through,
}: {
  points: MkbfSeriesPoint[];
  bucket: 'day' | 'month';
  /** Último dia com dado (AAAA-MM-DD): por mês, o mês em curso sai tracejado e a dica diz "até 08/12". */
  through?: string;
  /** Meta do MKBF (km): a linha tracejada do gráfico, a legenda e a dica do ponto. */
  target?: number;
  /** O que entra na dica do ponto, abaixo dos números: os carros que quebraram (dia AAAA-MM-DD ou mês AAAA-MM). */
  events?: (key: string, ctx: TipEventsCtx) => ReactNode;
  /** Clique no ponto sem lista na dica (toque): abre os eventos daquele dia ou mês. Com a lista, o clique fixa a dica. */
  onPick?: (key: string) => void;
}) {
  const tip = usePinnedTip(!!events);
  // Por mês, cada ponto é o MKBF do mês; por dia, a linha é o acumulado do período (o do dia fica no tooltip).
  const all = points.map((p) => ({
    ...p,
    month: p.key,
    label:
      bucket === 'month'
        ? monthLabel(`${p.key}-01T12:00:00`)
        : `${p.key.slice(8, 10)}/${p.key.slice(5, 7)}`,
    y: bucket === 'month' ? p.mkbf : p.mkbfToDate,
  }));
  // Zoom por mês: arrastar sobre o gráfico ou as lupas; mínimo de dois meses.
  const zoom = useChartZoom({
    prefKey: 'dash.zoom.mkbf',
    rows: all,
    keyOf: (r) => r.month,
    min: 2,
    onPick: events ? (r) => tip.pinAt(r.month) : onPick ? (r) => onPick(r.month) : undefined,
  });
  // Mês em curso (por mês, com o dado até antes do fim do mês): o último trecho da linha sai tracejado,
  // para a queda parcial não parecer um mês ruim. A linha cheia para no penúltimo mês.
  const partialKey = bucket === 'month' && partialMonth(all[all.length - 1]?.month, through) ? all[all.length - 1]!.month : null;
  const rows = zoom.visible.map((r, i, list) => {
    const tailFrom = partialKey && list[list.length - 1]?.month === partialKey ? list.length - 2 : Infinity;
    return { ...r, yMain: i === list.length - 1 && tailFrom !== Infinity ? null : r.y, yTail: i >= tailFrom ? r.y : null };
  });
  const tailed = rows.some((r) => r.yTail !== null);
  const valid = rows.filter((r) => r.y !== null).map((r) => r.y as number);
  const avg =
    bucket === 'month' && valid.length ? valid.reduce((a, b) => a + b, 0) / valid.length : null;

  // Eixo apertado no intervalo real: a variação entre meses é o que importa,
  // não a distância até zero.
  // A meta entra na conta do eixo: a linha dela aparece sempre, com o dado acima ou abaixo.
  const inAxis = target !== undefined ? [...valid, target] : valid;
  const min = inAxis.length ? Math.min(...inAxis) : 0;
  const max = inAxis.length ? Math.max(...inAxis) : 1;
  const step = niceStep(Math.max(max - min, 1) * 1.6);
  const lo = Math.max(0, Math.floor((min - step) / step) * step);
  const hi = Math.ceil((max + step * 0.6) / step) * step;
  const ticks: number[] = [];
  for (let v = lo; v <= hi + 0.001; v += step) ticks.push(Math.round(v));

  const first = rows[0];
  const last = rows[rows.length - 1];
  const pointTip = (p: (typeof all)[number]) => {
    const km = (v: number | null) => (v === null ? '—' : `${formatNumber(v)} km`);
    // Por dia a linha é o acumulado: a dica diz os dois, com nome, para o número não contradizer a linha.
    const tipRows: TipRow[] =
      bucket === 'day'
        ? [
            { label: 'MKBF do dia', value: km(p.mkbf) },
            { label: 'Acumulado no período', value: km(p.mkbfToDate), color: 'var(--chart-1)' },
          ]
        : [{ label: 'MKBF do mês', value: km(p.mkbf), color: 'var(--chart-1)' }];
    if (target !== undefined) tipRows.push({ label: 'Meta', value: `${formatNumber(target)} km` });
    tipRows.push({ label: 'Km rodados', value: `${formatNumber(p.kmTraveled)} km` }, { label: 'Quebras', value: String(p.unscheduledReturns) });
    const title = bucket === 'day' ? weekdayLabel(p.month) : p.month === partialKey && through ? `${p.label} · até ${dayMonth(through)}` : p.label;
    return { title, tipRows };
  };
  const pinned = tip.pin && events ? all.find((r) => r.month === tip.pin!.key) : undefined;
  const pinTip = pinned ? pointTip(pinned) : null;
  return (
    <div className="chart chart--fill chart--zoomable">
      {pinned && pinTip && tip.pin && events && (
        <FloatingTip x={tip.pin.x} y={tip.pin.y} pinned soft={tip.pin.soft} onPin={tip.pinHard} onClose={tip.close}>
          <Tip title={pinTip.title} rows={pinTip.tipRows}>
            {events(pinned.month, { pinned: true, close: tip.close })}
          </Tip>
        </FloatingTip>
      )}
      <Legend
        oneLine
        items={[
          {
            kind: 'area',
            color: 'var(--chart-1)',
            label: bucket === 'month' ? 'MKBF do mês' : 'MKBF acumulado no período',
          },
          // A média simples dos meses em linha cheia e fina; o tracejado é só da meta, como na
          // Disponibilidade. Não é o MKBF do período (km ÷ quebras do período todo, o número do cartão).
          ...(avg !== null
            ? [
                {
                  kind: 'line' as const,
                  color: 'var(--chart-2)',
                  label: `Média dos meses ${formatNumber(Math.round(avg))} km`,
                },
              ]
            : []),
          ...(target !== undefined ? [{ kind: 'dash' as const, color: 'var(--color-text-muted)', label: `Meta ${formatNumber(target)} km` }] : []),
        ]}
        noteTitle={tailed && through ? `Mês em curso: dado até ${dayMonth(through)} (trecho tracejado)` : undefined}
        note={tailed && through ? <span className="chart__legend-opt">Mês em curso até {dayMonth(through)}</span> : undefined}
        tools={
          <ZoomTools
            zoom={zoom}
            rangeLabel={first && last ? `${first.label} – ${last.label}` : ''}
          />
        }
      />
      <ResponsiveContainer>
        <AreaChart
          data={rows}
          margin={{ top: 18, right: CHART_RIGHT, left: 0, bottom: 0 }}
          {...zoom.chartProps}
        >
          <defs>
            <linearGradient id="mkbfFill" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="var(--chart-1)" stopOpacity={0.26} />
              <stop offset="100%" stopColor="var(--chart-1)" stopOpacity={0.02} />
            </linearGradient>
          </defs>
          <CartesianGrid vertical={false} />
          <XAxis
            dataKey="label"
            axisLine={false}
            tickLine={false}
            padding={{ left: 18, right: 18 }}
            ticks={xTicks(rows.map((r) => r.label), X_TICKS_LARGE)}
            interval={0}
          />
          <YAxis
            axisLine={false}
            tickLine={false}
            width={52}
            domain={[lo, hi]}
            ticks={ticks}
            tickFormatter={(v: number) => formatNumber(v)}
          />
          {avg !== null && <ReferenceLine y={avg} className="chart__avg" />}
          {target !== undefined && <ReferenceLine y={target} />}
          {zoom.drag && rows[zoom.drag.a] && rows[zoom.drag.b] && (
            <ReferenceArea
              x1={rows[zoom.drag.a]!.label}
              x2={rows[zoom.drag.b]!.label}
              fill="var(--color-text-muted)"
              fillOpacity={0.12}
              stroke="var(--color-text-muted)"
              strokeOpacity={0.5}
            />
          )}
          <Tooltip
            cursor={{ stroke: 'var(--color-border-strong)' }}
            content={({ active, payload, coordinate }) => {
              tip.track(coordinate);
              if (!active || !payload?.length || tip.pin) return null;
              const p = payload[0]!.payload as (typeof rows)[number];
              const { title, tipRows } = pointTip(p);
              const dragging = zoom.drag !== null && zoom.drag.a !== zoom.drag.b;
              if (!events || dragging || !coordinate) return <Tip title={title} rows={tipRows} />;
              return (
                <FloatingTip x={coordinate.x} y={coordinate.y} armKey={p.month} onEnter={() => tip.pinSoft(p.month)}>
                  <Tip title={title} rows={tipRows}>
                    {events(p.month, { pinned: false, close: tip.close })}
                  </Tip>
                </FloatingTip>
              );
            }}
          />
          <Area
            type="monotone"
            dataKey="yMain"
            stroke="var(--chart-1)"
            strokeWidth={2.4}
            fill="url(#mkbfFill)"
            connectNulls={false}
            dot={{ r: 3.5, fill: 'var(--chart-1)', stroke: 'var(--color-surface)', strokeWidth: 2 }}
            activeDot={{
              r: 5.5,
              fill: 'var(--chart-1)',
              stroke: 'var(--color-surface)',
              strokeWidth: 2,
            }}
            {...CHART_ANIM}
          >
            <LabelList
              dataKey="yMain"
              content={({ x, y, value, index }) => {
                // Só o último mês leva o número: é o que o gestor lê de longe.
                if (
                  index !== rows.length - 1 ||
                  value === null ||
                  value === undefined ||
                  x === undefined ||
                  y === undefined
                )
                  return null;
                return (
                  <text
                    x={Number(x)}
                    y={Number(y) - 12}
                    textAnchor="end"
                    className="chart__endlabel"
                  >
                    {formatNumber(Number(value))} km
                  </text>
                );
              }}
            />
          </Area>
          {/* Mês em curso: o último trecho tracejado, com o número do mês até o último dia com dado. */}
          {tailed && (
            <Area
              type="monotone"
              dataKey="yTail"
              stroke="var(--chart-1)"
              strokeWidth={2.4}
              strokeDasharray="4 3"
              fill="none"
              connectNulls={false}
              dot={{ r: 3.5, fill: 'var(--color-surface)', stroke: 'var(--chart-1)', strokeWidth: 2 }}
              activeDot={{ r: 5.5, fill: 'var(--chart-1)', stroke: 'var(--color-surface)', strokeWidth: 2 }}
              {...CHART_ANIM}
            >
              <LabelList
                dataKey="yTail"
                content={({ x, y, value, index }) => {
                  if (index !== rows.length - 1 || value === null || value === undefined || x === undefined || y === undefined) return null;
                  return (
                    <text x={Number(x)} y={Number(y) - 12} textAnchor="end" className="chart__endlabel">
                      {formatNumber(Number(value))} km
                    </text>
                  );
                }}
              />
            </Area>
          )}
        </AreaChart>
      </ResponsiveContainer>
    </div>
  );
}

// --- Disponibilidade dia a dia -----------------------------------------------

/**
 * Vários dias: a disponibilidade operacional de cada dia, a frota apta na saída e a meta; zoom por dia.
 * Com `events`, o tooltip do dia leva junto o que derrubou o número (os carros
 * indisponíveis) e flutua sobre a página; clicar no dia chama `onPickDay`.
 */
export function AvailabilityByDayChart({
  data,
  target,
  events,
  onPickDay,
}: {
  data: AvailabilityDayPoint[];
  /** Meta da Disponibilidade operacional em fração (0,866), a mesma do cartão: vem da API. */
  target: number;
  /** O que entra no tooltip do dia, abaixo dos números (data ISO). */
  events?: (date: string, ctx: TipEventsCtx) => ReactNode;
  onPickDay?: (date: string) => void;
}) {
  const tip = usePinnedTip(!!events);
  const all = data.map((d) => ({
    key: d.date,
    label: `${d.date.slice(8, 10)}/${d.date.slice(5, 7)}`,
    pct: Math.round(d.rate * 1000) / 10,
    ready: Math.round(d.ready * 1000) / 10,
  }));
  const zoom = useChartZoom({
    prefKey: 'dash.zoom.availabilityDays',
    rows: all,
    keyOf: (r) => r.key,
    min: 3,
    // Com a lista na dica, o clique prende a dica no dia; sem ela, abre os carros direto.
    onPick: events ? (r) => tip.pinAt(r.key) : onPickDay ? (r) => onPickDay(r.key) : undefined,
  });
  const rows = zoom.visible;
  // A meta vem da API (93% das horas exigidas); com casa decimal quando houver.
  const targetPct = Math.round(target * 1000) / 10;
  const targetText = `${targetPct.toLocaleString('pt-BR')}%`;
  const minPct = rows.length ? Math.min(...rows.map((r) => r.pct)) : 0;
  const minShown = rows.length ? Math.min(minPct, ...rows.map((r) => r.ready)) : 0;
  const lo = Math.max(0, Math.floor(Math.min(minShown - 2, targetPct - 3) / 5) * 5);
  const ticks: number[] = [];
  for (let v = lo; v <= 100; v += 5) ticks.push(v);
  const belowTarget = minPct < targetPct;
  const color = belowTarget ? 'var(--chart-5)' : 'var(--chart-4)';
  const avg = rows.length ? rows.reduce((a, r) => a + r.pct, 0) / rows.length : null;
  const worst = rows.length ? rows.reduce((a, b) => (b.pct < a.pct ? b : a)) : null;
  // No máximo dez rótulos no eixo X, qualquer que seja o período (um ano por dia são mais de 300 pontos), contados do último dia.
  const dayTicks = xTicks(rows.map((r) => r.label), X_TICKS_LARGE);
  const dayTipRows = (p: (typeof all)[number]): TipRow[] => [
    { label: 'Operacional', value: `${p.pct.toLocaleString('pt-BR')}%`, color },
    { label: 'Apta na saída', value: `${p.ready.toLocaleString('pt-BR')}%`, color: 'var(--chart-2)' },
    { label: 'Meta', value: targetText },
  ];
  const pinned = tip.pin && events ? all.find((r) => r.key === tip.pin!.key) : undefined;
  return (
    <div className="chart chart--fill chart--zoomable">
      {pinned && tip.pin && events && (
        <FloatingTip x={tip.pin.x} y={tip.pin.y} pinned soft={tip.pin.soft} onPin={tip.pinHard} onClose={tip.close}>
          <Tip title={weekdayLabel(pinned.key)} rows={dayTipRows(pinned)}>
            {events(pinned.key, { pinned: true, close: tip.close })}
          </Tip>
        </FloatingTip>
      )}
      <Legend
        oneLine
        items={[
          { kind: 'area', color, label: 'Operacional' },
          { kind: 'line', color: 'var(--chart-2)', label: 'Apta na saída' },
          { kind: 'dash', color: 'var(--color-text-muted)', label: `Meta ${targetText}` },
        ]}
        noteTitle={worst && avg !== null ? `média ${avg.toLocaleString('pt-BR', { maximumFractionDigits: 1 })}% · pior dia ${worst.label} · ${worst.pct.toLocaleString('pt-BR')}%` : undefined}
        note={
          worst && avg !== null ? (
            <>
              média <b>{avg.toLocaleString('pt-BR', { maximumFractionDigits: 1 })}%</b>
              {/* Em cartão estreito o pior dia sai inteiro (fica no title), em vez de cortar no meio do número. */}
              <span className="chart__legend-opt">
                {' '}
                · pior dia <b>{worst.label}</b> · {worst.pct.toLocaleString('pt-BR')}%
              </span>
            </>
          ) : undefined
        }
        tools={<ZoomTools zoom={zoom} rangeLabel={rows.length ? `${rows[0]!.label} – ${rows[rows.length - 1]!.label}` : ''} />}
      />
      <ResponsiveContainer>
        <ComposedChart data={rows} margin={{ top: 12, right: CHART_RIGHT, left: 0, bottom: 0 }} {...zoom.chartProps}>
          <defs>
            <linearGradient id="availDayFill" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={color} stopOpacity={0.26} />
              <stop offset="100%" stopColor={color} stopOpacity={0.02} />
            </linearGradient>
          </defs>
          <CartesianGrid vertical={false} />
          <XAxis dataKey="label" axisLine={false} tickLine={false} ticks={dayTicks} interval={0} />
          <YAxis axisLine={false} tickLine={false} width={44} domain={[lo, 100]} ticks={ticks} tickFormatter={(v: number) => `${v}%`} />
          <ReferenceLine y={targetPct} />
          {zoom.drag && rows[zoom.drag.a] && rows[zoom.drag.b] && (
            <ReferenceArea x1={rows[zoom.drag.a]!.label} x2={rows[zoom.drag.b]!.label} fill="var(--color-text-muted)" fillOpacity={0.12} stroke="var(--color-text-muted)" strokeOpacity={0.5} />
          )}
          <Tooltip
            cursor={{ stroke: 'var(--color-border-strong)' }}
            content={({ active, payload, coordinate }) => {
              tip.track(coordinate);
              // Dica fixada: a do mouse some, para não cobrir a que o usuário está lendo.
              if (!active || !payload?.length || tip.pin) return null;
              const p = payload[0]!.payload as (typeof rows)[number];
              // Arrastando para aproximar, a lista só atrapalha: fica o tooltip curto.
              const dragging = zoom.drag !== null && zoom.drag.a !== zoom.drag.b;
              if (!events || dragging || !coordinate) return <Tip title={p.label} rows={dayTipRows(p)} />;
              return (
                <FloatingTip x={coordinate.x} y={coordinate.y} armKey={p.key} onEnter={() => tip.pinSoft(p.key)}>
                  <Tip title={weekdayLabel(p.key)} rows={dayTipRows(p)}>
                    {events(p.key, { pinned: false, close: tip.close })}
                  </Tip>
                </FloatingTip>
              );
            }}
          />
          <Area type="monotone" dataKey="pct" stroke={color} strokeWidth={2.4} fill="url(#availDayFill)" dot={rows.length <= 31 ? { r: 3, fill: color, stroke: 'var(--color-surface)', strokeWidth: 2 } : false} activeDot={{ r: 5, fill: color, stroke: 'var(--color-surface)', strokeWidth: 2 }} {...CHART_ANIM} />
          <Line type="monotone" dataKey="ready" stroke="var(--chart-2)" strokeWidth={1.8} strokeOpacity={0.8} dot={false} activeDot={{ r: 4, fill: 'var(--chart-2)', stroke: 'var(--color-surface)', strokeWidth: 2 }} {...CHART_ANIM} />
        </ComposedChart>
      </ResponsiveContainer>
    </div>
  );
}

// --- Disponibilidade por faixa horária --------------------------------------

export function AvailabilityByHourChart({
  data,
  target,
  days = 7,
  dayLabel = 'hoje',
  events,
  onPick,
}: {
  data: HourAvailability[];
  /** Meta da Disponibilidade operacional em fração (0,866), a mesma do cartão: vem da API. */
  target: number;
  /** Dias da média, para a legenda. */
  days?: number;
  /** Nome da curva do dia ("hoje", "21/11"); nulo quando só há média. */
  dayLabel?: string | null;
  /** O que entra no tooltip da faixa, abaixo dos números (hora de 0 a 23). */
  events?: (hour: number, ctx: TipEventsCtx) => ReactNode;
  onPick?: () => void;
}) {
  const tip = usePinnedTip(!!events);
  // O dia inteiro, da 0h às 23h: as 24 faixas sempre no eixo, na ordem do relógio; faixa sem dado fica vazia.
  const byHour = new Map(data.map((d) => [d.hour, d]));
  const all = Array.from({ length: 24 }, (_, hour) => {
    const d = byHour.get(hour);
    return {
      hour: `${String(hour).padStart(2, '0')}h`,
      key: String(hour),
      pct: d?.rate == null ? null : Math.round(d.rate * 1000) / 10,
      today: d?.today == null ? null : Math.round(d.today * 1000) / 10,
    };
  });
  // Zoom por faixa horária: arrastar sobre o gráfico ou as lupas; mínimo de três faixas.
  const zoom = useChartZoom({
    prefKey: 'dash.zoom.availability',
    rows: all,
    keyOf: (r) => r.key,
    min: 3,
    onPick: events ? (r) => tip.pinAt(r.key) : onPick ? () => onPick() : undefined,
  });
  const rows = zoom.visible;
  const todays = rows.filter((r) => r.today !== null);
  const pcts = rows.flatMap((r) => [r.pct, r.today]).filter((v): v is number => v !== null);
  const minPct = pcts.length ? Math.min(...pcts) : 0;
  const worst = todays.length
    ? todays.reduce((a, b) => ((b.today as number) < (a.today as number) ? b : a))
    : null;
  // A meta vem da API (93% das horas exigidas); com casa decimal quando houver.
  const targetPct = Math.round(target * 1000) / 10;
  const targetText = `${targetPct.toLocaleString('pt-BR')}%`;
  // Janela do eixo: do que couber abaixo da meta e do pior ponto até 100%.
  const lo = Math.max(0, Math.floor(Math.min(minPct - 2, targetPct - 3) / 5) * 5);
  const ticks: number[] = [];
  for (let v = lo; v <= 100; v += 5) ticks.push(v);
  const belowTarget = minPct < targetPct;
  const color = belowTarget ? 'var(--chart-5)' : 'var(--chart-4)';

  // Eixo do relógio: marcas nas horas redondas a partir da 0h (00h, 03h, 06h…), não contadas do fim.
  const hourStep = [1, 2, 3, 4, 6].find((s) => Math.ceil(rows.length / s) <= X_TICKS_LARGE) ?? 6;
  const hourTicks = rows.filter((r) => Number(r.key) % hourStep === 0).map((r) => r.hour);
  const hourTipRows = (p: (typeof all)[number]): TipRow[] => [
    {
      label: dayLabel ? dayLabel.charAt(0).toUpperCase() + dayLabel.slice(1) : 'Dia',
      value: p.today === null ? '—' : `${p.today.toLocaleString('pt-BR')}%`,
      color,
    },
    {
      label: `Média ${days} dias`,
      value: p.pct === null ? '—' : `${p.pct.toLocaleString('pt-BR')}%`,
      color: 'var(--chart-2)',
    },
    { label: 'Meta', value: targetText },
  ];
  const pinned = tip.pin && events ? all.find((r) => r.key === tip.pin!.key) : undefined;
  return (
    <div className="chart chart--fill chart--zoomable">
      {pinned && tip.pin && events && (
        <FloatingTip x={tip.pin.x} y={tip.pin.y} pinned soft={tip.pin.soft} onPin={tip.pinHard} onClose={tip.close}>
          <Tip title={`Faixa ${pinned.hour}`} rows={hourTipRows(pinned)}>
            {events(Number(pinned.key), { pinned: true, close: tip.close })}
          </Tip>
        </FloatingTip>
      )}
      <Legend
        oneLine
        items={[
          ...(dayLabel ? [{ kind: 'area' as const, color, label: dayLabel.charAt(0).toUpperCase() + dayLabel.slice(1) }] : []),
          { kind: 'line', color: 'var(--chart-2)', label: `Média ${days} dias` },
          { kind: 'dash', color: 'var(--color-text-muted)', label: `Meta ${targetText}` },
        ]}
        noteTitle={worst && dayLabel ? `pior faixa de ${dayLabel} ${worst.hour} · ${(worst.today as number).toLocaleString('pt-BR')}%` : undefined}
        note={
          worst && dayLabel ? (
            <>
              pior faixa de {dayLabel} <b>{worst.hour}</b> ·{' '}
              {(worst.today as number).toLocaleString('pt-BR')}%
            </>
          ) : undefined
        }
        tools={
          <ZoomTools
            zoom={zoom}
            rangeLabel={rows.length ? `${rows[0]!.hour} – ${rows[rows.length - 1]!.hour}` : ''}
          />
        }
      />
      <ResponsiveContainer>
        <ComposedChart
          data={rows}
          margin={{ top: 12, right: CHART_RIGHT, left: 0, bottom: 0 }}
          {...zoom.chartProps}
        >
          <defs>
            <linearGradient id="availFill" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={color} stopOpacity={0.26} />
              <stop offset="100%" stopColor={color} stopOpacity={0.02} />
            </linearGradient>
          </defs>
          <CartesianGrid vertical={false} />
          <XAxis dataKey="hour" axisLine={false} tickLine={false} ticks={hourTicks} interval={0} />
          <YAxis
            axisLine={false}
            tickLine={false}
            width={44}
            domain={[lo, 100]}
            ticks={ticks}
            tickFormatter={(v: number) => `${v}%`}
          />
          <ReferenceLine y={targetPct} />
          {zoom.drag && rows[zoom.drag.a] && rows[zoom.drag.b] && (
            <ReferenceArea
              x1={rows[zoom.drag.a]!.hour}
              x2={rows[zoom.drag.b]!.hour}
              fill="var(--color-text-muted)"
              fillOpacity={0.12}
              stroke="var(--color-text-muted)"
              strokeOpacity={0.5}
            />
          )}
          <Tooltip
            cursor={{ stroke: 'var(--color-border-strong)' }}
            content={({ active, payload, coordinate }) => {
              tip.track(coordinate);
              if (!active || !payload?.length || tip.pin) return null;
              const p = payload[0]!.payload as (typeof rows)[number];
              const dragging = zoom.drag !== null && zoom.drag.a !== zoom.drag.b;
              if (!events || dragging || !coordinate) return <Tip title={`Faixa ${p.hour}`} rows={hourTipRows(p)} />;
              return (
                <FloatingTip x={coordinate.x} y={coordinate.y} armKey={String(p.key)} onEnter={() => tip.pinSoft(String(p.key))}>
                  <Tip title={`Faixa ${p.hour}`} rows={hourTipRows(p)}>
                    {events(Number(p.key), { pinned: false, close: tip.close })}
                  </Tip>
                </FloatingTip>
              );
            }}
          />
          <Area
            type="monotone"
            dataKey="today"
            stroke={color}
            strokeWidth={2.4}
            fill="url(#availFill)"
            connectNulls={false}
            dot={false}
            activeDot={{ r: 5, fill: color, stroke: 'var(--color-surface)', strokeWidth: 2 }}
            {...CHART_ANIM}
          />
          <Line
            type="monotone"
            dataKey="pct"
            stroke="var(--chart-2)"
            strokeWidth={1.8}
            strokeOpacity={0.8}
            dot={false}
            activeDot={{
              r: 4,
              fill: 'var(--chart-2)',
              stroke: 'var(--color-surface)',
              strokeWidth: 2,
            }}
            {...CHART_ANIM}
          />
        </ComposedChart>
      </ResponsiveContainer>
    </div>
  );
}

// --- Eventos por dia -------------------------------------------------------

export function EventsPerDayChart({
  data,
  bucket = 'day',
}: {
  data: DayCount[];
  bucket?: 'hour' | 'day' | 'week';
}) {
  const [tickRef, tickMax] = useXTickMax(30);
  // Barras = quebras do dia (da semana, da hora); linha = média móvel de 7 dias (4 semanas, 3 horas), que tira o ruído.
  const win = bucket === 'week' ? 4 : bucket === 'hour' ? 3 : 7;
  const rows = data.map((d, i) => {
    const dt = new Date(bucket === 'hour' ? `${d.date.slice(0, 10)}T12:00:00` : `${d.date}T12:00:00`);
    const slice = data.slice(Math.max(0, i - (win - 1)), i + 1);
    const avg = Math.round((slice.reduce((s, x) => s + x.count, 0) / slice.length) * 10) / 10;
    return {
      ...d,
      avg,
      label: bucket === 'hour' ? `${d.date.slice(11, 13)}h` : `${String(dt.getDate()).padStart(2, '0')}/${String(dt.getMonth() + 1).padStart(2, '0')}`,
    };
  });
  const last = rows[rows.length - 1];
  const total = rows.reduce((s, r) => s + r.count, 0);
  const axis = niceAxis(0, Math.max(1, ...rows.map((r) => Math.max(r.count, r.avg))), { fromZero: true });
  const lastLabel = bucket === 'hour' ? 'total do dia' : bucket === 'week' ? 'semana atual' : 'último dia';

  return (
    <div className="chart chart--fill" ref={tickRef}>
      <Legend
        oneLine
        items={[
          { kind: 'bar', color: 'var(--chart-3)', label: bucket === 'week' ? 'Quebras na semana' : bucket === 'hour' ? 'Quebras na hora' : 'Quebras no dia' },
          {
            kind: 'line',
            color: 'var(--chart-1)',
            label: bucket === 'week' ? 'Média de 4 semanas' : bucket === 'hour' ? 'Média de 3 horas' : 'Média de 7 dias',
          },
        ]}
        noteTitle={last ? `${lastLabel} ${bucket === 'hour' ? formatNumber(total) : last.count}${bucket === 'hour' ? '' : ` · período ${formatNumber(total)}`}` : undefined}
        note={
          last ? (
            bucket === 'hour' ? (
              <>
                {lastLabel} <b>{formatNumber(total)}</b>
              </>
            ) : (
              <>
                {/* O valor do último dia já está em cima da barra: em cartão estreito fica só o total do período. */}
                <span className="chart__legend-opt">
                  {lastLabel} <b>{last.count}</b> ·{' '}
                </span>
                período {formatNumber(total)}
              </>
            )
          ) : undefined
        }
      />
      <ResponsiveContainer>
        <ComposedChart
          data={rows}
          margin={{ top: 16, right: CHART_RIGHT, left: 0, bottom: 0 }}
          barCategoryGap="35%"
        >
          <CartesianGrid vertical={false} />
          <XAxis dataKey="label" axisLine={false} tickLine={false} ticks={xTicks(rows.map((r) => r.label), tickMax)} interval={0} />
          <YAxis axisLine={false} tickLine={false} width={30} allowDecimals={false} domain={[axis.lo, axis.hi]} ticks={axis.ticks} tickFormatter={(v: number) => formatNumber(v)} />
          <Tooltip
            cursor={{ fill: 'var(--color-surface-hover)' }}
            content={({ active, payload }) => {
              if (!active || !payload?.length) return null;
              const p = payload[0]!.payload as (typeof rows)[number];
              return (
                <Tip
                  title={bucket === 'week' ? `Semana de ${p.label}` : p.label}
                  rows={[
                    { label: 'Quebras', value: String(p.count), color: 'var(--chart-3)' },
                    {
                      label: bucket === 'week' ? 'Média 4 semanas' : bucket === 'hour' ? 'Média 3 horas' : 'Média 7 dias',
                      value: p.avg.toLocaleString('pt-BR'),
                      color: 'var(--chart-1)',
                    },
                  ]}
                />
              );
            }}
          />
          <Bar dataKey="count" radius={[4, 4, 0, 0]} {...CHART_ANIM}>
            {rows.map((r, i) => (
              <Cell
                key={r.date}
                fill="var(--chart-3)"
                fillOpacity={i === rows.length - 1 ? 1 : 0.5}
              />
            ))}
            <LabelList
              dataKey="count"
              content={({ x, y, width, value, index }) => {
                if (
                  index !== rows.length - 1 ||
                  x === undefined ||
                  y === undefined ||
                  width === undefined
                )
                  return null;
                return (
                  <text
                    x={Number(x) + Number(width) / 2}
                    y={Number(y) - 6}
                    textAnchor="middle"
                    className="chart__endlabel"
                  >
                    {String(value)}
                  </text>
                );
              }}
            />
          </Bar>
          <Line
            type="monotone"
            dataKey="avg"
            stroke="var(--chart-1)"
            strokeWidth={2.2}
            dot={false}
            activeDot={{
              r: 4,
              fill: 'var(--chart-1)',
              stroke: 'var(--color-surface)',
              strokeWidth: 2,
            }}
            {...CHART_ANIM}
          />
        </ComposedChart>
      </ResponsiveContainer>
    </div>
  );
}

// --- Burndown das preventivas ------------------------------------------------

/**
 * Preventivas do mês, dia a dia: a linha "Ideal" (tracejada) desce do total
 * planejado a zero no último dia; "Faltam" (laranja) é o que ainda falta
 * executar e para em hoje; as barras discretas são as executadas no dia, num
 * eixo próprio escondido (ocupam o terço de baixo, para não competir com as
 * linhas; o número exato está no tooltip).
 */
export function PreventiveBurndownChart({
  points,
  asOf,
  labels,
}: {
  points: PreventiveBurndownPoint[];
  asOf: string;
  /** axisLeft/axisDay: o nome de cada eixo (o da esquerda é o acumulado, o da direita, o do dia). */
  labels: { ideal: string; remaining: string; plannedDay: string; executedDay: string; due: string; axisLeft?: string; axisDay?: string };
}) {
  // Planejadas no dia: as janelas que vencem naquele dia (a diferença do acumulado).
  const rows = points.map((p, i) => ({ ...p, label: p.day.slice(8, 10), plannedDay: p.dueCumulative - (i > 0 ? points[i - 1]!.dueCumulative : 0) }));
  const lastIdx = rows.reduce((acc, r, i) => (r.remaining !== null ? i : acc), -1);
  const last = lastIdx >= 0 ? rows[lastIdx] : undefined;
  const maxDay = rows.reduce((m, r) => Math.max(m, r.executedDay, r.plannedDay), 0);
  // Os dois eixos em passos redondos. O do dia vai até 2,5 vezes o topo das barras (elas ficam no
  // terço de baixo) e só mostra as marcas que existem nas barras.
  const leftAx = niceAxis(0, Math.max(1, ...rows.map((r) => Math.max(r.dueCumulative, r.remaining ?? 0, r.idealRemaining))), { fromZero: true });
  const dayAx = niceAxis(0, Math.max(1, maxDay), { fromZero: true });
  const today = rows.find((r) => r.day === asOf && r.day !== rows[rows.length - 1]?.day);
  // No toque o Recharts só abre o tooltip sem o atraso dos eventos agrupados.
  const touch = typeof window !== 'undefined' && !canHover() ? { throttledEvents: [] as ReadonlyArray<keyof GlobalEventHandlersEventMap> } : {};
  return (
    <div className="chart chart--fill">
      <Legend
        oneLine
        items={[
          { kind: 'dash', color: 'var(--color-text-muted)', label: labels.ideal },
          { kind: 'line', color: 'var(--chart-1)', label: labels.remaining },
          // A chave com a mesma opacidade da barra, para bater com o que está no gráfico.
          { kind: 'bar', color: 'color-mix(in srgb, var(--color-text-muted) 35%, transparent)', label: labels.plannedDay },
          { kind: 'bar', color: 'color-mix(in srgb, var(--chart-3) 70%, transparent)', label: labels.executedDay },
        ]}
      />
      <ResponsiveContainer>
        <ComposedChart data={rows} margin={{ top: 26, right: 4, left: 0, bottom: 0 }} barCategoryGap="22%" barGap={1} {...touch}>
          <CartesianGrid vertical={false} yAxisId="left" />
          <XAxis dataKey="label" axisLine={false} tickLine={false} interval="preserveStartEnd" minTickGap={14} />
          <YAxis
            yAxisId="left"
            axisLine={false}
            tickLine={false}
            width={34}
            allowDecimals={false}
            domain={[leftAx.lo, leftAx.hi]}
            ticks={leftAx.ticks}
            tickFormatter={(v: number) => formatNumber(v)}
            label={{ value: labels.axisLeft ?? 'acumulado', position: 'top', offset: 12, className: 'chart__axis-name', textAnchor: 'start', dx: -14 }}
          />
          {/* Escala das barras do dia, à direita: as barras ficam no terço de baixo, sob as linhas. */}
          <YAxis
            yAxisId="day"
            orientation="right"
            axisLine={false}
            tickLine={false}
            width={30}
            allowDecimals={false}
            domain={[0, dayAx.hi * 2.5]}
            ticks={dayAx.ticks}
            tickFormatter={(v: number) => formatNumber(v)}
            label={{ value: labels.axisDay ?? 'por dia', position: 'top', offset: 12, className: 'chart__axis-name', textAnchor: 'end', dx: 12 }}
          />
          {today && <ReferenceLine yAxisId="left" x={today.label} stroke="var(--color-border-strong)" strokeDasharray="2 3" />}
          <Tooltip
            cursor={{ fill: 'var(--color-surface-hover)' }}
            content={({ active, payload }) => {
              if (!active || !payload?.length) return null;
              const p = payload[0]!.payload as (typeof rows)[number];
              return (
                <Tip
                  title={weekdayLabel(p.day)}
                  rows={[
                    { label: labels.remaining, value: p.remaining === null ? '—' : formatNumber(p.remaining), color: 'var(--chart-1)' },
                    { label: labels.ideal, value: formatNumber(Math.round(p.idealRemaining * 10) / 10), color: 'var(--color-text-muted)' },
                    { label: labels.plannedDay, value: formatNumber(p.plannedDay), color: 'var(--color-text-muted)' },
                    { label: labels.executedDay, value: formatNumber(p.executedDay), color: 'var(--chart-3)' },
                    { label: labels.due, value: formatNumber(p.dueCumulative) },
                  ]}
                />
              );
            }}
          />
          <Bar yAxisId="day" dataKey="plannedDay" fill="var(--color-text-muted)" fillOpacity={0.35} radius={[4, 4, 0, 0]} maxBarSize={10} {...CHART_ANIM} />
          <Bar yAxisId="day" dataKey="executedDay" fill="var(--chart-3)" fillOpacity={0.7} radius={[4, 4, 0, 0]} maxBarSize={10} {...CHART_ANIM} />
          <Line
            yAxisId="left"
            type="linear"
            dataKey="idealRemaining"
            stroke="var(--color-text-muted)"
            strokeWidth={1.6}
            strokeDasharray="5 4"
            dot={false}
            activeDot={false}
            {...CHART_ANIM}
          />
          <Line
            yAxisId="left"
            type="linear"
            dataKey="remaining"
            stroke="var(--chart-1)"
            strokeWidth={2.4}
            connectNulls={false}
            dot={false}
            activeDot={{ r: 4.5, fill: 'var(--chart-1)', stroke: 'var(--color-surface)', strokeWidth: 2 }}
            {...CHART_ANIM}
          >
            <LabelList
              dataKey="remaining"
              content={({ x, y, value, index }) => {
                // Só o último dia contado leva o número: quanto ainda falta hoje.
                if (index !== lastIdx || !last || value === null || value === undefined || x === undefined || y === undefined) return null;
                return (
                  <text x={Number(x)} y={Number(y) - 10} textAnchor={lastIdx > rows.length - 4 ? 'end' : 'middle'} className="chart__endlabel">
                    {formatNumber(Number(value))}
                  </text>
                );
              }}
            />
          </Line>
        </ComposedChart>
      </ResponsiveContainer>
    </div>
  );
}

// --- Evolução da aderência das preventivas --------------------------------------

/**
 * Aderência das preventivas mês a mês: uma barra por mês num eixo fixo de 0 a
 * 100% (os meses se comparam de relance) e a meta em linha tracejada, por cima
 * das barras. O mês ainda em curso vem hachurado: a conta dele vai só até hoje.
 * Mês sem janela vencida fica em branco, nunca em zero.
 */
export function AdherenceHistory({
  months,
  goal,
  labels,
}: {
  months: PreventiveBurndownMonth[];
  goal: number;
  labels: { months: readonly string[]; adherence: string; planned: string; executedInMonth: string; overdueInMonth: string; executedAfterMonth: string; goal: string; partial: string; toDate: string };
}) {
  const hatchId = `adh-${useId().replace(/[^a-zA-Z0-9]/g, '')}`;
  const color = 'var(--chart-1)';
  const pct = (v: number) => `${v.toLocaleString('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 1 })}%`;
  const rows = months.map((m) => ({ ...m, label: labels.months[Number(m.month.slice(5, 7)) - 1] ?? m.month.slice(5, 7) }));
  const legend: { kind: 'bar' | 'hatch' | 'dash'; color: string; label: string }[] = [{ kind: 'bar', color, label: labels.adherence }];
  if (rows.some((r) => r.partial)) legend.push({ kind: 'hatch', color, label: labels.partial });
  legend.push({ kind: 'dash', color: 'var(--color-text-secondary)', label: labels.goal });
  // No toque o Recharts só abre o tooltip sem o atraso dos eventos agrupados.
  const touch = typeof window !== 'undefined' && !canHover() ? { throttledEvents: [] as ReadonlyArray<keyof GlobalEventHandlersEventMap> } : {};
  return (
    <div className="chart chart--fill">
      <Legend items={legend} />
      <ResponsiveContainer>
        <ComposedChart data={rows} margin={{ top: 18, right: 8, left: 0, bottom: 0 }} barCategoryGap="28%" {...touch}>
          <defs>
            <pattern id={hatchId} width={6} height={6} patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
              <rect width={6} height={6} fill={color} fillOpacity={0.16} />
              <rect width={2} height={6} fill={color} fillOpacity={0.75} />
            </pattern>
          </defs>
          <CartesianGrid vertical={false} />
          <XAxis dataKey="label" axisLine={false} tickLine={false} interval={0} />
          <YAxis axisLine={false} tickLine={false} width={40} domain={[0, 100]} ticks={[0, 25, 50, 75, 100]} tickFormatter={(v: number) => `${v}%`} />
          <Tooltip
            cursor={{ fill: 'var(--color-surface-hover)' }}
            // Mês sem aderência (nada venceu) também abre o tooltip: ele explica o vazio.
            filterNull={false}
            content={({ active, payload }) => {
              if (!active || !payload?.length) return null;
              const p = payload[0]!.payload as (typeof rows)[number];
              return (
                <Tip
                  title={`${p.label}/${p.month.slice(2, 4)}${p.partial ? ` · ${labels.toDate}` : ''}`}
                  rows={[
                    { label: labels.adherence, value: p.adherence === null ? '—' : pct(p.adherence), color },
                    { label: labels.planned, value: formatNumber(p.planned) },
                    // Os mesmos nomes e números da visão Mês (PreventiveMonthsChart).
                    { label: labels.executedInMonth, value: formatNumber(p.executedInMonth ?? p.executed) },
                    { label: labels.overdueInMonth, value: formatNumber(p.overdueInMonth ?? p.overdue) },
                    ...(p.executed - (p.executedInMonth ?? p.executed) > 0
                      ? [{ label: labels.executedAfterMonth, value: formatNumber(p.executed - (p.executedInMonth ?? p.executed)) }]
                      : []),
                  ]}
                />
              );
            }}
          />
          <Bar dataKey="adherence" radius={[4, 4, 0, 0]} maxBarSize={38} {...CHART_ANIM}>
            {rows.map((r) => (
              <Cell key={r.month} fill={r.partial ? `url(#${hatchId})` : color} stroke={r.partial ? color : 'none'} strokeWidth={r.partial ? 1 : 0} />
            ))}
            <LabelList
              dataKey="adherence"
              content={({ x, y, width, value }) => {
                if (value === null || value === undefined || x === undefined || y === undefined) return null;
                return (
                  <text x={Number(x) + Number(width ?? 0) / 2} y={Number(y) - 6} textAnchor="middle" className="chart__barlabel">
                    {pct(Number(value))}
                  </text>
                );
              }}
            />
          </Bar>
          <ReferenceLine y={goal} className="chart__goal" stroke="var(--color-text-secondary)" strokeDasharray="5 4" />
        </ComposedChart>
      </ResponsiveContainer>
    </div>
  );
}

/**
 * Preventivas de um período de vários meses: planejadas e executadas lado a
 * lado em cada mês, com a aderência no topo. As barras somam os números do
 * cartão (a executada depois da virada conta no mês em que venceu).
 */
export function PreventiveMonthsChart({
  months,
  labels,
  noLabels = false,
}: {
  months: PreventiveBurndownMonth[];
  /** Sem o percentual sobre as barras (gráfico baixo, em que o rótulo cairia sobre a barra vizinha): fica no balão. */
  noLabels?: boolean;
  /** `overdueInMonth` e `executedAfterMonth`: as atrasadas como o cartão do mês mostra e as feitas depois de o mês fechar. */
  labels: { months: readonly string[]; planned: string; executed: string; executedInMonth: string; overdue: string; overdueInMonth: string; executedAfterMonth: string; adherence: string; toDate: string };
}) {
  const pct = (v: number) => `${v.toLocaleString('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 1 })}%`;
  const rows = months.map((m) => ({ ...m, label: labels.months[Number(m.month.slice(5, 7)) - 1] ?? m.month.slice(5, 7) }));
  const monthsAx = niceAxis(0, Math.max(1, ...rows.map((r) => Math.max(r.planned, r.executed))), { fromZero: true });
  const touch = typeof window !== 'undefined' && !canHover() ? { throttledEvents: [] as ReadonlyArray<keyof GlobalEventHandlersEventMap> } : {};
  // O percentual sobre a barra só cabe com uns 38 px por mês; abaixo disso (12 meses no celular) fica no tooltip.
  const box = useRef<HTMLDivElement>(null);
  const [roomy, setRoomy] = useState(true);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const check = () => setRoomy(!noLabels && (el.clientWidth - 48) / Math.max(1, rows.length) >= 38);
    check();
    const ro = new ResizeObserver(check);
    ro.observe(el);
    return () => ro.disconnect();
  }, [rows.length, noLabels]);
  return (
    <div className="chart chart--fill" ref={box}>
      <Legend
        oneLine
        items={[
          // A chave com a mesma opacidade da barra, para bater com o que está no gráfico.
          { kind: 'bar', color: 'color-mix(in srgb, var(--color-text-muted) 35%, transparent)', label: labels.planned },
          { kind: 'bar', color: 'color-mix(in srgb, var(--chart-3) 75%, transparent)', label: labels.executed },
        ]}
      />
      <ResponsiveContainer>
        <ComposedChart data={rows} margin={{ top: 18, right: 8, left: 0, bottom: 0 }} barCategoryGap="22%" barGap={2} {...touch}>
          <CartesianGrid vertical={false} />
          <XAxis dataKey="label" axisLine={false} tickLine={false} interval={0} />
          <YAxis axisLine={false} tickLine={false} width={40} allowDecimals={false} domain={[monthsAx.lo, monthsAx.hi]} ticks={monthsAx.ticks} tickFormatter={(v: number) => formatNumber(v)} />
          <Tooltip
            cursor={{ fill: 'var(--color-surface-hover)' }}
            content={({ active, payload }) => {
              if (!active || !payload?.length) return null;
              const p = payload[0]!.payload as (typeof rows)[number];
              // A dica fecha com o cartão do mês: feitas dentro do mês, atrasadas do mês e a aderência
              // dessa conta; o que foi feito depois de o mês fechar vem por último, à parte.
              const inMonth = p.executedInMonth ?? p.executed;
              const after = p.executed - inMonth;
              return (
                <Tip
                  title={`${p.label}/${p.month.slice(2, 4)}${p.partial ? ` · ${labels.toDate}` : ''}`}
                  rows={[
                    { label: labels.planned, value: formatNumber(p.planned), color: 'var(--color-text-muted)' },
                    { label: labels.executedInMonth, value: formatNumber(inMonth), color: 'var(--chart-3)' },
                    { label: labels.overdueInMonth, value: formatNumber(p.overdueInMonth ?? p.overdue) },
                    { label: labels.adherence, value: p.adherence === null ? '—' : pct(p.adherence) },
                    ...(after > 0 ? [{ label: labels.executedAfterMonth, value: formatNumber(after) }] : []),
                  ]}
                />
              );
            }}
          />
          <Bar dataKey="planned" fill="var(--color-text-muted)" fillOpacity={0.35} radius={[4, 4, 0, 0]} maxBarSize={22} {...CHART_ANIM} />
          <Bar dataKey="executed" fill="var(--chart-3)" fillOpacity={0.75} radius={[4, 4, 0, 0]} maxBarSize={22} {...CHART_ANIM}>
            {/* A aderência do mês fica sobre a barra das executadas; com a barra fina (12 meses no celular) ela fica só no tooltip. */}
            <LabelList
              dataKey="adherence"
              content={({ x, y, width, value }) => {
                if (!roomy || value === null || value === undefined || x === undefined || y === undefined) return null;
                return (
                  <text x={Number(x) + Number(width ?? 0) / 2} y={Number(y) - 6} textAnchor="middle" className="chart__barlabel">
                    {pct(Number(value))}
                  </text>
                );
              }}
            />
          </Bar>
        </ComposedChart>
      </ResponsiveContainer>
    </div>
  );
}

// --- Custo de manutenção (peças) -----------------------------------------------

/** "R$ 383.177": o valor inteiro, para a dica. */
const reaisFull = (v: number) => `R$ ${Math.round(v).toLocaleString('pt-BR')}`;
/** Eixo do custo sem o "R$": "1,2 mi", "800 mil", "950". */
function reaisAxis(v: number): string {
  const abs = Math.abs(v);
  if (abs >= 1e6) return `${(v / 1e6).toLocaleString('pt-BR', { maximumFractionDigits: 1 })} mi`;
  if (abs >= 1e3) return `${(v / 1e3).toLocaleString('pt-BR', { maximumFractionDigits: 0 })} mil`;
  return Math.round(v).toLocaleString('pt-BR');
}

/**
 * Custo das peças do período, preventiva, On-Condition e corretiva, em barras empilhadas por dia,
 * semana ou mês (o eixo vem da API). A preventiva fica embaixo, em azul; a On-Condition (pneu e
 * recapagem trocados pelo estado) no meio, em ciano; a corretiva em cima, em grafite.
 */
export function MaintenanceCostChart({
  points,
  bucket,
  labels,
}: {
  points: MaintenanceCostPoint[];
  bucket: MaintenanceCostBucket;
  labels: { months: readonly string[]; preventive: string; onCondition: string; corrective: string; total: string; share: string; weekOf: string };
}) {
  const rows = points.map((p) => ({
    ...p,
    total: p.preventive + p.onCondition + p.corrective,
    label: bucket === 'month' ? `${labels.months[Number(p.key.slice(5, 7)) - 1] ?? p.key.slice(5, 7)}/${p.key.slice(2, 4)}` : `${p.key.slice(8, 10)}/${p.key.slice(5, 7)}`,
  }));
  const ax = niceAxis(0, Math.max(1, ...rows.map((r) => r.total)), { fromZero: true });
  const touch = typeof window !== 'undefined' && !canHover() ? { throttledEvents: [] as ReadonlyArray<keyof GlobalEventHandlersEventMap> } : {};
  const pct = (v: number) => {
    const n = v * 100;
    const digits = n < 9.95 ? 1 : 0;
    return `${n.toLocaleString('pt-BR', { minimumFractionDigits: digits, maximumFractionDigits: digits })}%`;
  };
  return (
    <div className="chart chart--fill">
      <Legend
        oneLine
        items={[
          { kind: 'bar', color: 'var(--chart-3)', label: labels.preventive },
          { kind: 'bar', color: 'var(--chart-7)', label: labels.onCondition },
          { kind: 'bar', color: 'var(--chart-2)', label: labels.corrective },
        ]}
      />
      <ResponsiveContainer>
        <ComposedChart data={rows} margin={{ top: 12, right: 8, left: 0, bottom: 0 }} barCategoryGap={rows.length > 20 ? '18%' : '28%'} {...touch}>
          <CartesianGrid vertical={false} />
          <XAxis dataKey="label" axisLine={false} tickLine={false} minTickGap={8} />
          <YAxis axisLine={false} tickLine={false} width={52} domain={[ax.lo, ax.hi]} ticks={ax.ticks} tickFormatter={(v: number) => reaisAxis(v)} />
          <Tooltip
            cursor={{ fill: 'var(--color-surface-hover)' }}
            content={({ active, payload }) => {
              if (!active || !payload?.length) return null;
              const p = payload[0]!.payload as (typeof rows)[number];
              const span = p.from === p.to ? `${p.from.slice(8, 10)}/${p.from.slice(5, 7)}` : `${p.from.slice(8, 10)}/${p.from.slice(5, 7)} a ${p.to.slice(8, 10)}/${p.to.slice(5, 7)}`;
              const title = bucket === 'month' ? p.label : bucket === 'week' ? labels.weekOf.replace('{d}', span) : p.label;
              return (
                <Tip
                  title={title}
                  rows={[
                    { label: labels.preventive, value: reaisFull(p.preventive), color: 'var(--chart-3)' },
                    { label: labels.onCondition, value: reaisFull(p.onCondition), color: 'var(--chart-7)' },
                    { label: labels.corrective, value: reaisFull(p.corrective), color: 'var(--chart-2)' },
                    { label: labels.total, value: reaisFull(p.total) },
                    { label: labels.share, value: p.total > 0 ? pct(p.preventive / p.total) : '—' },
                  ]}
                />
              );
            }}
          />
          <Bar dataKey="preventive" stackId="cost" fill="var(--chart-3)" maxBarSize={34} {...CHART_ANIM} />
          <Bar dataKey="onCondition" stackId="cost" fill="var(--chart-7)" maxBarSize={34} {...CHART_ANIM} />
          <Bar dataKey="corrective" stackId="cost" fill="var(--chart-2)" radius={[4, 4, 0, 0]} maxBarSize={34} {...CHART_ANIM} />
        </ComposedChart>
      </ResponsiveContainer>
    </div>
  );
}

// --- Rosca das causas ------------------------------------------------------

export function DowntimeDonut({
  data,
  totalMinutes,
  center,
  perCar,
  onPick,
}: {
  data: DowntimeByCause[];
  totalMinutes: number;
  center?: ReactNode;
  /** Item 4: média de horas por carro em cada causa, ao lado das horas. */
  perCar?: Partial<Record<DowntimeByCause['cause'], { vehicles: number; avgMinutes: number }>>;
  /** Clique numa causa da legenda (abre o detalhamento por carro). */
  onPick?: (cause: DowntimeByCause['cause']) => void;
}) {
  // Cartão estreito (três por linha em 1280 px): rosca de 120 px e uma linha por causa, para o cartão
  // não ficar com o dobro da altura dos vizinhos de gráfico.
  const root = useRef<HTMLDivElement>(null);
  const [compact, setCompact] = useState(false);
  useLayoutEffect(() => {
    const el = root.current;
    if (!el) return;
    const measure = () => setCompact(el.clientWidth > 0 && el.clientWidth < 308);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [data.length === 0]);
  if (data.length === 0) {
    return <p className="tp-muted">Nenhum tempo de indisponibilidade registrado no período.</p>;
  }
  const size = compact ? 120 : 184;
  const band = compact ? 14 : 26;

  return (
    <div ref={root} className={`donut${compact ? ' donut--compact' : ''}`}>
      <div className="donut__ring" style={{ width: size, height: size }}>
        <ResponsiveContainer>
          <PieChart>
            <Pie
              data={data}
              dataKey="minutes"
              nameKey="cause"
              innerRadius={size / 2 - 4 - band}
              outerRadius={size / 2 - 4}
              paddingAngle={2}
              cornerRadius={3}
              stroke="var(--color-surface)"
              strokeWidth={2}
              {...CHART_ANIM}
              // A fatia abre o mesmo detalhamento por carro da linha da legenda.
              onClick={onPick ? (_: unknown, i: number) => data[i] && onPick(data[i].cause) : undefined}
            >
              {data.map((d) => (
                <Cell
                  key={d.cause}
                  fill={`var(--color-cause-${d.cause.toLowerCase().replace('_', '-')})`}
                  style={onPick ? { cursor: 'pointer' } : undefined}
                />
              ))}
            </Pie>
            <Tooltip
              content={({ active, payload }) => {
                if (!active || !payload?.length) return null;
                const p = payload[0]!.payload as DowntimeByCause;
                return (
                  <Tip
                    title={DOWNTIME_CAUSE_LABELS[p.cause]}
                    rows={[
                      { label: 'Tempo', value: formatMinutes(p.minutes) },
                      { label: 'Fatia', value: `${(p.share * 100).toFixed(0)}%` },
                    ]}
                  />
                );
              }}
            />
          </PieChart>
        </ResponsiveContainer>
        <div className="donut__center">
          {center ?? (
            <>
              <span className="donut__big">{formatMinutes(totalMinutes)}</span>
              <span className="donut__small">carro parado</span>
            </>
          )}
        </div>
      </div>
      <ul className="donut__legend">
        {data.map((d) => {
          const cls = `cause-${d.cause.toLowerCase()}`;
          const car = perCar?.[d.cause];
          const body = (
            <>
              <i className={`tp-swatch ${cls}`} />
              {/* O nome da causa aparece inteiro; em legenda estreita quebra em duas linhas. */}
              <span className="donut__name">
                {DOWNTIME_CAUSE_LABELS[d.cause]}
              </span>
              <span className="donut__hours">
                {/* Total e média por carro numa linha só: o separador vai junto da média, nunca sozinho no começo da linha. */}
                <span className="donut__total">{formatMinutes(d.minutes)}</span>
                {car && car.vehicles > 0 && (
                  <span className="donut__percar" title={car.vehicles === 1 ? '1 carro parou nesta etapa' : `${car.vehicles} carros pararam nesta etapa`}>
                    {' · '}
                    {formatMinutes(car.avgMinutes)}/carro
                  </span>
                )}
              </span>
              <b>{(d.share * 100).toFixed(0)}%</b>
              <span className="donut__track">
                <i className={cls} style={{ width: `${d.share > 0 ? Math.max(1, d.share * 100) : 0}%` }} />
              </span>
            </>
          );
          return (
            <li key={d.cause}>
              {onPick ? (
                <button type="button" className="donut__pick" onClick={() => onPick(d.cause)} title="Ver os carros desta causa">
                  {body}
                </button>
              ) : (
                body
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

// --- Sparkline -------------------------------------------------------------

export function Sparkline({
  values,
  color = 'var(--chart-1)',
  width = 120,
  height = 36,
}: {
  values: (number | null)[];
  color?: string;
  width?: number;
  height?: number;
}) {
  const gradientId = useId();
  const nums = values.filter((v): v is number => v !== null);
  if (nums.length < 2) return <svg className="spark" viewBox={`0 0 ${width} ${height}`} />;

  const min = Math.min(...nums);
  const max = Math.max(...nums);
  const span = max - min || 1;
  const step = width / (values.length - 1);
  const pad = 4;

  const pts = values
    .map((v, i) =>
      v === null ? null : ([i * step, pad + (height - pad * 2) * (1 - (v - min) / span)] as const),
    )
    .filter((p): p is readonly [number, number] => p !== null);

  const line = pts
    .map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${x.toFixed(1)} ${y.toFixed(1)}`)
    .join(' ');
  const area = `${line} L${pts[pts.length - 1]![0].toFixed(1)} ${height} L${pts[0]![0].toFixed(1)} ${height} Z`;
  const last = pts[pts.length - 1]!;

  return (
    <svg
      className="spark"
      viewBox={`0 0 ${width} ${height}`}
      preserveAspectRatio="none"
      aria-hidden
    >
      <defs>
        <linearGradient id={`${gradientId}-a`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={color} stopOpacity={0.55} />
          <stop offset="100%" stopColor={color} stopOpacity={0} />
        </linearGradient>
      </defs>
      <path d={area} className="spark__area" fill={`url(#${gradientId}-a)`} />
      {/* pathLength 1: o CSS desenha a linha da esquerda para a direita, qualquer que seja o tamanho. */}
      <path d={line} className="spark__line" stroke={color} pathLength={1} />
      <circle cx={last[0]} cy={last[1]} r={3} fill={color} className="spark__dot" />
    </svg>
  );
}

/**
 * Anel de progresso com brilho — a disponibilidade da frota no dashboard.
 * O arco começa no topo e cresce em sentido horário; a marca é a meta.
 * A animação de entrada e as cores ficam no CSS (`.ring`), lendo as duas
 * variáveis que o componente publica.
 */
export function RingGauge({
  value,
  target,
  size = 184,
  stroke = 13,
  tone = 'good',
  label,
}: {
  /** 0–100. */
  value: number;
  /** 0–100; desenha a marca da meta no arco. */
  target?: number;
  size?: number;
  stroke?: number;
  tone?: 'good' | 'warn' | 'danger';
  label?: string;
}) {
  const id = useId();
  const half = size / 2;
  const r = half - stroke / 2 - 2;
  const c = 2 * Math.PI * r;
  const pct = Math.max(0, Math.min(100, value));
  const offset = c * (1 - pct / 100);
  const style = { '--ring-c': c, '--ring-off': offset } as CSSProperties;
  // Margem no viewBox para o rótulo da meta caber fora do anel sem ser recortado.
  const pad = target !== undefined ? 30 : 0;

  return (
    <svg
      className={`ring ring--${tone}`}
      viewBox={`${-pad} ${-pad} ${size + 2 * pad} ${size + 2 * pad}`}
      style={style}
      role="img"
      aria-label={label ? `${label}: ${pct}%` : undefined}
    >
      <defs>
        <filter id={`${id}-glow`} x="-30%" y="-30%" width="160%" height="160%">
          <feGaussianBlur stdDeviation="3.5" result="blur" />
          <feMerge>
            <feMergeNode in="blur" />
            <feMergeNode in="SourceGraphic" />
          </feMerge>
        </filter>
      </defs>
      <circle className="ring__track" cx={half} cy={half} r={r} fill="none" strokeWidth={stroke} />
      <g transform={`rotate(-90 ${half} ${half})`}>
        <circle
          className="ring__value"
          cx={half}
          cy={half}
          r={r}
          fill="none"
          strokeWidth={stroke}
          strokeLinecap="round"
          strokeDasharray={c}
          strokeDashoffset={offset}
          filter={`url(#${id}-glow)`}
        />
      </g>
      {target !== undefined &&
        (() => {
          // Marca da meta: um traço que atravessa o anel e um rótulo logo fora dele,
          // no ângulo da meta — para ninguém ter de adivinhar o que o risco significa.
          const a = ((target * 3.6 - 90) * Math.PI) / 180;
          const inner = r - stroke / 2 - 3;
          const outer = r + stroke / 2 + 3;
          const labelR = outer + 5;
          const lx = half + labelR * Math.cos(a);
          const ly = half + labelR * Math.sin(a);
          const anchor = Math.cos(a) < -0.2 ? 'end' : Math.cos(a) > 0.2 ? 'start' : 'middle';
          const baseline = Math.sin(a) < -0.2 ? 'auto' : Math.sin(a) > 0.2 ? 'hanging' : 'middle';
          return (
            <g className="ring__target-group">
              <line
                className="ring__target"
                x1={half + inner * Math.cos(a)}
                y1={half + inner * Math.sin(a)}
                x2={half + outer * Math.cos(a)}
                y2={half + outer * Math.sin(a)}
              />
              <text
                className="ring__target-label"
                x={lx}
                y={ly}
                textAnchor={anchor}
                dominantBaseline={baseline}
              >
                <tspan x={lx} dy={Math.sin(a) < -0.2 ? '-1.1em' : '0'}>
                  meta
                </tspan>
                <tspan x={lx} dy="1.1em">
                  {target}%
                </tspan>
              </text>
            </g>
          );
        })()}
    </svg>
  );
}

/** Um indicador ao longo dos meses (snapshots do E8): área suave, último ponto em destaque. */
export function MetricHistoryChart({
  data,
  metric,
  title,
  color,
  percent = false,
}: {
  data: MetricHistoryPoint[];
  metric: MetricKey;
  title: string;
  color: string;
  percent?: boolean;
}) {
  const rows = data.map((p) => {
    const d = new Date(p.month);
    const v = p.values[metric];
    return {
      label: `${MONTHS_PT[d.getMonth()]}/${String(d.getFullYear()).slice(2)}`,
      value: v === undefined || v === null ? null : percent ? Math.round(v * 1000) / 10 : v,
    };
  });
  const fmt = (v: number) => (percent ? `${v.toLocaleString('pt-BR')}%` : formatNumber(v));
  const id = `hist-${metric.toLowerCase()}`;
  // Um ponto só (ou nenhum) não desenha linha: o cartão diz que não há dado, em vez do quadro em branco.
  if (rows.filter((r) => r.value !== null).length < 2) {
    return (
      <div className="metrics-history__item">
        <div className="chart__title">
          <h3>{title}</h3>
        </div>
        <p className="ind-empty tp-muted metrics-history__empty">Sem dados para este período</p>
      </div>
    );
  }
  return (
    <div className="metrics-history__item">
      <div className="chart__title">
        <h3>{title}</h3>
      </div>
      <ResponsiveContainer width="100%" height={150}>
        <AreaChart data={rows} margin={{ top: 8, right: 8, bottom: 0, left: 0 }}>
          <defs>
            <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={color} stopOpacity={0.3} />
              <stop offset="100%" stopColor={color} stopOpacity={0} />
            </linearGradient>
          </defs>
          <CartesianGrid vertical={false} stroke="var(--chart-grid)" />
          <XAxis
            dataKey="label"
            tickLine={false}
            axisLine={false}
            tick={{ fontSize: 10, fill: 'var(--chart-axis)' }}
            interval="preserveStartEnd"
          />
          <YAxis
            width={44}
            tickLine={false}
            axisLine={false}
            tick={{ fontSize: 10, fill: 'var(--chart-axis)' }}
            tickFormatter={(v: number) => (percent ? `${v}%` : formatNumber(v))}
            domain={percent ? [0, 100] : ['auto', 'auto']}
          />
          <Tooltip
            cursor={{ stroke: 'var(--chart-grid)' }}
            content={({ active, payload }) => {
              if (!active || !payload?.length) return null;
              const p = payload[0]!.payload as { label: string; value: number | null };
              return (
                <Tip
                  title={p.label}
                  rows={[{ label: title, value: p.value === null ? '—' : fmt(p.value), color }]}
                />
              );
            }}
          />
          <Area
            type="monotone"
            dataKey="value"
            stroke={color}
            strokeWidth={2}
            fill={`url(#${id})`}
            connectNulls
            {...CHART_ANIM}
            dot={{ r: 2.5, fill: color, stroke: 'var(--color-surface)', strokeWidth: 1.5 }}
            activeDot={{ r: 4, fill: color, stroke: 'var(--color-surface)', strokeWidth: 2 }}
          />
        </AreaChart>
      </ResponsiveContainer>
    </div>
  );
}

// --- Modo comparar: dois recortes no mesmo eixo ---------------------------------

/** Um lado da comparação: o nome, a cor da linha, a meta (tracejada na mesma cor) e a série do período. */
export interface CompareSide {
  label: string;
  color: string;
  target: number | null;
  series: WidgetSeries | null;
}

/**
 * O gráfico do modo Comparar dos cartões (Diesel × Elétrico, E8 × AR9): as duas séries em linha no
 * mesmo eixo, desenhando na entrada uma depois da outra, e a meta de cada lado tracejada na cor
 * dele. A dica do ponto traz os dois valores do dia. Pontos sem dado ficam em branco, nunca em zero.
 * `note` diz o que o eixo mede quando não é o número do cartão ("quebras por 100 carros");
 * `onPick` recebe o ponto clicado (dia, hora ou mês).
 */
export function CompareSeriesChart({
  a,
  b,
  unit,
  format,
  label,
  note,
  onPick,
}: {
  a: CompareSide;
  b: CompareSide;
  unit: WidgetUnit;
  format: (v: number) => string;
  label: string;
  note?: string;
  onPick?: (key: string) => void;
}) {
  const bucket: WidgetBucket = a.series?.bucket ?? b.series?.bucket ?? 'day';
  const rows = useMemo(() => {
    const am = new Map((a.series?.points ?? []).map((p) => [p.key, p.value]));
    const bm = new Map((b.series?.points ?? []).map((p) => [p.key, p.value]));
    const keys = [...new Set([...am.keys(), ...bm.keys()])].sort();
    return keys.map((key) => ({ key, label: seriesLabel(bucket, key), a: am.get(key) ?? null, b: bm.get(key) ?? null }));
  }, [a.series, b.series, bucket]);
  const shown = rows.flatMap((r) => [r.a, r.b]).filter((v): v is number => v !== null);
  for (const t of [a.target, b.target]) if (t !== null) shown.push(t);
  if (shown.length === 0) shown.push(0);
  // Taxa por carro (sem unidade própria) começa no zero e pode ter casa decimal.
  const rate = note !== undefined && unit === 'count';
  const axis = niceAxis(Math.min(...shown), Math.max(...shown), {
    fromZero: unit === 'count',
    cap: unit === 'pct' ? 100 : Infinity,
    decimals: unit === 'pct' ? 1 : unit === 'kml' || unit === 'kwhkm' ? 2 : rate ? 1 : 0,
  });
  const ticks = axis.ticks;
  const kmTick = kmTickFormat(ticks, true);
  const compact = (v: number) =>
    unit === 'km'
      ? kmTick(v)
      : unit === 'pct'
        ? `${v.toLocaleString('pt-BR', { minimumFractionDigits: axis.decimals, maximumFractionDigits: axis.decimals })}%`
        : unit === 'kml' || unit === 'kwhkm'
          ? v.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
          : rate
            ? v.toLocaleString('pt-BR', { maximumFractionDigits: axis.decimals })
            : formatNumber(v);
  const yWidth = Math.max(34, ...ticks.map((t) => Math.ceil(compact(t).length * 5.8) + 14));
  const [tickRef, tickMax] = useXTickMax(yWidth);
  // O clique no ponto: no toque o gráfico lê o dedo na hora, senão o clique chega antes do ponto.
  const touch = typeof window !== 'undefined' && !canHover() ? { throttledEvents: [] as ReadonlyArray<keyof GlobalEventHandlersEventMap> } : {};
  const pick = onPick
    ? (s: { activeTooltipIndex?: number | string | null } | null) => {
        const raw = s?.activeTooltipIndex;
        const row = raw === undefined || raw === null ? undefined : rows[Number(raw)];
        if (row) onPick(row.key);
      }
    : undefined;
  const hasTarget = a.target !== null || b.target !== null;
  // Meta igual nos dois lados: uma linha só, cinza, com o valor na legenda. Metas diferentes (MKBF:
  // diesel 5.000 km, elétrico 10.000 km): cada uma tracejada na cor do lado. Lado sem meta: sem linha.
  const sharedTarget = a.target !== null && a.target === b.target ? a.target : null;
  const legend: { kind: 'line' | 'dash'; color: string; label: string }[] = [
    { kind: 'line', color: a.color, label: a.label },
    { kind: 'line', color: b.color, label: b.label },
  ];
  if (sharedTarget !== null) legend.push({ kind: 'dash', color: 'var(--color-text-muted)', label: `Meta ${format(sharedTarget)}` });
  else if (hasTarget) legend.push({ kind: 'dash', color: 'var(--color-text-muted)', label: 'metas (tracejado, na cor de cada um)' });
  const dots = rows.length <= 31;
  const tipTitle = (key: string, fallback: string) => (bucket === 'day' ? weekdayLabel(key) : fallback);
  return (
    <div
      ref={tickRef}
      className="chart chart--fill chart--widget chart--compare"
      role="img"
      aria-label={`${label}${note ? ` (${note})` : ''}: ${a.label} e ${b.label} no período`}
      style={{ '--cmp-a': a.color, '--cmp-b': b.color, ...(onPick ? { cursor: 'pointer' } : {}) } as CSSProperties}
    >
      <Legend oneLine items={legend} note={note} noteTitle={note} />
      <ResponsiveContainer>
        <ComposedChart data={rows} margin={{ top: 16, right: CHART_RIGHT, left: 0, bottom: 0 }} onClick={pick} {...touch}>
          <CartesianGrid vertical={false} />
          <XAxis dataKey="label" axisLine={false} tickLine={false} ticks={xTicks(rows.map((r) => r.label), tickMax)} interval={0} />
          <YAxis axisLine={false} tickLine={false} width={yWidth} tickFormatter={(v: number) => compact(v)} domain={[ticks[0]!, ticks[ticks.length - 1]!]} ticks={ticks} />
          <Tooltip
            cursor={{ stroke: 'var(--color-border-strong)', strokeDasharray: '3 3' }}
            content={({ active, payload }) => {
              if (!active || !payload?.length) return null;
              const p = payload[0]!.payload as (typeof rows)[number];
              return (
                <Tip
                  title={tipTitle(p.key, p.label)}
                  rows={[
                    { label: a.label, value: p.a === null ? '—' : format(p.a), color: a.color },
                    { label: b.label, value: p.b === null ? '—' : format(p.b), color: b.color },
                  ]}
                />
              );
            }}
          />
          {sharedTarget !== null ? (
            <ReferenceLine y={sharedTarget} ifOverflow="extendDomain" />
          ) : (
            <>
              {a.target !== null && <ReferenceLine y={a.target} className="chart__cmp-goal chart__cmp-goal--a" ifOverflow="extendDomain" />}
              {b.target !== null && <ReferenceLine y={b.target} className="chart__cmp-goal chart__cmp-goal--b" ifOverflow="extendDomain" />}
            </>
          )}
          {([['a', a.color], ['b', b.color]] as const).map(([key, color], i) => (
            <Line
              key={key}
              type="monotone"
              dataKey={key}
              name={key === 'a' ? a.label : b.label}
              stroke={color}
              strokeWidth={2.4}
              dot={dots ? { r: 2.5, fill: color, strokeWidth: 0 } : false}
              activeDot={{ r: 4.5, fill: 'var(--color-surface)', stroke: color, strokeWidth: 2.5 }}
              connectNulls={false}
              {...CHART_ANIM}
              animationDuration={1000}
              animationBegin={i * 250}
            />
          ))}
        </ComposedChart>
      </ResponsiveContainer>
    </div>
  );
}

// --- A série genérica dos widgets -----------------------------------------------

const AUX_LABELS: Record<string, string> = {
  km: 'Km rodados',
  failures: 'Quebras',
  planned: 'Programadas',
  lost: 'Perdidas',
  workOrders: 'OS',
  quebras: 'Quebras',
  minutos: 'Minutos parados',
  total: 'Socorros',
  triages: 'Triagens',
  inspections: 'Inspeções',
};

function seriesLabel(bucket: WidgetBucket, key: string): string {
  if (bucket === 'hour') return `${key}h`;
  if (bucket === 'month') return `${MONTHS_PT[Number(key.slice(5, 7)) - 1]}/${key.slice(2, 4)}`;
  return `${key.slice(8, 10)}/${key.slice(5, 7)}`;
}

/**
 * O gráfico de qualquer widget, no padrão do cartão de Quebras: o dado do período em azul
 * (contagens e tempos em barras, com o último ponto aceso e o valor em cima; taxas e médias em
 * linha) e a referência em grafite: a média móvel nas contagens por dia ou hora, a meta tracejada
 * quando há. Pontos sem dado ficam em branco (a linha interrompe), nunca em zero.
 */
export function WidgetSeriesChart({
  series,
  unit,
  label,
  format,
  target = null,
  color = 'var(--chart-3)',
  note,
  noteLong,
  through,
  kmFull = false,
  noTotal = false,
}: {
  series: WidgetSeries;
  unit: WidgetUnit;
  label: string;
  format: (v: number) => string;
  target?: number | null;
  /** Aviso curto antes do resumo da legenda (ex.: "7 dias até 19/11" quando o período é um dia só). */
  note?: string;
  /** O aviso por extenso, para o title da legenda. */
  noteLong?: string;
  /** Último dia com dado (AAAA-MM-DD): por mês, o mês em curso sai tracejado e a dica diz "até 08/12". */
  through?: string;
  color?: string;
  /** Eixo de km com o número inteiro ("2.000"), como no gráfico de MKBF da frota. */
  kmFull?: boolean;
  /** O gráfico não cobre tudo o que o número do cartão conta: a legenda não mostra o total do período. */
  noTotal?: boolean;
}) {
  // Tempo (minutos) vai em barras: um dia sem dado fica vazio, em vez de ponto solto numa linha com buracos.
  const isBar = unit === 'count' || unit === 'minutes';
  // Contagem por dia ou hora ganha a média móvel (7 dias, 3 horas), como nas Quebras: tira o ruído do dia a dia.
  const avgWin = unit === 'count' && series.bucket !== 'month' && series.points.length >= 3 ? (series.bucket === 'hour' ? 3 : 7) : 0;
  // As linhas ficam estáveis entre um desenho e outro: dado novo a cada render reinicia a animação
  // da linha no meio e ela some (ficam só os pontos).
  // Por mês, o último mês ainda em curso (dado só até `through`): em linha, o último trecho sai
  // tracejado (`tail`), para a queda parcial não parecer um mês ruim.
  const lastPoint = series.points[series.points.length - 1];
  const partial = series.bucket === 'month' && lastPoint?.value !== null && partialMonth(lastPoint?.key, through);
  const rows = useMemo(
    () =>
      series.points.map((p, i) => {
        const slice = avgWin ? series.points.slice(Math.max(0, i - (avgWin - 1)), i + 1).filter((x) => x.value !== null) : [];
        // Dia sem dado fica sem média também: a linha não avança sobre os dias em branco.
        const avg = slice.length && p.value !== null ? Math.round((slice.reduce((s, x) => s + (x.value ?? 0), 0) / slice.length) * 10) / 10 : null;
        const n = series.points.length;
        const main = partial && i === n - 1 ? null : p.value;
        const tail = partial && i >= n - 2 ? p.value : null;
        return { key: p.key, label: seriesLabel(series.bucket, p.key), value: p.value, main, tail, aux: p.aux, avg };
      }),
    [series, avgWin, partial],
  );
  const avgLabel = series.bucket === 'hour' ? 'Média de 3 horas' : 'Média de 7 dias';
  const lastIdx = rows.reduce((acc, r, i) => (r.value !== null ? i : acc), -1);
  const last = lastIdx >= 0 ? rows[lastIdx] : undefined;
  const total = rows.reduce((s, r) => s + (r.value ?? 0), 0);
  // Eixo de tempo em horas ("72 h"), como o número do cartão; em minutos só quando tudo fica abaixo de 2 h.
  const maxValue = rows.reduce((m, r) => Math.max(m, r.value ?? 0), 0);
  const inHours = unit === 'minutes' && maxValue >= 120;
  // Eixo com passos redondos e as mesmas casas em todas as marcas: barras a partir de zero; linhas
  // apertadas no intervalo do dado (e da meta), nunca abaixo de zero nem, em percentual, acima de 100%.
  const shown = rows.flatMap((r) => [r.value, r.avg]).filter((v): v is number => v !== null);
  if (target !== null) shown.push(target);
  if (shown.length === 0) shown.push(0);
  const scale = inHours ? 60 : 1;
  const axis = isBar
    ? niceAxis(0, Math.max(1, ...shown) / scale, { fromZero: true })
    : niceAxis(Math.min(...shown), Math.max(...shown), { cap: unit === 'pct' ? 100 : Infinity, decimals: unit === 'pct' ? 1 : unit === 'kml' || unit === 'kwhkm' ? 2 : 0 });
  const ticks = axis.ticks.map((t) => t * scale);
  // Rótulos do eixo no padrão brasileiro e sem cortar: milhão em "2,5 mi", milhar de km em "95 mil",
  // contagem com ponto de milhar ("12.000"), consumo com vírgula e duas casas ("1,68").
  // Km com meta só existe no MKBF (um carro ou um recorte da frota): eixo com o número inteiro, como o da frota.
  const kmTick = kmTickFormat(ticks, kmFull || target !== null);
  const compact = (v: number) =>
    unit === 'km'
      ? kmTick(v)
      : unit === 'kml' || unit === 'kwhkm'
        ? v.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
        : unit === 'count'
          ? formatNumber(v)
          : unit === 'pct'
            ? `${v.toLocaleString('pt-BR', { minimumFractionDigits: axis.decimals, maximumFractionDigits: axis.decimals })}%`
            : inHours
              ? `${formatNumber(Math.round(v / 60))} h`
              : `${Math.round(v)} min`;
  const yWidth = Math.max(34, ...ticks.map((t) => Math.ceil(compact(t).length * 5.8) + 14));
  const [tickRef, tickMax] = useXTickMax(yWidth);
  const legend: { kind: 'bar' | 'line' | 'dash'; color: string; label: string }[] = [{ kind: isBar ? 'bar' : 'line', color, label }];
  if (avgWin) legend.push({ kind: 'line', color: 'var(--chart-1)', label: avgLabel });
  if (target !== null) legend.push({ kind: 'dash', color: 'var(--color-text-muted)', label: `Meta ${format(target)}` });
  // Com o aviso de contexto (um dia só, desenhado com os 7 dias até ele), o total do período sai:
  // somaria os 7 dias ao lado do número do dia, que é o do cartão.
  const lastLabel = series.bucket === 'hour' ? 'última hora' : series.bucket === 'month' ? (partial && through ? `mês em curso (até ${dayMonth(through)})` : 'último mês') : 'último dia';
  const periodTotal = unit === 'count' && rows.length > 1 && !note && !noTotal ? ` · período ${formatNumber(total)}` : '';
  const noteTitle = [noteLong ?? note, last ? `${lastLabel} ${format(last.value as number)}${periodTotal}` : null].filter(Boolean).join(' · ');
  const tipTitle = (p: (typeof rows)[number]) => (partial && through && p.key === lastPoint?.key ? `${p.label} · até ${dayMonth(through)}` : p.label);
  return (
    <div className="chart chart--fill chart--widget" ref={tickRef}>
      <Legend
        oneLine
        items={legend}
        noteTitle={noteTitle || undefined}
        note={
          note ? (
            <>
              {note}
              {/* Com o aviso, o último dia é o número do cartão: em cartão estreito sai para o aviso caber. */}
              {last && (
                <span className="chart__legend-opt">
                  {' '}
                  · {lastLabel} <b>{format(last.value as number)}</b>
                </span>
              )}
            </>
          ) : last && isBar && periodTotal ? (
            <>
              {/* O valor do último dia já está em cima da barra: em cartão estreito fica só o total do período. */}
              <span className="chart__legend-opt">
                {lastLabel} <b>{format(last.value as number)}</b> ·{' '}
              </span>
              período {formatNumber(total)}
            </>
          ) : last ? (
            <>
              {lastLabel} <b>{format(last.value as number)}</b>
              {periodTotal}
            </>
          ) : undefined
        }
      />
      <ResponsiveContainer>
        <ComposedChart data={rows} margin={{ top: 16, right: CHART_RIGHT, left: 0, bottom: 0 }} barCategoryGap="35%">
          <CartesianGrid vertical={false} />
          <XAxis dataKey="label" axisLine={false} tickLine={false} ticks={xTicks(rows.map((r) => r.label), tickMax)} interval={0} />
          <YAxis axisLine={false} tickLine={false} width={yWidth} tickFormatter={(v: number) => compact(v)} domain={[ticks[0]!, ticks[ticks.length - 1]!]} ticks={ticks} />
          <Tooltip
            cursor={isBar ? { fill: 'var(--color-surface-hover)' } : { stroke: 'var(--color-border-strong)' }}
            content={({ active, payload }) => {
              if (!active || !payload?.length) return null;
              const p = payload[0]!.payload as (typeof rows)[number];
              // O auxiliar que repete o próprio dado do gráfico não entra de novo ("Km rodados" no cartão
              // de Km rodados, "Perdidas" no de Viagens perdidas): mesmo valor e nome contido no do dado.
              const extra = Object.entries(p.aux ?? {})
                .map(([k, v]) => ({ raw: v, label: AUX_LABELS[k] ?? k.charAt(0).toUpperCase() + k.slice(1) }))
                .filter((x) => !(x.raw === p.value && label.toLowerCase().includes(x.label.toLowerCase())))
                .map((x) => ({ label: x.label, value: formatNumber(x.raw), color: 'var(--color-text-muted)' }));
              const mean = avgWin && p.avg !== null ? [{ label: series.bucket === 'hour' ? 'Média 3 horas' : 'Média 7 dias', value: p.avg.toLocaleString('pt-BR'), color: 'var(--chart-1)' }] : [];
              return <Tip title={tipTitle(p)} rows={[{ label, value: p.value === null ? '—' : format(p.value), color }, ...mean, ...extra]} />;
            }}
          />
          {target !== null && <ReferenceLine y={target} />}
          {isBar ? (
            <Bar dataKey="value" radius={[4, 4, 0, 0]} {...CHART_ANIM}>
              {rows.map((r, i) => (
                <Cell key={r.key} fill={color} fillOpacity={i === lastIdx ? 1 : 0.5} />
              ))}
              <LabelList
                dataKey="value"
                content={({ x, y, width, value, index }) => {
                  if (index !== lastIdx || value === null || value === undefined || x === undefined || y === undefined || width === undefined) return null;
                  return (
                    <text x={Number(x) + Number(width) / 2} y={Number(y) - 6} textAnchor="middle" className="chart__endlabel">
                      {unit === 'count' ? formatNumber(Number(value)) : format(Number(value))}
                    </text>
                  );
                }}
              />
            </Bar>
          ) : (
            <Line
              type="monotone"
              dataKey="main"
              stroke={color}
              strokeWidth={2.2}
              dot={rows.length <= 31 ? { r: 2.5, fill: color, strokeWidth: 0 } : false}
              activeDot={{ r: 4, fill: color, stroke: 'var(--color-surface)', strokeWidth: 2 }}
              connectNulls={false}
              {...CHART_ANIM}
            />
          )}
          {/* Mês em curso: o último trecho da linha tracejado. */}
          {!isBar && partial && (
            <Line
              type="monotone"
              dataKey="tail"
              stroke={color}
              strokeWidth={2.2}
              strokeDasharray="4 3"
              dot={{ r: 2.5, fill: color, strokeWidth: 0 }}
              activeDot={{ r: 4, fill: color, stroke: 'var(--color-surface)', strokeWidth: 2 }}
              connectNulls={false}
              {...CHART_ANIM}
            />
          )}
          {avgWin > 0 && (
            <Line
              type="monotone"
              dataKey="avg"
              stroke="var(--chart-1)"
              strokeWidth={2.2}
              dot={false}
              activeDot={{ r: 4, fill: 'var(--chart-1)', stroke: 'var(--color-surface)', strokeWidth: 2 }}
              {...CHART_ANIM}
            />
          )}
        </ComposedChart>
      </ResponsiveContainer>
    </div>
  );
}

// --- Gráfico de uma resposta da ia.Transppass (Mesa de análise) ---------------

export interface AnswerChartPoint {
  label: string;
  value: number;
}

/**
 * O gráfico do bloco `grafico` de uma resposta: uma série só, em linha (com a área leve) ou em
 * barras, com eixos, grade, a meta tracejada e a dica do ponto. Os rótulos do eixo X são os que a
 * resposta trouxe, na ordem dela. `fontSize` acompanha o tamanho do quadro (12 px na conversa
 * normal, maior na TV e no modo apresentação); a legenda fica com quem desenha o cartão.
 */
export function AnswerSeriesChart({
  points,
  kind = 'line',
  seriesName,
  target = null,
  format,
  decimals = 0,
  percent = false,
  fontSize = 12,
  color = 'var(--chart-1)',
}: {
  points: AnswerChartPoint[];
  kind?: 'line' | 'bar';
  /** Nome da série na dica do ponto. */
  seriesName: string;
  target?: number | null;
  /** Valor por extenso, com a unidade ("93,0%", "4.180 km"). */
  format: (v: number) => string;
  /** Casas decimais dos valores: o eixo nunca mostra mais do que isso. */
  decimals?: number;
  /** Percentual: o eixo não passa de 100%. */
  percent?: boolean;
  fontSize?: number;
  color?: string;
}) {
  const fillId = `answer-fill-${useId().replace(/:/g, '')}`;
  const isBar = kind === 'bar';
  const rows = useMemo(() => points.map((p, i) => ({ key: String(i), label: p.label, value: p.value })), [points]);
  const values = rows.map((r) => r.value);
  const shown = target !== null ? [...values, target] : values;
  const lowest = Math.min(...shown);
  const highest = Math.max(...shown);
  // Valor negativo (variação, saldo): o eixo redondo do sistema não desce de zero; aí vale o do próprio gráfico.
  const free = lowest < 0;
  const axis = isBar
    ? niceAxis(0, Math.max(highest, 10 ** -decimals), { fromZero: true, decimals })
    : niceAxis(lowest, highest, { cap: percent && highest <= 100 ? 100 : Infinity, decimals });
  const ticks = axis.ticks;
  const unitOf = format(0).replace(/\d[\d.,]*/, '§');
  const tickText = (v: number) => unitOf.replace('§', v.toLocaleString('pt-BR', { minimumFractionDigits: axis.decimals, maximumFractionDigits: Math.max(axis.decimals, free ? decimals : 0) }));
  const charW = fontSize * 0.56;
  const yWidth = Math.max(34, ...(free ? [lowest, highest] : ticks).map((v) => Math.ceil(tickText(v).length * charW) + 14));
  const lastIdx = rows.length - 1;
  const minIdx = values.indexOf(Math.min(...values));
  const endText = format(rows[lastIdx]?.value ?? 0);
  // O valor do último ponto fica à direita dele: a margem guarda o lugar, para o número nunca ser cortado.
  const right = isBar ? CHART_RIGHT : Math.ceil(endText.length * fontSize * 0.6) + 16;
  const [boxRef, tickMax] = useXTickMax(yWidth + right - CHART_RIGHT);
  const longest = Math.max(1, ...rows.map((r) => r.label.length));
  const room = Math.max(2, Math.floor((tickMax * X_TICK_WIDTH) / Math.max(X_TICK_WIDTH * (fontSize / 12), longest * charW + 14)));
  const byKey = new Map(rows.map((r) => [r.key, r.label]));
  const xKeys = xTicks(rows.map((r) => r.key), room);
  const dot = Math.max(4, Math.round(fontSize / 3));
  const mark = ({ x, y, index, value }: { x?: number | string; y?: number | string; index?: number; value?: unknown }) => {
    if (x === undefined || y === undefined || value === undefined || value === null) return null;
    const cx = Number(x);
    const cy = Number(y);
    if (index === lastIdx) {
      return (
        <g>
          <circle cx={cx} cy={cy} r={dot} fill="var(--color-surface)" stroke={color} strokeWidth={2} />
          <text x={cx + dot + 6} y={cy + fontSize * 0.35} className="chart__endlabel">
            {format(Number(value))}
          </text>
        </g>
      );
    }
    if (index === minIdx) {
      return (
        <g>
          <circle cx={cx} cy={cy} r={dot} fill="var(--color-surface)" stroke={color} strokeWidth={2} />
          <text x={cx} y={cy + dot + fontSize * 1.25} textAnchor="middle" className="chart__endlabel">
            {format(Number(value))}
          </text>
        </g>
      );
    }
    return null;
  };
  return (
    <div className="chart chart--fill chart--answer" ref={boxRef} style={{ '--answer-fs': `${fontSize}px` } as CSSProperties}>
      <ResponsiveContainer>
        <ComposedChart data={rows} margin={{ top: Math.round(fontSize * 1.4), right, left: 0, bottom: isBar ? 0 : Math.round(fontSize * 0.6) }} barCategoryGap="35%">
          <defs>
            <linearGradient id={fillId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={color} stopOpacity={0.14} />
              <stop offset="100%" stopColor={color} stopOpacity={0.02} />
            </linearGradient>
          </defs>
          <CartesianGrid vertical={false} />
          <XAxis dataKey="key" axisLine={false} tickLine={false} ticks={xKeys} interval={0} height={Math.round(fontSize * 2.4)} tickMargin={Math.round(fontSize * 0.6)} tickFormatter={(k: string) => byKey.get(String(k)) ?? ''} />
          {free ? (
            <YAxis axisLine={false} tickLine={false} width={yWidth} tickFormatter={(v: number) => tickText(v)} />
          ) : (
            <YAxis axisLine={false} tickLine={false} width={yWidth} tickFormatter={(v: number) => tickText(v)} domain={[ticks[0]!, ticks[ticks.length - 1]!]} ticks={ticks} />
          )}
          <Tooltip
            cursor={isBar ? { fill: 'var(--color-surface-hover)' } : { stroke: 'var(--color-border-strong)' }}
            content={({ active, payload }) => {
              if (!active || !payload?.length) return null;
              const p = payload[0]!.payload as (typeof rows)[number];
              return <Tip title={p.label} rows={[{ label: seriesName, value: format(p.value), color }, ...(target !== null ? [{ label: 'Meta', value: format(target) }] : [])]} />;
            }}
          />
          {target !== null && <ReferenceLine y={target} className="chart__goal" />}
          {isBar ? (
            <Bar dataKey="value" fill={color} radius={[4, 4, 0, 0]} maxBarSize={72} {...CHART_ANIM}>
              {rows.length <= 16 && (
                <LabelList
                  dataKey="value"
                  content={({ x, y, width, value }) => {
                    if (value === null || value === undefined || x === undefined || y === undefined || width === undefined) return null;
                    return (
                      <text x={Number(x) + Number(width) / 2} y={Number(y) - 6} textAnchor="middle" className="chart__endlabel">
                        {format(Number(value))}
                      </text>
                    );
                  }}
                />
              )}
            </Bar>
          ) : (
            <Area type="linear" dataKey="value" stroke={color} strokeWidth={2.25} fill={`url(#${fillId})`} dot={false} activeDot={{ r: dot, fill: color, stroke: 'var(--color-surface)', strokeWidth: 2 }} {...CHART_ANIM}>
              <LabelList dataKey="value" content={mark} />
            </Area>
          )}
        </ComposedChart>
      </ResponsiveContainer>
    </div>
  );
}
