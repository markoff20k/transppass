import { usePageHeader } from '@/components/shell/page-header.context';
import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CalendarDays } from 'lucide-react';
import {
  classifyOdometerDelta,
  KmSource,
  OdometerStatus,
  type OdometerBatchResult,
  type Paginated,
  type Vehicle,
} from '@app/shared';
import { ApiError, api } from '@/lib/api-client';
import { todayLocalIso } from '@/lib/format';
import { BrandLoader } from '@/components/brand/brand-loader';
import { Pager } from '@/components/ui/pager';
import { CarCode } from '@/components/ui/car-code';
import { usePager } from '@/lib/pager';
import { FilterEmpty, FilterRow, FilterTools } from '@/components/ui/table-filters';
import { useTableFilters } from '@/lib/table-filters';
import { Kpi, KpiRow } from '@/components/ui/kpi-console';

/**
 * RF-14 — lançamento diário de km da frota diesel, em lote.
 *
 * O PRD trata a disciplina desse lançamento como o principal risco do R0, então
 * a tela valida o delta enquanto o operador digita, com exatamente o mesmo
 * critério que a API vai aplicar — o erro aparece antes do envio, não depois.
 */
export function OdometerEntryPage() {
  usePageHeader({ eyebrow: 'Gestão', title: 'Lançamento de km', description: 'Leitura diária da frota diesel, validada na origem.' });

  const queryClient = useQueryClient();
  const [readAt, setReadAt] = useState(() => todayLocalIso());
  const [values, setValues] = useState<Record<string, string>>({});
  const [result, setResult] = useState<OdometerBatchResult | null>(null);

  // Só carros de lançamento manual: eBUS chega por telemetria (RF-15).
  const { data, isPending } = useQuery({
    queryKey: ['vehicles', 'manual-km'],
    queryFn: () =>
      api.get<Paginated<Vehicle>>('/vehicles?perPage=500&onlyActive=true'),
  });

  const vehicles = useMemo(
    () => (data?.data ?? []).filter((v) => v.kmSource === KmSource.MANUAL),
    [data],
  );

  const entries = useMemo(
    () =>
      vehicles
        .map((v) => ({ vehicle: v, raw: values[v.id]?.trim() ?? '' }))
        .filter((e) => e.raw !== '')
        .map((e) => {
          const rawKm = Number(e.raw);
          const adjusted = rawKm + e.vehicle.odometerOffset;
          const deltaKm = e.vehicle.currentKm > 0 ? adjusted - e.vehicle.currentKm : null;
          return { ...e, rawKm, deltaKm, ...classifyOdometerDelta(deltaKm) };
        }),
    [vehicles, values],
  );

  const blocking = entries.filter((e) => e.status === OdometerStatus.REJECTED);
  const suspect = entries.filter((e) => e.status === OdometerStatus.SUSPECT);
  const pending = vehicles.length - entries.length;

  const mutation = useMutation({
    meta: {
      success: (_d: unknown, v: unknown) => {
        const n = (v as { entries?: unknown[] } | undefined)?.entries?.length ?? 0;
        return n === 1 ? '1 leitura de km lançada' : `${n} leituras de km lançadas`;
      },
    },
    mutationFn: (payload: { entries: { vehicleId: string; rawKm: number; readAt: string }[] }) =>
      api.post<OdometerBatchResult>('/odometer/batch', payload),
    onSuccess: (res) => {
      setResult(res);
      setValues({});
      void queryClient.invalidateQueries({ queryKey: ['fleet-panel'] });
      void queryClient.invalidateQueries({ queryKey: ['vehicles'] });
    },
  });

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    setResult(null);
    mutation.mutate({
      entries: entries.map((entry) => ({
        vehicleId: entry.vehicle.id,
        rawKm: entry.rawKm,
        readAt: new Date(`${readAt}T12:00:00`).toISOString(),
      })),
    });
  };

  // Filtros por coluna, salvos na conta. O que foi digitado fica em `values`, por carro: esconder a linha
  // não apaga a leitura, e o envio leva todas. A coluna da leitura fica sem filtro para ninguém digitar o km no lugar errado.
  const entryById = useMemo(() => new Map(entries.map((e) => [e.vehicle.id, e])), [entries]);
  const filters = useTableFilters('km-lancamento', vehicles, [
    // A placa não aparece na lista (só na ficha do carro), mas continua valendo na busca.
    { key: 'code', kind: 'text', label: 'prefixo', get: (v) => `${v.code} ${v.ccoPrefix ?? ''} ${v.plate}`, placeholder: 'Prefixo, placa' },
    { key: 'currentKm', kind: 'number', label: 'km anterior', get: (v) => (v.currentKm > 0 ? v.currentKm : null) },
    { key: 'reading', kind: 'none' },
    { key: 'delta', kind: 'number', label: 'km rodado', get: (v) => entryById.get(v.id)?.deltaKm },
    { key: 'validation', kind: 'select', label: 'validação', get: (v) => validationLabel(entryById.get(v.id)?.status), options: VALIDATION_LABELS, all: 'Todas' },
  ], { car: (v) => v.code });
  // A linha em digitação fica na tela mesmo quando deixa de passar no filtro: o campo não some no meio da leitura.
  const [editingId, setEditingId] = useState<string | null>(null);
  const passing = new Set(filters.rows);
  const shown = vehicles.filter((v) => passing.has(v) || v.id === editingId);
  const pager = usePager('km-lancamento', shown.length, filters.resetKey);
  // Os indicadores de suspeita e recusa ligam e desligam o filtro da coluna Validação.
  const validationFilter = filters.values.validation ?? '';
  const toggleValidation = (label: string) => (validationFilter === label ? filters.set('validation', '') : filters.only('validation', label));
  const readings = (n: number) => (n === 1 ? 'Ver a leitura' : `Ver as ${n.toLocaleString('pt-BR')} leituras`);

  if (isPending) return <BrandLoader size={44} label="Carregando frota" />;

  return (
    <form onSubmit={submit} className="tp-stack">
      <KpiRow label="Indicadores do lançamento de km">
        <Kpi name="Carros a lançar" value={vehicles.length} reading="frota com km manual" readingExtra=" · elétricos vêm por telemetria" />
        <Kpi
          name="Preenchidos"
          value={entries.length}
          unit={`de ${vehicles.length.toLocaleString('pt-BR')}`}
          tone={pending === 0 && vehicles.length > 0 ? 'good' : 'neutral'}
          gauge={{ value: entries.length, total: vehicles.length }}
          reading={pending === 0 ? 'dia completo' : `${pending} ainda sem leitura`}
        />
        <Kpi
          name="Com suspeita"
          value={suspect.length}
          tone="warn"
          reading="km rodado fora da média"
          readingExtra=" · entra marcado"
          action={suspect.length > 0 || validationFilter === VALIDATION_LABELS[2] ? { label: readings(suspect.length), short: 'Ver', onClick: () => toggleValidation(VALIDATION_LABELS[2]) } : undefined}
          selected={suspect.length > 0 || validationFilter === VALIDATION_LABELS[2] ? validationFilter === VALIDATION_LABELS[2] : undefined}
        />
        <Kpi
          name="Recusadas"
          value={blocking.length}
          tone="danger"
          reading="km menor que o anterior"
          readingExtra=" ou salto impossível"
          action={blocking.length > 0 || validationFilter === VALIDATION_LABELS[3] ? { label: readings(blocking.length), short: 'Ver', onClick: () => toggleValidation(VALIDATION_LABELS[3]) } : undefined}
          selected={blocking.length > 0 || validationFilter === VALIDATION_LABELS[3] ? validationFilter === VALIDATION_LABELS[3] : undefined}
        />
      </KpiRow>

      <section className="tp-card">
        <div className="tp-card__head">
          <div>
            <h3>Leitura do dia</h3>
            <span className="chart__hint">a leitura é conferida enquanto você digita, com a mesma regra usada ao enviar</span>
          </div>
          <FilterTools filters={filters} />
          <label className="km-date">
            <CalendarDays size={15} aria-hidden />
            <span>Data da leitura</span>
            <input
              type="date"
              className="tp-input"
              value={readAt}
              max={todayLocalIso()}
              onChange={(e) => setReadAt(e.target.value)}
              required
            />
          </label>
        </div>

        {vehicles.length === 0 && (
          <div className="tp-table__empty">
            Nenhum carro com fonte de km manual. Os elétricos são lidos por telemetria.
          </div>
        )}

        {vehicles.length > 0 && (
          <div className="tp-table-wrap">
            <table className="tp-table km-table tp-table--filters">
              {/* Enter no filtro não envia o formulário: só a leitura lança. */}
              <thead onKeyDown={(e) => e.key === 'Enter' && e.preventDefault()}>
                <tr>
                  <th>Prefixo</th>
                  <th className="is-num">Km anterior</th>
                  <th className="is-num">Leitura do odômetro</th>
                  <th className="is-num">Km rodado</th>
                  <th>Validação</th>
                </tr>
                <FilterRow filters={filters} />
              </thead>
              <tbody>
                {shown.length === 0 && <FilterEmpty filters={filters} colSpan={5}>Nenhum carro com esses filtros.</FilterEmpty>}
                {pager.slice(shown).map((vehicle) => {
                  const entry = entries.find((e) => e.vehicle.id === vehicle.id);
                  const tone =
                    entry?.status === OdometerStatus.REJECTED
                      ? 'danger'
                      : entry?.status === OdometerStatus.SUSPECT
                        ? 'warning'
                        : entry
                          ? 'success'
                          : null;
                  return (
                    <tr
                      key={vehicle.id}
                      className={tone === 'danger' ? 'is-danger' : tone === 'warning' ? 'is-warning' : undefined}
                    >
                      <td className="is-strong"><CarCode code={vehicle.code} prefix={vehicle.ccoPrefix} /></td>
                      <td className="is-num">
                        {vehicle.currentKm > 0 ? vehicle.currentKm.toLocaleString('pt-BR') : '—'}
                      </td>
                      <td className="is-num">
                        <input
                          type="number"
                          inputMode="numeric"
                          min={0}
                          className="tp-input km-input"
                          aria-label={`Leitura do odômetro do carro ${vehicle.ccoPrefix ?? vehicle.code}`}
                          value={values[vehicle.id] ?? ''}
                          onChange={(e) =>
                            setValues((prev) => ({ ...prev, [vehicle.id]: e.target.value }))
                          }
                          onFocus={() => setEditingId(vehicle.id)}
                          onBlur={() => setEditingId(null)}
                          placeholder="—"
                        />
                      </td>
                      <td className="is-num">
                        {entry?.deltaKm === null || entry?.deltaKm === undefined ? (
                          <span className="tp-muted">—</span>
                        ) : (
                          <b>{entry.deltaKm > 0 ? '+' : ''}{entry.deltaKm.toLocaleString('pt-BR')} km</b>
                        )}
                      </td>
                      <td className="validation">
                        {tone === 'success' && <span className="tp-badge tp-badge--success">{VALIDATION_LABELS[1]}</span>}
                        {tone === 'warning' && <span className="tp-badge tp-badge--warning">{VALIDATION_LABELS[2]}</span>}
                        {tone === 'danger' && <span className="tp-badge tp-badge--danger">{VALIDATION_LABELS[3]}</span>}
                        {entry?.message && <span className="validation__text">{entry.message}</span>}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            <Pager pager={pager} label="carros" />
          </div>
        )}

        {mutation.isError && (
          <p className="tp-error">
            {mutation.error instanceof ApiError
              ? mutation.error.message
              : 'Não foi possível enviar os lançamentos. Tente novamente.'}
          </p>
        )}

        {result && (
          <div className="tp-alert tp-alert--info">
            <strong>
              {result.accepted} {result.accepted === 1 ? 'leitura aceita' : 'leituras aceitas'}, {result.suspect} com suspeita,{' '}
              {result.rejected} {result.rejected === 1 ? 'recusada' : 'recusadas'}.
            </strong>
            <ul>
              {result.items
                .filter((i) => i.message)
                .map((i) => (
                  <li key={i.vehicleId}>
                    <b><CarCode code={i.vehicleCode} /></b>: {i.message}
                  </li>
                ))}
            </ul>
          </div>
        )}

        <div className="tp-card__foot">
          <span className={blocking.length > 0 ? 'tp-error' : 'tp-muted'}>
            {blocking.length > 0
              ? blocking.length === 1
                ? '1 leitura será recusada: corrija antes de enviar.'
                : `${blocking.length} leituras serão recusadas: corrija antes de enviar.`
              : entries.length === 0
                ? 'Digite a leitura de pelo menos um carro.'
                : `${entries.length} de ${vehicles.length} carros preenchidos.`}
          </span>
          <button type="submit" className="tp-btn tp-btn--primary" disabled={entries.length === 0 || mutation.isPending}>
            {mutation.isPending ? 'Enviando' : entries.length === 1 ? 'Lançar 1 leitura' : `Lançar ${entries.length} leituras`}
          </button>
        </div>
      </section>
    </form>
  );
}

/** Rótulos da coluna Validação, na ordem do filtro; carro sem leitura digitada não tem selo. */
const VALIDATION_LABELS = ['sem leitura', 'ok', 'suspeita', 'recusada'] as const;
function validationLabel(status: OdometerStatus | undefined): string {
  if (status === undefined) return VALIDATION_LABELS[0];
  if (status === OdometerStatus.REJECTED) return VALIDATION_LABELS[3];
  return status === OdometerStatus.SUSPECT ? VALIDATION_LABELS[2] : VALIDATION_LABELS[1];
}
