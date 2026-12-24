import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { AlertTriangle, ArrowRight, ArrowUpRight, Clock3, Fuel, RefreshCw, Wrench, X, Zap } from 'lucide-react';
import {
  KmSource,
  VEHICLE_CLASS_LABELS,
  vehicleStatusHint,
  vehicleStatusLabel,
  VEHICLE_TECHNOLOGY_LABELS,
  VehicleTechnology,
  WORK_ORDER_TYPE_LABELS,
  WorkOrderStatus,
  type FleetPanelRow,
  type WorkOrderType,
} from '@app/shared';
import { formatDate, formatDateTime, formatNumber } from '@/lib/format';
import { BusRender } from '@/components/bus/bus-render';
import { CarCode, useCarLabel } from '@/components/ui/car-code';
import { familyOf, type Family } from '@/components/fleet/fleet-legend.utils';
import { estimatedKmText, preventiveGap, skippedWindowText } from '@/lib/preventive-situation';
import { overviewQuery, readingOf } from '@/components/fleet/fleet-card.utils';
import { useFlip } from '@/components/fleet/use-flip';
import { StageLine } from '@/components/work-orders/stage-line';
import { OfficeStatusBadge } from '@/components/garage/office-status';
import { garageLabel } from '@/brand/brand';
import { AVAILABILITY_TARGET_FALLBACK } from '@/components/dashboard/availability-goal';
import { useOfficeStatus, useVehicleOfficeStatus } from '@/components/garage/use-office-status';

export function TechIcon({ technology }: { technology: VehicleTechnology }) {
  const label = VEHICLE_TECHNOLOGY_LABELS[technology];
  return (
    <span className={`fleet-tech fleet-tech--${technology.toLowerCase()}`} title={label} aria-label={label}>
      {technology === VehicleTechnology.EBUS ? <Zap size={12} aria-hidden /> : <Fuel size={12} aria-hidden />}
    </span>
  );
}

/** "há 35 min", "há 5 h", "há 3 dias" — o tempo que a OS está aberta, na leitura do pátio. */
function since(iso: string, now = Date.now()): string {
  const min = Math.max(0, Math.round((now - new Date(iso).getTime()) / 60_000));
  if (min < 60) return `há ${min} min`;
  const h = Math.floor(min / 60);
  if (h < 48) return `há ${h} h`;
  return `há ${Math.floor(h / 24)} dias`;
}

/** Primeiro e último nome, sem cortar palavra no meio do nome ("Maria de Souza Lima" vira "Maria Lima"); o nome inteiro vai no title. */
function shortPersonName(name: string): string {
  const parts = name.trim().split(/\s+/);
  return parts.length <= 2 ? parts.join(' ') : `${parts[0]} ${parts[parts.length - 1]}`;
}

/** A OS aberta pinta o verso com a mesma família de cor do trilho da garagem. */
const WO_FAMILY: Record<string, Family> = {
  OPEN: 'waiting',
  IN_PROGRESS: 'working',
  WAITING_PART: 'stopped',
  TECH_CLOSED: 'working',
  IN_INSPECTION: 'working',
  IN_CLEANING: 'working',
};

/**
 * Card de um carro no painel da frota. A frente é a leitura de relance
 * (estado, preventiva, km); o verso é o dossiê de manutenção, carregado só
 * quando alguém vira o card. A mesma consulta alimenta a página do carro,
 * então quem vira e depois abre a ficha não espera de novo.
 */
