import { useEffect, useMemo, useState } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { CalendarOff, Camera, CameraOff, PencilLine, TriangleAlert } from 'lucide-react';
import type { FuelPhotoKind, FuelRecordList, FuelRecordRow } from '@app/shared';
import { api, apiBlob } from '@/lib/api-client';
import { CollapsibleCard } from '@/components/ui/collapsible-card';
import { Drawer } from '@/components/ui/drawer';
import { Pager } from '@/components/ui/pager';
import { CarCode, useCarInfo, useCarLabel } from '@/components/ui/car-code';
import { FilterEmpty, FilterRow, FilterTools } from '@/components/ui/table-filters';
import { useTableFilters } from '@/lib/table-filters';
import { Kpi, KpiRow } from '@/components/ui/kpi-console';
import { RefreshVeil } from '@/components/ui/refresh-veil';
import { usePager } from '@/lib/pager';
import { SortTh, useSortState } from '@/components/ui/sort-th';
import { BrandLoader } from '@/components/brand/brand-loader';

/**
 * Abastecimentos do aplicativo: cada carro abastecido, como o abastecedor registrou no
 * celular (hodômetro, as duas leituras da bomba e os litros), com as quatro fotos para
 * conferir. O lápis marca o valor que a pessoa digitou no lugar da leitura da foto.
 */

