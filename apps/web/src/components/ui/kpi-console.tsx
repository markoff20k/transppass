import {
  Children,
  cloneElement,
  createContext,
  isValidElement,
  useContext,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactElement,
  type ReactNode,
} from 'react';
import { Link } from 'react-router-dom';
import { BrandLoader } from '@/components/brand/brand-loader';
import './kpi-console.css';

/**
 * Console de indicadores: a fileira de indicadores do topo das telas.
 *
 * Um painel levemente afundado por fileira (<KpiRow>); cada indicador é uma
 * peça em relevo (<Kpi>), sem contorno, com o número numa lente na cor do
 * estado. A lente só acende quando o valor pede atenção (atraso, peça,
 * crítico) e é maior que zero; fora disso fica apagada, em baixo-relevo. O
 * indicador mais grave da fileira ganha a lente maior. Peça com ação é um
 * botão (ou link) de verdade e, selecionada, afunda no painel.
 *
 *   <KpiRow label="Indicadores da preventiva">
 *     <Kpi name="Janelas vencidas" value={32} tone="pending" reading="passaram do km da janela"
 *       action={{ label: 'Ver os 32 carros', short: 'Ver', onClick: toggle }} selected={on} />
 *     <Kpi name="Disponíveis" value={427} unit="de 456" tone="good" gauge={{ value: 427, total: 456 }}
 *       reading="em linha ou prontos no pátio" />
 *   </KpiRow>
 *
 * Lente × medidor: o medidor (anel) entra no lugar da lente SÓ quando o
 * número exibido é parte de um total que vem do dado (427 de 456) ou um
 * percentual contra a meta (91,2% com meta 93%). O arco é sempre a fração do
 * próprio número exibido. Sem proporção honesta, lente.
 */

export type KpiTone = 'neutral' | 'info' | 'warn' | 'good' | 'pending' | 'danger';

export interface KpiAction {
  /** O que o clique faz, por extenso: "Ver os 32 carros". */
  label: string;
  /** Versão curta, usada quando a peça é estreita: "Ver". */
  short?: string;
  onClick?: () => void;
  /** Rota do sistema, no lugar do onClick: a peça vira link. */
  to?: string;
}

/** Parte de um total do dado ({ value, total }) ou valor contra a meta ({ value, goal }, na escala 0–max). */
export type KpiGauge = { value: number; total: number } | { value: number; goal: number; max?: number };

export interface KpiSlice {
  tone: KpiTone;
  value: number;
  label: string;
}

export interface KpiProps {
  /** Nome do indicador, em caixa normal. */
  name: string;
  /** Número (contagem: vai para a lente) ou texto já formatado ("3.888", "12 h 30"). `null` = sem dados. */
  value: number | string | null | undefined;
  /** Unidade ou total ao lado do número: "km", "%", "de 220". */
  unit?: string;
  /** A leitura: uma linha dizendo o que o número significa. */
  reading?: ReactNode;
  /** Complemento da leitura, mostrado só quando a peça tem largura. */
  readingExtra?: ReactNode;
  /** Estado. Com valor zero a lente fica apagada, qualquer que seja o tom. */
  tone?: KpiTone;
  /** Destaque da fileira. Sem isso, <KpiRow> escolhe o mais grave sozinho. `false` impede. */
  lead?: boolean;
  /** Minimedidor no lugar da lente: só com proporção verdadeira (ver o comentário do arquivo). */
  gauge?: KpiGauge;
  /** Dica ao lado do nome: um <InfoTip>. */
  tip?: ReactNode;
  /** Ação real da peça (filtrar, abrir a lista). Sem ação, a peça não parece clicável. */
  action?: KpiAction;
  /** Peça que filtra: `true` afunda e mostra "Filtrando · limpar". Passar só quando a ação liga e desliga. */
  selected?: boolean;
  /** Texto da ação quando selecionada. */
  activeLabel?: string;
  /** Frase calma na linha da ação, quando não há o que abrir ("Nada a separar"). `good` põe o sinal de pronto. */
  status?: { label: string; good?: boolean };
  /** Sem dados para o período: traço no lugar do número e a frase padrão na leitura. */
  noData?: boolean;
  /** Trechos de um total (só na peça em destaque, com a fileira larga): barra com legenda. */
  distribution?: KpiSlice[];
  /**
   * Ícone dentro da lente, no lugar do número: para a peça cujo dado é um momento ou um texto
   * ("Último login: há 5 minutos"), que vai inteiro na leitura. Passe `value={0}`; ele não aparece.
   * Texto no lugar do número vira tinta gigante e foge do padrão das outras peças.
   */
  icon?: ReactNode;
  /** No lugar do número: para o número que abre lista (BoardList) e outros casos próprios da tela. */
  valueSlot?: ReactNode;
  /** Sem efeito desde que o arranjo deixou de depender do conteúdo; mantida para não quebrar quem já passa. */
  valueSlotWidth?: number;
  /** Linha de função, no lugar da ação: barra de progresso, variação, tendência. */
  children?: ReactNode;
  className?: string;
}

