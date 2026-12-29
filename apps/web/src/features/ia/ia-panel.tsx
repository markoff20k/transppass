import { useEffect, useMemo, useRef, useState, type CSSProperties, type FormEvent, type ReactNode } from 'react';
import { useLocation } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowRight, ArrowUp, ChartLine, ChevronRight, History, Maximize2, PenLine, Square, Table2, Trash2, X } from 'lucide-react';
import { type DashboardData, type IaConversation, type IaMessage, type IaMessageOrigin, type PreventiveBurndown } from '@app/shared';
import { useI18n } from '@/i18n/i18n.context';
import type { Dictionary } from '@/i18n/dictionaries';
import { api } from '@/lib/api-client';
import { formatDateTime, formatNumber, todayLocalIso } from '@/lib/format';
import { formatHours } from '@/lib/figures';
import { monthName } from '@/lib/period';
import { useCarLabel } from '@/components/ui/car-code';
import { ActionTip } from '@/components/ui/info-tip';
import { useIa } from './ia.context';
import { useSharedIaChat } from './ia-chat.context';
import { screenOf, type IaScreen } from './ia-suggestions';
import { QueryError } from '@/components/ui/query-error';
import { IaBot, IaName } from './ia-mark';
import { AnswerBody, parseAnswer, type IaBoardPart } from './ia-blocks';
import { AnswerFoot, AskAgainIcon, ErrorNote, IaNote, LiveSteps, StepIcon, greetingOf, renderText, useAskDraft, useConversationDelete } from './ia-chat-parts';
import { MESA_PATH, boardItemId, useOpenInMesa } from './mesa-state';

/**
 * O painel da ia.Transppass: encosta à direita, abaixo do cabeçalho. Onde sobra
 * largura ele fica ao lado e a tela continua utilizável; onde não sobra (laptop,
 * menu aberto) ele abre sobreposto, com véu, e fecha no X, no Esc e no clique
 * fora. Quem decide é o CSS (styles.css, "O painel"): aqui o véu só existe
 * quando o CSS o mostra. Conversas por usuário (a atual fica na
 * conta), resposta em streaming com as consultas que o agente fez como
 * etapas, perguntas de início conforme a tela aberta (com os números do
 * Dashboard quando eles já estão carregados). Enter envia, Shift+Enter quebra linha.
 * As últimas perguntas digitadas pela pessoa ficam na conta: aparecem no início
 * e, com o campo vazio, voltam pela seta para cima (como num terminal).
 */
