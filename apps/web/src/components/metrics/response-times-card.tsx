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
import { Kpi, KpiRow, type KpiTone } from '@/components/ui/kpi-console';

type View = 'teams' | 'kinds';
type Row = ResponseStat & { team?: string };

const pct = (v: number | null) => (v === null ? '—' : `${Math.round(v * 100)}%`);
const mins = (v: number | null) => (v === null ? '—' : formatMinutes(v));
/** Abaixo de 80% no prazo acende atenção; abaixo de 60%, roxo: prazos vencidos pedem ação. */
const slaTone = (v: number | null) => (v === null ? '' : v < 0.6 ? 'is-pending' : v < 0.8 ? 'is-warning' : 'is-good');
/** O mesmo corte, no tom da peça do indicador. */
const slaKpiTone = (v: number | null): KpiTone => (v === null ? 'neutral' : v < 0.6 ? 'pending' : v < 0.8 ? 'warn' : 'good');
/** Filtro da coluna Agora que mostra só quem tem espera aberta. */
const WAITING_NOW = '>0';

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
  // "Esperando agora" liga e desliga o filtro da coluna Agora da tabela logo abaixo (salvo na conta, como os demais).
  const waitingOn = (filters.values.now ?? '') === WAITING_NOW;
  const slaPct = total && total.withinSla !== null ? Math.round(total.withinSla * 100) : null;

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
        <p className="tp-error">Não foi possível carregar o tempo de resposta. Tente novamente.</p>
      ) : (
        <RefreshVeil active={q.isPlaceholderData} label={`Calculando ${formatMonth(month)}`}>
          <div className="resp">
            <KpiRow label="Tempo de resposta das equipes" stack>
              <Kpi name="Esperas resolvidas" value={total.resolved} reading={`${total.opened.toLocaleString('pt-BR')} abriram no mês`} />
              <Kpi
                name="Mediana da espera"
                value={total.medianMinutes === null ? null : mins(total.medianMinutes)}
                reading={total.medianMinutes === null ? undefined : `média ${mins(total.avgMinutes)}`}
              />
              <Kpi
                name="Dentro do prazo"
                value={slaPct === null ? null : String(slaPct)}
                unit={slaPct === null ? undefined : '%'}
                tone={slaKpiTone(total.withinSla)}
                gauge={slaPct === null ? undefined : { value: slaPct, total: 100 }}
                // A leitura repete a fração do anel; as escaladas são o complemento.
                reading={slaPct === null ? undefined : `${Math.round(total.withinSla! * total.resolved).toLocaleString('pt-BR')} de ${total.resolved.toLocaleString('pt-BR')} no prazo`}
                readingExtra={slaPct === null ? undefined : ` · ${total.escalated.toLocaleString('pt-BR')} escaladas`}
              />
              <Kpi
                name="Esperando agora"
                value={total.openNow}
                reading={total.overdueNow ? <span className="resp__late">{total.overdueNow.toLocaleString('pt-BR')} fora do prazo</span> : 'nenhuma fora do prazo'}
                action={
                  total.openNow > 0 || waitingOn
                    ? {
                        label: view === 'teams' ? 'Ver as equipes com espera' : 'Ver os tipos com espera',
                        short: 'Ver',
                        onClick: () => (waitingOn ? filters.set('now', '') : filters.only('now', WAITING_NOW)),
                      }
                    : undefined
                }
                selected={total.openNow > 0 || waitingOn ? waitingOn : undefined}
              />
            </KpiRow>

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