export function FleetCard({ row }: { row: FleetPanelRow }) {
  const f = useFlip(row.id);
  const fam = familyOf(row.status);
  const reading = readingOf(row);
  const carLabel = useCarLabel();
  // Carro na oficina: o selo da Garagem (Pendente, Serviço, Aguardando, Bacalhau), o mesmo de toda tela.
  const inOffice = useVehicleOfficeStatus()(row.id, row.status);
  // A situação vem da conta do cartão das preventivas: vencida só depois do limite da tolerância, sem serviço.
  const gap = row.kmToNextPackage === null ? null : preventiveGap(row.preventive, row.kmToNextPackage);
  // O cartão mostra o km do cadastro: quando a conta usou o km estimado para hoje, o "~" avisa e a dica diz qual.
  const estimated = estimatedKmText(row.preventive);
  const gapHint = [gap?.over ? 'Preventiva vencida: passou do limite da tolerância sem serviço' : null, estimated, skippedWindowText(row.preventive)].filter(Boolean).join(' · ') || null;

  return (
    <article className={`fleet-card fleet-card--${fam}${row.isKmDegraded ? ' is-stale' : ''} ${f.stageClass}`} onKeyDown={f.onKeyDown}>
      <div className="flip__inner" onTransitionEnd={f.onTransitionEnd}>
        {/* ----- frente: o carro de relance ----- */}
        <div className="fleet-card__face fleet-card__face--front flip__face" aria-hidden={f.flipped} inert={f.flipped}>
          <Link to={`/frota/${row.id}`} className="flip__link" aria-label={`Abrir o carro ${carLabel(row.code)}`} />
          <header className="fleet-card__head">
            <div className="fleet-card__title">
              <CarCode code={row.code} className="fleet-card__code" />
              <span className="fleet-card__model">{[row.manufacturer, row.model].filter(Boolean).join(' ') || (row.vehicleClass ? VEHICLE_CLASS_LABELS[row.vehicleClass] : '—')}</span>
            </div>
            {inOffice ? (
              <OfficeStatusBadge of={inOffice} className="fleet-card__office" title={inOffice.workOrderCode} />
            ) : (
              <span className={`fleet-chip fleet-chip--${fam}`} title={vehicleStatusHint(row)}>{vehicleStatusLabel(row)}</span>
            )}
            <FlipButton code={row.code} flip={f} />
          </header>
          <span className="fleet-card__class">
            {/* A placa fica só na ficha do carro (e na busca): aqui, classe, lote e papel na frota. */}
            {[
              row.vehicleClass ? VEHICLE_CLASS_LABELS[row.vehicleClass] : null,
              row.lot,
              row.fleetRole === 'RESERVA' ? 'reserva' : row.fleetRole === 'APOIO' ? 'apoio' : null,
            ]
              .filter(Boolean)
              .join(' · ')}
            <TechIcon technology={row.technology} />
          </span>
          <div className="fleet-card__bus">
            <BusRender vehicleClass={row.vehicleClass} technology={row.technology} status={row.status} code={row.code} width={320} />
          </div>
          <div className="fleet-card__progress">
            <div className="fleet-card__progress-head">
              {/* Só o nome do pacote (a barra já é a da preventiva) e a distância; nome comprido quebra e a distância fica na linha de baixo. */}
              <span title={row.nextPackageName ? `Preventiva ${row.nextPackageName}` : undefined}>{row.nextPackageName ?? 'Sem plano preventivo'}</span>
              {row.kmToNextPackage !== null && gap && (
                <b className={gap.over ? 'tp-pending-text' : undefined} title={gapHint ?? undefined}>{estimated ? gap.short.replace(/\d/, (d) => `~${d}`) : gap.short}</b>
              )}
            </div>
            <span className={`fleet-card__bar${gap?.over ? ' is-over' : (row.nextPackageProgress ?? 0) >= 0.85 ? ' is-near' : ''}`}>
              <i style={{ width: `${Math.round((row.nextPackageProgress ?? 0) * 100)}%` }} />
            </span>
          </div>
          <dl className={`fleet-card__facts${row.openWorkOrderCode ? ' fleet-card__facts--os' : ''}`}>
            <div>
              <dt>Km atual</dt>
              <dd>{formatNumber(row.currentKm)}</dd>
            </div>
            <div>
              <dt>Média/dia</dt>
              <dd>{row.avgDailyKm === null ? '—' : `${formatNumber(Math.round(row.avgDailyKm))} km`}</dd>
            </div>
            <div>
              <dt>{row.openWorkOrderCode ? 'OS aberta' : 'Motorista'}</dt>
              <dd title={!row.openWorkOrderCode && row.driverName ? row.driverName : undefined}>{row.openWorkOrderCode ?? (row.driverName ? shortPersonName(row.driverName) : '—')}</dd>
            </div>
          </dl>
          <footer className={`fleet-card__reading fleet-card__reading--${reading.tone}`}>
            <Clock3 size={12} aria-hidden />
            <span>{reading.text}</span>
            {row.isKmDegraded && row.kmSource === KmSource.MANUAL && (
              <Link to="/km" className="fleet-card__cta">
                lançar km
              </Link>
            )}
          </footer>
        </div>

        {/* ----- verso: o dossiê de manutenção ----- */}
        <div className="fleet-card__face fleet-card__face--back flip__face flip__face--back" aria-hidden={!f.flipped} inert={!f.flipped}>
          <BackHead code={row.code} flip={f} />
          <MaintenanceBack id={row.id} enabled={f.flipped} />
          <BackFoot id={row.id} />
        </div>
      </div>
    </article>
  );
}

type Flip = ReturnType<typeof useFlip>;

/** Botão redondo com a chave: vira o card. `corner` o pendura no canto da face. */
export function FlipButton({ code, flip, corner = false }: { code: string; flip: Flip; corner?: boolean }) {
  const carLabel = useCarLabel();
  return (
    <button
      ref={flip.flipBtn}
      type="button"
      className={`flip__btn${corner ? ' flip__btn--corner' : ''}`}
      aria-label={`Ver a manutenção do carro ${carLabel(code)}`}
      aria-expanded={flip.flipped}
      title="Manutenção do carro"
      onPointerEnter={flip.prefetch}
      onFocus={flip.prefetch}
      onClick={() => flip.turn(true)}
    >
      <Wrench size={14} aria-hidden />
    </button>
  );
}

