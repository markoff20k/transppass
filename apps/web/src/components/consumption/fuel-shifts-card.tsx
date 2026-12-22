import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { ArrowLeft, Camera, PencilLine } from 'lucide-react';
import {
  FUEL_TOLERANCE_PCT,
  type FuelRecordRow,
  type FuelShiftDetail,
  type FuelShiftList,
  type FuelShiftRow,
  type FuelShiftStatus,
} from '@app/shared';
import { api, apiBlob } from '@/lib/api-client';
import { useUiState } from '@/features/auth/use-ui-pref';
import { CollapsibleCard } from '@/components/ui/collapsible-card';
import { Drawer } from '@/components/ui/drawer';
import { Pager } from '@/components/ui/pager';
import { CarCode, useCarInfo } from '@/components/ui/car-code';
import { FilterEmpty, FilterRow, FilterTools } from '@/components/ui/table-filters';
import { useTableFilters } from '@/lib/table-filters';
import { Kpi, KpiRow } from '@/components/ui/kpi-console';
import { usePager } from '@/lib/pager';
import { BrandLoader } from '@/components/brand/brand-loader';

/**
 * Turnos da bomba (aplicativo de abastecimento): o encerrante de cada turno contra a soma
 * dos carros abastecidos nele. Acima de 0,5% o PCM recebe o aviso e abre o turno daqui
 * (o aviso leva a /consumo?turno=…), com as fotos de cada abastecimento para conferir.
 */

const STATUS_LABEL: Record<FuelShiftStatus, string> = { OPEN: 'Turno aberto', OK: 'Conferido', DIVERGENT: 'Divergente' };
const STATUS_TONE: Record<FuelShiftStatus, string> = { OPEN: 'tp-badge--info', OK: 'tp-badge--success', DIVERGENT: 'tp-badge--warning' };
const STATUS_ORDER: FuelShiftStatus[] = ['DIVERGENT', 'OPEN', 'OK'];

