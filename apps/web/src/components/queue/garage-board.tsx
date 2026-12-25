import type { ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import {
  RECURRENCE_DAYS,
  TASK_STATUS_LABELS,
  VEHICLE_TECHNOLOGY_LABELS,
  WORK_ORDER_TYPE_LABELS,
  criticalityLabel,
  type GarageBoard,
  type GarageCarRow,
  type QueueEntryRow,
  type QueueTaskRow,
} from '@app/shared';
import { api } from '@/lib/api-client';
import { waitLabel } from '@/features/alerts/alert-time';
import { InfoTip } from '@/components/ui/info-tip';
import { Kpi, KpiRow, type KpiTone } from '@/components/ui/kpi-console';
import { CarCode, useCarLabel } from '@/components/ui/car-code';

const TZ = 'America/Sao_Paulo';
const MIN_MS = 60_000;

/** O placar da garagem (Bacalhau, aguarda atuação, liberados hoje, pendência mais antiga). */
export function useGarageBoard() {
  return useQuery({
    queryKey: ['queue', 'board'],
    queryFn: () => api.get<GarageBoard>('/queue/board'),
    refetchInterval: 30_000,
  });
}

/** O tipo da OS: vai em cima, no selo da criticidade (que diz a prioridade na fila). */
export const kindOf = (r: QueueEntryRow) => (r.workOrderType ? WORK_ORDER_TYPE_LABELS[r.workOrderType] : 'Sem OS');

/**
 * Modelo do chassi e tecnologia: com o prefixo, é como a garagem reconhece o carro (a placa não).
 * O lote fica de fora porque o prefixo já o mostra (80 = AR9, 81 = E8).
 */
export const carInfo = (r: QueueEntryRow) => [r.vehicleModel, VEHICLE_TECHNOLOGY_LABELS[r.vehicleTechnology]].filter(Boolean).join(' · ');

/** A falha sem o "subsistema não identificado" do catálogo, que só ocupa espaço na leitura da oficina. */
export const shortFailure = (text: string | null | undefined) =>
  // O hífen que não quebra mantém "Ar-condicionado" inteiro na mesma linha.
  text ? text.split(' — subsistema não identificado').join('').replace(/(\p{L})-(\p{L})/gu, '$1\u2011$2') : '—';

/**
 * "3ª corretiva em 15 dias · mesmo sistema": a reincidência em texto, para a linha de apoio do
 * problema. Na TV vai a forma curta dos selos ("3ª em 15 dias"), que deixa o problema inteiro.
 */
export function recurrenceText(row: Pick<QueueEntryRow, 'recentCorrectives' | 'repeatsSameSystem'>, short = false): string | null {
  if (row.recentCorrectives < 2) return null;
  return `${row.recentCorrectives}ª ${short ? '' : 'corretiva '}em ${RECURRENCE_DAYS} dias${row.repeatsSameSystem ? ' · mesmo sistema' : ''}`;
}

/**
 * Com quem a OS está agora e o que falta essa pessoa fazer. Com o serviço na mão do mecânico,
 * vale o nome de quem está nele (e há quanto tempo); nas outras etapas, a área que dá o
 * próximo passo: Almoxarifado, Manutenção, Inspetor, Limpeza.
 */
export function stageOwner(row: Pick<QueueEntryRow, 'stage' | 'tasks'>, now: number): { who: string; what: string | null } {
  const stage = row.stage;
  if (!stage?.owner) return { who: '—', what: null };
  if (stage.owner !== 'Mecânico') return { who: stage.owner, what: stage.action };
  // No retrabalho, só quem teve o serviço reprovado: o pendente comum é de outro mecânico.
  const mine = row.tasks.filter((t) => (stage.key === 'REWORK' ? t.isRework : t.status === (stage.key === 'IN_PROGRESS' ? 'IN_PROGRESS' : 'PENDING')));
  // Cada serviço pode ter vários mecânicos ("Ana, Bruno"): conta pessoas, não textos.
  const names = [...new Set(mine.flatMap((t) => (t.technicianName ? t.technicianName.split(', ') : [])))];
  const who = names.length === 0 ? stage.owner : names.length <= 2 ? names.join(' e ') : `${names[0]} e mais ${names.length - 1}`;
  if (stage.key !== 'IN_PROGRESS') return { who, what: stage.action };
  const started = mine.flatMap((t) => (t.startedAt ? [new Date(t.startedAt).getTime()] : []));
  // O tempo não quebra no meio ("1 h 49" inteiro numa linha).
  return { who, what: started.length ? `em execução há ${waitLabel((now - Math.min(...started)) / MIN_MS).replaceAll(' ', '\u00a0')}` : 'em execução' };
}

/** Cor do selo de criticidade: só as faixas que furam a fila ganham cor forte. */
export function criticalityTone(label: string): string {
  if (label === 'Segurança') return 'tp-badge--danger';
  if (label === 'Fast-track') return 'tp-badge--brand';
  if (label === 'Preventiva') return 'tp-badge--info';
  if (label === 'Socorro/PAM') return 'tp-badge--warning';
  return '';
}

/** Um selo só, em duas linhas: "CORRETIVA" em cima e a prioridade embaixo, na cor da prioridade. */
export function KindBadge({ row }: { row: QueueEntryRow }) {
  const label = criticalityLabel(row.criticality);
  return (
    <span className={`tp-badge tp-badge--stacked ${criticalityTone(label)}`} title={`${kindOf(row)} · prioridade ${label}`}>
      <small>{kindOf(row)}</small>
      <span>{label}</span>
    </span>
  );
}

const dayKey = (d: Date) => d.toLocaleDateString('pt-BR', { timeZone: TZ });
export const clock = (d: Date) => d.toLocaleTimeString('pt-BR', { timeZone: TZ, hour: '2-digit', minute: '2-digit' });

/**
 * A previsão de saída da manutenção em leitura de pátio: só a hora quando é hoje,
 * o dia junto quando não é ("qua 10/12 16:10"), e quanto falta ou há quanto passou.
 */
export function forecastOf(iso: string, now: number) {
  const at = new Date(iso);
  const today = dayKey(new Date(now)) === dayKey(at);
  const weekday = at.toLocaleDateString('pt-BR', { timeZone: TZ, weekday: 'short' }).replace('.', '');
  const day = at.toLocaleDateString('pt-BR', { timeZone: TZ, day: '2-digit', month: '2-digit' });
  const minutes = Math.round((at.getTime() - now) / MIN_MS);
  const late = minutes < 0;
  const date = today ? null : `${weekday} ${day}`;
  return {
    /** O dia, só quando a previsão não é para hoje. */
    day: date,
    clock: clock(at),
    time: date ? `${date} ${clock(at)}` : clock(at),
    rel: late ? `atrasada há ${waitLabel(-minutes)}` : minutes === 0 ? 'agora' : `faltam ${waitLabel(minutes)}`,
    late,
  };
}

/** Previsão de saída: a hora (com o dia, quando não é hoje) e, embaixo, quanto falta ou há quanto passou. Vencida, em roxo. */
export function Forecast({ iso, now }: { iso: string | null; now: number }) {
  if (!iso) return <span className="tp-muted">sem previsão</span>;
  const f = forecastOf(iso, now);
  return (
    <span className={`forecast${f.late ? ' is-late' : ''}`}>
      <b className="forecast__time">
        {f.day && <span className="forecast__day">{f.day} </span>}
        {f.clock}
      </b>
      <small className="forecast__rel">{f.rel}</small>
    </span>
  );
}

/**
 * "3ª em 15 dias": o carro voltou com OS corretiva dentro da janela. Quando outra dessas OS foi
 * no mesmo sistema da falha atual, um segundo selo diz "mesmo sistema" (o número segue o da janela).
 */
export function RecurrenceBadge({ row }: { row: Pick<QueueEntryRow, 'recentCorrectives' | 'repeatsSameSystem'> }) {
  if (row.recentCorrectives < 2) return null;
  return (
    <>
      <span className="tp-badge tp-badge--warning" title={`${row.recentCorrectives}ª OS corretiva do carro em ${RECURRENCE_DAYS} dias`}>
        {row.recentCorrectives}ª em {RECURRENCE_DAYS} dias
      </span>
      {row.repeatsSameSystem && (
        <span className="tp-badge tp-badge--warning" title="Outra OS corretiva do carro nessa janela foi no mesmo sistema da falha atual">
          Mesmo sistema
        </span>
      )}
    </>
  );
}

/** A situação do serviço em texto corrido: "em execução há 1 h 20", "Bacalhau", "a iniciar". */
function taskStatusText(t: QueueTaskRow, now: number): string {
  if (t.status === 'IN_PROGRESS') return t.startedAt ? `em execução há ${waitLabel((now - new Date(t.startedAt).getTime()) / MIN_MS)}` : 'em execução';
  // O reprovado volta como pendente: sem isto, o retrabalho apareceria como "a iniciar".
  if (t.isRework) return 'reprovado na inspeção';
  if (t.status === 'PENDING') return 'a iniciar';
  if (t.status === 'BLOCKED_BY_MATERIAL') return 'Bacalhau, esperando peça';
  if (t.status === 'IN_INSPECTION') return 'em inspeção';
  return TASK_STATUS_LABELS[t.status].toLowerCase();
}

/** O serviço que é o próprio reparo da falha não repete o texto dela: vira "Reparo da falha". */
const taskText = (t: QueueTaskRow, failure?: string | null) => (failure && t.description.trim() === failure.trim() ? 'Reparo da falha' : t.description);

/**
 * Os serviços abertos da OS, no painel do carro: o serviço e, embaixo, o mecânico com a
 * situação, só em texto.
 */
export function TaskLines({ tasks, now, failure }: { tasks: QueueTaskRow[]; now: number; failure?: string | null }) {
  if (!tasks.length) return null;
  return (
    <ul className="task-lines">
      {tasks.map((t) => (
        <li key={t.id}>
          <span className="task-lines__desc">{taskText(t, failure)}</span>
          <span className="task-lines__meta">
            <b className={t.technicianName ? '' : 'is-empty'}>{t.technicianName ?? 'sem mecânico'}</b>
            {' · '}
            {taskStatusText(t, now)}
          </span>
        </li>
      ))}
    </ul>
  );
}

/** Há quanto tempo o carro entrou na fila, no formato da tela ("21 h 30", "8 dias"). */
export const queueAge = (r: QueueEntryRow, now: number) => waitLabel((now - new Date(r.enteredAt).getTime()) / MIN_MS);

/** Lista que o número do placar abre no hover (ou no toque): cada carro com a OS e o dado ao lado. */
function BoardList({ value, title, rows, empty }: {
  value: string;
  title: string;
  rows: { key: string; car: string; os: string | null; sub: string | null; side: string }[];
  empty: string;
}) {
  return (
    <InfoTip label={`Ver a lista: ${title}`} align="start" wide trigger={value} className="kpi-list">
      <b>{title}</b>
      {rows.length === 0 ? (
        <span>{empty}</span>
      ) : (
        <ol className="steps-tip__list">
          {rows.map((r) => (
            <li key={r.key}>
              <span>
                {r.car} · {r.os ?? '—'}
                <small>{r.sub ?? 'sem falha registrada'}</small>
              </span>
              <span>{r.side}</span>
            </li>
          ))}
        </ol>
      )}
    </InfoTip>
  );
}

interface KpiSpec {
  key: string;
  label: string;
  tip: string;
  tone?: KpiTone;
  value: number;
  title: string;
  empty: string;
  rows: { key: string; car: string; os: string | null; sub: string | null; side: string }[];
}

/**
 * O placar da garagem, na ordem em que o carro anda: na fila, em atendimento,
 * Bacalhau, aguarda atuação, liberados hoje, e as falhas de segurança que esperam
 * a valeta. Cada número abre a lista do que conta.
 */
export function GarageKpis({ waiting, inService, board, now }: {
  waiting: QueueEntryRow[];
  inService: QueueEntryRow[];
  board: GarageBoard | undefined;
  now: number;
}) {
  const carLabel = useCarLabel();
  const fromQueue = (r: QueueEntryRow, side: string) => ({ key: r.id, car: carLabel(r.vehicleCode), os: r.workOrderCode, sub: r.failureDescription && shortFailure(r.failureDescription), side });
  const fromBoard = (r: GarageCarRow, side: string) => ({ key: r.workOrderId, car: carLabel(r.vehicleCode), os: r.workOrderCode, sub: r.reason && shortFailure(r.reason), side });
  const since = (r: GarageCarRow) => waitLabel((now - new Date(r.at).getTime()) / MIN_MS);
  const safety = waiting.filter((r) => r.isSafety);

  const specs: KpiSpec[] = [
    {
      key: 'waiting',
      label: 'Na fila da garagem',
      tip: 'Carros na fila da garagem que ainda não entraram em atendimento, na ordem em que vão para a valeta. Ao lado de cada um, há quanto tempo espera.',
      value: waiting.length,
      title: 'Na fila da garagem, na ordem da fila',
      empty: 'Nenhum carro na fila da garagem.',
      rows: waiting.map((r) => fromQueue(r, waitLabel((now - new Date(r.enteredAt).getTime()) / MIN_MS))),
    },
    {
      key: 'service',
      label: 'Em atendimento',
      tip: 'Carros com a OS em atuação na oficina. Ao lado de cada um, a previsão de saída.',
      tone: inService.length ? 'info' : undefined,
      value: inService.length,
      title: 'Em atendimento',
      empty: 'Nenhum carro em atendimento.',
      rows: inService.map((r) => fromQueue(r, r.estimatedCompletionAt ? forecastOf(r.estimatedCompletionAt, now).time : 'sem previsão')),
    },
    {
      key: 'bacalhau',
      label: 'Bacalhau',
      tone: board?.bacalhau.length ? 'warn' : undefined,
      tip: 'Carros parados à espera de peça: no estado Aguardando peça ou com algum serviço parado por material. A OS avulsa não entra, porque o carro segue rodando. Ao lado de cada um, há quanto tempo a OS está aberta.',
      value: board?.bacalhau.length ?? 0,
      title: 'Bacalhau: parados à espera de peça',
      empty: 'Nenhum carro parado à espera de peça.',
      rows: (board?.bacalhau ?? []).map((r) => fromBoard(r, since(r))),
    },
    {
      key: 'entry',
      label: 'Aguarda atuação',
      tip: 'OS avulsas que esperam a oficina atuar. O carro segue rodando: a OS não conta como carro parado.',
      value: board?.awaitingEntry.length ?? 0,
      title: 'Aguarda atuação da oficina',
      empty: 'Nenhuma OS aguarda atuação.',
      rows: (board?.awaitingEntry ?? []).map((r) => fromBoard(r, since(r))),
    },
    {
      key: 'released',
      label: 'Liberadas hoje',
      tip: 'OS liberadas desde a meia-noite, da mais recente para a mais antiga (um carro com duas OS liberadas conta duas). Ao lado de cada uma, a hora da liberação.',
      tone: board?.releasedToday.length ? 'good' : undefined,
      value: board?.releasedToday.length ?? 0,
      title: 'OS liberadas hoje',
      empty: 'Nenhuma OS liberada hoje.',
      rows: (board?.releasedToday ?? []).map((r) => fromBoard(r, clock(new Date(r.at)))),
    },
    {
      key: 'safety',
      label: 'Falhas de segurança',
      tip: 'Carros na fila da garagem com falha de segurança. Eles entram na fila à frente dos de criticidade menor. O cartão fica vermelho quando há pelo menos um.',
      tone: safety.length ? 'danger' : undefined,
      value: safety.length,
      title: 'Falhas de segurança na fila da garagem',
      empty: 'Nenhum carro com falha de segurança na fila da garagem.',
      rows: safety.map((r) => fromQueue(r, `${r.position}º na fila`)),
    },
  ];

  return (
    <KpiRow label="Placar da garagem">
      {specs.map((s) => (
        <Kpi
          key={s.key}
          name={s.label}
          tone={s.tone}
          value={s.value}
          valueSlot={<BoardList value={String(s.value)} title={s.title} rows={s.rows} empty={s.empty} />}
          valueSlotWidth={24 + String(s.value).length * 18}
          tip={
            <InfoTip label={`O que é ${s.label}`} align="start" className="fleet-tip">
              <b>{s.label}</b>
              <span>{s.tip}</span>
            </InfoTip>
          }
        />
      ))}
    </KpiRow>
  );
}

/** "Pendência mais antiga: 81759 · OS-… · Vidro de janela · aberta há 12 dias", com a OS a um clique. */
export function OldestOpen({ board, now, linked = true }: { board: GarageBoard | undefined; now: number; linked?: boolean }) {
  const o = board?.oldestOpen;
  if (!o) return null;
  const code: ReactNode = linked ? <Link to={`/os/${o.workOrderId}`}>{o.workOrderCode}</Link> : o.workOrderCode;
  return (
    <p className="oldest-open">
      <span className="oldest-open__label">Pendência mais antiga</span>
      <span>
        <b><CarCode code={o.vehicleCode} /></b> · {code}
        {o.reason && <> · {shortFailure(o.reason)}</>}
      </span>
      <span className="oldest-open__age">aberta há {waitLabel((now - new Date(o.at).getTime()) / MIN_MS)}</span>
    </p>
  );
}
