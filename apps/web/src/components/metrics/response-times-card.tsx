import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { USER_ROLE_LABELS, type ResponseStat, type ResponseTimes } from '@app/shared';
import { api } from '@/lib/api-client';
import { formatMinutes } from '@/lib/format';
import { formatMonth, monthDays, type ReferenceMonth } from '@/lib/month';
import { usePager } from '@/lib/pager';
import { useTableFilters } from '@/lib/table-filters';
import { useUiState } from '@/features/auth/use-ui-pref';
import { BrandLoader } from '@/components/brand/brand-loader';
import { CollapsibleCard } from '@/components/ui/collapsible-card';
import { Pager } from '@/components/ui/pager';
import { RefreshVeil } from '@/components/ui/refresh-veil';
import { FilterEmpty, FilterRow, FilterTools } from '@/components/ui/table-filters';

type View = 'teams' | 'kinds';
type Row = ResponseStat & { team?: string };

const pct = (v: number | null) => (v === null ? '—' : `${Math.round(v * 100)}%`);
const mins = (v: number | null) => (v === null ? '—' : formatMinutes(v));
/** Abaixo de 80% no prazo acende atenção; abaixo de 60%, roxo: prazos estourados pedem ação. */
const slaTone = (v: number | null) => (v === null ? '' : v < 0.6 ? 'is-pending' : v < 0.8 ? 'is-warning' : 'is-good');

/**
 * Tempo de resposta das equipes no mês: das esperas que o sininho registrou (carro
 * pronto para liberar, ficha sem triagem, material a separar…), quanto tempo cada
 * time levou do começo da espera até resolver, quanto ficou dentro do prazo do
 * catálogo e quanto escalou. Por time ou por tipo de espera.
 */