const TZ = 'America/Sao_Paulo';
const day = (iso: string) => new Date(iso).toLocaleDateString('pt-BR', { timeZone: TZ, day: '2-digit', month: '2-digit' });
const time = (iso: string) => new Date(iso).toLocaleTimeString('pt-BR', { timeZone: TZ, hour: '2-digit', minute: '2-digit' });
const liters = (v: number | null) => (v == null ? '—' : `${v.toLocaleString('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 1 })} L`);
/** Encerrante: o totalizador da bomba tem duas casas. */
const meter = (v: number | null) => (v == null ? '—' : `${v.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} L`);
/** Leitura do visor da bomba: uma casa, ou duas quando o visor mostra centésimos (a conta fecha à vista). */
const reading = (v: number | null) => (v == null ? '—' : v.toLocaleString('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 2 }));
/** Registro com as duas leituras (início e fim); o feito antes das duas fotos só tem os litros. */
const hasReadings = (r: FuelRecordRow): r is FuelRecordRow & { pumpStart: number; pumpEnd: number } => r.pumpStart != null && r.pumpEnd != null;
/** Litros de um abastecimento: com as duas leituras, nas mesmas casas delas, para a diferença fechar à vista. */
const recordLiters = (r: FuelRecordRow) => (hasReadings(r) ? `${reading(r.liters)} L` : liters(r.liters));
const km = (v: number | null) => (v == null ? '—' : `${v.toLocaleString('pt-BR')} km`);
const pct = (v: number | null) =>
  v == null ? '—' : `${v > 0 ? '+' : ''}${v.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}%`;
const span = (s: FuelShiftRow) => `${time(s.openedAt)} às ${s.closedAt ? time(s.closedAt) : 'agora'}`;

export function FuelShiftsCard({ from, to }: { from: string; to: string }) {
  const [params, setParams] = useSearchParams();
  const opened = params.get('turno');
  const [status, setStatus] = useUiState<FuelShiftStatus | 'ALL'>('consumo.fuel.status', 'ALL');
  const { data, isPending } = useQuery({
    queryKey: ['fuel', 'shifts', from, to],
    queryFn: () => api.get<FuelShiftList>(`/fuel/shifts?from=${from}&to=${to}`),
    placeholderData: keepPreviousData,
  });
  const all = data?.shifts ?? [];
  const chipRows = status === 'ALL' ? all : all.filter((s) => s.status === status);
  const filters = useTableFilters('consumo.fuel', chipRows, [
    { key: 'when', kind: 'date', label: 'dia', get: (r) => r.openedAt },
    { key: 'pump', kind: 'select', label: 'bomba', get: (r) => `Bomba ${r.pump}`, all: 'Todas' },
    { key: 'who', kind: 'text', label: 'abastecedor', get: (r) => [r.openedBy, r.closedBy].filter(Boolean).join(' ') },
    { key: 'cars', kind: 'number', label: 'carros', get: (r) => r.recordCount, placeholder: '>10' },
    { key: 'sum', kind: 'number', label: 'soma dos carros', get: (r) => r.recordsLiters },
    { key: 'pumpL', kind: 'number', label: 'encerrante', get: (r) => r.pumpLiters },
    { key: 'diff', kind: 'number', label: 'diferença', get: (r) => r.divergencePct, placeholder: '>0,5' },
    { key: 'status', kind: 'select', label: 'situação', get: (r) => STATUS_LABEL[r.status], options: STATUS_ORDER.map((s) => STATUS_LABEL[s]), all: 'Todas' },
  ]);
  const pager = usePager('consumo.fuel', filters.rows.length, `${filters.resetKey}|${status}|${from}|${to}`);
  const counts = { DIVERGENT: 0, OPEN: 0, OK: 0 } as Record<FuelShiftStatus, number>;
  for (const s of all) counts[s.status] += 1;
  const open = (id: string | null) => {
    const next = new URLSearchParams(params);
    if (id) next.set('turno', id);
    else next.delete('turno');
    setParams(next, { replace: true });
  };

  return (
    <CollapsibleCard
      id="consumo.fuelShifts"
      className="tp-card fuel-shifts"
      label="Turnos da bomba"
      head={
        <div>
          <h3>Turnos da bomba</h3>
          <span className="chart__hint">
            o encerrante de cada turno contra a soma dos carros abastecidos nele; acima de{' '}
            {FUEL_TOLERANCE_PCT.toLocaleString('pt-BR')}% o PCM é avisado
          </span>
        </div>
      }
    >
      {isPending ? (
        <div className="fuel-shifts__loading"><BrandLoader /></div>
      ) : all.length === 0 ? (
        <div className="tp-table__empty">
          <b>Sem dados para este período</b>
          <span>Os turnos chegam pelo aplicativo de abastecimento, assim que o celular da bomba tem sinal.</span>
        </div>
      ) : (
        <>
          {/* "Divergentes" liga e desliga a situação Divergente da lista logo abaixo (a mesma dos botões, salva na conta). */}
          <KpiRow label="Totais dos turnos da bomba" className="fuel-shifts__kpis">
            <Kpi name="Abastecido" value={data!.totals.liters == null ? null : liters(data!.totals.liters).replace(/\s*L$/, '')} unit="L" reading="soma dos carros" />
            <Kpi name="Abastecimentos" value={data!.totals.records} reading="registros no período" />
            <Kpi name="Turnos" value={data!.totals.shifts} reading="no período" />
            <Kpi
              name="Divergentes"
              value={data!.totals.divergent}
              tone="warn"
              reading={`acima de ${FUEL_TOLERANCE_PCT.toLocaleString('pt-BR')}%`}
              readingExtra=" de diferença"
              action={
                data!.totals.divergent > 0 || status === 'DIVERGENT'
                  ? {
                      label: data!.totals.divergent === 1 ? 'Ver o turno' : 'Ver os turnos',
                      short: 'Ver',
                      onClick: () => {
                        if (status === 'DIVERGENT') return setStatus('ALL');
                        filters.clear();
                        setStatus('DIVERGENT');
                      },
                    }
                  : undefined
              }
              selected={data!.totals.divergent > 0 || status === 'DIVERGENT' ? status === 'DIVERGENT' : undefined}
              status={data!.totals.divergent === 0 && status !== 'DIVERGENT' ? { label: 'Nenhum divergente', good: true } : undefined}
            />
          </KpiRow>
          <div className="dtc__filters fuel-shifts__filters" role="group" aria-label="Filtrar por situação">
            <button type="button" className={`dtc__chip${status === 'ALL' ? ' is-active' : ''}`} onClick={() => setStatus('ALL')}>
              Todos <span>{all.length}</span>
            </button>
            {STATUS_ORDER.map((s) => (
              <button key={s} type="button" className={`dtc__chip${status === s ? ' is-active' : ''}`} onClick={() => setStatus(s)}>
                {STATUS_LABEL[s]} <span>{counts[s]}</span>
              </button>
            ))}
            <FilterTools filters={filters} />
          </div>
          <div className="tp-table-wrap">
            <table className="tp-table tp-table--filters fuel-shifts__table">
              <thead>
                <tr>
                  <th>Turno</th>
                  <th>Bomba</th>
                  <th>Abastecedor</th>
                  <th className="is-num">Carros</th>
                  <th className="is-num">Soma dos carros</th>
                  <th className="is-num">Encerrante</th>
                  <th className="is-num">Diferença</th>
                  <th>Situação</th>
                </tr>
                <FilterRow filters={filters} />
              </thead>
              <tbody>
                <FilterEmpty filters={filters} colSpan={8}>Nenhum turno com esses filtros.</FilterEmpty>
                {pager.slice([...filters.rows]).map((s) => (
                  <tr key={s.id} className="is-clickable" onClick={() => open(s.id)}>
                    <td>
                      <button type="button" className="fuel-shifts__when" onClick={() => open(s.id)}>
                        <b>{day(s.openedAt)}</b>
                        <span className="tp-muted">{span(s)}</span>
                      </button>
                    </td>
                    <td>Bomba {s.pump}</td>
                    <td>{s.closedBy && s.closedBy !== s.openedBy ? `${s.openedBy} · ${s.closedBy}` : s.openedBy}</td>
                    <td className="is-num">{s.recordCount}</td>
                    <td className="is-num">{liters(s.recordsLiters)}</td>
                    <td className="is-num">{liters(s.pumpLiters)}</td>
                    <td className={`is-num${s.status === 'DIVERGENT' ? ' fuel-shifts__diff' : ''}`}>{pct(s.divergencePct)}</td>
                    <td><span className={`tp-badge ${STATUS_TONE[s.status]}`}>{STATUS_LABEL[s.status]}</span></td>
                  </tr>
                ))}
                {chipRows.length === 0 && !filters.active && (
                  <tr><td colSpan={8} className="tp-muted">Nenhum turno nesta situação no período.</td></tr>
                )}
              </tbody>
            </table>
            <Pager pager={pager} label="turnos" />
          </div>
        </>
      )}
      <ShiftDrawer id={opened} onClose={() => open(null)} />
    </CollapsibleCard>
  );
}

function ShiftDrawer({ id, onClose }: { id: string | null; onClose: () => void }) {
  const carInfo = useCarInfo();
  const [photos, setPhotos] = useState<FuelRecordRow | null>(null);
  const [meterPhoto, setMeterPhoto] = useState<'open' | 'close' | null>(null);
  const { data, isError } = useQuery({
    queryKey: ['fuel', 'shift', id],
    queryFn: () => api.get<FuelShiftDetail>(`/fuel/shifts/${id}`),
    enabled: Boolean(id),
  });
  const s = data && data.id === id ? data : null;
  useEffect(() => {
    setPhotos(null);
    setMeterPhoto(null);
  }, [id]);
  return (
    <Drawer
      open={Boolean(id)}
      onClose={onClose}
      wide
      eyebrow="Turno da bomba"
      title={s ? `Bomba ${s.pump} · ${new Date(s.openedAt).toLocaleDateString('pt-BR', { timeZone: TZ })}` : 'Turno da bomba'}
      description={s ? `${span(s)} · ${s.closedBy && s.closedBy !== s.openedBy ? `${s.openedBy} e ${s.closedBy}` : s.openedBy}` : undefined}
    >
      {isError ? (
        <p className="tp-muted">Não foi possível abrir o turno. Tente de novo em instantes.</p>
      ) : s && (photos || meterPhoto) ? (
        // As fotos abrem no próprio painel (nada de janela sobre janela), com a volta à vista.
        <div className="fuel-shift">
          <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm fuel-shift__back" onClick={() => { setPhotos(null); setMeterPhoto(null); }}>
            <ArrowLeft size={14} aria-hidden /> Voltar ao turno
          </button>
          {photos ? (
            <>
              <div className="fuel-shift__photo-head">
                <b><CarCode code={photos.vehicleCode} /></b>
                <span className="tp-muted">{time(photos.recordedAt)} · {photos.user} · {recordLiters(photos)}</span>
              </div>
              {hasReadings(photos) && (
                <p className="fuel-shift__math">
                  Bomba: fim {reading(photos.pumpEnd)} − início {reading(photos.pumpStart)} = <b>{reading(photos.liters)} L</b>
                </p>
              )}
              {/* Com as quatro fotos, todas na mesma linha: o início e o fim da bomba ficam lado a lado. */}
              <div className={`fuel-photos${Object.values(photos.photos).filter(Boolean).length === 4 ? ' fuel-photos--four' : ''}`}>
                {photos.photos.bus && <FuelPhoto path={`/fuel/photos/bus/${photos.id}`} label="Ônibus" note={photos.corrected.vehicle ? 'carro digitado' : undefined} />}
                {photos.photos.odometer && (
                  <FuelPhoto path={`/fuel/photos/odometer/${photos.id}`} label={photos.odometerKm == null ? 'Hodômetro · sem km' : `Hodômetro · ${km(photos.odometerKm)}`} note={photos.corrected.odometer ? 'km digitado' : undefined} />
                )}
                {photos.photos.pumpStart && (
                  <FuelPhoto
                    path={`/fuel/photos/pumpStart/${photos.id}`}
                    label={`Bomba no início · ${reading(photos.pumpStart)} L`}
                    note={photos.corrected.pumpStart ? 'leitura digitada' : undefined}
                  />
                )}
                {photos.photos.pump && (
                  <FuelPhoto
                    path={`/fuel/photos/pump/${photos.id}`}
                    label={hasReadings(photos) ? `Bomba no fim · ${reading(photos.pumpEnd)} L` : `Visor da bomba · ${liters(photos.liters)}`}
                    note={photos.corrected.liters ? (hasReadings(photos) ? 'leitura digitada' : 'litros digitados') : undefined}
                  />
                )}
              </div>
            </>
          ) : (
            <div className="fuel-photos fuel-photos--one">
              <FuelPhoto
                path={`/fuel/photos/${meterPhoto}/${s.id}`}
                label={`${meterPhoto === 'open' ? 'Encerrante na abertura' : 'Encerrante no fechamento'} · ${meter(meterPhoto === 'open' ? s.openMeter : s.closeMeter)}`}
              />
            </div>
          )}
        </div>
      ) : !s ? (
        <div className="fuel-shifts__loading"><BrandLoader /></div>
      ) : (
        <div className="fuel-shift">
          <section className={`fuel-shift__check is-${s.status.toLowerCase()}`}>
            <header>
              <h4>Conferência da bomba</h4>
              <span className={`tp-badge ${STATUS_TONE[s.status]}`}>{STATUS_LABEL[s.status]}</span>
            </header>
            <dl>
              <div>
                <dt>Encerrante na abertura</dt>
                <dd>
                  {meter(s.openMeter)}
                  {s.photos.open && <PhotoLink onClick={() => setMeterPhoto('open')} />}
                </dd>
              </div>
              <div>
                <dt>Encerrante no fechamento</dt>
                <dd>
                  {s.closeMeter == null ? 'turno aberto' : meter(s.closeMeter)}
                  {s.photos.close && <PhotoLink onClick={() => setMeterPhoto('close')} />}
                </dd>
              </div>
              <div><dt>A bomba entregou</dt><dd>{liters(s.pumpLiters)}</dd></div>
              <div><dt>Soma dos {s.recordCount} carros</dt><dd>{liters(s.recordsLiters)}</dd></div>
              <div className="fuel-shift__total"><dt>Diferença</dt><dd>{pct(s.divergencePct)}</dd></div>
            </dl>
            <p className="tp-muted">
              {s.status === 'OPEN'
                ? 'A conferência sai quando o abastecedor fechar o turno com o encerrante.'
                : s.status === 'DIVERGENT'
                  ? `Acima da tolerância de ${FUEL_TOLERANCE_PCT.toLocaleString('pt-BR')}%. Confira as fotos dos abastecimentos abaixo: leitura digitada diferente do visor, carro trocado ou abastecimento sem registro.`
                  : `Dentro da tolerância de ${FUEL_TOLERANCE_PCT.toLocaleString('pt-BR')}%.`}
            </p>
          </section>

          <div className="tp-table-wrap">
            <table className="tp-table fuel-shift__records">
              <thead>
                <tr>
                  <th>Hora</th>
                  <th>Carro</th>
                  <th className="is-num">Hodômetro</th>
                  <th className="is-num">Bomba no início</th>
                  <th className="is-num">Bomba no fim</th>
                  <th className="is-num">Litros</th>
                  <th>Abastecedor</th>
                  <th aria-label="Fotos" />
                </tr>
              </thead>
              <tbody>
                {s.records.length === 0 && (
                  <tr><td colSpan={8} className="tp-muted">Nenhum abastecimento registrado neste turno.</td></tr>
                )}
                {s.records.map((r) => {
                  const fixed = r.corrected.vehicle || r.corrected.odometer || r.corrected.liters || r.corrected.pumpStart;
                  return (
                    <tr key={r.id}>
                      <td>{time(r.recordedAt)}</td>
                      <td>
                        <span className="fuel-shift__car">
                          <b><CarCode code={r.vehicleCode} /></b>
                          <span className="tp-muted">{carInfo(r.vehicleCode)}</span>
                        </span>
                      </td>
                      <td className="is-num">{km(r.odometerKm)}</td>
                      <td className="is-num">{hasReadings(r) ? `${reading(r.pumpStart)} L` : '—'}</td>
                      <td className="is-num">{hasReadings(r) ? `${reading(r.pumpEnd)} L` : '—'}</td>
                      <td className="is-num">
                        {recordLiters(r)}
                        {fixed && (
                          <span className="fuel-shift__fixed" title={fixedText(r)}>
                            <PencilLine size={13} aria-hidden /> digitado
                          </span>
                        )}
                      </td>
                      <td>{r.user}</td>
                      <td>
                        {(r.photos.bus || r.photos.odometer || r.photos.pump || r.photos.pumpStart) && (
                          <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" onClick={() => setPhotos(r)}>
                            <Camera size={14} aria-hidden /> Fotos
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

    </Drawer>
  );
}

function fixedText(r: FuelRecordRow): string {
  const parts = [
    r.corrected.vehicle && 'o carro',
    r.corrected.odometer && 'o hodômetro',
    r.corrected.pumpStart && 'a bomba no início',
    r.corrected.liters && (hasReadings(r) ? 'a bomba no fim' : 'os litros'),
  ].filter(Boolean);
  return `O abastecedor digitou ${parts.join(', ')}: a leitura da foto foi corrigida.`;
}

function PhotoLink({ onClick }: { onClick: () => void }) {
  return (
    <button type="button" className="fuel-shift__photo" onClick={onClick} aria-label="Ver a foto do visor">
      <Camera size={14} aria-hidden />
    </button>
  );
}

/** Foto protegida: busca com a sessão e mostra como imagem local. */
function FuelPhoto({ path, label, note }: { path: string; label: string; note?: string }) {
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let alive = true;
    let made: string | null = null;
    setUrl(null);
    setFailed(false);
    apiBlob(path)
      .then((blob) => {
        if (!alive) return;
        made = URL.createObjectURL(blob);
        setUrl(made);
      })
      .catch(() => alive && setFailed(true));
    return () => {
      alive = false;
      if (made) URL.revokeObjectURL(made);
    };
  }, [path]);
  return (
    <figure className="fuel-photo">
      <div className="fuel-photo__frame">
        {url ? <img src={url} alt={label} /> : failed ? <span className="tp-muted">Foto indisponível</span> : <BrandLoader />}
      </div>
      <figcaption>
        <b>{label}</b>
        {note && <span className="fuel-photo__note"><PencilLine size={12} aria-hidden /> {note}</span>}
      </figcaption>
    </figure>
  );
}