const HOT: Partial<Record<KpiTone, number>> = { danger: 3, pending: 2, warn: 1 };
const NO_DATA = 'Sem dados para este período';

const RowContext = createContext<{ loading: boolean; fit: string; ink: boolean; plain: boolean }>({ loading: false, fit: '', ink: false, plain: false });

const digitsOf = (v: number | string) => String(v).replace(/\D/g, '').length;
const textOf = (v: number | string) => (typeof v === 'number' ? v.toLocaleString('pt-BR') : v);

type Kind = 'count' | 'measure' | 'gauge';

/** O que a peça é, a partir das props: decide o material do número. */
function shape(p: KpiProps) {
  // Parte de um total que é zero: não há o que medir, então sai o travessão neutro (nunca "0" nem anel vazio).
  const noTotal = !!p.gauge && 'total' in p.gauge && p.gauge.total === 0;
  const empty = p.noData || p.value === null || p.value === undefined || noTotal;
  const value = empty ? '' : (p.value as number | string);
  const text = empty ? '' : textOf(value);
  const kind: Kind = p.gauge ? 'gauge' : typeof value === 'number' && !p.unit ? 'count' : 'measure';
  // Percentual: o "%" entra no disco junto do número, nunca solto ao lado do anel.
  const pct = kind === 'gauge' && p.unit?.trim() === '%';
  const isZero = !empty && (typeof value === 'number' ? value === 0 : /^0([.,]0+)?$/.test(text.trim()));
  // Zero é calmo (apagado) na contagem e na parte de um total. Numa taxa, 0% é resultado, não ausência: não apaga.
  const zero = isZero && !pct;
  const digits = digitsOf(text);
  // Na lente cabem até 3 algarismos; de milhar em diante o número sai em tinta.
  const lens = kind === 'count' && !p.valueSlot && digits < 4;
  const lit = lens && !zero && !!HOT[p.tone ?? 'neutral'];
  // No disco do anel cabem "427", "100%" e "91,7%"; acima disso, anel vazio e número em tinta ao lado.
  const fit = kind === 'gauge' && (pct ? text.length <= 4 : text.length <= 3);
  return { empty, text, kind, pct, zero, digits, lens, lit, fit };
}

function leadRank(p: KpiProps): number {
  if (p.lead === false || p.valueSlot) return 0;
  const s = shape(p);
  if (s.empty || s.zero || s.kind === 'measure' || s.digits >= 4) return 0;
  // Na mesma gravidade, a contagem (lente acesa) vem antes do medidor.
  const hot = HOT[p.tone ?? 'neutral'] ?? 0;
  return hot && s.kind === 'count' ? hot + 0.5 : hot;
}

interface Layout {
  lay: 'side' | 'stack' | 'grid';
  cols: number;
  lg: number;
  ds: boolean;
}

/** Largura mínima da peça em cada arranjo, na escala 1. Vale para toda tela: o arranjo não depende do conteúdo. */
const SIDE_MIN = 200;
const STACK_MIN = 160;
/** Piso da peça em destaque em fileira apertada, e a largura que as outras mantêm quando cedem a sobra. */
const LEAD_MIN = 268;
const LEAD_REST = 216;
/** Largura da peça em destaque quando leva a distribuição (igual à do CSS). */
const DS_WIDTH = 484;