export function ResponseTimesCard({ month }: { month: ReferenceMonth }) {
  const { from, to } = monthDays(month);
  const [view, setView] = useUiState<View>('indicadores.resposta.visao', 'teams');
  const q = useQuery({
    queryKey: ['pendencias', 'tempo', from, to],
    queryFn: () => api.get<ResponseTimes>(`/pendencias/tempo-de-resposta?de=${from}&ate=${to}`),
    placeholderData: keepPreviousData,
  });
  const rows: Row[] = (view === 'teams' ? q.data?.teams : q.data?.kinds) ?? [];
  const filters = useTableFilters<Row>(`indicadores.resposta.${view}`, rows, [
    { key: 'name', kind: 'text', label: view === 'teams' ? 'equipe' : 'tipo de espera', get: (r) => r.label },
    ...(view === 'kinds' ? [{ key: 'team', kind: 'select' as const, label: 'equipe', get: (r: Row) => (r.team ? USER_ROLE_LABELS[r.team as keyof typeof USER_ROLE_LABELS] : null), all: 'Todas' }] : []),
    { key: 'opened', kind: 'number', label: 'abertas', get: (r) => r.opened, placeholder: '>0' },
    { key: 'resolved', kind: 'number', label: 'resolvidas', get: (r) => r.resolved, placeholder: '>0' },
    { key: 'median', kind: 'number', label: 'mediana em minutos', get: (r) => r.medianMinutes, placeholder: '>30' },
    { key: 'sla', kind: 'number', label: 'no prazo em %', get: (r) => (r.withinSla === null ? null : Math.round(r.withinSla * 100)), placeholder: '<80' },
    { key: 'escalated', kind: 'number', label: 'escaladas', get: (r) => r.escalated, placeholder: '>0' },
    { key: 'now', kind: 'number', label: 'abertas agora', get: (r) => r.openNow, placeholder: '>0' },
  ]);
  const pager = usePager(`indicadores.resposta.${view}`, filters.rows.length, filters.resetKey);
  const total = q.data?.total;
  const cols = view === 'kinds' ? 9 : 8;

  return (
    <CollapsibleCard
      id="indicadores.resposta"
      className="tp-card"
      label="Tempo de resposta das equipes"
      head={
        <div>
          <h3>Tempo de resposta das equipes</h3>
          <span className="chart__hint">
            do começo de cada espera até ela se resolver, em {formatMonth(month)}; o prazo de cada tipo é o do sininho
          </span>
        </div>
      }
    >
      {q.isPending ? (
        <BrandLoader size={44} label="Calculando o tempo de resposta" />
      ) : q.isError || !q.data || !total ? (
        <p className="tp-error">Falha ao carregar o tempo de resposta.</p>
      ) : (
        <RefreshVeil active={q.isPlaceholderData} label={`Calculando ${formatMonth(month)}`}>
          <div className="resp">
            <div className="tp-kpi-row">
              <div className="tp-kpi">
                <span className="tp-kpi__label">Esperas resolvidas</span>
                <strong className="tp-kpi__value">{total.resolved.toLocaleString('pt-BR')}</strong>
                <span className="tp-kpi__note">{total.opened.toLocaleString('pt-BR')} abriram no mês</span>
              </div>
              <div className="tp-kpi">
                <span className="tp-kpi__label">Mediana da espera</span>
                <strong className="tp-kpi__value">{mins(total.medianMinutes)}</strong>
                <span className="tp-kpi__note">média {mins(total.avgMinutes)}</span>
              </div>
              <div className="tp-kpi">
                <span className="tp-kpi__label">Dentro do prazo</span>
                <strong className={`tp-kpi__value resp__sla ${slaTone(total.withinSla)}`}>{pct(total.withinSla)}</strong>
                <span className="tp-kpi__note">{total.escalated.toLocaleString('pt-BR')} escaladas</span>
              </div>
              <div className="tp-kpi">
                <span className="tp-kpi__label">Esperando agora</span>
                <strong className="tp-kpi__value">{total.openNow.toLocaleString('pt-BR')}</strong>
                <span className={`tp-kpi__note${total.overdueNow ? ' resp__late' : ''}`}>{total.overdueNow ? `${total.overdueNow} fora do prazo` : 'nenhuma fora do prazo'}</span>
              </div>
            </div>

            <div className="resp__bar">
              <div className="tp-segmented" role="radiogroup" aria-label="Agrupar por">
                <button type="button" role="radio" aria-checked={view === 'teams'} className={`tp-segmented__item${view === 'teams' ? ' is-active' : ''}`} onClick={() => setView('teams')}>
                  Por equipe
                </button>
                <button type="button" role="radio" aria-checked={view === 'kinds'} className={`tp-segmented__item${view === 'kinds' ? ' is-active' : ''}`} onClick={() => setView('kinds')}>
                  Por tipo de espera
                </button>
              </div>
              <FilterTools filters={filters} />
            </div>

            {rows.length === 0 ? (
              <p className="tp-muted">Nenhuma espera registrada em {formatMonth(month)}.</p>
            ) : (
              <>
                <div className="tp-table-wrap">
                  <table className="tp-table tp-table--filters resp__table">
                    <thead>
                      <tr>
                        <th>{view === 'teams' ? 'Equipe' : 'Tipo de espera'}</th>
                        {view === 'kinds' && <th>Equipe</th>}
                        <th className="is-num">Abertas</th>
                        <th className="is-num">Resolvidas</th>
                        <th className="is-num">Mediana</th>
                        <th>Dentro do prazo</th>
                        <th className="is-num">Escaladas</th>
                        <th className="is-num">Agora</th>
                      </tr>
                      <FilterRow filters={filters} />
                    </thead>
                    <tbody>
                      <FilterEmpty filters={filters} colSpan={cols}>Nada com esses filtros.</FilterEmpty>
                      {pager.slice([...filters.rows]).map((r) => (
                        <tr key={r.key}>
                          <td className="is-strong">{r.label}</td>
                          {view === 'kinds' && <td>{r.team ? USER_ROLE_LABELS[r.team as keyof typeof USER_ROLE_LABELS] : '—'}</td>}
                          <td className="is-num">{r.opened}</td>
                          <td className="is-num">{r.resolved}</td>
                          <td className="is-num" title={r.avgMinutes === null ? undefined : `média ${mins(r.avgMinutes)}`}>{mins(r.medianMinutes)}</td>
                          <td>
                            <span className={`resp__meter ${slaTone(r.withinSla)}`}>
                              <i style={{ width: `${Math.round((r.withinSla ?? 0) * 100)}%` }} />
                            </span>
                            <span className="resp__pct">{pct(r.withinSla)}</span>
                          </td>
                          <td className="is-num">{r.escalated}</td>
                          <td className="is-num">
                            {r.openNow}
                            {r.overdueNow > 0 && <span className="resp__late"> · {r.overdueNow} atrasada{r.overdueNow > 1 ? 's' : ''}</span>}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  <Pager pager={pager} label={view === 'teams' ? 'equipes' : 'tipos'} />
                </div>
              </>
            )}
          </div>
        </RefreshVeil>
      )}
    </CollapsibleCard>
  );
}
