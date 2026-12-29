/**
 * Mesa de análise: a ia.Transppass em tela cheia (prévia aprovada em 29/12/2026, variação 1).
 *
 * À esquerda, a conversa (perguntas e o texto das respostas); à direita, o quadro, com a resposta
 * escolhida em tamanho grande: a pergunta como título, os números, a tabela ou o gráfico e o
 * próximo passo. Respostas fixadas viram abas do quadro e duas podem ficar lado a lado. A conversa
 * recolhe para um trilho (o campo da pergunta desce para o pé do quadro) e, em tela estreita, abre
 * por cima do quadro. O modo apresentação mostra a resposta na tela inteira.
 *
 * A conversa é a mesma do painel lateral (ia-chat.context): abrir num lugar continua no outro.
 * O que a pessoa arruma (conversa recolhida, respostas fixadas, aba aberta, lado a lado) fica na conta.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import {
  Activity,
  ArrowRight,
  ArrowUp,
  CalendarClock,
  ChartLine,
  ChevronLeft,
  ChevronRight,
  CircleDollarSign,
  Columns2,
  FileSpreadsheet,
  Gauge,
  History,
  LayoutGrid,
  Loader2,
  Package,
  PanelLeftClose,
  PanelLeftOpen,
  PenLine,
  Pin,
  Presentation,
  Search,
  Square,
  Table2,
  Trash2,
  Wrench,
  X,
  type LucideIcon,
} from 'lucide-react';
import type { DashboardData, IaConversation, IaMessage, IaMessageOrigin } from '@app/shared';
import { useI18n } from '@/i18n/i18n.context';
import type { Dictionary } from '@/i18n/dictionaries';
import { api } from '@/lib/api-client';
import { toast } from '@/lib/toast';
import { monthName } from '@/lib/period';
import { exportReport, type ReportSpec, type ReportTone, type ReportValue } from '@/lib/report/report';
import { useAuth } from '@/features/auth/use-auth';
import { useUiState } from '@/features/auth/use-ui-pref';
import { usePageHeader } from '@/components/shell/page-header.context';
import { BrandLoader } from '@/components/brand/brand-loader';
import { Drawer } from '@/components/ui/drawer';
import { EmptyState } from '@/components/ui/empty-state';
import { QueryError } from '@/components/ui/query-error';
import { useIa } from './ia.context';
import { useSharedIaChat } from './ia-chat.context';
import { IaBot, IaName } from './ia-mark';
import { AnswerParts, Grafico, TabelaApresentacao, boardCount, chartValue, isBoardPart, parseAnswer, type IaBoardPart, type IaPart, type IaSealTone } from './ia-blocks';
import { AnswerFoot, AskAgainIcon, ErrorNote, IaNote, LiveSteps, StepIcon, greetingOf, renderText, useAskDraft, useConversationDelete } from './ia-chat-parts';
import { MESA_FOCUS_EVENT, MESA_PATH, boardItemId, openInBoard, useMesaBoard, type MesaBoard } from './mesa-state';
import './mesa.css';

/** A resposta que está chegando ocupa esta aba até virar mensagem gravada. */
const LIVE = 'live';
/** Largura útil abaixo da qual a conversa vira trilho e abre por cima do quadro. */
const NARROW = 1060;
/** Largura mínima do quadro para duas respostas lado a lado. */
const SPLIT_MIN = 980;
const RAIL = 72;
const GAP = 16;
/** Espera depois da última tecla antes de buscar nas conversas. */
const SEARCH_WAIT_MS = 300;

type BoardKind = 'table' | 'chart' | 'figures' | 'text';

/**
 * O que abre no quadro, com a própria aba: a resposta ou, quando ela traz mais de uma tabela ou
 * gráfico (comparar duas tecnologias vem em dois gráficos), cada um deles.
 */
interface BoardItem {
  id: string;
  exchange: Exchange;
  /** A tabela ou o gráfico deste item; null na resposta só de texto e números. */
  board: IaBoardPart | null;
  kind: BoardKind;
  title: string;
  sub: string;
}

/** Uma pergunta e a resposta dela, já separada em trechos. */
interface Exchange {
  id: string;
  question: string;
  answer: IaMessage | null;
  parts: IaPart[];
  questions: string[];
  /** A resposta tem números, tabela ou gráfico: abre no quadro pelo cartão da conversa. */
  hasBoard: boolean;
  items: BoardItem[];
}

const FIGURE_KINDS = new Set(['numeros', 'barras', 'serie', 'simulacao', 'tabela', 'grafico']);

const hourOf = (iso: string) => new Date(iso).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
const dayMonth = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;

function makeExchange(t: Dictionary, id: string, question: string, answer: IaMessage | null): Exchange {
  const { parts, questions } = answer?.text ? parseAnswer(answer.text, { live: false }) : { parts: [], questions: [] };
  const boards = parts.filter(isBoardPart);
  const hasBoard = parts.some((p) => FIGURE_KINDS.has(p.kind));
  const exchange: Exchange = { id, question, answer, parts, questions, hasBoard, items: [] };
  if (boards.length > 0) {
    exchange.items = boards.map((board, i) => {
      const kind = board.kind === 'grafico' ? 'chart' : 'table';
      return { id: boardItemId(id, i, boards.length), exchange, board, kind, title: board.title, sub: `${kind === 'chart' ? t.mesa.chart : t.mesa.table} · ${boardCount(board)}` };
    });
  } else if (hasBoard) {
    const titled = parts.find((p): p is Extract<IaPart, { title?: string }> => 'title' in p && Boolean(p.title));
    exchange.items = [{ id, exchange, board: null, kind: 'figures', title: titled?.title ?? t.mesa.figuresTitle, sub: t.mesa.figures }];
  } else {
    exchange.items = [{ id, exchange, board: null, kind: 'text', title: answer ? t.mesa.answerAt.replace('{t}', hourOf(answer.createdAt)) : t.mesa.newAnswer, sub: '' }];
  }
  return exchange;
}

function buildExchanges(t: Dictionary, messages: IaMessage[]): Exchange[] {
  const out: Exchange[] = [];
  for (const m of messages) {
    const last = out[out.length - 1];
    if (m.role === 'user') out.push(makeExchange(t, `q:${m.id}`, m.text, null));
    else if (last && !last.answer) out[out.length - 1] = makeExchange(t, m.id, last.question, m);
    else out.push(makeExchange(t, m.id, '', m));
  }
  return out;
}

const KIND_ICON: Record<BoardKind, LucideIcon> = { table: Table2, chart: ChartLine, figures: LayoutGrid, text: LayoutGrid };
const SUBJECT_ICON: Record<string, LucideIcon> = { availability: Gauge, mkbf: Activity, preventive: CalendarClock, stock: Package, costs: CircleDollarSign, workshop: Wrench };
const SEAL_REPORT: Record<IaSealTone, ReportTone> = { bom: 'success', ruim: 'danger', atraso: 'pending', espera: 'neutral', peca: 'warning', execucao: 'info' };