export function IaPanel() {
  const { t } = useI18n();
  const { status, open, setOpen, conversationId, setConversationId, ask, pendingQuestion, pendingOrigin, clearPendingQuestion } = useIa();
  const location = useLocation();
  const screen = useMemo(() => screenOf(location.pathname), [location.pathname]);
  // A conversa é uma só para o sistema: a Mesa de análise lê a mesma (ia-chat.context).
  const chat = useSharedIaChat();
  const openInMesa = useOpenInMesa();
  // Na Mesa de análise a conversa é a própria tela: o painel não abre por cima dela.
  const onMesa = location.pathname === MESA_PATH;
  const [historyOpen, setHistoryOpen] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const scrimRef = useRef<HTMLDivElement>(null);

  // Sobreposto (o véu está à vista): Esc fecha o painel. Com um diálogo ou gaveta por cima, o Esc é deles.
  useEffect(() => {
    if (!open) return undefined;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      const scrim = scrimRef.current;
      if (!scrim || getComputedStyle(scrim).display === 'none') return;
      if (document.querySelector('.tp-modal-layer, .tp-drawer')) return;
      setOpen(false);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, setOpen]);

  // Conversas anteriores: fecha ao clicar fora (o botão do relógio abre e fecha sozinho) e no Esc.
  useEffect(() => {
    if (!historyOpen) return undefined;
    const onDown = (e: PointerEvent) => {
      const target = e.target as Element | null;
      if (target?.closest('.ia-history, .ia-panel__tool--history')) return;
      setHistoryOpen(false);
    };
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      setHistoryOpen(false);
    };
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('keydown', onKey, true);
    };
  }, [historyOpen]);

  const messages: IaMessage[] = chat.detail.data?.messages ?? [];
  const enabled = status?.enabled ?? false;
  // Conversa nova: a busca da conversa já traz a pergunta gravada enquanto a resposta chega; aí a otimista sai.
  const last = messages[messages.length - 1];
  const optimistic = chat.optimistic && !(last?.role === 'user' && last.text === chat.optimistic.text) ? chat.optimistic : null;
  const empty = messages.length === 0 && !optimistic;
  // Conversa antiga ainda sem as mensagens: ou está chegando (carregamento), ou a carga falhou (erro com "Tentar novamente").
  // Nunca o início no lugar dela: quem clicou numa conversa precisa ver que o clique valeu.
  const awaiting = conversationId !== null && !chat.detail.data && !chat.sending && !optimistic && !chat.detailGone;
  const loadingConversation = awaiting && chat.detail.isFetching;
  const conversationFailed = awaiting && chat.detail.isError && !chat.detail.isFetching;

  // Quando o texto ao vivo de cada resposta apareceu. A resposta gravada só
  // anima se o ao vivo passou rápido (modo de teste); a que já animou ao vivo
  // entra pronta, e as antigas (Retomar, histórico) nunca animam de novo.
  const liveSeen = useRef<{ id: string; at: number } | null>(null);
  useEffect(() => {
    const id = chat.live.messageId;
    if (id && chat.live.text && liveSeen.current?.id !== id) liveSeen.current = { id, at: Date.now() };
  }, [chat.live.messageId, chat.live.text]);
  const freshId = chat.sending ? chat.live.messageId : null;
  const animateOf = (m: IaMessage) => m.id === freshId && (liveSeen.current?.id !== m.id || Date.now() - liveSeen.current.at < 700);

  // Acompanha a resposta: rola para o fim conforme o texto chega.
  useEffect(() => {
    const el = bodyRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages.length, chat.live.text, chat.live.tools.length, chat.optimistic, chat.sending, open]);

  useEffect(() => {
    if (open) setTimeout(() => inputRef.current?.focus(), 50);
  }, [open, conversationId]);

  const recentQuestions = useMemo(() => (chat.recent.data ?? []).map((q) => q.text), [chat.recent.data]);

  // `origin`: só a pergunta digitada (ou repetida das últimas) entra nas últimas perguntas; sugestão e botão ficam de fora.
  const submit = (text: string, origin: IaMessageOrigin = 'typed') => {
    if (!text.trim() || chat.sending || !enabled) return;
    askDraft.clear();
    void chat.send(text, { route: location.pathname, label: screen.label }, origin);
  };
  const askDraft = useAskDraft(recentQuestions, (text) => submit(text));
  const { draft, setDraft } = askDraft;
  // Uma das últimas perguntas, ou a primeira pergunta de uma conversa anterior: sempre numa conversa nova.
  const askAgain = (text: string) => {
    if (!text.trim() || chat.sending || !enabled) return;
    setHistoryOpen(false);
    if (conversationId === null) submit(text);
    else ask(text, 'typed');
  };
  // "Perguntar" de um cartão: a conversa nova já está aberta; envia a pergunta montada uma vez.
  useEffect(() => {
    if (!pendingQuestion || conversationId !== null || chat.sending || !enabled) return;
    clearPendingQuestion();
    void chat.send(pendingQuestion, { route: location.pathname, label: screen.label }, pendingOrigin);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingQuestion, conversationId, enabled]);

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    submit(draft);
  };
  const onKey = askDraft.onKeyDown;
  const newChat = () => {
    setConversationId(null);
    setHistoryOpen(false);
    setTimeout(() => inputRef.current?.focus(), 50);
  };
  const openConversation = (id: string) => {
    setConversationId(id);
    setHistoryOpen(false);
  };

  // Apagar conversa: sai da lista na hora, com o aviso e o Desfazer (ia-chat-parts).
  const { conversations, pendingDelete, askDelete, undoDelete } = useConversationDelete(chat, conversationId, setConversationId);

  // Perguntas de continuação: as da última resposta, como botões acima do campo.
  const followUps = useMemo(() => {
    if (chat.sending || !last || last.role !== 'assistant' || !last.text) return [];
    return parseAnswer(last.text, { live: false }).questions.slice(0, 3);
  }, [chat.sending, last]);

  if (!open || onMesa) return null;

  // A tabela e o gráfico da resposta: no painel, o cartão que abre a mesma conversa na Mesa de análise.
  const boardCard = (messageId: string | undefined) => (part: IaBoardPart, ordinal: number, total: number) => {
    const title = part.kind === 'grafico' ? part.title : part.rows.length === 1 ? t.mesa.panelTableOne : (part.columns[0]?.type === 'carro' ? t.mesa.panelTableCars : t.mesa.panelTableRows).replace('{n}', String(part.rows.length));
    return (
      <button type="button" className="mesa-art mesa-art--panel" onClick={() => openInMesa(messageId ? boardItemId(messageId, ordinal, total) : undefined)}>
        <span className="mesa-art__icon">{part.kind === 'grafico' ? <ChartLine size={18} strokeWidth={1.75} aria-hidden /> : <Table2 size={18} strokeWidth={1.75} aria-hidden />}</span>
        <span className="mesa-art__text">
          <span className="mesa-art__title">{title}</span>
          <span className="mesa-art__sub">{part.kind === 'grafico' ? t.mesa.panelChartSub : t.mesa.panelTableSub}</span>
        </span>
        <span className="mesa-art__go">
          <ArrowRight size={15} aria-hidden />
        </span>
      </button>
    );
  };
  // A dica do ↻ só aparece quando alguma linha tem o que perguntar de novo.
  const canAskAgain = enabled && conversations.some((c) => c.firstQuestion?.trim());
  // "Perguntar de novo" no erro: a pergunta que ficou sem resposta volta como está.
  const lastQuestion = [...messages].reverse().find((m) => m.role === 'user')?.text ?? null;
  const retry = lastQuestion && enabled && !chat.sending ? () => submit(lastQuestion, 'suggestion') : undefined;
  const provider = status?.provider;
  const statusLine = chat.sending ? t.ia.thinking : t.ia.start.reading.replace('{s}', screen.label);
  const flag = !status ? null : !enabled ? t.ia.off : provider === 'fake' ? t.ia.simulated : null;

  return (
    <>
    <div ref={scrimRef} className="ia-scrim" onClick={() => setOpen(false)} aria-hidden />
    <aside className={`ia-panel${chat.sending ? ' is-busy' : ''}`} role="complementary" aria-label={t.ia.title} aria-busy={chat.sending}>
      <header className="ia-panel__head">
        {/* A marca viva da ia.Transppass, a mesma do botão flutuante; acelera enquanto responde. */}
        <IaBot size={36} live={chat.sending} />
        <div className="ia-panel__title">
          <IaName />
          <span className="ia-panel__sub">
            <span className="ia-panel__status-line">{statusLine}</span>
            {flag && <span className={`ia-panel__flag${!enabled ? ' is-off' : ''}`}>{flag}</span>}
          </span>
        </div>
        <ActionTip className="mesa-tip" tip={t.mesa.openHere}>
          <button type="button" className="ia-panel__tool" aria-label={t.mesa.openHere} onClick={() => openInMesa()}>
            <Maximize2 size={18} strokeWidth={1.7} aria-hidden />
          </button>
        </ActionTip>
        <button type="button" className={`ia-panel__tool ia-panel__tool--history${historyOpen ? ' is-active' : ''}`} title={t.ia.history} aria-label={t.ia.history} aria-expanded={historyOpen} onClick={() => setHistoryOpen((v) => !v)}>
          <History size={18} strokeWidth={1.7} aria-hidden />
        </button>
        <button type="button" className="ia-panel__tool" title={t.ia.newChat} aria-label={t.ia.newChat} onClick={newChat}>
          <PenLine size={18} strokeWidth={1.7} aria-hidden />
        </button>
        <button type="button" className="ia-panel__tool" title={t.ia.close} aria-label={t.ia.close} onClick={() => setOpen(false)}>
          <X size={18} strokeWidth={1.7} aria-hidden />
        </button>
      </header>
      {chat.sending && (
        <div className="ia-sweep" aria-hidden>
          <span />
        </div>
      )}

      <div className="ia-panel__main">
        {historyOpen && (
          <div className="ia-history">
            <div className="ia-history__head">
              <span className="ia-history__heading">{t.ia.history}</span>
              {canAskAgain && (
                <span className="ia-history__hint">
                  {t.ia.historyHint.split('{icon}').map((part, i) => (
                    <span key={i}>
                      {i > 0 && <AskAgainIcon size={12} className="ia-history__hint-icon" />}
                      {part}
                    </span>
                  ))}
                </span>
              )}
            </div>
            {conversations.length === 0 && !pendingDelete && <p className="ia-history__empty">{t.ia.noHistory}</p>}
            <ul>
              {conversations.map((c) => (
                <li key={c.id} className={c.id === conversationId ? 'is-active' : ''}>
                  <button type="button" className="ia-history__item" onClick={() => openConversation(c.id)}>
                    <span className="ia-history__title">{c.title}</span>
                    <span className="ia-history__meta">
                      {formatDateTime(c.updatedAt)} · {c.messageCount} {c.messageCount === 1 ? t.ia.messageOne : t.ia.messages}
                    </span>
                  </button>
                  {enabled && c.firstQuestion?.trim() && (
                    <button
                      type="button"
                      className="ia-history__act ia-history__again"
                      title={t.ia.start.askAgain}
                      aria-label={`${t.ia.start.askAgain}: ${c.firstQuestion.trim()}`}
                      disabled={chat.sending}
                      onClick={() => askAgain(c.firstQuestion ?? '')}
                    >
                      <AskAgainIcon />
                    </button>
                  )}
                  <button type="button" className="ia-history__act ia-history__del" title={t.ia.delete} aria-label={t.ia.delete} onClick={() => askDelete(c.id)}>
                    <Trash2 size={15} strokeWidth={1.8} aria-hidden />
                  </button>
                </li>
              ))}
            </ul>
            {pendingDelete && (
              <div className="ia-history__undo" role="status">
                <span>{t.ia.deleted}</span>
                <button type="button" className="ia-history__undo-btn" onClick={undoDelete}>
                  {t.ia.undo}
                </button>
              </div>
            )}
          </div>
        )}

        <div ref={bodyRef} className={`ia-panel__body${empty && !awaiting ? ' is-empty' : ''}`}>
          {enabled && provider === 'fake' && <div className="ia-notice">{t.ia.simulatedHelp}</div>}

          {loadingConversation ? (
            <div className="ia-load" role="status" aria-live="polite">
              <StepIcon state="is-running" />
              <span>{t.ia.loadingConversation}</span>
            </div>
          ) : conversationFailed ? (
            <QueryError className="ia-load-error" message={t.ia.conversationFailed} onRetry={() => void chat.detail.refetch()} />
          ) : awaiting ? null : empty ? (
            <Start screen={screen} enabled={enabled} off={!enabled && !!status} pathname={location.pathname} conversations={conversations} recentQuestions={recentQuestions} onAsk={(q) => submit(q, 'suggestion')} onAskAgain={askAgain} onResume={openConversation} />
          ) : (
            <div className="ia-thread">
              {messages.map((m) => (
                <Message key={m.id} message={m} animate={animateOf(m)} onRetry={m === last ? retry : undefined} renderBoard={boardCard(m.id)} />
              ))}
              {optimistic && <Message message={optimistic} />}
              {chat.sending && (
                <article className="ia-msg ia-msg--assistant is-live" aria-live="polite">
                  {chat.live.text ? (
                    <div className="ia-msg__text">
                      <AnswerBody text={chat.live.text} live renderText={renderText} renderBoard={boardCard(chat.live.messageId ?? undefined)} />
                      <span className="ia-msg__caret" aria-hidden />
                    </div>
                  ) : (
                    <LiveSteps tools={chat.live.tools} />
                  )}
                  {chat.live.error && <ErrorNote text={chat.live.error} />}
                </article>
              )}
            </div>
          )}
          {followUps.length > 0 && (
            <div className="ia-follow" role="group" aria-label={t.ia.followUps}>
              {followUps.map((q) => (
                <button key={q} type="button" className="ia-follow__chip" disabled={!enabled} onClick={() => submit(q, 'suggestion')}>
                  {q}
                </button>
              ))}
            </div>
          )}
        </div>
      </div>

      <form className="ia-panel__foot" onSubmit={onSubmit}>
        <div className={`ia-composer${!enabled ? ' is-disabled' : ''}`}>
          <textarea
            ref={inputRef}
            className="ia-composer__input tp-field-bare"
            rows={1}
            placeholder={enabled ? t.ia.placeholder : t.ia.offPlaceholder}
            value={draft}
            disabled={!enabled}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={onKey}
            aria-label={t.ia.placeholder}
          />
          {chat.sending ? (
            <button type="button" className="ia-composer__send is-stop" onClick={chat.stop} title={t.ia.stop} aria-label={t.ia.stop}>
              <Square size={12} fill="currentColor" aria-hidden />
            </button>
          ) : (
            <button type="submit" className="ia-composer__send" disabled={!enabled || !draft.trim()} title={t.ia.send} aria-label={t.ia.send}>
              <ArrowUp size={16} strokeWidth={2.2} aria-hidden />
            </button>
          )}
        </div>
        <IaNote className="ia-panel__note" />
      </form>
    </aside>
    </>
  );
}

