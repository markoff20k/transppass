import { brand } from '@/brand/brand';
import { Link, useSearchParams } from 'react-router-dom';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { OfficeStatusBadge } from '@/components/garage/office-status';
import { useVehicleOfficeStatus } from '@/components/garage/use-office-status';
import { formatReaisPerKm, formatReaisShort, VEHICLE_STATUS_LABELS, type VehicleScan, type VehicleScanAlertKind, type WidgetPeriod } from '@app/shared';
import { api } from '@/lib/api-client';
import { formatNumber } from '@/lib/format';
import { estimatedKmText, preventiveGap, skippedWindowText } from '@/lib/preventive-situation';
import { rangeLabel } from '@/lib/period';
import { useUiState } from '@/features/auth/use-ui-pref';
import { useIa } from '@/features/ia/ia.context';
import { CollapsibleCard } from '@/components/ui/collapsible-card';
import { RefreshVeil } from '@/components/ui/refresh-veil';
import { Kpi, KpiRow, type KpiTone } from '@/components/ui/kpi-console';
import { BrandLoader } from '@/components/brand/brand-loader';
import { Pager } from '@/components/ui/pager';
import { EmptyState } from '@/components/ui/empty-state';
import { QueryError } from '@/components/ui/query-error';
import { usePager } from '@/lib/pager';
import { WidgetPeriodPicker, fmtDay, resolveWidgetPeriod } from '@/components/dashboard/widgets';

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const PERIOD_PREF = 'carro.raiox.period';
const DEFAULT_PERIOD: WidgetPeriod = { preset: 'last90' };

/** O selo de cada alerta: um por situação, nas cores de estado do sistema. */
const ALERT_TAG: Record<VehicleScanAlertKind, { label: string; tone: string }> = {
  bacalhau: { label: 'Bacalhau', tone: 'tp-badge--warning' },
  stopped: { label: 'Carro parado', tone: 'tp-badge--danger' },
  part: { label: 'Peça', tone: 'tp-badge--warning' },
  awaiting: { label: 'Aguarda atuação', tone: '' },
  mkbf: { label: 'MKBF', tone: 'tp-badge--danger' },
  breakdowns: { label: 'Quebras', tone: 'tp-badge--danger' },
  reincidence: { label: 'Reincidência', tone: 'tp-badge--pending' },
  cost: { label: 'Custo', tone: 'tp-badge--warning' },
  availability: { label: 'Disponibilidade', tone: 'tp-badge--danger' },
  preventiveOverdue: { label: 'Preventiva', tone: 'tp-badge--pending' },
  preventiveSoon: { label: 'Preventiva', tone: 'tp-badge--info' },
  component: { label: 'Componente', tone: 'tp-badge--warning' },
  data: { label: 'Dado', tone: '' },
};