/** A largura útil da tela (sem o menu e as margens): decide o que cabe lado a lado. */
function useRoom(ref: RefObject<HTMLDivElement | null>): number {
  const [room, setRoom] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    const measure = () => setRoom(Math.round(el.clientWidth));
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  return room;
}

export function Mesa() {
  const { t } = useI18n();
  const { user } = useAuth();
  const { status, conversationId, setConversationId, ask } = useIa();
  const chat = useSharedIaChat();
  const enabled = status?.enabled ?? false;
  const provider = status?.provider;
  const sending = chat.sending;

  // --- A conversa ---------------------------------------------------------------
  const messages = chat.detail.data?.messages;
  const exchanges = useMemo(() => buildExchanges(t, messages ?? []), [t, messages]);
  const lastMessage = messages?.[messages.length - 1];
  // Conversa nova: a busca da conversa já traz a pergunta gravada enquanto a resposta chega; aí a otimista sai.
  const optimistic = chat.optimistic && !(lastMessage?.role === 'user' && lastMessage.text === chat.optimistic.text) ? chat.optimistic : null;
  const lastExchange = exchanges[exchanges.length - 1];
  // Enviando: a última pergunta ainda sem resposta é a que está sendo respondida.
  const openQuestion = lastExchange && !lastExchange.answer ? lastExchange : null;
  const done = sending && openQuestion ? exchanges.slice(0, -1) : exchanges;
  const liveQuestion = sending ? (optimistic?.text ?? openQuestion?.question ?? '') : '';
  const awaiting = conversationId !== null && !chat.detail.data && !sending && !optimistic && !chat.detailGone;
  const loading = awaiting && chat.detail.isFetching;
  const failed = awaiting && chat.detail.isError && !chat.detail.isFetching;
  const fresh = exchanges.length === 0 && !sending && !awaiting;
  const recentQuestions = useMemo(() => (chat.recent.data ?? []).map((q) => q.text), [chat.recent.data]);

  // Até que dia os números vão (o mesmo dado do Dashboard): km e fichas de quebra, o que parou antes manda.
  const now = useQuery({
    queryKey: ['dashboard', 'now'],
    queryFn: () => api.get<DashboardData>('/dashboard?days=30&months=12'),
    staleTime: 5 * 60_000,
  });
  const through = now.data?.dataThrough;
  const coveredDay = [through?.km, through?.failures].filter((d): d is string => Boolean(d)).sort()[0];
  const covered = coveredDay ? t.mesa.covered.replace('{d}', dayMonth(coveredDay)) : '';

  // --- O quadro -----------------------------------------------------------------
  const { board: savedBoard, saved, update } = useMesaBoard(conversationId);
  const items = useMemo(() => new Map(exchanges.flatMap((e) => e.items.map((i) => [i.id, i] as const))), [exchanges]);
  const lastItemId = lastExchange?.items[0]?.id ?? null;
  // Conversa aberta pela primeira vez na Mesa: a última resposta já vem no quadro.
  const board = useMemo<MesaBoard>(() => {
    if (!saved) return lastItemId ? { pins: [], peek: lastItemId, active: lastItemId } : savedBoard;
    const pins = savedBoard.pins.filter((id) => items.has(id));
    const peek = savedBoard.peek && items.has(savedBoard.peek) && !pins.includes(savedBoard.peek) ? savedBoard.peek : null;
    const active = savedBoard.active && (pins.includes(savedBoard.active) || peek === savedBoard.active) ? savedBoard.active : (pins[0] ?? peek);
    return { pins, peek, active };
  }, [saved, savedBoard, items, lastItemId]);
  const change = useCallback((fn: (b: MesaBoard) => MesaBoard) => update(() => fn(board)), [update, board]);
  const tabIds = useMemo(() => [...board.pins, ...(board.peek ? [board.peek] : [])], [board]);

  // A resposta que acabou de chegar abre no quadro (no lugar da que estava aberta sem fixar).
  const wasSending = useRef(false);
  useEffect(() => {
    if (wasSending.current && !sending && lastItemId) change((b) => openInBoard(b, lastItemId));
    wasSending.current = sending;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sending, lastItemId]);

  // --- Larguras: conversa ao lado, trilho ou por cima; lado a lado ---------------
  const rootRef = useRef<HTMLDivElement>(null);
  const room = useRoom(rootRef);
  const narrow = room > 0 && room < NARROW;
  const [collapsed, setCollapsed] = useUiState<boolean>('mesa.collapsed', false);
  const [splitPref, setSplitPref] = useUiState<boolean>('mesa.split', false);
  const [overlay, setOverlay] = useState(false);
  const canSplit = room - RAIL - GAP >= SPLIT_MIN && tabIds.length >= 2 && !sending;
  const split = splitPref && canSplit;
  const shown = useMemo(() => {
    if (sending) return [LIVE];
    if (!board.active) return [];
    if (!split) return [board.active];
    const other = tabIds.find((id) => id !== board.active);
    return other ? tabIds.filter((id) => id === board.active || id === other) : [board.active];
  }, [sending, board.active, split, tabIds]);
  // Conversa nova: sempre ao lado (é por ela que se começa). Lado a lado: o quadro precisa da largura toda.
  const side: 'open' | 'rail' | 'overlay' = fresh ? 'open' : narrow ? (overlay ? 'overlay' : 'rail') : split || collapsed ? 'rail' : 'open';
  useEffect(() => {
    if (!narrow) setOverlay(false);
  }, [narrow]);

  // --- Perguntar ----------------------------------------------------------------
  const [presenting, setPresenting] = useState(false);
  const [slide, setSlide] = useState(0);
  const [historyOpen, setHistoryOpen] = useState(false);
  const convInput = useRef<HTMLTextAreaElement>(null);
  const dockInput = useRef<HTMLTextAreaElement>(null);
  const presentInput = useRef<HTMLTextAreaElement>(null);
  const focusAsk = useCallback(() => {
    window.setTimeout(() => (presentInput.current ?? convInput.current ?? dockInput.current)?.focus(), 50);
  }, []);
  // `origin`: só a pergunta digitada (ou repetida das últimas) entra nas últimas perguntas; sugestão fica de fora.
  const submit = (text: string, origin: IaMessageOrigin = 'typed') => {
    if (!text.trim() || sending || !enabled) return;
    draft.clear();
    void chat.send(text, { route: MESA_PATH, label: t.mesa.title }, origin);
  };
  const draft = useAskDraft(recentQuestions, (text) => submit(text));
  // Uma das últimas perguntas: sempre numa conversa nova (aqui, sem abrir o painel lateral).
  const askAgain = (text: string) => {
    if (!text.trim() || sending || !enabled) return;
    if (conversationId === null) submit(text);
    else ask(text, 'typed', { panel: false });
  };
  const newChat = () => {
    setConversationId(null);
    setPresenting(false);
    focusAsk();
  };
  const openConversation = (id: string) => {
    setConversationId(id);
    setHistoryOpen(false);
  };
  useEffect(() => {
    window.addEventListener(MESA_FOCUS_EVENT, focusAsk);
    return () => window.removeEventListener(MESA_FOCUS_EVENT, focusAsk);
  }, [focusAsk]);
  useEffect(() => {
    focusAsk();
  }, [conversationId, focusAsk]);

  const lastQuestion = lastExchange?.question || null;
  const retry = lastQuestion && enabled && !sending ? () => submit(lastQuestion, 'suggestion') : undefined;
  const followUps = !sending && lastExchange?.answer ? lastExchange.questions.slice(0, 3) : [];

  // --- Ações do quadro ------------------------------------------------------------
  const openItem = (id: string) => {
    change((b) => openInBoard(b, id));
    setSplitPref(false);
    setOverlay(false);
  };
  const closeTab = (id: string) =>
    change((b) => {
      const pins = b.pins.filter((p) => p !== id);
      const peek = b.peek === id ? null : b.peek;
      return { pins, peek, active: b.active === id ? (pins[0] ?? peek) : b.active };
    });
  const togglePin = (id: string) =>
    change((b) => (b.pins.includes(id) ? { pins: b.pins.filter((p) => p !== id), peek: id, active: b.active } : { pins: [...b.pins, id], peek: b.peek === id ? null : b.peek, active: b.active }));
  const [exporting, setExporting] = useState<string | null>(null);
  const download = async (item: BoardItem) => {
    if (!item.board) return;
    setExporting(item.id);
    try {
      const spec = reportOf(t, item.board, item.exchange.question, covered, user?.name);
      await exportReport('xlsx', spec);
      toast.success(t.mesa.downloaded, { description: t.mesa.downloadedRows.replace('{t}', spec.title).replace('{n}', spec.rows.length.toLocaleString('pt-BR')) });
    } catch (err) {
      toast.error(t.mesa.downloadFailed, { description: (err as Error).message });
    } finally {
      setExporting(null);
    }
  };

  // --- Conversas anteriores ---------------------------------------------------------
  const { conversations, pendingDelete, askDelete, undoDelete, gone } = useConversationDelete(chat, conversationId, setConversationId);

  // --- A conversa acompanha o quadro: a resposta aberta fica à vista ----------------
  const bodyRef = useRef<HTMLDivElement>(null);
  const activeExchange = board.active ? items.get(board.active)?.exchange.id : undefined;
  useEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    if (sending) {
      el.scrollTop = el.scrollHeight;
      return;
    }
    const current = activeExchange ? el.querySelector<HTMLElement>(`[data-exchange="${activeExchange}"]`) : null;
    el.scrollTop = current ? Math.max(0, current.offsetTop - 22) : el.scrollHeight;
  }, [sending, chat.live.text, chat.live.tools.length, activeExchange, exchanges.length, side]);

  // --- Modo apresentação ------------------------------------------------------------
  // Cada item do quadro é uma tela: a tabela, o gráfico ou a resposta só de texto e números.
  const slides = useMemo(() => done.filter((e) => e.answer?.text).flatMap((e) => e.items), [done]);
  const slideCount = slides.length + (sending ? 1 : 0);
  const slideAt = Math.min(slide, Math.max(0, slideCount - 1));
  const startPresenting = () => {
    const at = slides.findIndex((s) => s.id === board.active);
    setSlide(at >= 0 ? at : Math.max(0, slides.length - 1));
    setPresenting(true);
  };
  // Pergunta feita na apresentação: a resposta nova é a última tela.
  useEffect(() => {
    if (presenting) setSlide(Math.max(0, slideCount - 1));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sending, slides.length]);
  useEffect(() => {
    if (!presenting) return undefined;
    const onKey = (e: globalThis.KeyboardEvent) => {
      // Com as conversas abertas por cima, o Esc é delas.
      if (e.defaultPrevented || document.querySelector('.tp-drawer')) return;
      const typing = (e.target as HTMLElement | null)?.tagName === 'TEXTAREA';
      if (e.key === 'Escape') setPresenting(false);
      else if (!typing && e.key === 'ArrowRight') setSlide((s) => Math.min(slideCount - 1, s + 1));
      else if (!typing && e.key === 'ArrowLeft') setSlide((s) => Math.max(0, s - 1));
    };
    document.addEventListener('keydown', onKey);
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = overflow;
    };
  }, [presenting, slideCount]);
  useEffect(() => {
    if (presenting && slideCount === 0) setPresenting(false);
  }, [presenting, slideCount]);

  usePageHeader({
    title: t.mesa.title,
    description: t.mesa.about,
    actions: (
      <>
        {slides.length > 0 && !sending && (
          <button type="button" className="tp-btn tp-btn--ghost" onClick={startPresenting}>
            <Presentation size={15} aria-hidden /> {t.mesa.present}
          </button>
        )}
        <button type="button" className="tp-btn tp-btn--ghost" onClick={() => setHistoryOpen(true)}>
          <History size={15} aria-hidden /> {t.ia.history}
        </button>
        <button type="button" className="tp-btn tp-btn--secondary" onClick={newChat}>
          <PenLine size={15} aria-hidden /> {t.ia.newChat}
        </button>
      </>
    ),
  });

  const count = exchanges.length + (sending && !openQuestion ? 1 : 0);
  const flag = !status ? null : !enabled ? t.ia.off : provider === 'fake' ? t.ia.simulated : null;
  const subLine = sending ? t.ia.thinking : count === 0 ? t.ia.newChat : count === 1 ? t.mesa.questionsOne : t.mesa.questionsMany.replace('{n}', String(count));
  const composer = (where: 'conv' | 'dock', ref: RefObject<HTMLTextAreaElement | null>) => (
    <Composer where={where} inputRef={ref} value={draft.draft} enabled={enabled} sending={sending} onChange={draft.setDraft} onKeyDown={draft.onKeyDown} onSubmit={() => submit(draft.draft)} onStop={chat.stop} />
  );
  const follow = (className?: string) =>
    followUps.length > 0 && (
      <div className={`ia-follow${className ? ` ${className}` : ''}`} role="group" aria-label={t.ia.followUps}>
        {followUps.map((q) => (
          <button key={q} type="button" className="ia-follow__chip" disabled={!enabled} onClick={() => submit(q, 'suggestion')}>
            {q}
          </button>
        ))}
      </div>
    );
  const hiddenNote = (shownCols: number, total: number, names: string[]) =>
    (split ? t.mesa.hiddenSplit : t.mesa.hiddenSingle).replace('{a}', String(shownCols)).replace('{b}', String(total)).replace('{c}', names.join(', '));
  const current = slides[slideAt];

  return (
    <div ref={rootRef} className={`mesa${sending ? ' is-busy' : ''}`} data-side={side} data-split={split ? 'on' : 'off'}>
      {/* Trilho: a conversa recolhida. */}
      {side !== 'open' && (
        <aside className="mesa-rail" aria-label={t.mesa.collapsed}>
          <IaBot size={32} live={sending} />
          <button
            type="button"
            className="mesa-rail__btn"
            onClick={() => {
              if (narrow) setOverlay(true);
              else {
                setCollapsed(false);
                setSplitPref(false);
              }
            }}
          >
            <PanelLeftOpen size={18} strokeWidth={1.75} aria-hidden />
            <span>{t.mesa.show}</span>
          </button>
          <span className="mesa-rail__count">
            <b>{count}</b>
            {count === 1 ? t.mesa.questionOne : t.mesa.questionMany}
          </span>
        </aside>
      )}

      {/* Conversa. */}
      {side !== 'rail' && (
        <section className="mesa-conv" aria-label={t.mesa.conversation} aria-busy={sending}>
          <header className="mesa-conv__head">
            <IaBot size={32} live={sending} />
            <div className="mesa-conv__title">
              <IaName />
              <span className="mesa-conv__sub">
                <span>{subLine}</span>
                {flag && <span className={`ia-panel__flag${!enabled ? ' is-off' : ''}`}>{flag}</span>}
              </span>
            </div>
            {!fresh && (
              <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" onClick={() => (narrow ? setOverlay(false) : setCollapsed(true))}>
                <PanelLeftClose size={15} aria-hidden /> {t.mesa.hide}
              </button>
            )}
          </header>
          {sending && (
            <div className="ia-sweep mesa-sweep" aria-hidden>
              <span />
            </div>
          )}
          <div ref={bodyRef} className={`mesa-conv__body${fresh ? ' is-start' : ''}`}>
            {enabled && provider === 'fake' && <div className="ia-notice">{t.ia.simulatedHelp}</div>}
            {loading ? (
              <div className="ia-load" role="status" aria-live="polite">
                <StepIcon state="is-running" />
                <span>{t.ia.loadingConversation}</span>
              </div>
            ) : failed ? null : fresh ? (
              <ConvStart off={!enabled && !!status} recentQuestions={enabled ? recentQuestions : []} onAskAgain={askAgain} />
            ) : (
              <div className="ia-thread">
                {done.map((ex) => (
                  <ConvExchange key={ex.id} exchange={ex} shown={shown} onOpen={openItem} onRetry={ex === lastExchange ? retry : undefined} />
                ))}
                {sending && (
                  <>
                    <article className="ia-msg ia-msg--user">
                      <div className="ia-msg__text">{renderText(liveQuestion)}</div>
                    </article>
                    <LiveAnswer text={chat.live.text} tools={chat.live.tools} error={chat.live.error} />
                  </>
                )}
                {follow()}
              </div>
            )}
          </div>
          {composer('conv', convInput)}
        </section>
      )}
      {side === 'overlay' && <div className="mesa__veil" onClick={() => setOverlay(false)} aria-hidden />}

      {/* Quadro. */}
      <section className="mesa-quadro" aria-label={t.mesa.board}>
        {(tabIds.length > 0 || sending) && !fresh && !awaiting && (
          <header className="mesa-quadro__bar">
            <div className="tp-segmented mesa-tabs" role="tablist" aria-label={t.mesa.tabs}>
              {tabIds.map((id) => {
                const item = items.get(id);
                if (!item) return null;
                const Icon = KIND_ICON[item.kind];
                const on = shown.includes(id);
                return (
                  <span key={id} className={`tp-segmented__item mesa-tab${on ? ' is-active' : ''}`} role="presentation">
                    <button type="button" role="tab" aria-selected={on} className="mesa-tab__open" onClick={() => change((b) => ({ ...b, active: id }))}>
                      <Icon size={14} strokeWidth={1.75} aria-hidden />
                      <span className="mesa-tab__name">{item.title}</span>
                      {board.pins.includes(id) && (
                        <span className="mesa-tab__pin" title={t.mesa.pinned}>
                          <Pin size={12} aria-hidden />
                        </span>
                      )}
                    </button>
                    <button type="button" className="mesa-tab__x" aria-label={t.mesa.closeTab.replace('{s}', item.title)} title={t.mesa.close} onClick={() => closeTab(id)}>
                      <X size={13} aria-hidden />
                    </button>
                  </span>
                );
              })}
              {sending && (
                <span className="tp-segmented__item mesa-tab is-active" role="presentation">
                  <span role="tab" aria-selected className="mesa-tab__open mesa-tab__open--live">
                    <Loader2 size={14} className="is-spinning" aria-hidden />
                    <span className="mesa-tab__name">{t.mesa.newAnswer}</span>
                  </span>
                </span>
              )}
            </div>
            {canSplit && (
              <div className="mesa-quadro__tools">
                <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" onClick={() => setSplitPref(!split)}>
                  <Columns2 size={14} aria-hidden /> {split ? t.mesa.unsplit : t.mesa.split}
                </button>
              </div>
            )}
          </header>
        )}
        <div className="mesa-quadro__views">
          {loading ? (
            <section className="qv qv--empty">
              <div className="qv-empty">
                <BrandLoader size={48} label={t.ia.loadingConversation} />
              </div>
            </section>
          ) : failed ? (
            <section className="qv qv--empty">
              <QueryError className="qv-empty" message={t.ia.conversationFailed} onRetry={() => void chat.detail.refetch()} />
            </section>
          ) : fresh ? (
            <BoardStart covered={covered} enabled={enabled} onAsk={(q) => submit(q, 'suggestion')} />
          ) : sending ? (
            <BoardWriting question={liveQuestion} text={chat.live.text} tools={chat.live.tools} error={chat.live.error} />
          ) : shown.length === 0 ? (
            <BoardEmpty />
          ) : (
            shown.map((id) => {
              const item = items.get(id);
              if (!item) return null;
              const isLast = item.exchange === lastExchange;
              return (
                <BoardAnswer
                  key={id}
                  item={item}
                  covered={covered}
                  split={split}
                  pinned={board.pins.includes(id)}
                  exporting={exporting === id}
                  onPin={() => togglePin(id)}
                  onDownload={() => void download(item)}
                  onRetry={isLast ? retry : undefined}
                  hiddenNote={hiddenNote}
                  follow={isLast ? follow('qv__follow') : null}
                />
              );
            })
          )}
        </div>
        {side !== 'open' && composer('dock', dockInput)}
      </section>

      <HistoryDrawer
        open={historyOpen}
        onClose={() => setHistoryOpen(false)}
        conversations={conversations}
        gone={gone}
        currentId={conversationId}
        deleted={Boolean(pendingDelete)}
        onOpen={openConversation}
        onDelete={askDelete}
        onUndo={undoDelete}
      />

      {presenting &&
        slideCount > 0 &&
        createPortal(
          <div className="mesa-present" role="dialog" aria-modal="true" aria-label={t.mesa.present}>
            <header className="mesa-present__bar">
              <div className="mesa-present__brand">
                <IaBot size={36} live={sending} />
                <span>{t.mesa.title}</span>
              </div>
              <div className="mesa-present__nav">
                <button type="button" className="tp-btn tp-btn--ghost" disabled={slideAt === 0} onClick={() => setSlide(slideAt - 1)}>
                  <ChevronLeft size={18} aria-hidden /> {t.mesa.presentation.prev}
                </button>
                <span className="mesa-present__pos" aria-live="polite">
                  {t.mesa.presentation.pos.replace('{a}', String(slideAt + 1)).replace('{b}', String(slideCount))}
                </span>
                <button type="button" className="tp-btn tp-btn--ghost" disabled={slideAt >= slideCount - 1} onClick={() => setSlide(slideAt + 1)}>
                  {t.mesa.presentation.next} <ChevronRight size={18} aria-hidden />
                </button>
              </div>
              <div className="mesa-present__right">
                <button type="button" className="tp-btn tp-btn--ghost" onClick={() => setHistoryOpen(true)}>
                  <History size={16} aria-hidden /> {t.mesa.presentation.conversations}
                </button>
                <button type="button" className="tp-btn tp-btn--secondary" onClick={() => setPresenting(false)}>
                  <X size={16} aria-hidden /> {t.mesa.presentation.exit}
                </button>
              </div>
            </header>
            <div className="mesa-present__stage">
              {current ? (
                <Slide key={current.id} item={current} />
              ) : (
                <section className="mesa-slide">
                  <h2 className="mesa-slide__q">{liveQuestion}</h2>
                  <div className="mesa-slide__main mesa-slide__main--wait">
                    <BrandLoader size={56} label={chat.live.text ? t.mesa.writing : t.ia.thinking} />
                    <LiveSteps tools={chat.live.tools} />
                  </div>
                </section>
              )}
            </div>
            <footer className="mesa-present__foot">
              <Composer bare quiet inputRef={presentInput} value={draft.draft} enabled={enabled} sending={sending} onChange={draft.setDraft} onKeyDown={draft.onKeyDown} onSubmit={() => submit(draft.draft)} onStop={chat.stop} />
              <IaNote className="mesa-note" after={covered} />
            </footer>
          </div>,
          document.body,
        )}
    </div>
  );
}