// --- Início ------------------------------------------------------------------

type Thumb =
  | { kind: 'trend'; dir: 'down' | 'up' | 'flat' }
  | { kind: 'late'; bars: number }
  | { kind: 'goal'; value: number; goal: number }
  | { kind: 'generic' };

interface StartCard {
  question: string;
  sub?: string;
  thumb: Thumb;
}

/** "hoje, 09:12", "ontem, 17:40" ou a data com a hora. */
function whenOf(t: Dictionary, iso: string): string {
  const d = new Date(iso);
  const time = d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
  const day = (x: Date) => `${x.getFullYear()}-${x.getMonth()}-${x.getDate()}`;
  const now = new Date();
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (day(d) === day(now)) return t.ia.start.today.replace('{t}', time);
  if (day(d) === day(yesterday)) return t.ia.start.yesterday.replace('{t}', time);
  return formatDateTime(iso);
}

const pct1 = (v: number) => v.toLocaleString('pt-BR', { maximumFractionDigits: 1 });

/**
 * Os pontos do Dashboard com os números que a tela já carregou (nada é
 * buscado só para o painel): MKBF do mês contra o anterior, OS com prazo
 * vencido e aderência das preventivas do mês.
 */
function dashboardCards(t: Dictionary, data: DashboardData, burndown: PreventiveBurndown | null, carLabel: (code: string) => string): StartCard[] {
  const s = t.ia.start;
  const cards: StartCard[] = [];
  const cur = data.mkbf.month;
  const prev = data.mkbf.previousMonth;
  if (cur.mkbf !== null) {
    const m = monthName(Number(cur.month.slice(5, 7)) - 1);
    const change = prev.mkbf ? Math.round(((cur.mkbf - prev.mkbf) / prev.mkbf) * 100) : null;
    const dir = change === null || change === 0 ? 'flat' : change < 0 ? 'down' : 'up';
    cards.push({
      question: dir === 'down' ? s.mkbfDown.replace('{m}', m).replace('{p}', String(Math.abs(change ?? 0))) : dir === 'up' ? s.mkbfUp.replace('{m}', m).replace('{p}', String(change)) : s.mkbfFlat.replace('{m}', m),
      sub: prev.mkbf
        ? s.mkbfVs.replace('{v}', formatNumber(Math.round(cur.mkbf))).replace('{p}', formatNumber(Math.round(prev.mkbf))).replace('{m}', monthName(Number(prev.month.slice(5, 7)) - 1))
        : s.mkbfOnly.replace('{v}', formatNumber(Math.round(cur.mkbf))),
      thumb: { kind: 'trend', dir },
    });
  }
  const late = data.workOrders.overdue;
  const worst = data.backs.workOrders.mostOverdue;
  if (late > 0) {
    cards.push({
      question: s.lateTitle,
      sub: worst ? s.lateWorst.replace('{n}', String(late)).replace('{c}', carLabel(worst.vehicleCode)).replace('{h}', formatHours(worst.lateHours)) : late === 1 ? s.lateOne : s.lateMany.replace('{n}', String(late)),
      thumb: { kind: 'late', bars: Math.min(late, 2) },
    });
  } else {
    cards.push({ question: s.lateNoneTitle, sub: s.lateNone.replace('{n}', String(data.workOrders.open)), thumb: { kind: 'late', bars: 0 } });
  }
  const adherence = burndown ? (burndown.kpis.adherenceToDate ?? burndown.kpis.adherence) : null;
  if (burndown && adherence !== null) {
    cards.push({
      question: adherence < burndown.goal ? s.prevBelow : s.prevOk,
      sub: (burndown.month === todayLocalIso().slice(0, 7) ? s.prevLine : s.prevLineMonth.replace('{m}', monthName(Number(burndown.month.slice(5, 7)) - 1)))
        .replace('{v}', pct1(adherence))
        .replace('{g}', pct1(burndown.goal)),
      thumb: { kind: 'goal', value: adherence, goal: burndown.goal },
    });
  }
  return cards;
}