/**
 * A fileira inteira escolhe UM arranjo, e só pela quantidade de peças e pela própria largura: telas
 * vizinhas com o mesmo número de indicadores saem iguais. O conteúdo largo se resolve dentro da peça
 * (o número em tinta encolhe, o percentual entra no disco do anel, o total vai para baixo do anel).
 */
function pickLayout(W: number, n: number, lead: boolean, dist: boolean, stack = false): Layout {
  const k = W >= 2000 ? 1.2 : 1;
  const gap = 8 * k;
  const avail = W - 2 * gap - (n - 1) * gap;
  const flat = avail / n;
  // Página de medidas: todas as fileiras com o nome em cima e o número embaixo, na mesma altura.
  if (stack && flat >= STACK_MIN * k) return { lay: 'stack', cols: n, lg: 1, ds: false };
  if (flat >= SIDE_MIN * k) {
    // Colunas iguais em toda fileira (a peça com a distribuição é a exceção, porque precisa da largura).
    // Só em fileira apertada o destaque fica com o piso de LEAD_MIN, tirado da sobra das outras (que não
    // descem de LEAD_REST): é onde a leitura e a ação dele deixariam de caber inteiras numa linha.
    const want = lead && n > 1 ? Math.min(LEAD_MIN * k, avail - (n - 1) * LEAD_REST * k) : 0;
    const lg = want > flat + 0.5 ? ((n - 1) * want) / (avail - want) : 1;
    const ds = lead && dist && n > 1 && W >= 1150 && (avail - DS_WIDTH * k) / (n - 1) >= SIDE_MIN * k;
    return { lay: 'side', cols: n, lg, ds };
  }
  if (flat >= STACK_MIN * k) return { lay: 'stack', cols: n, lg: 1, ds: false };
  // Muitas medidas em pouco espaço: duas linhas de peças baixas, a fileira continua perto de 120 px.
  if (n >= 6) {
    const cols = Math.ceil(n / 2);
    if ((W - 14 - (cols - 1) * 6) / cols >= 168) return { lay: 'grid', cols, lg: 1, ds: false };
  }
  // Container estreito (drawer): as peças quebram em linhas de alturas iguais.
  const fitCols = Math.max(1, Math.min(n, Math.floor((W - gap) / (170 * k + gap))));
  const rows = Math.ceil(n / fitCols);
  return { lay: 'stack', cols: Math.ceil(n / rows), lg: 1, ds: false };
}

export interface KpiRowProps {
  children: ReactNode;
  /** Nome do grupo para leitor de tela. */
  label?: string;
  /** Primeira carga: só as formas das peças, com o loader no centro. */
  loading?: boolean;
  /** Troca de período ou filtro: as peças ficam no lugar, apagadas, sob o loader. */
  busy?: boolean;
  loadingLabel?: string;
  /** `false` desliga a escolha automática do destaque. */
  autoLead?: boolean;
  /**
   * Fileira de medidas (página Indicadores): sempre nome em cima, número grande embaixo e leitura no pé,
   * com a contagem em tinta (sem lente). O anel pequeno fica só onde o número é parte de um total.
   */
  stack?: boolean;
  className?: string;
}