// --- Campo da pergunta ----------------------------------------------------------

function Composer({
  where,
  bare = false,
  quiet = false,
  inputRef,
  value,
  enabled,
  sending,
  onChange,
  onKeyDown,
  onSubmit,
  onStop,
}: {
  where?: 'conv' | 'dock';
  /** Só o campo, sem a moldura nem o aviso (o modo apresentação põe os dele). */
  bare?: boolean;
  quiet?: boolean;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  value: string;
  enabled: boolean;
  sending: boolean;
  onChange: (v: string) => void;
  onKeyDown: (e: KeyboardEvent<HTMLTextAreaElement>) => void;
  onSubmit: () => void;
  onStop: () => void;
}) {
  const { t } = useI18n();
  const submit = (e: FormEvent) => {
    e.preventDefault();
    onSubmit();
  };
  const field = (
    <form className={`mesa-composer${quiet ? ' mesa-composer--quiet' : ''}${!enabled ? ' is-disabled' : ''}`} onSubmit={submit}>
      <label className="mesa-composer__field">
        <textarea ref={inputRef} className="tp-field-bare" rows={1} placeholder=" " aria-label={enabled ? t.mesa.askLabel : t.ia.offPlaceholder} value={value} disabled={!enabled} onChange={(e) => onChange(e.target.value)} onKeyDown={onKeyDown} />
        <span className="mesa-composer__ph" aria-hidden>
          {enabled
            ? t.mesa.ask.split('{ia}').map((part, i) => (
                <span key={i}>
                  {i > 0 && <IaName />}
                  {part}
                </span>
              ))
            : t.ia.offPlaceholder}
        </span>
      </label>
      {sending ? (
        <button type="button" className="tp-btn mesa-composer__stop" onClick={onStop}>
          <Square size={12} className="mesa-fill" aria-hidden /> {t.ia.stop}
        </button>
      ) : (
        <button type="submit" className="tp-btn tp-btn--primary mesa-composer__send" disabled={!enabled || !value.trim()}>
          <ArrowUp size={16} strokeWidth={2.2} aria-hidden /> {t.ia.send}
        </button>
      )}
    </form>
  );
  if (bare) return field;
  return (
    <div className={`mesa-ask mesa-ask--${where}`}>
      {field}
      <IaNote className="mesa-note" />
    </div>
  );
}