const TZ = 'America/Sao_Paulo';
const day = (iso: string) => new Date(iso).toLocaleDateString('pt-BR', { timeZone: TZ, day: '2-digit', month: '2-digit', year: 'numeric' });
const time = (iso: string) => new Date(iso).toLocaleTimeString('pt-BR', { timeZone: TZ, hour: '2-digit', minute: '2-digit' });
const liters = (v: number) => `${v.toLocaleString('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 1 })} L`;
/** Leitura do visor da bomba: uma casa, ou duas quando o visor mostra centésimos (a conta fecha à vista). */
const reading = (v: number) => v.toLocaleString('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 2 });
/** Registro com as duas leituras (início e fim); o feito antes das duas fotos só tem os litros. */
const hasReadings = (r: FuelRecordRow): r is FuelRecordRow & { pumpStart: number; pumpEnd: number } => r.pumpStart != null && r.pumpEnd != null;
/** Litros de um abastecimento: com as duas leituras, nas mesmas casas delas, para a diferença fechar à vista. */
const recordLiters = (r: FuelRecordRow) => (hasReadings(r) ? `${reading(r.liters)} L` : liters(r.liters));
const km = (v: number) => `${v.toLocaleString('pt-BR')} km`;
const hasPhotos = (r: FuelRecordRow) => r.photos.bus || r.photos.odometer || r.photos.pumpStart || r.photos.pump;
/** A foto do fim mostra a leitura do fim; no registro só com os litros, mostra os litros. */
const typedEnd = (r: FuelRecordRow) => r.corrected.liters && hasReadings(r);
const typedLiters = (r: FuelRecordRow) => r.corrected.liters && !hasReadings(r);

type SortKey = 'when' | 'car' | 'who' | 'km' | 'liters';
const collator = new Intl.Collator('pt-BR', { numeric: true, sensitivity: 'base' });
/** Ordem da tabela. Empate (e hodômetro em branco, que vai para o fim) segue do mais recente para o mais antigo. */
function sortRecords(rows: readonly FuelRecordRow[], key: SortKey, dir: 'asc' | 'desc', carLabel: (code: string) => string): FuelRecordRow[] {
  const sign = dir === 'asc' ? 1 : -1;
  const recent = (a: FuelRecordRow, b: FuelRecordRow) => b.recordedAt.localeCompare(a.recordedAt);
  const by: Record<SortKey, (a: FuelRecordRow, b: FuelRecordRow) => number> = {
    when: (a, b) => sign * a.recordedAt.localeCompare(b.recordedAt),
    car: (a, b) => sign * collator.compare(carLabel(a.vehicleCode), carLabel(b.vehicleCode)),
    who: (a, b) => sign * collator.compare(a.user, b.user),
    km: (a, b) => (a.odometerKm == null || b.odometerKm == null ? Number(a.odometerKm == null) - Number(b.odometerKm == null) : sign * (a.odometerKm - b.odometerKm)),
    liters: (a, b) => sign * (a.liters - b.liters),
  };
  return [...rows].sort((a, b) => by[key](a, b) || recent(a, b));
}

export function FuelRecordsCard({ from, to }: { from: string; to: string }) {
  const carLabel = useCarLabel();
  const carInfo = useCarInfo();
  const [openId, setOpenId] = useState<string | null>(null);
  const { data, isPending, isError, isPlaceholderData } = useQuery({
    queryKey: ['fuel', 'records', from, to],
    queryFn: () => api.get<FuelRecordList>(`/fuel/records?from=${from}&to=${to}`),
    placeholderData: keepPreviousData,
  });
  const all = data?.records ?? [];
  const filters = useTableFilters(
    'consumo.fuelRecords',
    all,
    [
      // O período é o da página: aqui a busca é pelo dia ou pela hora, como a célula mostra.
      { key: 'when', kind: 'text', label: 'data e hora', get: (r) => `${day(r.recordedAt)} ${time(r.recordedAt)}`, placeholder: 'Dia ou hora' },
      { key: 'car', kind: 'text', label: 'carro', get: (r) => `${r.vehicleCode} ${carLabel(r.vehicleCode)} ${carInfo(r.vehicleCode)}`, placeholder: 'Prefixo, modelo' },
      { key: 'who', kind: 'select', label: 'quem abasteceu', get: (r) => r.user, all: 'Todos' },
      { key: 'km', kind: 'number', label: 'hodômetro', get: (r) => r.odometerKm },
      { key: 'start', kind: 'number', label: 'bomba no início', get: (r) => r.pumpStart },
      { key: 'end', kind: 'number', label: 'bomba no fim', get: (r) => r.pumpEnd },
      { key: 'liters', kind: 'number', label: 'litros', get: (r) => r.liters, placeholder: '>100' },
      { key: 'photos', kind: 'none' },
    ],
    { car: (r) => r.vehicleCode },
  );
  const [sort, toggleSort] = useSortState<SortKey>('consumo.fuelRecords.sort', { key: 'when', dir: 'desc' }, { when: 'desc', km: 'desc', liters: 'desc' });
  const sorted = useMemo(() => sortRecords(filters.rows, sort.key, sort.dir, carLabel), [filters.rows, sort.key, sort.dir, carLabel]);
  const pager = usePager('consumo.fuelRecords', sorted.length, `${filters.resetKey}|${from}|${to}|${sort.key}|${sort.dir}`);
  // Com filtro ligado, os indicadores acompanham a tabela: somam só o que está na lista.
  const totals = useMemo(
    () =>
      filters.active || !data
        ? {
            liters: Math.round(filters.rows.reduce((s, r) => s + r.liters, 0) * 100) / 100,
            records: filters.rows.length,
            vehicles: new Set(filters.rows.map((r) => r.vehicleId)).size,
          }
        : data.totals,
    [filters.active, filters.rows, data],
  );
  const scope = filters.active ? 'na lista filtrada' : 'abastecidos no período';
  const opened = all.find((r) => r.id === openId) ?? null;

  return (
    <CollapsibleCard
      id="consumo.fuelRecords"
      className="tp-card fuel-records"
      label="Abastecimentos do aplicativo"
      head={
        <div>
          <h3>Abastecimentos do aplicativo</h3>
          <span className="chart__hint">cada carro abastecido, como foi registrado no celular, com as fotos para conferir</span>
        </div>
      }
    >
      {isPending ? (
        <div className="fuel-records__loading"><BrandLoader label="Carregando os abastecimentos" /></div>
      ) : isError && !data ? (
        <div className="tp-table__empty cons-empty">
          <TriangleAlert size={28} aria-hidden />
          <b>Não foi possível carregar os abastecimentos</b>
          <span>Tente de novo em instantes.</span>
        </div>
      ) : (
        <RefreshVeil active={isPlaceholderData} label="Carregando os abastecimentos">
          {all.length === 0 ? (
            <div className="tp-table__empty cons-empty">
              <CalendarOff size={28} aria-hidden />
              <b>Sem dados para este período</b>
              <span>Os abastecimentos chegam pelo aplicativo, assim que o celular tem sinal.</span>
            </div>
          ) : (
            <>
              <KpiRow label="Totais dos abastecimentos do aplicativo" className="fuel-records__kpis">
                <Kpi name="Litros" value={liters(totals.liters).replace(/\s*L$/, '')} unit="L" reading={scope} />
                <Kpi
                  name="Abastecimentos"
                  value={totals.records}
                  reading={filters.active ? `de ${filters.total.toLocaleString('pt-BR')} no período` : 'registrados pelo aplicativo'}
                />
                <Kpi name="Carros" value={totals.vehicles} reading={scope} />
              </KpiRow>
              <div className="fuel-records__tools">
                <span className="fuel-records__legend">
                  <PencilLine size={14} aria-hidden /> valor digitado no lugar da leitura da foto
                </span>
                <FilterTools filters={filters} />
              </div>
              <div className="tp-table-wrap">
                <table className="tp-table tp-table--filters fuel-records__table">
                  <thead>
                    <tr>
                      <SortTh col="when" sort={sort} onSort={toggleSort}>
                        Data e hora
                      </SortTh>
                      <SortTh col="car" sort={sort} onSort={toggleSort}>
                        Carro
                      </SortTh>
                      <SortTh col="who" sort={sort} onSort={toggleSort}>
                        Quem abasteceu
                      </SortTh>
                      <SortTh col="km" sort={sort} onSort={toggleSort} className="is-num">
                        Hodômetro
                      </SortTh>
                      <th className="is-num">Bomba no início</th>
                      <th className="is-num">Bomba no fim</th>
                      <SortTh col="liters" sort={sort} onSort={toggleSort} className="is-num">
                        Litros
                      </SortTh>
                      <th>Fotos</th>
                    </tr>
                    <FilterRow filters={filters} />
                  </thead>
                  <tbody>
                    <FilterEmpty filters={filters} colSpan={8}>Nenhum abastecimento com esses filtros.</FilterEmpty>
                    {pager.slice(sorted).map((r) => (
                      <tr key={r.id}>
                        <td>
                          <span className="fuel-records__two">
                            <b>{day(r.recordedAt)}</b>
                            <span className="tp-muted">{time(r.recordedAt)}</span>
                          </span>
                        </td>
                        <td>
                          <span className="fuel-records__two">
                            <b className="fuel-records__car">
                              <CarCode code={r.vehicleCode} />
                              {r.corrected.vehicle && <Typed what="Carro" />}
                            </b>
                            <span className="tp-muted">{carInfo(r.vehicleCode)}</span>
                          </span>
                        </td>
                        <td className="fuel-records__who" title={r.user}>
                          {r.user}
                        </td>
                        <td className="is-num">
                          {r.corrected.odometer && <Typed what="Hodômetro" />}
                          {r.odometerKm == null ? '—' : km(r.odometerKm)}
                        </td>
                        <td className="is-num">
                          {r.corrected.pumpStart && <Typed what="Bomba no início" />}
                          {hasReadings(r) ? `${reading(r.pumpStart)} L` : '—'}
                        </td>
                        <td className="is-num">
                          {typedEnd(r) && <Typed what="Bomba no fim" />}
                          {hasReadings(r) ? `${reading(r.pumpEnd)} L` : '—'}
                        </td>
                        <td className="is-num fuel-records__liters">
                          {typedLiters(r) && <Typed what="Litros" />}
                          {recordLiters(r)}
                        </td>
                        <td>
                          {hasPhotos(r) ? (
                            <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" onClick={() => setOpenId(r.id)}>
                              <Camera size={14} aria-hidden /> Fotos
                            </button>
                          ) : (
                            <span className="tp-muted">Sem foto</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <Pager pager={pager} label="abastecimentos" />
              </div>
            </>
          )}
        </RefreshVeil>
      )}
      <RecordDrawer record={opened} onClose={() => setOpenId(null)} />
    </CollapsibleCard>
  );
}

/** Marca do valor digitado: o lápis fica antes do número, para as casas continuarem alinhadas. */
function Typed({ what }: { what: string }) {
  return (
    <span className="fuel-records__typed" role="img" aria-label={`${what}: valor digitado no lugar da leitura da foto`}>
      <PencilLine size={13} aria-hidden />
    </span>
  );
}

/** As fotos de um abastecimento, ampliadas, na ordem em que foram tiradas. */
function RecordDrawer({ record, onClose }: { record: FuelRecordRow | null; onClose: () => void }) {
  const carLabel = useCarLabel();
  const carInfo = useCarInfo();
  // O painel fecha com animação: o último registro aberto continua desenhado até ele sumir.
  const [shown, setShown] = useState<FuelRecordRow | null>(record);
  useEffect(() => {
    if (record) setShown(record);
  }, [record]);
  const r = record ?? shown;
  const slots: { kind: FuelPhotoKind; label: string; value: string; note?: string }[] = r
    ? [
        { kind: 'bus', label: 'Ônibus', value: carLabel(r.vehicleCode), note: r.corrected.vehicle ? 'carro digitado' : undefined },
        {
          kind: 'odometer',
          label: 'Hodômetro',
          value: r.odometerKm == null ? 'sem km' : km(r.odometerKm),
          note: r.corrected.odometer ? 'km digitado' : undefined,
        },
        {
          kind: 'pumpStart',
          label: 'Bomba no início',
          value: hasReadings(r) ? `${reading(r.pumpStart)} L` : 'sem leitura',
          note: r.corrected.pumpStart ? 'leitura digitada' : undefined,
        },
        {
          kind: 'pump',
          label: 'Bomba no fim',
          value: hasReadings(r) ? `${reading(r.pumpEnd)} L` : liters(r.liters),
          note: r.corrected.liters ? (hasReadings(r) ? 'leitura digitada' : 'litros digitados') : undefined,
        },
      ]
    : [];
  return (
    <Drawer
      open={Boolean(record)}
      onClose={onClose}
      wide
      eyebrow="Abastecimento do aplicativo"
      title={r ? `Carro ${carLabel(r.vehicleCode)}` : 'Abastecimento'}
      description={r ? [carInfo(r.vehicleCode), `${day(r.recordedAt)} às ${time(r.recordedAt)}`, r.user].filter(Boolean).join(' · ') : undefined}
    >
      {r && (
        <div className="fuel-record">
          <p className="fuel-record__math">
            {hasReadings(r) ? (
              <>
                Bomba no fim {reading(r.pumpEnd)} − bomba no início {reading(r.pumpStart)} = <b>{reading(r.liters)} L</b>
              </>
            ) : (
              <>
                Abastecido: <b>{liters(r.liters)}</b>
              </>
            )}
          </p>
          <div className="fuel-photos">
            {slots.map((s) => (
              <FuelPhoto key={`${r.id}-${s.kind}`} path={r.photos[s.kind] ? `/fuel/photos/${s.kind}/${r.id}` : null} label={s.label} value={s.value} note={s.note} />
            ))}
          </div>
        </div>
      )}
    </Drawer>
  );
}

/** Foto protegida: busca com a sessão e mostra como imagem local. Sem foto, o quadro fica no lugar. */
function FuelPhoto({ path, label, value, note }: { path: string | null; label: string; value: string; note?: string }) {
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let alive = true;
    let made: string | null = null;
    setUrl(null);
    setFailed(false);
    if (!path) return;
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
        {url ? (
          <img src={url} alt={`${label}: ${value}`} />
        ) : !path || failed ? (
          <span className="fuel-photo__none">
            <CameraOff size={22} aria-hidden />
            {path ? 'Foto indisponível' : 'Sem foto'}
          </span>
        ) : (
          <BrandLoader />
        )}
      </div>
      <figcaption>
        <span className="fuel-photo__label">{label}</span>
        <b>{value}</b>
        {note && (
          <span className="fuel-photo__note">
            <PencilLine size={12} aria-hidden /> {note}
          </span>
        )}
      </figcaption>
    </figure>
  );
}
