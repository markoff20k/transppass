import { useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { OFFICE_STATUS_LABELS, RISK_HORIZON_DAYS, type BreakdownRisk } from '@app/shared';
import { api } from '@/lib/api-client';
import { CollapsibleCard } from '@/components/ui/collapsible-card';
import { Drawer } from '@/components/ui/drawer';
import { CarCode } from '@/components/ui/car-code';
import { EmptyState } from '@/components/ui/empty-state';
import { QueryError } from '@/components/ui/query-error';

const fmt1 = (n: number) => n.toLocaleString('pt-BR', { maximumFractionDigits: 1 });
const dm = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;

/**
 * Carros em risco (seção Agora do Dashboard): o consolidado dos carros com mais chance de quebrar
 * nos próximos 14 dias, por modelo, com o acerto da conta medido no histórico. A lista carro a
 * carro abre no painel lateral; na Garagem, os que estão na oficina aparecem no Plano de hoje.
 */
export function BreakdownRiskCard({ grip }: { grip?: ReactNode }) {
  const [open, setOpen] = useState(false);
  const { data, isError, refetch, isFetching } = useQuery({ queryKey: ['garage', 'advice', 'risk'], queryFn: () => api.get<BreakdownRisk>('/garage/advice/risk'), staleTime: 10 * 60_000 });
  const cars = data?.cars ?? [];
  const inGarage = cars.filter((c) => c.inGarage).length;
  const t = data?.backtest;
  return (
    <>
      <CollapsibleCard
        id="dash.risk"
        grip={grip}
        className="tp-card dash-glass wa-riskcard"
        headClassName="tp-card__head"
        label="Carros em risco"
        head={
          <>
            <div>
              <h3>Carros em risco</h3>
              <span className="chart__hint">mais chance de quebrar nos próximos {RISK_HORIZON_DAYS} dias</span>
            </div>
            {cars.length > 0 && (
              <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" onClick={() => setOpen(true)}>
                Ver os {cars.length} carros
              </button>
            )}
          </>
        }
      >
        {isError && !data ? (
          <QueryError onRetry={() => void refetch()} busy={isFetching} />
        ) : !data ? (
          <div className="wa-riskcard__body" aria-busy="true">
            <i className="skel skel--bar" style={{ width: '70%', height: 14 }} />
            <i className="skel skel--bar" style={{ width: '45%', height: 12 }} />
          </div>
        ) : cars.length === 0 ? (
          <EmptyState title="Sem dados para este período" />
        ) : (
          <div className="wa-riskcard__body">
            <div className="wa-say">
              <p>
                {cars.length} carros concentram o risco de quebra desta quinzena
                {inGarage ? `; ${inGarage} ${inGarage === 1 ? 'está' : 'estão'} na oficina agora` : ''}.
              </p>
              {t && (
                <small>
                  Testado nas últimas {t.weeks} semanas: de cada 20 carros apontados, {fmt1(t.hitPer20)} quebraram no prazo. O normal da frota é{' '}
                  {fmt1(t.basePer20)} em 20.
                </small>
              )}
            </div>
            <div className="wa-models" role="group" aria-label="Carros em risco por modelo">
              <span className="wa-models__label" aria-hidden>
                por modelo
              </span>
              <div className="wa-models__grid">
                {data.byModel.map((m) => (
                  <span key={m.model} className="wa-model-chip">
                    <b>{m.count}</b>
                    <span>{m.model}</span>
                  </span>
                ))}
              </div>
            </div>
            {data.dataThrough && <small className="wa-foot">Dados atualizados até {dm(data.dataThrough)}.</small>}
          </div>
        )}
      </CollapsibleCard>
      <Drawer
        open={open}
        onClose={() => setOpen(false)}
        wide
        eyebrow="Carros em risco"
        title={`Os ${cars.length} carros com mais chance de quebrar`}
        description={`Nos próximos ${RISK_HORIZON_DAYS} dias, pelas quebras dos últimos 90 dias e pelas falhas que voltaram.`}
      >
        <ul className="wa-risklist">
          {cars.map((c, i) => (
            <li key={c.vehicleId}>
              <span className="wa-risklist__n">{i + 1}</span>
              <Link to={`/frota/${c.vehicleId}`} className="wa-risklist__car" onClick={() => setOpen(false)}>
                <CarCode code={c.vehicleCode} />
                {c.model && <small>{c.model}</small>}
              </Link>
              <span className="wa-risk__why">
                <span className="wa-meter" aria-hidden>
                  <i style={{ width: `${Math.max(8, c.level * 100)}%` }} />
                </span>
                <span>{c.reason}</span>
              </span>
              {c.inGarage ? (
                <Link to={`/os/${c.inGarage.workOrderId}`} className="wa-status" data-s={c.inGarage.status} onClick={() => setOpen(false)}>
                  {OFFICE_STATUS_LABELS[c.inGarage.status]}
                </Link>
              ) : (
                <span className="wa-risklist__road">Em operação</span>
              )}
            </li>
          ))}
        </ul>
        {t && (
          <p className="wa-foot">
            Como a conta é feita: 3 pontos por quebra nos últimos 30 dias, 1 por quebra nos últimos 90 e 2 por falha que voltou em até 30 dias. Testada
            de {dm(t.from)} a {dm(t.to)}: {fmt1(t.hitPer20)} de cada 20 carros apontados quebraram em até {RISK_HORIZON_DAYS} dias, contra {fmt1(t.basePer20)} da frota.
          </p>
        )}
      </Drawer>
    </>
  );
}