// --- Conversa -------------------------------------------------------------------

function ConvStart({ off, recentQuestions, onAskAgain }: { off: boolean; recentQuestions: string[]; onAskAgain: (q: string) => void }) {
  const { t } = useI18n();
  return (
    <section className="ia-start">
      <div className="ia-start__intro">
        <h2 className="ia-start__title">
          {!off
            ? greetingOf(t, new Date().getHours())
            : t.ia.offTitle.split('{ia}').map((part, i) => (
                <span key={i}>
                  {i > 0 && <IaName />}
                  {part}
                </span>
              ))}
        </h2>
        <p className={`ia-start__lead${off ? ' is-off' : ''}`}>{off ? t.ia.offHelp : t.mesa.startLead}</p>
      </div>
      {recentQuestions.length > 0 && (
        <div className="ia-recent" role="group" aria-label={t.ia.start.recent}>
          <span className="ia-recent__label">{t.ia.start.recent}</span>
          <ul className="ia-recent__list">
            {recentQuestions.map((q) => (
              <li key={q}>
                <button type="button" className="ia-recent__row" aria-label={`${t.ia.start.askAgain}: ${q}`} onClick={() => onAskAgain(q)}>
                  <span className="ia-recent__text">{q}</span>
                  <AskAgainIcon className="ia-recent__again" />
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

/** O cartão da conversa que leva a resposta (ou uma tabela, um gráfico dela) ao quadro. */
function BoardCard({ item, on, onOpen }: { item: BoardItem; on: boolean; onOpen: () => void }) {
  const { t } = useI18n();
  const Icon = KIND_ICON[item.kind];
  return (
    <button type="button" className={`mesa-art${on ? ' is-on' : ''}`} aria-pressed={on} onClick={onOpen}>
      <span className="mesa-art__icon">
        <Icon size={18} strokeWidth={1.75} aria-hidden />
      </span>
      <span className="mesa-art__text">
        <span className="mesa-art__title">{item.title}</span>
        <span className="mesa-art__sub">{item.sub}</span>
      </span>
      <span className="mesa-art__go">
        {on ? (
          t.mesa.onBoard
        ) : (
          <>
            {t.mesa.openBoard} <ArrowRight size={15} aria-hidden />
          </>
        )}
      </span>
    </button>
  );
}

function ConvExchange({ exchange, shown, onOpen, onRetry }: { exchange: Exchange; shown: string[]; onOpen: (id: string) => void; onRetry?: () => void }) {
  const { t } = useI18n();
  const { answer } = exchange;
  // Com números, tabela ou gráfico, a conversa fica com o texto e o cartão que abre o resto no quadro.
  const parts = exchange.hasBoard ? exchange.parts.filter((p) => p.kind === 'text') : exchange.parts;
  return (
    <>
      {exchange.question && (
        <article className="ia-msg ia-msg--user" data-exchange={exchange.id}>
          <div className="ia-msg__text">{renderText(exchange.question)}</div>
        </article>
      )}
      <article className="ia-msg ia-msg--assistant is-still">
        {parts.length > 0 && (
          <div className="ia-msg__text">
            <AnswerParts parts={parts} renderText={renderText} animate={false} />
          </div>
        )}
        {exchange.hasBoard && (
          <div className="mesa-arts">
            {exchange.items.map((item) => (
              <BoardCard key={item.id} item={item} on={shown.includes(item.id)} onOpen={() => onOpen(item.id)} />
            ))}
          </div>
        )}
        {answer?.error ? <ErrorNote text={answer.error} onRetry={onRetry} /> : !answer && <ErrorNote text={t.mesa.noAnswer} onRetry={onRetry} />}
        {answer && <AnswerFoot message={answer} when={false} />}
      </article>
    </>
  );
}

/** A resposta chegando, na conversa: as consultas e, depois, o texto; a tabela e o gráfico ficam para o quadro. */
function LiveAnswer({ text, tools, error }: { text: string; tools: IaMessage['toolCalls']; error: string | null }) {
  const { t } = useI18n();
  const { parts } = useMemo(() => parseAnswer(text, { live: true }), [text]);
  const words = parts.filter((p) => p.kind === 'text');
  const figures = parts.some((p) => p.kind !== 'text' && p.kind !== 'passo');
  return (
    <article className="ia-msg ia-msg--assistant is-live" aria-live="polite">
      {words.length > 0 ? (
        <div className="ia-msg__text">
          <AnswerParts parts={words} live renderText={renderText} />
          {!figures && <span className="ia-msg__caret" aria-hidden />}
        </div>
      ) : (
        !figures && <LiveSteps tools={tools} />
      )}
      {figures && (
        <div className="mesa-art is-pending" role="status">
          <span className="mesa-art__icon">
            <StepIcon state="is-running" />
          </span>
          <span className="mesa-art__text">
            <span className="mesa-art__title">{t.mesa.preparing}</span>
            <span className="mesa-art__sub">{t.mesa.waitHint}</span>
          </span>
        </div>
      )}
      {error && <ErrorNote text={error} />}
    </article>
  );
}

// --- Quadro ---------------------------------------------------------------------

function BoardEmpty() {
  const { t } = useI18n();
  return (
    <section className="qv qv--empty">
      <div className="qv-empty">
        <svg className="qv-empty__art" width="132" height="92" viewBox="0 0 132 92" aria-hidden>
          <rect x="1" y="1" width="130" height="90" rx="10" className="qv-empty__frame" />
          <rect x="12" y="12" width="46" height="8" rx="3" className="qv-empty__ink" />
          <rect x="12" y="30" width="108" height="6" rx="3" className="qv-empty__line" />
          <rect x="12" y="43" width="108" height="6" rx="3" className="qv-empty__line" />
          <rect x="12" y="56" width="108" height="6" rx="3" className="qv-empty__line" />
          <rect x="12" y="69" width="70" height="6" rx="3" className="qv-empty__line" />
        </svg>
        <h2 className="qv-empty__title">{t.mesa.emptyTitle}</h2>
        <p className="qv-empty__hint">{t.mesa.emptyHint}</p>
      </div>
    </section>
  );
}

/** Conversa nova: os assuntos para começar e até que dia os números vão. */
function BoardStart({ covered, enabled, onAsk }: { covered: string; enabled: boolean; onAsk: (q: string) => void }) {
  const { t } = useI18n();
  const month = monthName(new Date().getMonth());
  return (
    <section className="qv qv--start">
      <div className="qv-start">
        <div className="qv-start__intro">
          <h2 className="qv-empty__title">{t.mesa.startTitle}</h2>
          <p className="qv-empty__hint">
            {t.mesa.startHint}
            {covered ? ` ${covered}` : ''}
          </p>
        </div>
        <div className="qv-start__grid">
          {t.mesa.subjects.map((s) => {
            const Icon = SUBJECT_ICON[s.key] ?? LayoutGrid;
            const question = s.question.replace('{m}', month);
            return (
              <button key={s.key} type="button" className="mesa-sug" disabled={!enabled} onClick={() => onAsk(question)}>
                <span className="mesa-sug__subject">
                  <Icon size={15} strokeWidth={1.75} aria-hidden />
                  {s.label}
                </span>
                <span className="mesa-sug__q">{question}</span>
                <ArrowRight size={15} className="mesa-sug__go" aria-hidden />
              </button>
            );
          })}
        </div>
      </div>
    </section>
  );
}

/**
 * A resposta em preparo: o loader da marca, as consultas e o esqueleto do que vem. O bloco que
 * ainda está sendo escrito (uma tabela longa leva alguns segundos) aparece como esqueleto com a
 * forma dele, nunca como texto cru.
 */
function BoardWriting({ question, text, tools, error }: { question: string; text: string; tools: IaMessage['toolCalls']; error: string | null }) {
  const { t } = useI18n();
  const { parts } = useMemo(() => parseAnswer(text, { live: true }), [text]);
  const open = parts.find((p): p is Extract<IaPart, { kind: 'pending' }> => p.kind === 'pending')?.block;
  const table = open === 'tabela' || (!open && parts.some((p) => p.kind === 'tabela'));
  return (
    <section className="qv qv--writing" aria-busy>
      <header className="qv__head">
        <div className="qv__titles">
          <h2 className="qv__q">{question}</h2>
          <p className="qv__meta">{t.mesa.waitHint}</p>
        </div>
      </header>
      <div className="qv__body">
        <div className="qv__wait">
          <BrandLoader size={44} label={text ? t.mesa.writing : t.ia.thinking} />
          <LiveSteps tools={tools} />
        </div>
        {error && <ErrorNote text={error} />}
        <div className="ia-b qv__ghost" aria-hidden>
          <div className="ia-b-pending" />
          {table ? (
            <div className="ia-b-pending ia-b-pending--table qv__ghost-table">
              <span />
              <span />
              <span />
              <span />
              <span />
              <span />
            </div>
          ) : (
            <div className="ia-b-pending qv__ghost-tall" />
          )}
        </div>
      </div>
    </section>
  );
}

function BoardAnswer({
  item,
  covered,
  split,
  pinned,
  exporting,
  onPin,
  onDownload,
  onRetry,
  hiddenNote,
  follow,
}: {
  item: BoardItem;
  covered: string;
  split: boolean;
  pinned: boolean;
  exporting: boolean;
  onPin: () => void;
  onDownload: () => void;
  onRetry?: () => void;
  hiddenNote: (shown: number, total: number, names: string[]) => string;
  follow: ReactNode;
}) {
  const { t } = useI18n();
  const [whole, setWhole] = useState(false);
  const { exchange } = item;
  const { answer, parts } = exchange;
  const reading = parts.filter((p): p is Extract<IaPart, { kind: 'text' }> => p.kind === 'text');
  const numbers = parts.filter((p) => p.kind === 'numeros');
  const steps = parts.filter((p) => p.kind === 'passo');
  // Resposta com mais de uma tabela ou gráfico: cada um tem a própria aba; aqui entra só o deste item.
  const main = parts.filter((p) => p.kind !== 'text' && p.kind !== 'numeros' && p.kind !== 'passo' && (!isBoardPart(p) || p === item.board));
  // Lado a lado, a tabela ou o gráfico vem primeiro: é o que se compara.
  const body = split ? [...main, ...numbers, ...steps] : [...numbers, ...main, ...steps];
  const words = reading.map((p) => p.text).join('\n\n');
  const blocks = useMemo(() => (words ? (renderText(words) as ReactNode[]) : []), [words]);
  const meta = [covered, answer ? t.mesa.answeredAt.replace('{t}', hourOf(answer.createdAt)) : ''].filter(Boolean).join(' ');
  return (
    <section className={`qv${exchange.hasBoard ? '' : ' qv--text'}`}>
      <header className="qv__head">
        <div className="qv__titles">
          <h2 className="qv__q">{exchange.question}</h2>
          {meta && <p className="qv__meta">{meta}</p>}
        </div>
        <div className="qv__tools">
          <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" aria-pressed={pinned} onClick={onPin}>
            <Pin size={14} aria-hidden /> {pinned ? t.mesa.unpin : t.mesa.pin}
          </button>
          {item.board && (
            <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" disabled={exporting} onClick={onDownload}>
              {exporting ? <Loader2 size={14} className="is-spinning" aria-hidden /> : <FileSpreadsheet size={14} aria-hidden />} {t.mesa.download}
            </button>
          )}
        </div>
      </header>
      <div className="qv__body">
        {blocks.length > 0 && (
          <div className={`ia-b__text qv__reading${whole ? ' is-open' : ''}`}>
            {blocks}
            {exchange.hasBoard && blocks.length > 1 && (
              <button type="button" className="ia-msg__action qv__more" aria-expanded={whole} onClick={() => setWhole((v) => !v)}>
                {whole ? t.mesa.readLess : t.mesa.readAll}
              </button>
            )}
          </div>
        )}
        {body.length > 0 && <AnswerParts parts={body} renderText={renderText} animate={false} wide hiddenNote={hiddenNote} />}
        {answer?.error ? <ErrorNote text={answer.error} onRetry={onRetry} /> : !answer && <ErrorNote text={t.mesa.noAnswer} onRetry={onRetry} />}
        {follow}
      </div>
    </section>
  );
}

/** A planilha da resposta: a tabela como está (todas as colunas) ou os pontos do gráfico. */
function reportOf(t: Dictionary, part: IaBoardPart, question: string, covered: string, author?: string): ReportSpec {
  const slug = part.title
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
  const base = { section: t.mesa.title, title: part.title, description: question || undefined, author, unit: t.mesa.exportUnit, fileName: slug || 'mesa-de-analise' };
  if (part.kind === 'grafico') {
    const scope = [covered, part.meta !== undefined ? `Meta ${chartValue(part, part.meta, true)}` : '', part.note ?? ''].filter(Boolean);
    return {
      ...base,
      scope,
      columns: [
        { key: 'label', label: t.mesa.exportColumn, kind: 'strong' },
        { key: 'value', label: part.series ?? part.title, align: 'right' },
      ],
      rows: part.points.map((p) => ({ label: p.label, value: chartValue(part, p.n) })),
    };
  }
  return {
    ...base,
    scope: [covered, part.note ?? ''].filter(Boolean),
    columns: part.columns.map((c, i) => ({ key: `c${i}`, label: c.label, align: c.type === 'num' ? 'right' : 'left', kind: i === 0 ? 'strong' : c.type === 'selo' ? 'badge' : 'text' })),
    rows: part.rows.map((row) =>
      Object.fromEntries(
        part.columns.map((c, i): [string, ReportValue] => {
          const cell = row[i] ?? { text: '—' };
          if (c.type === 'selo' && cell.tone) return [`c${i}`, { text: cell.text, tone: SEAL_REPORT[cell.tone] }];
          if (c.type === 'num' && !cell.sub && /^-?\d+$/.test(cell.text)) return [`c${i}`, Number(cell.text)];
          return [`c${i}`, cell.sub ? `${cell.text} · ${cell.sub}` : cell.text];
        }),
      ),
    ),
  };
}

// --- Conversas anteriores ---------------------------------------------------------

type HistoryGroup = 'today' | 'yesterday' | 'week' | 'older';
const HISTORY_GROUPS: HistoryGroup[] = ['today', 'yesterday', 'week', 'older'];

function groupOf(iso: string, now: Date): HistoryGroup {
  const d = new Date(iso);
  const start = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((start(now) - start(d)) / 86_400_000);
  return days <= 0 ? 'today' : days === 1 ? 'yesterday' : days < 7 ? 'week' : 'older';
}

/**
 * Conversas anteriores, no painel centralizado do sistema. A busca é do servidor (acha o termo no
 * título ou em qualquer pergunta da conversa, não só na primeira): por isso nada é realçado.
 */
function HistoryDrawer({
  open,
  onClose,
  conversations,
  gone,
  currentId,
  deleted,
  onOpen,
  onDelete,
  onUndo,
}: {
  open: boolean;
  onClose: () => void;
  conversations: IaConversation[];
  /** Conversa apagada (no prazo do Desfazer ou com o pedido no ar): fora também do resultado da busca. */
  gone: (id: string) => boolean;
  currentId: string | null;
  deleted: boolean;
  onOpen: (id: string) => void;
  onDelete: (id: string) => void;
  onUndo: () => void;
}) {
  const { t } = useI18n();
  const [query, setQuery] = useState('');
  const [term, setTerm] = useState('');
  useEffect(() => {
    if (!open) setQuery('');
  }, [open]);
  useEffect(() => {
    const next = query.trim();
    if (!next) {
      setTerm('');
      return undefined;
    }
    const timer = window.setTimeout(() => setTerm(next), SEARCH_WAIT_MS);
    return () => window.clearTimeout(timer);
  }, [query]);
  const search = useQuery({
    queryKey: ['ia', 'conversations', 'search', term],
    queryFn: () => api.get<IaConversation[]>(`/ia/conversations?q=${encodeURIComponent(term)}`),
    enabled: open && term.length > 0,
    placeholderData: keepPreviousData,
  });
  const searching = term.length > 0;
  const list = useMemo(() => (searching ? (search.data ?? []).filter((c) => !gone(c.id)) : conversations), [searching, search.data, conversations, gone]);
  const groups = useMemo(() => {
    const now = new Date();
    const out: Record<HistoryGroup, IaConversation[]> = { today: [], yesterday: [], week: [], older: [] };
    for (const c of list) out[groupOf(c.updatedAt, now)].push(c);
    return out;
  }, [list]);
  const names: Record<HistoryGroup, string> = { today: t.mesa.history.today, yesterday: t.mesa.history.yesterday, week: t.mesa.history.week, older: t.mesa.history.older };
  const waiting = searching && search.isFetching && !search.data;
  const meta = (c: IaConversation, group: HistoryGroup) => {
    const d = new Date(c.updatedAt);
    const when = group === 'today' || group === 'yesterday' ? hourOf(c.updatedAt) : d.toLocaleDateString('pt-BR', d.getFullYear() === new Date().getFullYear() ? { day: '2-digit', month: '2-digit' } : { day: '2-digit', month: '2-digit', year: '2-digit' });
    const n = Math.max(1, Math.ceil(c.messageCount / 2));
    return [when, `${n} ${n === 1 ? t.mesa.questionOne : t.mesa.questionMany}`, c.id === currentId ? t.mesa.history.current : ''].filter(Boolean).join(' · ');
  };
  return (
    <Drawer open={open} onClose={onClose} title={t.ia.history} description={t.mesa.history.desc} className="mesa-hist">
      <label className="tp-search mesa-hist__search">
        <Search size={15} aria-hidden />
        <input className="tp-input" type="search" placeholder={t.mesa.history.search} aria-label={t.mesa.history.search} value={query} onChange={(e) => setQuery(e.target.value)} />
      </label>
      {waiting ? (
        <div className="ia-load mesa-hist__wait" role="status" aria-live="polite">
          <StepIcon state="is-running" />
          <span>{t.mesa.history.searching}</span>
        </div>
      ) : searching && search.isError ? (
        <QueryError message={t.mesa.history.failed} onRetry={() => void search.refetch()} />
      ) : (
        list.length === 0 && !deleted && (searching ? <EmptyState title={t.mesa.history.noMatch} hint={t.mesa.history.noMatchHint} /> : <EmptyState title={t.ia.noHistory} />)
      )}
      {!waiting &&
        HISTORY_GROUPS.map((g) =>
          groups[g].length === 0 ? null : (
            <section key={g} className="mesa-hist__group">
              <h3 className="mesa-hist__day">{names[g]}</h3>
              <ul className="mesa-hist__list">
                {groups[g].map((c) => (
                  <li key={c.id} className={c.id === currentId ? 'is-current' : ''}>
                    <button type="button" className="mesa-hist__item" onClick={() => onOpen(c.id)}>
                      <span className="mesa-hist__q">{c.firstQuestion?.trim() || c.title}</span>
                      <span className="mesa-hist__meta">{meta(c, g)}</span>
                    </button>
                    <button type="button" className="ia-history__act ia-history__del" title={t.ia.delete} aria-label={t.ia.delete} onClick={() => onDelete(c.id)}>
                      <Trash2 size={15} strokeWidth={1.8} aria-hidden />
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          ),
        )}
      {deleted && (
        <div className="ia-history__undo mesa-hist__undo" role="status">
          <span>{t.ia.deleted}</span>
          <button type="button" className="ia-history__undo-btn" onClick={onUndo}>
            {t.ia.undo}
          </button>
        </div>
      )}
    </Drawer>
  );
}

// --- Modo apresentação ------------------------------------------------------------

/** Uma tela da apresentação: a pergunta, a leitura curta e a tabela ou o gráfico em tamanho grande. */
function Slide({ item }: { item: BoardItem }) {
  const { exchange, board } = item;
  const reading = exchange.parts.filter((p): p is Extract<IaPart, { kind: 'text' }> => p.kind === 'text');
  const numbers = exchange.parts.filter((p) => p.kind === 'numeros');
  const rest = exchange.parts.filter((p) => p.kind !== 'text' && p.kind !== 'numeros' && !isBoardPart(p));
  // Tabela comprida ocupa a tela: fica só a primeira frase, sem os cartões de número.
  const long = board?.kind === 'tabela' && board.rows.length > 8;
  const blocks = reading.length ? (renderText(reading.map((p) => p.text).join('\n\n')) as ReactNode[]) : [];
  return (
    <section className="mesa-slide">
      <h2 className="mesa-slide__q">{exchange.question}</h2>
      {blocks.length > 0 && <div className="mesa-slide__read">{board ? blocks.slice(0, long ? 1 : 2) : blocks}</div>}
      {!long && numbers.length > 0 && (
        <div className="mesa-slide__nums">
          <AnswerParts parts={numbers} renderText={renderText} animate={false} wide />
        </div>
      )}
      {board ? (
        <>
          <div className={`mesa-slide__main${board.kind === 'tabela' && !long ? ' mesa-slide__main--fit' : ''}`}>{board.kind === 'tabela' ? <TabelaApresentacao part={board} /> : <Grafico part={board} present />}</div>
          {board.kind === 'tabela' && board.note && <p className="mesa-slide__note">{board.note}</p>}
        </>
      ) : (
        rest.length > 0 && (
          <div className="mesa-slide__rest">
            <AnswerParts parts={rest} renderText={renderText} animate={false} wide />
          </div>
        )
      )}
    </section>
  );
}