const FICHA: Record<string, string> = { A: 'Recolhida anormal', S: 'Socorro', T: 'Troca' };
const pct1 = (frac: number) => `${(frac * 100).toLocaleString('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 1 })}%`;
const pct0 = (frac: number) => `${Math.round(frac * 100).toLocaleString('pt-BR')}%`;
const dec1 = (n: number) => n.toLocaleString('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const fullDay = (iso: string) => `${fmtDay(iso)}/${iso.slice(0, 4)}`;
const perKm = (v: number | null) => (v === null ? 'sem km' : formatReaisPerKm(v));

/**
 * O período do Raio-x: o que veio do cartão Carros críticos pela URL (?de=&ate=) ou o salvo na
 * conta; o padrão são os últimos 90 dias até o último dia com dado (a API decide o fim).
 */
function useScanPeriod(): [WidgetPeriod, (p: WidgetPeriod) => void] {
  const [params, setParams] = useSearchParams();
  const [saved, setSaved] = useUiState<WidgetPeriod>(PERIOD_PREF, DEFAULT_PERIOD);
  const de = params.get('de');
  const ate = params.get('ate');
  const fromUrl = de && ate && ISO_DAY.test(de) && ISO_DAY.test(ate) && de <= ate ? ({ preset: 'custom', from: de, to: ate } as WidgetPeriod) : null;
  const set = (p: WidgetPeriod) => {
    setSaved(p);
    if (fromUrl) {
      const next = new URLSearchParams(params);
      next.delete('de');
      next.delete('ate');
      setParams(next, { replace: true });
    }
  };
  return [fromUrl ?? saved, set];
}

/**
 * Aba Raio-x da ficha do carro: tudo o que o PCM precisa para decidir o que fazer com o carro, ao
 * lado do grupo dele (mesma tecnologia e classe) e da frota. A conta é a mesma da ferramenta
 * raio_x_carro da ia.Transppass (GET /vehicles/:id/scan); "Perguntar à ia.Transppass" abre o
 * painel da IA com a pergunta pronta, no mesmo período.
 */
export function VehicleScanTab({ vehicleId }: { vehicleId: string }) {
  const [period, setPeriod] = useScanPeriod();
  const isDefault = period.preset === 'last90';
  const range = isDefault ? null : resolveWidgetPeriod(period);
  const query = useQuery({
    queryKey: ['vehicle', vehicleId, 'scan', range?.from ?? 'padrao', range?.to ?? ''],
    queryFn: () => api.get<VehicleScan>(`/vehicles/${vehicleId}/scan${range ? `?from=${range.from}&to=${range.to}` : ''}`),
    placeholderData: keepPreviousData,
    refetchInterval: 60_000,
  });
  const { ask, status } = useIa();
  const iaOn = status?.enabled ?? false;
  const s = query.data;
  const stale = query.isPlaceholderData;

  if (!s) {
    return query.isError ? (
      <section className="tp-card">
        <QueryError message="Não foi possível carregar o raio-x do carro." onRetry={() => void query.refetch()} busy={query.isFetching} />
      </section>
    ) : (
      <BrandLoader size={40} label="Montando o raio-x do carro" />
    );
  }
  const car = s.vehicle.ccoPrefix ?? s.vehicle.code;
  const used = s.used;
  const question = `Faça o raio-x do carro ${car} de ${fmtDay(used.from)} a ${fullDay(used.to)} e proponha as ações`;

  return (
    <div className="vscan">
      <section className="tp-card vscan__head">
        <div className="vscan__title">
          <h3>Raio-x · {isDefault ? 'últimos 90 dias' : rangeLabel(used.from, used.to)}</h3>
          <span className="chart__hint">
            {fmtDay(used.from)} a {fullDay(used.to)} · comparado com o grupo {s.group.name} ({formatNumber(s.group.cars)} carros) e a frota
            {s.fellBack && s.dataThrough ? ` · km recebido até ${fmtDay(s.dataThrough)}` : ''}
            {s.breakdownsThrough ? ` · quebras e MKBF até ${fmtDay(s.breakdownsThrough)}` : ''}
          </span>
        </div>
        <div className="vscan__tools">
          <WidgetPeriodPicker value={period} onChange={setPeriod} noCompare />
          {iaOn && (
            <button type="button" className="tp-btn tp-btn--primary tp-btn--sm vscan__ask" onClick={() => ask(question)} title={question}>
              {`Perguntar à ${brand.ia}`}
            </button>
          )}
        </div>
      </section>

      <RefreshVeil active={stale} delay={0}>
        <div className="vscan__body">
          {s.noData && (
            <section className="tp-card vscan__nodata">
              <EmptyState title="Sem dados para este período" hint="O carro não rodou nem teve quebra ou peça no período escolhido." />
            </section>
          )}
          <Kpis s={s} />
          <div className="vscan__grid">
            <Alerts s={s} />
            <Now s={s} />
          </div>
          <div className="vscan__grid">
            <Breaks s={s} />
            <CostAndPreventive s={s} />
          </div>
        </div>
      </RefreshVeil>
    </div>
  );
}

/** Os 4 números do carro, cada um contra o grupo (e a frota). */
function Kpis({ s }: { s: VehicleScan }) {
  const m = s.mkbf;
  const mkbfGap = m.car.mkbf !== null && m.group.mkbf ? (m.car.mkbf - m.group.mkbf) / m.group.mkbf : null;
  const mkbfTone: KpiTone = m.car.mkbf === null ? (m.car.km > 0 ? 'good' : 'neutral') : mkbfGap !== null && mkbfGap <= -0.3 ? 'danger' : mkbfGap !== null && mkbfGap < 0 ? 'warn' : 'good';
  const mkbfRefs = `grupo ${m.group.mkbf === null ? '—' : formatNumber(m.group.mkbf)} · frota ${m.fleet.mkbf === null ? '—' : formatNumber(m.fleet.mkbf)}${mkbfGap !== null ? ` (${mkbfGap > 0 ? '+' : '−'}${Math.round(Math.abs(mkbfGap) * 100)}%)` : ''}`;
  // A mesma conta do alerta: a média do grupo sem arredondar (quebras do grupo ÷ carros do grupo que rodaram).
  const groupPerCar = s.group.running > 0 ? m.group.breakdowns / s.group.running : null;
  const ratio = groupPerCar ? m.car.breakdowns / groupPerCar : null;
  const breakTone: KpiTone = ratio === null ? 'neutral' : ratio >= 2 ? 'danger' : ratio > 1 ? 'warn' : 'good';
  const a = s.availability?.car;
  const availTone: KpiTone = !a || a.operational === null || a.target === null ? 'neutral' : a.operational >= a.target ? 'good' : a.operational < a.target - 0.05 ? 'danger' : 'warn';
  // O mesmo número no indicador e no medidor: uma casa, arredondado uma vez só.
  const availPct = a && a.operational !== null ? Math.round(a.operational * 1000) / 10 : null;
  const availRest = !a ? [] : [a.downHours !== null ? `${formatNumber(a.downHours)} h parado` : '', s.availability?.group.operational != null ? `grupo ${pct1(s.availability.group.operational)}` : ''].filter(Boolean);
  const c = s.cost;
  const costRatio = c.car.correctivePerKm !== null && c.group.correctivePerKm ? c.car.correctivePerKm / c.group.correctivePerKm : null;
  const costTone: KpiTone = costRatio !== null && costRatio >= 1.5 ? 'warn' : 'neutral';
  return (
    <KpiRow label="Indicadores do carro no período">
      <Kpi
        name="MKBF"
        value={m.car.mkbf === null ? null : formatNumber(m.car.mkbf)}
        unit="km"
        tone={mkbfTone}
        reading={m.car.mkbf === null && m.car.km > 0 ? `rodou ${formatNumber(m.car.km)} km sem quebrar · ${mkbfRefs}` : mkbfRefs}
      />
      <Kpi
        name="Quebras"
        value={m.car.breakdowns}
        tone={breakTone}
        reading={ratio === null ? 'sem média do grupo no período' : m.car.breakdowns === 0 ? `grupo: ${dec1(m.group.breakdownsPerCar ?? 0)} por carro` : `${dec1(ratio)}× a média por carro do grupo (${dec1(m.group.breakdownsPerCar ?? 0)})`}
      />
      <Kpi
        name="Disponibilidade"
        value={availPct === null ? null : dec1(availPct)}
        unit="%"
        tone={availTone}
        gauge={availPct !== null && a && a.target !== null ? { value: availPct, goal: a.target * 100 } : undefined}
        reading={!a ? undefined : a.target !== null ? `meta ${pct0(a.target)}` : availRest.join(' · ') || undefined}
        readingExtra={a && a.target !== null && availRest.length > 0 ? ` · ${availRest.join(' · ')}` : undefined}
      />
      <Kpi
        name="Custo corretivo"
        value={formatReaisShort(c.car.corrective)}
        tone={costTone}
        reading={`${perKm(c.car.correctivePerKm)} · grupo ${perKm(c.group.correctivePerKm)}`}
      />
    </KpiRow>
  );
}

function Alerts({ s }: { s: VehicleScan }) {
  return (
    <CollapsibleCard id="carro.raiox.alertas" className="tp-card vscan__card" label="Alertas" head={<div><h3>Alertas</h3><span className="chart__hint">fatos do período e de agora que pedem ação</span></div>}>
      {s.alerts.length === 0 ? (
        <p className="tp-muted vscan__empty">Nenhum alerta no período: o carro está dentro do grupo nos critérios do raio-x.</p>
      ) : (
        <ul className="vscan__alerts">
          {s.alerts.map((a, i) => (
            <li key={`${a.kind}-${i}`}>
              <span className={`tp-badge tp-badge--status ${ALERT_TAG[a.kind].tone}`}>{ALERT_TAG[a.kind].label}</span>
              <span className="vscan__alert-text">{a.text}</span>
            </li>
          ))}
        </ul>
      )}
    </CollapsibleCard>
  );
}

/** A situação de agora e o próximo passo. */
function Now({ s }: { s: VehicleScan }) {
  const n = s.now;
  const wo = n.openWorkOrder;
  // Carro na oficina: o selo da Garagem, o mesmo de toda tela ("Aguardando" e "Bacalhau" já dizem da peça).
  const inOffice = useVehicleOfficeStatus()(s.vehicle.id, n.status);
  const firstSystem = s.reincidence.systems[0];
  const p = s.preventive;
  const next = n.bacalhau
    ? 'Cobrar a peça com o Almoxarifado: o carro está parado aguardando peça.'
    : wo
      ? `${wo.owner ? `Com ${wo.owner}: ` : ''}${wo.action ?? wo.stage}${wo.action && !/[.!]$/.test(wo.action) ? '.' : ''}`
      : n.awaitingEntry.length
        ? `Programar a atuação da OS ${n.awaitingEntry[0]?.code}: o carro segue disponível enquanto isso.`
        : p?.overdue
          ? `Programar a preventiva ${p.name}: ${preventiveGap(p.situation, p.kmToWindow).text.toLowerCase()}.`
          : firstSystem
            ? // Mesma leitura dos alertas: N voltas = N + 1 quebras do mesmo sistema em até 30 dias.
              `Investigar a causa raiz em ${firstSystem.label.toLowerCase()}: ${firstSystem.returns + 1} quebras do mesmo sistema em até 30 dias.`
            : p && p.kmToWindow <= 1500
              ? `Encaixar a preventiva ${p.name} na próxima parada.`
              : 'Nada pendente agora: acompanhar o carro.';
  return (
    <CollapsibleCard id="carro.raiox.agora" className="tp-card vscan__card" label="Situação agora" head={<div><h3>Situação agora</h3><span className="chart__hint">OS, pedidos de material e o próximo passo</span></div>}>
      <dl className="vscan__facts">
        <div>
          <dt>Estado</dt>
          <dd>{inOffice ? <OfficeStatusBadge of={inOffice} title={inOffice.workOrderCode} /> : <>{VEHICLE_STATUS_LABELS[n.status] ?? n.status}{n.bacalhau ? ' · aguardando peça' : ''}</>}</dd>
        </div>
        <div>
          <dt>OS aberta</dt>
          <dd>
            {wo ? (
              <>
                <Link to={`/os/${wo.id}`} className="tp-ref">{wo.code}</Link> · {wo.stage}
                {wo.owner ? ` · com ${wo.owner}` : ''} · desde {fmtDay(wo.openedAt.slice(0, 10))}
              </>
            ) : (
              <span className="tp-muted">nenhuma</span>
            )}
          </dd>
        </div>
        <div>
          <dt>Aguarda atuação</dt>
          <dd>
            {n.awaitingEntry.length ? (
              <>
                {n.awaitingEntry.map((w, i) => (
                  <span key={w.id}>{i > 0 ? ' · ' : ''}<Link to={`/os/${w.id}`} className="tp-ref" title={w.reason ?? undefined}>{w.code}</Link></span>
                ))}
                <span className="vscan__sub">o carro segue disponível e não conta como parado</span>
              </>
            ) : (
              <span className="tp-muted">nenhuma</span>
            )}
          </dd>
        </div>
        <div>
          <dt>Pedidos de material</dt>
          <dd>
            {n.requests.length ? (
              <ul className="vscan__reqs">
                {n.requests.map((r, i) => (
                  <li key={`${r.materialCode}-${i}`}>
                    <span>{r.material}</span>
                    <span className="vscan__sub">
                      {[r.status, r.workOrderCode ? (/^OS/i.test(r.workOrderCode) ? r.workOrderCode : `OS ${r.workOrderCode}`) : '', `saldo ${formatNumber(r.stock)}`, r.expectedAt ? `previsão ${fmtDay(r.expectedAt)}` : '', r.blocksTask ? 'segura o serviço' : ''].filter(Boolean).join(' · ')}
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <span className="tp-muted">nenhum em aberto</span>
            )}
          </dd>
        </div>
      </dl>
      <p className="vscan__next"><b>Próximo passo:</b> {next}</p>
    </CollapsibleCard>
  );
}

function Breaks({ s }: { s: VehicleScan }) {
  const b = s.breakdowns;
  // Lista inteira, paginada como toda lista do sistema (a página volta à 1ª quando o período troca).
  const pager = usePager('carro-raiox-quebras', b.list.length, `${s.used.from}|${s.used.to}`);
  const kinds = (['A', 'S', 'T'] as const).filter((k) => b.byKind[k]).map((k) => `${b.byKind[k]} ${FICHA[k]?.toLowerCase()}`);
  return (
    <CollapsibleCard
      id="carro.raiox.quebras"
      className="tp-card vscan__card"
      label="Quebras do período"
      head={<div><h3>Quebras do período</h3><span className="chart__hint">{b.total === 0 ? 'nenhuma quebra no período' : `${b.total} ${b.total === 1 ? 'quebra' : 'quebras'}${kinds.length ? `: ${kinds.join(', ')}` : ''}`}</span></div>}
    >
      {b.list.length === 0 ? (
        <p className="tp-muted vscan__empty">Sem quebras neste período.</p>
      ) : (
        <>
        <ol className="vscan__breaks">
          {pager.slice(b.list).map((x, i) => (
            <li key={`${x.day}-${i}`}>
              <span className="vscan__day">{fmtDay(x.day)}</span>
              <span className="vscan__break">
                <b>{x.kind ? (FICHA[x.kind] ?? x.kind) : 'Quebra'}</b>
                {x.defect ? ` · ${x.defect}` : ' · sem defeito constatado'}
                {x.lostTrips ? <span className="vscan__sub">{x.lostTrips} {x.lostTrips === 1 ? 'viagem perdida' : 'viagens perdidas'}</span> : null}
              </span>
            </li>
          ))}
          {b.total > b.list.length && <li className="vscan__more tp-muted">mais {b.total - b.list.length} no período · lista completa em Fichas de manutenção, na Visão geral</li>}
        </ol>
        <Pager pager={pager} label="quebras" />
        </>
      )}
    </CollapsibleCard>
  );
}

function CostAndPreventive({ s }: { s: VehicleScan }) {
  const c = s.cost;
  const r = s.reincidence;
  const p = s.preventive;
  return (
    <CollapsibleCard id="carro.raiox.custo" className="tp-card vscan__card" label="Custo e preventiva" head={<div><h3>Custo e preventiva</h3><span className="chart__hint">peças, reincidência e o que vence</span></div>}>
      <dl className="vscan__facts vscan__facts--kv">
        <div><dt>Custo corretivo de peças</dt><dd>{formatReaisShort(c.car.corrective)}</dd></div>
        <div><dt>Custo preventivo de peças</dt><dd>{formatReaisShort(c.car.preventive)}</dd></div>
        <div><dt title="Pneu e recapagem trocados pelo estado, fora de ficha de quebra">Custo de pneus</dt><dd>{formatReaisShort(c.car.onCondition)}</dd></div>
        <div><dt>Custo por km (corretivo)</dt><dd>{perKm(c.car.correctivePerKm)} · grupo {c.group.correctivePerKm === null ? '—' : formatReaisPerKm(c.group.correctivePerKm).replace('/km', '')}</dd></div>
        <div><dt>Taxa de reincidência</dt><dd>{r.rate === null ? '—' : pct1(r.rate)} · grupo {r.groupRate === null ? '—' : pct1(r.groupRate)}</dd></div>
        <div>
          <dt>Sistemas que voltam</dt>
          <dd>{r.systems.length ? r.systems.slice(0, 4).map((x) => `${x.label} (${x.returns}×)`).join(' · ') : <span className="tp-muted">nenhum</span>}</dd>
        </div>
        <div>
          <dt>Onde a corretiva mais gasta</dt>
          <dd>{c.topCorrective.length ? c.topCorrective.slice(0, 3).map((x) => `${x.label} ${formatReaisShort(x.cost)}`).join(' · ') : <span className="tp-muted">sem peça corretiva</span>}</dd>
        </div>
        <div>
          <dt>Próxima preventiva</dt>
          <dd className={p?.overdue ? 'tp-pending-text' : undefined}>
            {p ? `${p.name} · ${preventiveGap(p.situation, p.kmToWindow).text}${!p.overdue && p.kmToWindow >= 0 && p.daysToWindow !== null ? ` (~${p.daysToWindow} ${p.daysToWindow === 1 ? 'dia' : 'dias'})` : ''}` : <span className="tp-muted">sem plano</span>}
            {estimatedKmText(p?.situation) && <span className="tp-muted"> · {estimatedKmText(p?.situation)}</span>}
            {skippedWindowText(p?.situation) && <span className="tp-pending-text"> · {skippedWindowText(p?.situation)}</span>}
          </dd>
        </div>
        <div>
          <dt>Componentes em atenção</dt>
          <dd>{s.components.length ? s.components.map((x) => `${x.label} ${x.lifePct}%`).join(' · ') : <span className="tp-muted">nenhum</span>}</dd>
        </div>
      </dl>
      <p className="vscan__foot tp-muted">Só peças: mão de obra não entra.{c.fellBack && c.dataThrough ? ` Peças recebidas até ${fmtDay(c.dataThrough)}.` : ''}</p>
    </CollapsibleCard>
  );
}