export function KpiRow({ children, label = 'Indicadores', loading = false, busy = false, loadingLabel = 'Carregando', autoLead = true, stack = false, className }: KpiRowProps) {
  const host = useRef<HTMLDivElement>(null);
  const kids = Children.toArray(children).filter(isValidElement) as ReactElement<KpiProps>[];
  const props = kids.map((c) => (c.type === Kpi ? c.props : null));

  // Destaque: o que a tela marcou; senão, o mais grave entre as contagens acesas.
  let lead = props.findIndex((p) => p?.lead === true);
  if (lead < 0 && autoLead && !stack && !loading) {
    let best = 0;
    props.forEach((p, i) => {
      const r = p ? leadRank(p) : 0;
      if (r > best) {
        best = r;
        lead = i;
      }
    });
  }
  // Os medidores da fileira saem todos iguais: se um número não cabe no disco, todos vão em tinta ao lado do anel.
  const ink = props.some((p) => {
    if (!p?.gauge) return false;
    const s = shape(p);
    return !s.empty && !s.fit;
  });

  const [width, setWidth] = useState(0);
  // A fonte chega depois do primeiro desenho: as peças medem de novo o que cabe.
  const [fonts, setFonts] = useState(0);
  useLayoutEffect(() => {
    const el = host.current;
    if (!el) return;
    setWidth(el.clientWidth);
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    let alive = true;
    void document.fonts?.ready.then(() => alive && setFonts(1));
    return () => {
      alive = false;
      ro.disconnect();
    };
  }, []);
  const layout = width ? pickLayout(width, Math.max(1, kids.length), lead >= 0, lead >= 0 && !!props[lead]?.distribution?.length, stack) : null;

  // Carregando: o encaixe que ficaria pela metade atrás da placa do loader some inteiro.
  useLayoutEffect(() => {
    const el = host.current;
    const plate = el?.querySelector('.kc-veil > span')?.getBoundingClientRect();
    el?.querySelectorAll<HTMLElement>('.kc-p[data-sk] .kc-so').forEach((so) => {
      const r = so.getBoundingClientRect();
      const under = !!plate && r.right > plate.left - 8 && r.left < plate.right + 8 && r.bottom > plate.top - 8 && r.top < plate.bottom + 8;
      so.style.visibility = under ? 'hidden' : '';
    });
  });

  return (
    <RowContext.Provider value={{ loading, ink, plain: stack, fit: `${width}|${layout?.lay}|${layout?.cols}|${layout?.lg}|${layout?.ds}|${lead}|${fonts}|${ink}` }}>
      <div
        ref={host}
        className={`kc${className ? ` ${className}` : ''}`}
        data-lay={layout?.lay ?? 'side'}
        data-ds={layout?.ds ? '' : undefined}
        style={{ '--lg': layout?.lg ?? 1, '--cols': layout?.cols ?? kids.length } as CSSProperties}
      >
        <div className="kc-panel" role="group" aria-label={label} aria-busy={loading || busy || undefined}>
          {kids.map((c, i) => (c.type === Kpi && i === lead && c.props.lead !== true ? cloneElement(c, { lead: true }) : c))}
          {(loading || busy) && (
            <span className="kc-veil">
              <span>
                <BrandLoader size={22} />
                {loadingLabel}
              </span>
            </span>
          )}
        </div>
      </div>
    </RowContext.Provider>
  );
}

/** Espaço que o texto ao lado do número mantém, em px na escala 1: o do nome da peça, dentro desta faixa. */
const TEXT_MIN = 96;
const TEXT_MAX = 144;
/** O número em tinta encolhe até este fator para caber; abaixo disso, o texto ao lado cede. */
const INK_MIN = 0.55;
/** Degraus da escala tipográfica (px na escala 1) em que o número em tinta pode parar ao encolher. */
const INK_STEPS = [28, 22, 18, 16];