function Start({
  screen,
  enabled,
  off,
  pathname,
  conversations,
  recentQuestions,
  onAsk,
  onAskAgain,
  onResume,
}: {
  screen: IaScreen;
  enabled: boolean;
  /** Desligada nesta instalação (já com a resposta do servidor): o início diz isso no lugar da saudação. */
  off: boolean;
  pathname: string;
  conversations: IaConversation[];
  /** As últimas perguntas digitadas pela pessoa (até 5, a mais recente primeiro). */
  recentQuestions: string[];
  onAsk: (q: string) => void;
  onAskAgain: (q: string) => void;
  onResume: (id: string) => void;
}) {
  const { t } = useI18n();
  const carLabel = useCarLabel();
  const queryClient = useQueryClient();
  const onDashboard = pathname === '/' || pathname.startsWith('/?');
  // Só lê o que o Dashboard já trouxe: sem busca nova a partir do painel.
  const dash = useQuery({
    queryKey: ['dashboard', 'now'],
    queryFn: () => api.get<DashboardData>('/dashboard?days=30&months=12'),
    enabled: false,
  });
  const data = onDashboard ? dash.data : undefined;
  // O cartão das preventivas pode carregar depois: acompanha o cache dele.
  const [burndownTick, setBurndownTick] = useState(0);
  useEffect(
    () =>
      queryClient.getQueryCache().subscribe((e) => {
        if (e.type === 'updated' && e.query.queryKey[1] === 'preventive-burndown') setBurndownTick((n) => n + 1);
      }),
    [queryClient],
  );
  const burndown = useMemo(() => {
    void burndownTick;
    if (!data) return null;
    const month = todayLocalIso().slice(0, 7);
    const all = queryClient
      .getQueriesData<PreventiveBurndown>({ queryKey: ['dashboard', 'preventive-burndown'] })
      .map(([, d]) => d)
      .filter((d): d is PreventiveBurndown => Boolean(d && !d.range && !d.filter.group && !d.filter.package && !d.filter.lot));
    // O mês corrente; se o cartão estiver noutro mês, o mais recente que ele carregou (a linha diz qual).
    return all.find((d) => d.month === month) ?? [...all].sort((a, b) => b.month.localeCompare(a.month))[0] ?? null;
  }, [data, queryClient, burndownTick]);

  const cards = useMemo<StartCard[]>(() => {
    const real = data ? dashboardCards(t, data, burndown, carLabel) : [];
    const rest = screen.suggestions.filter((q) => !real.some((c) => c.question === q)).map<StartCard>((q) => ({ question: q, thumb: { kind: 'generic' } }));
    return [...real, ...rest].slice(0, 3);
  }, [data, burndown, carLabel, screen.suggestions, t]);

  const showRecent = enabled && recentQuestions.length > 0;
  // "Retomar" só sem as últimas perguntas: o título da conversa é a primeira pergunta dela, e os dois
  // blocos repetiriam as mesmas frases. As conversas seguem no botão do relógio.
  const recent = showRecent ? [] : conversations.slice(0, 3);
  const withData = cards.some((c) => c.sub);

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
        <p className={`ia-start__lead${off ? ' is-off' : ''}`}>{off ? t.ia.offHelp : withData ? t.ia.start.leadData : t.ia.start.lead}</p>
      </div>

      {enabled && (
        <div className="ia-start__cards" role="group" aria-label={t.ia.suggestions}>
          {cards.map((c, i) => (
            <button
              key={c.question}
              type="button"
              className={`ia-card${c.thumb.kind === 'generic' ? ' is-generic' : ''}`}
              style={{ '--ia-delay': `${80 + i * 80}ms` } as CSSProperties}
              onClick={() => onAsk(c.question)}
            >
              {c.thumb.kind !== 'generic' && <CardThumb thumb={c.thumb} />}
              <span className="ia-card__text">
                <span className="ia-card__title">{c.question}</span>
                {c.sub && <span className="ia-card__sub">{c.sub}</span>}
              </span>
              <ChevronRight size={16} className="ia-card__go" aria-hidden />
            </button>
          ))}
        </div>
      )}

      {showRecent && (
        <div className="ia-recent" role="group" aria-label={t.ia.start.recent} style={{ '--ia-delay': `${100 + Math.max(cards.length, 1) * 80}ms` } as CSSProperties}>
          <span className="ia-recent__label">{t.ia.start.recent}</span>
          <ul className="ia-recent__list">
            {recentQuestions.map((q) => (
              <li key={q}>
                <RecentQuestion question={q} onAsk={onAskAgain} />
              </li>
            ))}
          </ul>
        </div>
      )}

      {recent.length > 0 && (
        <div className="ia-resume" style={{ '--ia-delay': `${100 + Math.max(cards.length, 1) * 80}ms` } as CSSProperties}>
          <span className="ia-resume__label">{t.ia.start.resume}</span>
          {recent.map((c) => (
            <button key={c.id} type="button" className="ia-resume__row" onClick={() => onResume(c.id)}>
              <span className="ia-resume__title">{c.title}</span>
              <span className="ia-resume__at">{whenOf(t, c.updatedAt)}</span>
            </button>
          ))}
        </div>
      )}
    </section>
  );
}

