/**
 * As peças da conversa com a ia.Transppass usadas pelo painel lateral e pela Mesa de análise:
 * o texto da resposta, as consultas como etapas, o rodapé (Copiar, Como calculei), o aviso de
 * erro, o aviso de inteligência artificial, o rascunho da pergunta com o histórico pela seta e o
 * apagar de conversa com Desfazer.
 */
import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Check, Copy, RotateCcw, TriangleAlert } from 'lucide-react';
import { iaRecallStep, type IaMessage, type IaRecallKey, type IaToolCall } from '@app/shared';
import { useI18n } from '@/i18n/i18n.context';
import type { Dictionary } from '@/i18n/dictionaries';
import { toast } from '@/lib/toast';
import { formatDateTime } from '@/lib/format';
import { IaName } from './ia-mark';
import { plainAnswer } from './ia-blocks';
import type { IaChat } from './ia-chat.context';

/** Prazo do Desfazer depois de apagar uma conversa. */
const UNDO_MS = 6000;

export const greetingOf = (t: Dictionary, hour: number) => (hour >= 5 && hour < 12 ? t.ia.start.morning : hour >= 12 && hour < 18 ? t.ia.start.afternoon : t.ia.start.evening);

export const duration = (ms: number) => (ms < 1000 ? `${Math.max(ms, 1)} ms` : `${(ms / 1000).toLocaleString('pt-BR', { maximumFractionDigits: 1 })} s`);

/** O ícone do "Perguntar de novo": o mesmo nas últimas perguntas e nas conversas anteriores. */
export function AskAgainIcon({ size = 15, className }: { size?: number; className?: string }) {
  return <RotateCcw size={size} strokeWidth={1.8} className={className} aria-hidden />;
}

/** O erro de uma resposta: a frase com o ícone de aviso e, na última, o botão que pergunta de novo. */
export function ErrorNote({ text, onRetry }: { text: string; onRetry?: () => void }) {
  const { t } = useI18n();
  return (
    <p className="ia-msg__error" role="alert">
      <TriangleAlert size={16} aria-hidden />
      <span>{text}</span>
      {onRetry && (
        <button type="button" className="tp-btn tp-btn--secondary tp-btn--sm ia-msg__retry" onClick={onRetry}>
          <RotateCcw size={14} aria-hidden /> {t.ia.retry}
        </button>
      )}
    </p>
  );
}

/** As consultas como etapas: girando a que está em andamento, check nas concluídas. */
export function StepList({ tools, live = false }: { tools: IaToolCall[]; live?: boolean }) {
  const { t } = useI18n();
  return (
    <ol className={`ia-steps${live ? ' is-live' : ''}`} aria-label={t.ia.consulted}>
      {tools.map((c) => {
        const state = c.ms < 0 ? 'is-running' : c.ok ? 'is-done' : 'is-error';
        return (
          <li key={c.id} className={state}>
            <StepIcon state={state} />
            <span className="ia-steps__label">{c.label}</span>
            {c.ms >= 0 && <span className="ia-steps__meta">{duration(c.ms)}</span>}
          </li>
        );
      })}
    </ol>
  );
}

/** As etapas da resposta que está chegando; antes da primeira consulta, "Lendo os dados". */
export function LiveSteps({ tools }: { tools: IaToolCall[] }) {
  const { t } = useI18n();
  if (tools.length > 0) return <StepList tools={tools} live />;
  return (
    <ol className="ia-steps is-live" aria-label={t.ia.consulted}>
      <li className="is-running">
        <StepIcon state="is-running" />
        <span className="ia-steps__label">{t.ia.thinking}</span>
      </li>
    </ol>
  );
}