export function Kpi(p: KpiProps) {
  const { loading, ink, plain } = useContext(RowContext);
  const piece = useRef<HTMLDivElement>(null);
  // O que só entra quando cabe: o número em tinta no tamanho cheio, o complemento da leitura e a ação por
  // extenso. A peça mostra tudo, mede, e recua (número menor, sem complemento, ação curta) se algo ficar
  // cortado. Sem estado: não há segundo render.
  useLayoutEffect(() => {
    const el = piece.current;
    if (!el) return;
    const lay = el.closest<HTMLElement>('.kc')?.dataset.lay;
    const inner = el.querySelector<HTMLElement>('.kc-in');
    const val = el.querySelector<HTMLElement>('.kc-v');
    const num = val?.querySelector<HTMLElement>(':scope > .kc-num > b, :scope > .kc-vslot');
    const cut = (sel: string) => {
      const t = el.querySelector<HTMLElement>(sel);
      return !!t && t.scrollWidth > t.clientWidth + 0.5;
    };
    el.style.removeProperty('--vs');
    el.toggleAttribute('data-x', false);
    el.toggleAttribute('data-short', false);
    el.toggleAttribute('data-tight', false);
    if (inner && val && num && lay !== 'grid') {
      const cs = getComputedStyle(inner);
      const k = parseFloat(cs.getPropertyValue('--k')) || 1;
      const room = inner.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
      const fn = el.querySelector('.kc-fn > *');
      // O texto ao lado guarda o que o nome e a leitura pedem, dentro de uma faixa; o número fica com o resto.
      const name = el.querySelector<HTMLElement>('.kc-nm');
      const nameW = name ? [...name.children].reduce((w, c) => w + (c.classList.contains('kc-nm__t') ? c.scrollWidth : (c as HTMLElement).offsetWidth + 6), 0) : 0;
      const readW = el.querySelector<HTMLElement>('.kc-me')?.scrollWidth ?? 0;
      const text = Math.max(TEXT_MIN * k, Math.min(TEXT_MAX * k, Math.max(nameW, readW) + 2));
      const max = lay === 'side' ? room - (parseFloat(cs.columnGap) || 0) - text : room - (fn ? 52 * k : 0);
      const need = val.scrollWidth;
      const own = num.offsetWidth;
      // Só o número encolhe; anel e unidade ficam do tamanho que têm. O tamanho que cabe desce para o degrau
      // da escala logo abaixo (28, 22, 18, 16), para a fileira não ficar com números de meio ponto.
      if (need > max + 0.5 && own > 0) {
        const fit = Math.max(INK_MIN, Math.min(1, (max - (need - own)) / own));
        const base = parseFloat(getComputedStyle(num).fontSize) || 0;
        const step = INK_STEPS.map((px) => px * k).find((px) => px <= base * fit + 0.01 && px < base);
        el.style.setProperty('--vs', String(step && base ? step / base : fit));
      }
    }
    // Nome que não cabe por pouco: um ponto a menos na letra antes de cortar.
    if (cut('.kc-nm__t')) el.toggleAttribute('data-tight', true);
    el.toggleAttribute('data-x', true);
    if (cut('.kc-me')) el.toggleAttribute('data-x', false);
    if (cut('.kc-ac > .l') || cut('.kc-ac > .on')) el.toggleAttribute('data-short', true);
  });
  const shaped = shape(p);
  // Fileira de medidas: a contagem sai em tinta, como as outras medidas, nunca na lente.
  const s = plain && shaped.kind === 'count' ? { ...shaped, kind: 'measure' as Kind, lens: false, lit: false } : shaped;
  const fit = s.fit && !ink;
  const tone = p.tone ?? 'neutral';
  const toggles = p.selected !== undefined;
  const on = !!p.action && p.selected === true;
  const hasFn = !!(p.action || p.status || p.children);

  if (loading) {
    return (
      // key: o esqueleto não empresta os nós à peça real (o encaixe escondido sob a placa não vira um nome escondido).
      <div key="sk" className="kc-p" data-kind="count" data-sk="">
        <span className="kc-b">
          <span className="kc-in">
            <span className="kc-v">
              <span className="kc-so" />
            </span>
          </span>
        </span>
      </div>
    );
  }

  let value: ReactNode;
  if (p.icon) value = <span className="kc-so kc-so--icon" aria-hidden>{p.icon}</span>;
  else if (s.empty) value = <span className="kc-dash" />;
  else if (p.valueSlot) value = <span className="kc-vslot">{p.valueSlot}</span>;
  else if (s.kind === 'gauge')
    value = (
      <>
        <KpiRing gauge={p.gauge!} text={fit ? s.text : undefined} unit={fit ? p.unit : undefined} />
        <span className="kc-num">
          <b>{s.text}</b>
          {p.unit && <small>{p.unit}</small>}
        </span>
      </>
    );
  else if (s.lens)
    value = (
      <span className={s.lit ? 'kc-orb' : 'kc-so'} data-len={s.digits} data-zero={s.zero ? '' : undefined}>
        {s.text}
      </span>
    );
  else
    value = (
      <span className="kc-num">
        <b>{s.text}</b>
        {p.unit && <small>{p.unit}</small>}
      </span>
    );

  const actionBody = p.action && (
    <>
      <span className="l">{p.action.label}</span>
      <span className="s">{p.action.short ?? p.action.label}</span>
      <span className="on">{p.activeLabel ?? 'Filtrando · limpar'}</span>
      <span className="ons">Limpar</span>
      <i aria-hidden />
    </>
  );

  return (
    <div
      ref={piece}
      className={`kc-p${p.className ? ` ${p.className}` : ''}`}
      data-kind={s.kind}
      data-t={tone === 'neutral' ? undefined : tone}
      data-lead={p.lead && !s.empty ? '' : undefined}
      data-nd={s.empty ? '' : undefined}
      data-zero={s.zero ? '' : undefined}
      data-fit={fit ? '' : undefined}
      data-act={p.action ? '' : undefined}
      data-on={on ? '' : undefined}
      data-nofn={hasFn ? undefined : ''}
    >
      <span className="kc-b">
        <span className="kc-in">
          <span className="kc-nm">
            <span className="kc-nm__t" title={p.name}>
              {p.name}
            </span>
            {p.tip}
          </span>
          <span className="kc-v">{value}</span>
          <span className="kc-me">
            {s.empty ? (p.reading ?? NO_DATA) : p.reading}
            {!s.empty && p.readingExtra ? <span className="kc-x">{p.readingExtra}</span> : null}
          </span>
          <span className="kc-fn">
            {p.action ? (
              p.action.to ? (
                <Link className="kc-ac" to={p.action.to} onClick={p.action.onClick}>
                  {actionBody}
                </Link>
              ) : (
                <button type="button" className="kc-ac" aria-pressed={toggles ? on : undefined} onClick={p.action.onClick}>
                  {actionBody}
                </button>
              )
            ) : p.children ? (
              <span className="kc-slot">{p.children}</span>
            ) : p.status ? (
              <span className="kc-st" data-good={p.status.good ? '' : undefined}>
                {p.status.label}
              </span>
            ) : null}
          </span>
          {p.distribution && p.distribution.length > 0 && (
            <span className="kc-ds">
              <span className="bar" aria-hidden>
                {p.distribution.map((d) => (
                  <i key={d.label} data-c={d.tone} style={{ flex: `${d.value} 1 0` }} />
                ))}
              </span>
              <span className="lg">
                {p.distribution.map((d) => (
                  <span key={d.label} data-c={d.tone}>
                    <b>{d.value.toLocaleString('pt-BR')}</b> {d.label}
                  </span>
                ))}
              </span>
            </span>
          )}
        </span>
      </span>
    </div>
  );
}