/**
 * Uma das últimas perguntas: o texto aparece inteiro (a linha quebra e cresce) e o toque pergunta de novo.
 */
function RecentQuestion({ question, onAsk }: { question: string; onAsk: (q: string) => void }) {
  const { t } = useI18n();
  return (
    <button type="button" className="ia-recent__row" aria-label={`${t.ia.start.askAgain}: ${question}`} onClick={() => onAsk(question)}>
      <span className="ia-recent__text">
        {question}
      </span>
      <AskAgainIcon className="ia-recent__again" />
    </button>
  );
}

/** Miniatura animada do cartão de início (76 × 40). A pergunta sem número da tela não tem miniatura. */
function CardThumb({ thumb }: { thumb: Exclude<Thumb, { kind: 'generic' }> }) {
  if (thumb.kind === 'trend') {
    const path = thumb.dir === 'down' ? 'M2 10 L14 8 L26 12 L38 11 L50 20 L62 27 L72 32' : thumb.dir === 'up' ? 'M2 32 L14 30 L26 27 L38 28 L50 19 L62 14 L72 9' : 'M2 21 L14 18 L26 22 L38 19 L50 22 L62 19 L72 20';
    const end = thumb.dir === 'down' ? 32 : thumb.dir === 'up' ? 9 : 20;
    return (
      <svg className="ia-thumb" width="76" height="40" viewBox="0 0 76 40" aria-hidden>
        <path d="M2 20 H74" className="ia-thumb__ref" strokeDasharray="3 3" />
        <path d={path} className="ia-thumb__line ia-draw" pathLength={1} />
        <circle cx="72" cy={end} r="3.5" className={`ia-thumb__dot ia-pop is-${thumb.dir}`} style={{ transformOrigin: `72px ${end}px` }} />
      </svg>
    );
  }
  if (thumb.kind === 'late') {
    return (
      <svg className="ia-thumb" width="76" height="40" viewBox="0 0 76 40" aria-hidden>
        <path d="M38 4 V36" className="ia-thumb__ref" strokeDasharray="3 3" />
        <rect x="2" y="9" width="36" height="8" rx="2" className="ia-thumb__base" />
        <rect x="2" y="23" width="36" height="8" rx="2" className="ia-thumb__base" />
        {thumb.bars >= 1 && <rect x="38" y="9" width="34" height="8" rx="2" className="ia-thumb__late ia-grow" style={{ transformOrigin: '38px 13px', animationDelay: '500ms' }} />}
        {thumb.bars >= 2 && <rect x="38" y="23" width="20" height="8" rx="2" className="ia-thumb__late ia-grow" style={{ transformOrigin: '38px 27px', animationDelay: '620ms' }} />}
      </svg>
    );
  }
  const w = Math.max(2, Math.min(72, (thumb.value / 100) * 72));
  const gx = 2 + Math.min(100, Math.max(0, thumb.goal)) * 0.72;
  return (
    <svg className="ia-thumb" width="76" height="40" viewBox="0 0 76 40" aria-hidden>
      <rect x="2" y="16" width="72" height="8" rx="2" className="ia-thumb__track" />
      <rect x="2" y="16" width={w} height="8" rx="2" className="ia-thumb__fill ia-grow" style={{ transformOrigin: '2px 20px', animationDelay: '600ms' }} />
      <path d={`M${gx} 10 V30`} className="ia-thumb__goal" />
      <text x={gx} y="8" textAnchor="middle" className="ia-thumb__goal-label">
        {Math.round(thumb.goal)}
      </text>
    </svg>
  );
}

// --- Conversa ----------------------------------------------------------------

function Message({ message, animate = false, onRetry, renderBoard }: { message: IaMessage; animate?: boolean; onRetry?: () => void; renderBoard?: (part: IaBoardPart, ordinal: number, total: number) => ReactNode }) {
  // Fixado na entrada: a animação não é cortada quando o envio termina.
  const [anim] = useState(animate);
  if (message.role === 'user') {
    return (
      <article className="ia-msg ia-msg--user">
        <div className="ia-msg__text">{renderText(message.text)}</div>
      </article>
    );
  }
  return (
    <article className={`ia-msg ia-msg--assistant${anim ? '' : ' is-still'}`}>
      {message.text && (
        <div className="ia-msg__text">
          <AnswerBody text={message.text} renderText={renderText} animate={anim} renderBoard={renderBoard} />
        </div>
      )}
      {message.error && <ErrorNote text={message.error} onRetry={onRetry} />}
      <AnswerFoot message={message} />
    </article>
  );
}
