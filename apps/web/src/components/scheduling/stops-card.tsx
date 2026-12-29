import type { UseQueryResult } from '@tanstack/react-query';
import type { ScheduleSummary } from '@app/shared';
import { CollapsibleCard } from '@/components/ui/collapsible-card';
import { BrandLoader } from '@/components/brand/brand-loader';
import { EmptyState } from '@/components/ui/empty-state';
import { QueryError } from '@/components/ui/query-error';
import { dayMonth, stopsText, type StopGroups } from './stops';
import { StopsAgenda, type StopActions } from './stops-agenda';
import { StopsWeek, type NoStopSummary } from './stops-week';
import './stops-card.css';

export const STOPS_VIEWS = ['agenda', 'week'] as const;
export type StopsView = (typeof STOPS_VIEWS)[number];
const VIEW_LABELS: Record<StopsView, string> = { agenda: 'Agenda', week: 'Semana' };

/**
 * Cartão "Paradas programadas" do nível Controle: o que o PCM acompanha de perto. Duas visões,
 * escolhidas no seletor e salvas na conta: Agenda (não parou, hoje, amanhã, a semana consolidada)
 * e Semana (uma coluna por dia). A tabela completa, com filtros, fica em "Todas as paradas".
 */
export function StopsCard({
  query,
  groups,
  today,
  view,
  onView,
  actions,
  noStop,
  canCreate,
  onSeeNoStop,
  onCreate,
}: {
  query: UseQueryResult<ScheduleSummary[]>;
  groups: StopGroups;
  today: string;
  view: StopsView;
  onView: (v: StopsView) => void;
  actions: StopActions;
  noStop: NoStopSummary | null;
  canCreate: boolean;
  onSeeNoStop: () => void;
  onCreate: () => void;
}) {
  const total = groups.total;
  return (
    <CollapsibleCard
      id="preventiva.agenda"
      className={`tp-card pvs pvs--${view}`}
      headClassName="tp-card__head"
      label="Paradas programadas"
      head={
        <>
          <div>
            <h3>Paradas programadas</h3>
            <span className="chart__hint">
              {/* Sem paradas, sem legenda: não há o que clicar. */}
              {query.isSuccess && total > 0 ? `${stopsText(total)} em aberto` : ''}
              {view === 'week' && total > 0 ? ` · os próximos dias, até ${dayMonth(groups.horizon)}, e o que ficou para trás` : ''}
            </span>
          </div>
          <span className="pvs-tools">
            <span className="tp-segmented" role="radiogroup" aria-label="Forma de ver as paradas">
              {STOPS_VIEWS.map((v) => (
                <button key={v} type="button" role="radio" aria-checked={view === v} className={`tp-segmented__item${view === v ? ' is-active' : ''}`} onClick={() => onView(v)}>
                  {VIEW_LABELS[v]}
                </button>
              ))}
            </span>
            {total > 0 && (
              <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" onClick={() => actions.onSeeAll()}>
                {total === 1 ? 'Ver a parada na lista' : `Ver todas as ${total.toLocaleString('pt-BR')}`}
              </button>
            )}
          </span>
        </>
      }
    >
      {query.isPending ? (
        <BrandLoader size={44} label="Carregando" />
      ) : query.isError && !query.data ? (
        <QueryError message="Não foi possível carregar as paradas." onRetry={() => void query.refetch()} busy={query.isFetching} />
      ) : total === 0 && !(view === 'week' && noStop && noStop.total > 0) ? (
        <EmptyState title="Nenhuma parada programada" hint="Programe a parada pelo botão do alto da tela ou por um carro das Preventivas na tolerância." />
      ) : view === 'week' ? (
        <StopsWeek groups={groups} today={today} actions={actions} noStop={noStop} canCreate={canCreate} onSeeNoStop={onSeeNoStop} onCreate={onCreate} />
      ) : (
        <StopsAgenda groups={groups} today={today} actions={actions} onOpenWeek={() => onView('week')} />
      )}
    </CollapsibleCard>
  );
}