/** Régua contra a meta para a linha de função: `<Kpi …><KpiRule value={86} goal={90} min={50} /></Kpi>`. */
export function KpiRule({ value, goal, min = 0, max = 100, label }: { value: number; goal: number; min?: number; max?: number; label?: string }) {
  const pc = (x: number) => Math.max(0, Math.min(100, ((x - min) / (max - min)) * 100));
  return (
    <span className="kc-rl" role="img" aria-label={label ?? `${value.toLocaleString('pt-BR')}, meta ${goal.toLocaleString('pt-BR')}`}>
      <span className="tr">
        <i style={{ width: `${pc(value)}%` }} />
      </span>
      <b style={{ left: `${pc(goal)}%` }} />
    </span>
  );
}

/**
 * Número repartido em poucas partes, cada uma com a sigla colada ("N1 4 · N2 7 · N3 5"), para o `valueSlot`:
 * `<Kpi name="Por nível" value={16} valueSlot={<KpiParts items={[{ label: 'N1', value: 4 }, …]} />} />`.
 */
export function KpiParts({ items }: { items: { label: string; value: number }[] }) {
  return (
    <span className="kc-parts">
      {items.map((it) => (
        <span key={it.label} data-zero={it.value === 0 ? '' : undefined}>
          <b>{it.value.toLocaleString('pt-BR')}</b>
          <small>{it.label}</small>
        </span>
      ))}
    </span>
  );
}