export function StepIcon({ state }: { state: 'is-running' | 'is-done' | 'is-error' }) {
  if (state === 'is-running') {
    return (
      <svg className="ia-steps__icon ia-spin" width="18" height="18" viewBox="0 0 24 24" aria-hidden>
        <circle cx="12" cy="12" r="9" fill="none" className="ia-spin__track" strokeWidth="2.5" />
        <path d="M12 3a9 9 0 0 1 9 9" fill="none" className="ia-spin__arc" strokeWidth="2.5" strokeLinecap="round" />
      </svg>
    );
  }
  if (state === 'is-error') {
    return (
      <svg className="ia-steps__icon is-error" width="18" height="18" viewBox="0 0 24 24" aria-hidden>
        <circle cx="12" cy="12" r="10" />
        <path d="M9 9l6 6M15 9l-6 6" fill="none" strokeWidth="2.2" strokeLinecap="round" />
      </svg>
    );
  }
  return (
    <svg className="ia-steps__icon is-done" width="18" height="18" viewBox="0 0 24 24" aria-hidden>
      <circle cx="12" cy="12" r="10" />
      <path d="M7.5 12.5l3 3 6-6.5" fill="none" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" className="ia-draw" pathLength={1} />
    </svg>
  );
}

/**
 * O rodapé de uma resposta: quantas consultas e quanto tempo, Copiar e "Como calculei" (que abre
 * as consultas logo abaixo). `when`: o painel mostra a data e a hora; a Mesa mostra a hora no quadro.
 */
export function AnswerFoot({ message, when = true }: { message: IaMessage; when?: boolean }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const [stepsOpen, setStepsOpen] = useState(false);
  const copy = () => {
    void navigator.clipboard
      ?.writeText(plainAnswer(message.text))
      .then(() => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1600);
      })
      .catch(() => undefined);
  };
  const tools = message.toolCalls;
  const total = tools.reduce((s, c) => s + Math.max(c.ms, 0), 0);
  const source = [tools.length === 0 ? null : (tools.length === 1 ? t.ia.consultedOne : t.ia.consultedMany.replace('{n}', String(tools.length))) + ` · ${duration(total)}`, when ? formatDateTime(message.createdAt) : null]
    .filter(Boolean)
    .join(' · ');
  return (
    <>
      <div className="ia-msg__foot">
        <span className="ia-msg__source">{source}</span>
        {message.text && (
          <button type="button" className={`ia-msg__action${copied ? ' is-done' : ''}`} onClick={copy}>
            {copied ? <Check size={13} aria-hidden /> : <Copy size={13} aria-hidden />}
            {copied ? t.ia.copied : t.ia.copy}
          </button>
        )}
        {tools.length > 0 && (
          <button type="button" className={`ia-msg__action${stepsOpen ? ' is-open' : ''}`} aria-expanded={stepsOpen} onClick={() => setStepsOpen((v) => !v)}>
            {t.ia.howCalc}
          </button>
        )}
      </div>
      {stepsOpen && <StepList tools={tools} />}
    </>
  );
}

/** O aviso de inteligência artificial, com o nome da ia.Transppass em laranja. */
export function IaNote({ className, after }: { className: string; after?: string }) {
  const { t } = useI18n();
  return (
    <p className={className}>
      {t.ia.note.split('{ia}').map((part, i) => (
        <span key={i}>
          {i > 0 && <IaName />}
          {part}
        </span>
      ))}
      {after ? ` ${after}` : ''}
    </p>
  );
}

/**
 * O rascunho da pergunta. Enter envia, Shift+Enter quebra linha; com o campo vazio, a seta para
 * cima traz as últimas perguntas digitadas pela pessoa (como num terminal) e o Esc esvazia.
 */
export function useAskDraft(recentQuestions: string[], onSubmit: (text: string) => void) {
  const [draft, setDraft] = useState('');
  // Posição nas últimas perguntas enquanto a pessoa navega pela seta; null = fora do histórico.
  const [recall, setRecall] = useState<number | null>(null);
  const clear = useCallback(() => {
    setDraft('');
    setRecall(null);
  }, []);
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      onSubmit(draft);
      return;
    }
    // Histórico pela seta: só com o campo vazio ou enquanto se navega; texto digitado segue com as setas normais.
    const key: IaRecallKey | null = e.key === 'ArrowUp' ? 'up' : e.key === 'ArrowDown' ? 'down' : e.key === 'Escape' ? 'escape' : null;
    if (!key || e.shiftKey || e.altKey || e.ctrlKey || e.metaKey || e.nativeEvent.isComposing) return;
    // Cursor fora do fim da pergunta trazida = a pessoa foi editar: as setas voltam a ser do campo.
    const field = e.currentTarget;
    const caretAtEnd = field.selectionStart === field.value.length && field.selectionEnd === field.value.length;
    const step = iaRecallStep({ key, draft, index: recall, questions: recentQuestions, caretAtEnd });
    if (!step) return;
    // O Esc aqui só esvazia o campo: não fecha o que estiver aberto por cima.
    e.preventDefault();
    setRecall(step.index);
    setDraft(step.draft);
  };
  return { draft, setDraft, clear, onKeyDown };
}

