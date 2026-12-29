import { useState, type ReactNode } from 'react';
import type { UseQueryResult } from '@tanstack/react-query';
import { preventiveAdherenceTone, type PreventiveBurndown } from '@app/shared';
import { useI18n } from '@/i18n/i18n.context';
import { Kpi, KpiRow } from '@/components/ui/kpi-console';
import { InfoTip } from '@/components/ui/info-tip';
import { PreventiveBurndownDrawer } from '@/components/dashboard/preventive-burndown-drawer';
import { monthReading } from './month-reading';
import { dayMonth } from './stops';
import { monthText } from './use-month-burndown';
import './preventive-summary.css';

/** Rótulo de nível da tela ("Resumo", "Controle", "Detalhe") com a frase curta ao lado. */
export function LevelLabel({ title, hint }: { title: string; hint: ReactNode }) {
  return (
    <div className="pv-lv">
      <h2>{title}</h2>
      <span>{hint}</span>
    </div>
  );
}

const n = (v: number) => v.toLocaleString('pt-BR');
const FAILED = 'não foi possível carregar';
/** A aderência com uma casa decimal, como no cartão e no painel do Dashboard ("79,3"). */
const pct = (v: number) => v.toLocaleString('pt-BR', { maximumFractionDigits: 1 });

export interface PreventiveSummaryProps {
  /** O burndown do mês corrente (frota inteira), a mesma conta do Dashboard. */
  burndown: UseQueryResult<PreventiveBurndown>;
  /** Mês corrente, "AAAA-MM". */
  month: string;
  loading: boolean;
  /** Carros com a janela vencida (linha do tempo) e, deles, os sem parada; nulo = a linha do tempo não carregou. */
  overdue: number | null;
  overdueNoStop: number;
  overdueSelected: boolean;
  onSeeOverdue: () => void;
  /** Paradas em aberto; nulo = a lista não carregou. */
  stops: { total: number; missed: number; today: number; tomorrow: number; next: string | null } | null;
  onSeeStops: () => void;
  /** Kits pendentes (para hoje ou atrasados) e, deles, os atrasados; nulo = a lista não carregou. */
  kits: { toSeparate: number; late: number } | null;
  onSeeKits: () => void;
  /** Tentar de novo a carga que falhou (linha do tempo, paradas, kits). */
  onRetry: (what: 'timeline' | 'stops' | 'kits') => void;
}

/**
 * Nível 1 da tela Preventiva: a saúde das preventivas em quatro indicadores e uma frase. A aderência
 * é a do Dashboard (até hoje, contra a meta); os outros três saem do que a tela já carregou.
 */