/**
 * Minimedidor: tubo com brilho sobre um canal em baixo-relevo, disco central.
 * O arco começa no topo e cobre exatamente a fração do número exibido.
 *
 * Dentro de <Kpi> ele entra sozinho (prop `gauge`). Fora (FlipKpi), use direto, com `tone` para a cor:
 * `<KpiRing gauge={{ value: 334, total: 345 }} tone="good" />` ao lado do número. Com `text`, o número vai
 * no disco: o "%" entra junto, e outra unidade ("de 456") fica logo abaixo do anel.
 */
export function KpiRing({ gauge, text, unit, tone, size }: { gauge: KpiGauge; text?: string; unit?: string; tone?: KpiTone; size?: number }) {
  const id = useId().replace(/:/g, '');
  const scale = 'total' in gauge ? gauge.total : (gauge.max ?? 100);
  const frac = scale > 0 ? Math.max(0, Math.min(1, gauge.value / scale)) : 0;
  const pct = frac * 100;
  // Ponta redonda: o traço avança meia espessura em cada ponta; desconta para o arco terminar onde o valor termina.
  const CAP = 1.95;
  const full = pct >= 99.95;
  const len = full ? 100 : Math.max(0.01, pct - 2 * CAP);
  const start = full ? 0 : CAP;
  const rot = `rotate(${-90 + start * 3.6} 32 32)`;
  const dash = `${len} 100`;
  const goal = 'goal' in gauge ? Math.max(0, Math.min(1, gauge.goal / scale)) : null;
  const tick = (f: number, r: number) => {
    const a = (f * 360 - 90) * (Math.PI / 180);
    return [32 + r * Math.cos(a), 32 + r * Math.sin(a)] as const;
  };
  const isPct = unit?.trim() === '%';
  return (
    <span className="kc-g" aria-hidden data-t={tone && tone !== 'neutral' ? tone : undefined} style={size ? { width: size, height: size } : undefined}>
      <svg viewBox="0 0 64 64" focusable="false">
        <defs>
          <linearGradient id={`${id}t`} x1="0" y1="0" x2="1" y2="1">
            <stop offset="0" className="kc-g__a" />
            <stop offset="0.5" className="kc-g__b" />
            <stop offset="1" className="kc-g__c" />
          </linearGradient>
        </defs>
        <circle cx="32" cy="32" r="25.4" fill="none" strokeWidth="6.2" className="kc-g__trk" />
        <circle cx="32" cy="32" r="28.1" fill="none" strokeWidth="0.8" className="kc-g__trk-in" />
        {pct > 0 && (
          <>
            <circle cx="32" cy="32" r="25.4" fill="none" stroke={`url(#${id}t)`} strokeWidth="6.2" strokeLinecap="round" pathLength={100} strokeDasharray={dash} transform={rot} className="kc-g__arc" />
            <circle cx="32" cy="32" r="27" fill="none" strokeWidth="1.3" strokeLinecap="round" pathLength={100} strokeDasharray={dash} transform={rot} className="kc-g__arc kc-g__hi" />
            <circle cx="32" cy="32" r="23.5" fill="none" strokeWidth="1.5" pathLength={100} strokeDasharray={dash} transform={rot} className="kc-g__arc kc-g__lo" />
          </>
        )}
        <circle cx="32" cy="32" r="21.6" className="kc-g__disc" />
        <circle cx="32" cy="32" r="21.6" fill="none" strokeWidth="0.8" className="kc-g__disc-edge" />
        {goal !== null && (
          <>
            <line x1={tick(goal, 21)[0]} y1={tick(goal, 21)[1]} x2={tick(goal, 30.5)[0]} y2={tick(goal, 30.5)[1]} strokeWidth="5" strokeLinecap="round" className="kc-g__goal-bg" />
            <line x1={tick(goal, 22)[0]} y1={tick(goal, 22)[1]} x2={tick(goal, 29.5)[0]} y2={tick(goal, 29.5)[1]} strokeWidth="2.4" strokeLinecap="round" className="kc-g__goal" />
          </>
        )}
      </svg>
      {text !== undefined && (
        <span className="kc-g__n" data-len={text.length + (isPct ? 1 : 0)}>
          {text}
          {isPct && <small>%</small>}
        </span>
      )}
      {text !== undefined && unit && !isPct && <small className="kc-g__of">{unit}</small>}
    </span>
  );
}