/**
 * Apagar conversa: ela sai da lista na hora, com o aviso e o Desfazer; só é apagada de vez depois
 * do prazo (ou quando outra é apagada, ou a tela sai). Enquanto o pedido está no ar ela segue fora
 * da lista; se o servidor recusar, volta com o aviso.
 */
export function useConversationDelete(chat: IaChat, conversationId: string | null, setConversationId: (id: string | null) => void) {
  const { t } = useI18n();
  const [pendingDelete, setPendingDelete] = useState<{ id: string; wasCurrent: boolean } | null>(null);
  const [removing, setRemoving] = useState<string[]>([]);
  const deleteFailedRef = useRef(t.ia.deleteFailed);
  deleteFailedRef.current = t.ia.deleteFailed;
  const pendingRef = useRef<{ id: string; timer: number } | null>(null);
  const removeRef = useRef(chat.remove);
  removeRef.current = chat.remove;
  const commitDelete = useCallback(() => {
    const p = pendingRef.current;
    if (!p) return;
    window.clearTimeout(p.timer);
    pendingRef.current = null;
    setRemoving((ids) => [...ids, p.id]);
    setPendingDelete(null);
    void removeRef.current(p.id)
      .catch(() => toast.error(deleteFailedRef.current))
      .finally(() => setRemoving((ids) => ids.filter((id) => id !== p.id)));
  }, []);
  const askDelete = (id: string) => {
    commitDelete();
    const wasCurrent = id === conversationId;
    pendingRef.current = { id, timer: window.setTimeout(commitDelete, UNDO_MS) };
    setPendingDelete({ id, wasCurrent });
    if (wasCurrent) setConversationId(null);
  };
  const undoDelete = () => {
    const p = pendingRef.current;
    if (!p) return;
    window.clearTimeout(p.timer);
    pendingRef.current = null;
    if (pendingDelete?.wasCurrent && conversationId === null) setConversationId(p.id);
    setPendingDelete(null);
  };
  useEffect(() => commitDelete, [commitDelete]);
  const gone = (id: string) => id === pendingDelete?.id || removing.includes(id);
  const conversations = (chat.conversations.data ?? []).filter((c) => !gone(c.id));
  return { conversations, pendingDelete, askDelete, undoDelete, gone };
}

/**
 * Texto do agente para a tela: parágrafos, listas com "-" e **negrito**.
 * Sem biblioteca de markdown: é tudo o que o prompt de sistema permite.
 */
export function renderText(text: string): ReactNode {
  const lines = text.replace(/\r/g, '').split('\n');
  const out: ReactNode[] = [];
  let list: ReactNode[] = [];
  let para: string[] = [];
  const flushPara = () => {
    if (para.length) {
      out.push(<p key={`p${out.length}`}>{inline(para.join(' '))}</p>);
      para = [];
    }
  };
  const flushList = () => {
    if (list.length) {
      out.push(<ul key={`l${out.length}`}>{list}</ul>);
      list = [];
    }
  };
  for (const raw of lines) {
    const line = raw.trimEnd();
    const item = line.match(/^\s*(?:[-•*]|\d+[.)])\s+(.*)$/);
    if (item) {
      flushPara();
      list.push(<li key={`i${list.length}`}>{inline(item[1] as string)}</li>);
    } else if (line.trim() === '') {
      flushPara();
      flushList();
    } else {
      flushList();
      para.push(line.trim());
    }
  }
  flushPara();
  flushList();
  return out;
}

function inline(s: string): ReactNode {
  const parts = s.split(/(\*\*[^*]+\*\*)/g);
  return parts.map((p, i) => (p.startsWith('**') && p.endsWith('**') ? <b key={i}>{p.slice(2, -2)}</b> : <span key={i}>{p}</span>));
}