export function PreventiveSummary(p: PreventiveSummaryProps) {
  const { t } = useI18n();
  const b = t.dash.widgets.burndown;
  const d = p.burndown.data && p.burndown.data.month === p.month && !p.burndown.data.range ? p.burndown.data : undefined;
  const k = d?.kpis;
  const failed = p.burndown.isError && !d;
  const [cars, setCars] = useState(false);

  const adherence = k?.adherenceToDate ?? null;
  const hasMonth = !!k && k.planned > 0;
  const tone = d && adherence !== null ? preventiveAdherenceTone(adherence, d.goal) : null;
  // A distância até a meta, em pontos, com a mesma casa decimal da aderência.
  const gap = d && adherence !== null ? Math.round(Math.abs(d.goal - adherence) * 10) / 10 : 0;
  const points = (v: number) => `${pct(v)} ${v < 2 ? 'ponto' : 'pontos'}`;
  // A meta fica sempre à vista; a distância até ela entra quando a peça tem largura (a frase do mês a repete).
  const goalText = d ? `meta ${d.goal}%` : '';
  const goalGap = !d
    ? undefined
    : adherence === null
      ? ' · nenhuma prevista até hoje'
      : adherence >= d.goal
        ? gap === 0 ? ' · na meta' : ` · ${points(gap)} acima`
        : ` · ${points(Math.max(0.1, gap))} abaixo`;

  const reading = monthReading(
    d && k
      ? {
          month: p.month,
          goal: d.goal,
          adherence,
          planned: k.planned,
          executedToDate: k.executedToDate,
          dueToDate: k.dueToDate,
          overdue: k.overdue,
          missedStops: p.stops?.missed ?? 0,
          lateKits: p.kits?.late ?? 0,
        }
      : null,
  );

  const s = p.stops;
  const days = s ? [s.today > 0 ? `${n(s.today)} hoje` : '', s.tomorrow > 0 ? `${n(s.tomorrow)} amanhã` : ''].filter(Boolean).join(' · ') : '';
  const stopsMain: ReactNode = !s
    ? FAILED
    : s.missed > 0
      ? <b className="pv-late">{n(s.missed)} {s.missed === 1 ? 'não parou' : 'não pararam'}</b>
      : days || (s.next ? `próxima em ${dayMonth(s.next)}` : s.total > 0 ? 'nenhuma com data futura' : 'nenhuma parada programada');
  const stopsExtra = s && s.missed > 0 ? (days ? ` · ${days}` : s.next ? ` · próxima em ${dayMonth(s.next)}` : undefined) : undefined;

  const kt = p.kits;
  const overdue = p.overdue ?? 0;
  const retry = (what: 'timeline' | 'stops' | 'kits') => ({ label: t.states.retry, onClick: () => p.onRetry(what) });
  return (
    <>
      <KpiRow label="Resumo das preventivas" loading={p.loading}>
        <Kpi
          name="Aderência do mês"
          value={hasMonth && adherence !== null ? pct(adherence) : null}
          unit="%"
          tone={tone ?? 'neutral'}
          lead={false}
          gauge={d ? { value: adherence ?? 0, goal: d.goal } : undefined}
          noData={!failed && !p.burndown.isPending && !hasMonth}
          reading={failed ? FAILED : hasMonth ? goalText : undefined}
          readingExtra={hasMonth ? goalGap : undefined}
          tip={
            <InfoTip label="Como a aderência é calculada" align="start">
              <b>Aderência do mês</b>
              <span>Das preventivas por km que já venceram neste mês, quantas foram feitas. É a mesma conta do cartão do Dashboard.</span>
              <span>{b.goalHint}</span>
            </InfoTip>
          }
          action={
            failed
              ? { label: t.states.retry, onClick: () => void p.burndown.refetch() }
              : k && k.overdue > 0
                ? {
                    label: k.overdue === 1 ? 'Ver o atrasado' : `Ver os ${n(k.overdue)} atrasados`,
                    short: 'Ver',
                    onClick: () => setCars(true),
                  }
                : undefined
          }
          status={hasMonth && k && k.overdue === 0 ? { label: 'Nenhuma atrasada', good: true } : undefined}
        />
        <Kpi
          name="Vencidas"
          value={p.overdue}
          tone="pending"
          reading={p.overdue === null ? FAILED : 'passaram do limite da tolerância'}
          readingExtra={overdue > 0 ? ` · ${n(p.overdueNoStop)} sem parada` : undefined}
          action={
            p.overdue === null
              ? retry('timeline')
              : overdue > 0
                ? { label: overdue === 1 ? 'Ver o carro' : `Ver os ${n(overdue)} carros`, short: 'Ver', onClick: p.onSeeOverdue }
                : undefined
          }
          selected={overdue > 0 ? p.overdueSelected : undefined}
          status={p.overdue === 0 ? { label: 'Nenhuma vencida', good: true } : undefined}
        />
        <Kpi
          name="Paradas programadas"
          value={s ? s.total : null}
          lead={false}
          reading={stopsMain}
          readingExtra={stopsExtra}
          action={!s ? retry('stops') : s.total > 0 ? { label: 'Ver as paradas', short: 'Ver', onClick: p.onSeeStops } : undefined}
        />
        <Kpi
          name="Kits a separar"
          value={kt ? kt.toSeparate : null}
          tone="warn"
          lead={false}
          reading={!kt ? FAILED : kt.late > 0 ? <b className="pv-late">{n(kt.late)} {kt.late === 1 ? 'atrasado' : 'atrasados'}</b> : 'separar na véspera da parada'}
          readingExtra={kt && kt.late > 0 ? ' · separar na véspera' : undefined}
          tip={
            <InfoTip label="O que é kit a separar" align="end">
              <b>Kits a separar</b>
              <span>O kit é o conjunto de peças que o pacote da preventiva usa. O Almoxarifado separa o kit na véspera da parada, para a oficina começar com tudo na mão.</span>
              <span>O número soma os kits das paradas de amanhã, que vencem hoje, e os que já deviam ter sido separados.</span>
            </InfoTip>
          }
          action={!kt ? retry('kits') : kt.toSeparate > 0 ? { label: 'Ver os kits', short: 'Ver', onClick: p.onSeeKits } : undefined}
          status={kt && kt.toSeparate === 0 ? { label: 'Nada a separar', good: true } : undefined}
        />
      </KpiRow>

      {/* A leitura do mês: uma frase só, calculada pelo sistema, com o primeiro passo. */}
      {!p.loading && !p.burndown.isPending && !failed && (
        <p className="pv-read" data-tone={reading.tone}>
          <i aria-hidden />
          <span>
            <b>{reading.lead}</b>
            {reading.issues.length > 0 && ' '}
            {reading.issues.map((it, i) => {
              const text = i === 0 ? it.text[0]!.toLocaleUpperCase('pt-BR') + it.text.slice(1) : it.text;
              const sep = i === 0 ? '' : i === reading.issues.length - 1 ? ' e ' : ', ';
              return (
                <span key={it.text}>
                  {sep}
                  {it.late ? <em>{text}</em> : text}
                </span>
              );
            })}
            {reading.issues.length > 0 && '.'}
            {reading.step && ` ${reading.step}`}
          </span>
        </p>
      )}

      {cars && d && <PreventiveBurndownDrawer data={d} stale={false} monthLabel={monthText(d.month, b.months)} initialStatus="overdue" onClose={() => setCars(false)} />}
    </>
  );
}