/** Cabeçalho do verso: eyebrow, prefixo e o X que vira de volta. */
export function BackHead({ code, flip }: { code: string; flip: Flip }) {
  return (
    <header className="fleet-back__head">
      <div className="fleet-card__title">
        <span className="fleet-back__eyebrow">Manutenção</span>
        <CarCode code={code} className="fleet-card__code" />
      </div>
      <button ref={flip.closeBtn} type="button" className="flip__btn" aria-label="Voltar para a frente do card" title="Voltar" onClick={() => flip.turn(false)}>
        <X size={14} aria-hidden />
      </button>
    </header>
  );
}

export function BackFoot({ id }: { id: string }) {
  return (
    <footer className="fleet-back__foot">
      <Link to={`/frota/${id}`}>
        Ficha completa do carro <ArrowRight size={14} aria-hidden />
      </Link>
    </footer>
  );
}

/**
 * O miolo do verso. Busca a ficha do carro só quando `enabled` (o card
 * virado). `compact` é a versão do Dashboard: situação agora e os números
 * de 30 dias, sem disponibilidade, componentes e últimas OS.
 */
export function MaintenanceBack({ id, enabled, compact = false }: { id: string; enabled: boolean; compact?: boolean }) {
  const query = useQuery({ ...overviewQuery(id), enabled });
  // Estado da OS com os nomes da Garagem, o mesmo de toda tela.
  const office = useOfficeStatus();

  if (query.isError) {
    return (
      <div className="fleet-back__empty">
        Não foi possível carregar a manutenção deste carro.
        <button type="button" className="tp-btn tp-btn--sm tp-btn--secondary" onClick={() => void query.refetch()}>
          <RefreshCw size={13} aria-hidden /> Tentar de novo
        </button>
      </div>
    );
  }
  if (!query.data) {
    return (
      <div className="fleet-back__skeleton" aria-busy="true" aria-label="Carregando manutenção">
        <span className="skeleton fleet-back__skel" style={{ height: 58 }} />
        <span className="skeleton fleet-back__skel" style={{ height: 44 }} />
        {!compact && <span className="skeleton fleet-back__skel" style={{ height: 22 }} />}
        {!compact && <span className="skeleton fleet-back__skel" style={{ height: 40 }} />}
      </div>
    );
  }

  const o = query.data;
  // A OS que segura o carro. A que só aguarda entrada vem à parte: o carro segue rodando.
  const wo = o.openWorkOrder;
  // Serviço parado por material é Bacalhau: carro parado, como no fluxo do Dashboard e na Garagem
  // (basta um serviço parado, mesmo com outro andando).
  const woFam = wo ? (wo.bacalhau || wo.stage?.key === 'BACALHAU' ? 'stopped' : WO_FAMILY[wo.status] ?? 'working') : 'running';
  // O texto que a etapa mostra abaixo do nome (o mesmo do StageLine): inteiro na dica quando é cortado.
  const stageText = wo?.stage ? [wo.stage.label, wo.stage.detail ?? (wo.stage.owner && wo.stage.action ? `${wo.stage.owner}: ${wo.stage.action}` : null)].filter(Boolean).join(' · ') : undefined;
  // Verso guardado em cache antes de o campo existir chega sem ele.
  const awaiting = o.awaitingEntryWorkOrders ?? [];
  const alerts = o.components.filter((c) => c.status !== 'OK').slice(0, 2);
  // A OS que aguarda entrada tem a linha dela acima: aqui ela pareceria uma OS passada.
  const lastWos = o.recentWorkOrders.filter((w) => (!wo || w.id !== wo.id) && w.status !== WorkOrderStatus.AWAITING_ENTRY).slice(0, 2);
  const availability = o.last30.availability === null ? null : Math.round(o.last30.availability * 1000) / 10;

  return (
    <>
      <section className={`fleet-back__now fleet-back__now--${woFam}`} aria-label="Situação agora">
        {wo ? (
          <>
            <div className="fleet-back__row fleet-back__row--os">
              <Link to={`/os/${wo.id}`} className="fleet-back__os" title={`OS aberta ${since(wo.openedAt)}`}>
                {wo.code} <ArrowUpRight size={13} aria-hidden />
              </Link>
              {/* No Dashboard a frente já diz há quanto tempo o carro está assim: o verso não repete. */}
              {!compact && <span className="fleet-back__muted">aberta {since(wo.openedAt)}</span>}
            </div>
            {/* Uma leitura só da situação: a etapa diz mais que o status da OS ("Bacalhau" em vez de
                "Em execução"). Verso guardado em cache antes de o campo existir chega sem a etapa. */}
            {wo.stage ? (
              <span className="fleet-back__stage" title={stageText}>
                <StageLine stage={wo.stage} />
              </span>
            ) : (
              <OfficeStatusBadge of={office(wo.id, wo.status)} />
            )}
            {!compact && <span className="fleet-back__muted">desde {formatDateTime(wo.openedAt)}{o.garageName ? ` · ${garageLabel(o.garageName)}` : ''}</span>}
          </>
        ) : (
          <>
            <span className="fleet-back__label">Sem OS aberta</span>
            <span className="fleet-back__muted">
              {o.lastDailyCheck
                ? `checklist ${o.lastDailyCheck.result === 'OK' ? 'OK' : 'com defeito'} em ${formatDate(o.lastDailyCheck.at)}`
                : 'sem checklist registrado'}
              {!compact && o.driverToday ? ` · ${o.driverToday.name}` : ''}
            </span>
          </>
        )}
        {/* No Dashboard a altura é fixa: as OS que aguardam atuação viram uma linha, com os códigos na dica. */}
        {compact && awaiting.length > 0 && (
          <span className="fleet-back__muted fleet-back__awaiting" title={awaiting.map((a) => `${a.code}${a.reason ? ` · ${a.reason}` : ''}`).join('\n')}>
            {awaiting.length === 1 ? `${awaiting[0]!.code} aguarda atuação` : `${awaiting.length} OS aguardam atuação`}
          </span>
        )}
        {!compact && awaiting.map((a) => (
          <div key={a.id} className="fleet-back__row">
            <Link to={`/os/${a.id}`} className="fleet-back__os" title={a.reason ?? undefined}>
              {a.code} <ArrowUpRight size={13} aria-hidden />
            </Link>
            <OfficeStatusBadge of={office(a.id, WorkOrderStatus.AWAITING_ENTRY)} />
          </div>
        ))}
      </section>

      <dl className={`fleet-back__stats${compact ? ' fleet-back__stats--compact' : ''}`} aria-label="Últimos 30 dias">
        <div>
          <dt>MKBF 30d</dt>
          <dd>{o.last30.mkbf === null ? <span title="Sem retorno não programado no período">∞</span> : `${formatNumber(o.last30.mkbf)} km`}</dd>
        </div>
        <div>
          <dt>Retornos</dt>
          <dd className={o.last30.returns > 0 ? 'tp-error' : undefined}>{o.last30.returns}</dd>
        </div>
        <div>
          <dt>OS</dt>
          <dd>{o.last30.workOrders}</dd>
        </div>
        <div>
          <dt>Parado</dt>
          <dd>{formatNumber(Math.round(o.last30.downtimeHours))} h</dd>
        </div>
      </dl>

      {compact ? null : (
        <>
          <div className="fleet-card__progress">
            <div className="fleet-card__progress-head">
              <span>Disponibilidade 30 dias</span>
              <b>{availability === null ? '—' : `${availability.toLocaleString('pt-BR')}%`}</b>
            </div>
            <span className={`fleet-card__bar${availability === null ? '' : availability < AVAILABILITY_TARGET_FALLBACK - 10 ? ' is-over' : availability < AVAILABILITY_TARGET_FALLBACK ? ' is-near' : ''}`}>
              <i style={{ width: `${availability === null ? 0 : Math.min(100, Math.round(availability))}%` }} />
            </span>
          </div>

          {alerts.length > 0 && (
            <ul className="fleet-back__alerts" aria-label="Componentes perto do fim da vida">
              {alerts.map((c) => (
                <li key={c.id} className={c.status === 'OVER' ? 'is-over' : 'is-near'}>
                  <AlertTriangle size={12} aria-hidden />
                  <span>{c.label}</span>
                  <b>{c.lifePct}%</b>
                </li>
              ))}
            </ul>
          )}

          <section aria-label="Últimas OS">
            <span className="fleet-back__label">Últimas OS</span>
            {lastWos.length === 0 ? (
              <span className="fleet-back__muted">nenhuma OS anterior registrada</span>
            ) : (
              <ul className="fleet-back__list">
                {lastWos.map((w) => (
                  <li key={w.id}>
                    <Link to={`/os/${w.id}`} className="fleet-back__os">{w.code}</Link>
                    <span className="fleet-back__muted">{WORK_ORDER_TYPE_LABELS[w.type as WorkOrderType]}</span>
                    <time className="fleet-back__muted" dateTime={w.openedAt}>{formatDate(w.openedAt)}</time>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </>
      )}
    </>
  );
}
