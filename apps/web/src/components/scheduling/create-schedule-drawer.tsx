import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import {
  SCHEDULE_TZ,
  scheduleDay,
  scheduleStartInstant,
  scheduleStartTime,
  type BacklogItemRow,
  type CreateScheduleInput,
  type KmTimelineRow,
  type PlanPackageRow,
  type ScheduleDetail,
  type WhatIfRequest,
} from '@app/shared';
import { ApiError, api } from '@/lib/api-client';
import { formatDate, formatNumber } from '@/lib/format';
import { Drawer } from '@/components/ui/drawer';
import { MissingHint } from '@/components/ui/missing-hint';
import { useRequired } from '@/lib/required';
import { VehiclePicker, type PickerVehicle } from '@/components/ui/vehicle-picker';
import { StepsTip } from '@/components/scheduling/steps-tip';
import { ScheduleWhatIf, stopHours } from '@/components/scheduling/schedule-what-if';
import { AFTER_PULL_OUT, brtIso, releaseLine } from '@/components/simulations';

/**
 * Parada já escolhida por quem abre o painel de fora da Preventiva (a lista de
 * carros do burndown): carro, pacote e km da janela vêm preenchidos e seguem
 * editáveis. A data é opcional: sem ela, o PCM escolhe.
 */
export interface ScheduleSeed {
  vehicleId: string;
  packageId: string | null;
  targetKm: number | null;
  /** Dia sugerido, "AAAA-MM-DD" ou ISO. */
  plannedDate?: string | null;
}

/** A janela já chegou (km no gatilho ou depois dele): não há data projetada. */
const arrivedRow = (row: KmTimelineRow) => row.kmToWindow !== null && row.kmToWindow < 0;

/** O próximo dia de trabalho no calendário de São Paulo (amanhã; domingo passa para segunda), "AAAA-MM-DD". */
function nextWorkday(): string {
  // Hoje em São Paulo, como data UTC pura: as contas de dia não dependem do fuso do aparelho.
  const d = new Date(`${new Date().toLocaleDateString('sv-SE', { timeZone: SCHEDULE_TZ })}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  if (d.getUTCDay() === 0) d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

/** O dia (AAAA-MM-DD, São Paulo) de um valor "AAAA-MM-DD" ou ISO. */
const dayOf = (value: string | null | undefined): string => (value ? scheduleDay(value) : '');
/** A hora de início que o valor já traz (Brasília); só a data, a hora padrão depois da saída. */
const timeOf = (value: string | null | undefined): string => (value ? scheduleStartTime(value) : null) ?? AFTER_PULL_OUT;

/** O dia sugerido para a parada: o dia em que o carro chega à janela; com a janela já chegada, o próximo dia de trabalho. */
const suggestedDate = (row: KmTimelineRow): string | null => row.projectedWindowDate ?? (arrivedRow(row) ? nextWorkday() : null);

const seedOfRow = (row: KmTimelineRow): ScheduleSeed => ({
  vehicleId: row.vehicleId,
  packageId: row.nextPackageId,
  targetKm: row.nextWindowKm,
  // Só o dia: a data projetada é um instante (agora + dias), e a hora dela não é hora de início.
  plannedDate: dayOf(suggestedDate(row)) || null,
});

/** Quantos dígitos existem em `text` antes da posição `pos`. */
const digitsBefore = (text: string, pos: number) => text.slice(0, pos).replace(/\D/g, '').length;
/** A posição em `text` logo depois do dígito de número `count`. */
const posAfterDigits = (text: string, count: number) => {
  if (count <= 0) return 0;
  let seen = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (/\d/.test(text[i]!) && (seen += 1) === count) return i + 1;
  }
  return text.length;
};

/**
 * Km com separador de milhar. O valor guardado são só os dígitos; o campo mostra
 * "1.007.196". O cursor fica no dígito em que estava: sem isso, toda edição no
 * meio do número que muda a pontuação joga o cursor para o fim. Apagar o ponto
 * apaga o dígito ao lado dele.
 */
function KmInput({ id, value, onChange }: { id: string; value: string; onChange: (digits: string) => void }) {
  const ref = useRef<HTMLInputElement>(null);
  const [caret, setCaret] = useState<{ digits: number } | null>(null);
  const shown = value ? formatNumber(Number(value)) : '';
  useLayoutEffect(() => {
    const el = ref.current;
    if (!caret || !el || document.activeElement !== el) return;
    if (el.value !== shown) el.value = shown;
    const pos = posAfterDigits(shown, caret.digits);
    el.setSelectionRange(pos, pos);
  }, [caret, shown]);
  return (
    <input
      ref={ref}
      id={id}
      className="tp-input tp-input--num"
      type="text"
      inputMode="numeric"
      autoComplete="off"
      value={shown}
      onChange={(e) => {
        const el = e.target;
        let digits = el.value.replace(/\D/g, '');
        let before = digitsBefore(el.value, el.selectionStart ?? el.value.length);
        const kind = (e.nativeEvent as InputEvent).inputType;
        if (digits === value && kind === 'deleteContentBackward' && before > 0) {
          digits = digits.slice(0, before - 1) + digits.slice(before);
          before -= 1;
        } else if (digits === value && kind === 'deleteContentForward') {
          digits = digits.slice(0, before) + digits.slice(before + 1);
        }
        const zeros = digits.length - digits.replace(/^0+(?=\d)/, '').length;
        digits = digits.slice(zeros, zeros + 9);
        onChange(digits);
        setCaret({ digits: Math.min(Math.max(before - zeros, 0), digits.length) });
      }}
    />
  );
}

/**
 * Programar parada preventiva (POST /scheduling): escopo = pacote vigente +
 * backlog do carro. Abre vazio, pela linha do tempo da Preventiva (`row`) ou
 * com a parada já escolhida (`seed`).
 */
export function CreateScheduleDrawer({
  open,
  row,
  seed,
  onClose,
  onCreated,
}: {
  open: boolean;
  row?: KmTimelineRow;
  seed?: ScheduleSeed;
  onClose: () => void;
  onCreated: (id: string) => void;
}) {
  const init = seed ?? (row ? seedOfRow(row) : undefined);
  // A linha do tempo vale por carro; a parada escolhida de fora, por carro, pacote e km (duas janelas do mesmo carro são paradas diferentes).
  const initKey = seed ? `${seed.vehicleId}|${seed.packageId ?? ''}|${seed.targetKm ?? ''}` : row?.vehicleId;
  const [vehicleId, setVehicleId] = useState(init?.vehicleId ?? '');
  const [packageId, setPackageId] = useState(init?.packageId ?? '');
  const [targetKm, setTargetKm] = useState(init?.targetKm ? String(init.targetKm) : '');
  const [plannedDate, setPlannedDate] = useState(dayOf(init?.plannedDate));
  // Hora de início da parada (Brasília); vai junto com o dia em plannedDate.
  const [startTime, setStartTime] = useState(timeOf(init?.plannedDate));
  const [backlogIds, setBacklogIds] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);

  // Ao abrir para um carro da linha do tempo, os campos vêm preenchidos.
  const [seededFor, setSeededFor] = useState<string | undefined>();
  if (init && seededFor !== initKey) {
    setSeededFor(initKey);
    setVehicleId(init.vehicleId);
    setPackageId(init.packageId ?? '');
    setTargetKm(init.targetKm ? String(init.targetKm) : '');
    setPlannedDate(dayOf(init.plannedDate));
    setStartTime(timeOf(init.plannedDate));
    setBacklogIds([]);
  }

  const timeline = useQuery({ queryKey: ['scheduling', 'timeline'], queryFn: () => api.get<KmTimelineRow[]>('/scheduling/timeline'), enabled: open });
  const packages = useQuery({ queryKey: ['scheduling', 'packages'], queryFn: () => api.get<PlanPackageRow[]>('/scheduling/packages'), enabled: open });
  const backlog = useQuery({ queryKey: ['scheduling', 'backlog', vehicleId], queryFn: () => api.get<BacklogItemRow[]>(`/scheduling/backlog/${vehicleId}`), enabled: open && Boolean(vehicleId) });

  const vehicle = (timeline.data ?? []).find((r) => r.vehicleId === vehicleId);
  // A grade oferece os carros sem parada em aberto (e o carro já escolhido, para ele aparecer no campo).
  const pickable = useMemo<PickerVehicle[]>(
    () =>
      (timeline.data ?? [])
        .filter((r) => !r.scheduleId || r.vehicleId === vehicleId)
        .map((r) => ({ id: r.vehicleId, code: r.vehicleCode, plate: r.vehiclePlate, model: r.vehicleModel })),
    [timeline.data, vehicleId],
  );
  // Só os pacotes do plano que vale para o carro (modelo e tecnologia, inclusive os por tempo); sem plano para o modelo, os da tecnologia, com o aviso.
  const noPlan = Boolean(vehicle && !vehicle.planId);
  const pkgs = (packages.data ?? []).filter((p) => !vehicle || (noPlan ? p.technology === vehicle.technology : p.planId === vehicle.planId));
  const pkg = pkgs.find((p) => p.id === packageId);
  const req = useRequired([
    { id: 'sc-vehicle', label: 'Carro', ok: Boolean(vehicleId) },
    { id: 'sc-pkg', label: 'Pacote do plano vigente', ok: Boolean(packageId) },
    { id: 'sc-km', label: 'Km da janela', ok: Boolean(targetKm) },
    { id: 'sc-time', label: 'A partir de', ok: !plannedDate || Boolean(startTime) },
  ]);

  // O que muda no mês da parada: o carro segurado para preventiva a partir do dia e da hora, pela duração do pacote.
  const whatIf = useMemo<WhatIfRequest | null>(
    () =>
      vehicleId && plannedDate && startTime
        ? {
            month: plannedDate.slice(0, 7),
            actions: [{ kind: 'HOLD', vehicleIds: [vehicleId], stop: 'PREVENTIVE', start: brtIso(plannedDate, startTime), durationHours: stopHours(pkg?.estimatedMinutes) }],
          }
        : null,
    [vehicleId, plannedDate, startTime, pkg?.estimatedMinutes],
  );

  const mutation = useMutation({
    meta: { success: 'Parada preventiva programada' },
    mutationFn: (body: CreateScheduleInput) => api.post<ScheduleDetail>('/scheduling', body),
    onSuccess: (d) => {
      setError(null);
      onCreated(d.id);
    },
    onError: (err) => setError(err instanceof ApiError ? err.message : 'Não foi possível programar a parada. Tente novamente.'),
  });

  return (
    <Drawer
      open={open}
      onClose={onClose}
      eyebrow="Nova parada preventiva"
      title="Programar parada"
      className="sc-drawer"
      description="A parada leva o pacote vigente e as pendências do carro. O carro só sai da escala com kit e equipe confirmados."
      footer={
        <>
          <MissingHint req={req} />
          <button type="button" className="tp-btn tp-btn--ghost" onClick={onClose}>Cancelar</button>
          <button
            type="button"
            className="tp-btn tp-btn--primary"
            disabled={!req.complete || mutation.isPending}
            onClick={() => {
              setError(null);
              mutation.mutate({
                vehicleId,
                packageId,
                targetKm: Number(targetKm),
                // Dia e hora de Brasília: a parada começa "a partir de" (a hora vale para a Preventiva e para a simulação).
                plannedDate: plannedDate ? new Date(scheduleStartInstant(plannedDate, startTime || AFTER_PULL_OUT)) : undefined,
                backlogItemIds: backlogIds,
              });
            }}
          >
            {mutation.isPending ? 'Programando' : 'Programar'}
          </button>
        </>
      }
    >
      {/* Duas colunas: à esquerda o carro e a parada (pacote, km, dia e hora); à direita o que muda no mês e as
          pendências que entram na parada. A janela cabe sem rolar; com muitas pendências, só a lista delas rola. */}
      <div className="sc-split">
        <div className="sc-col">
          <div className="tp-field" {...req.mark('sc-vehicle')}>
            <label className="tp-label" htmlFor="sc-vehicle">Carro <span className="tp-label__required">obrigatório</span></label>
            <VehiclePicker
              id="sc-vehicle"
              vehicles={pickable}
              value={vehicleId}
              onChange={(id) => {
                setVehicleId(id);
                setBacklogIds([]);
                const r = (timeline.data ?? []).find((x) => x.vehicleId === id);
                if (r) {
                  setPackageId(r.nextPackageId ?? '');
                  setTargetKm(r.nextWindowKm ? String(r.nextWindowKm) : '');
                  setPlannedDate(dayOf(suggestedDate(r)));
                }
              }}
            />
          </div>

          {vehicle && (
            <dl className="tp-facts">
              <div><dt>Km atual</dt><dd>{formatNumber(vehicle.currentKm)}</dd></div>
              <div><dt>Projetado hoje</dt><dd>{vehicle.projectedKm === null ? '—' : formatNumber(vehicle.projectedKm)}</dd></div>
              <div><dt>Média diária</dt><dd>{vehicle.avgDailyKm === null ? '—' : `${formatNumber(vehicle.avgDailyKm)} km`}</dd></div>
              <div><dt>Chega à janela</dt><dd>{arrivedRow(vehicle) ? 'já chegou' : vehicle.projectedWindowDate ? `${formatDate(vehicle.projectedWindowDate)} (${vehicle.daysToWindow}d)` : '—'}</dd></div>
            </dl>
          )}

          <div className="tp-facts sc-fields">
            <div className="tp-field is-full" {...req.mark('sc-pkg')}>
              <label className="tp-label" htmlFor="sc-pkg">Pacote do plano vigente <span className="tp-label__required">obrigatório</span></label>
              <select id="sc-pkg" className="tp-select" value={packageId} onChange={(e) => setPackageId(e.target.value)}>
                <option value="">Selecione</option>
                {pkgs.map((p) => (
                  <option key={p.id} value={p.id}>{p.name} · {p.planName} v{p.planVersion}{p.controlledDocument ? ` · ${p.controlledDocument}` : ''}</option>
                ))}
              </select>
              {noPlan && (
                <span className="tp-help">
                  Nenhum plano preventivo vigente para o modelo {vehicle?.vehicleModel ?? 'deste carro'}: escolha o pacote, ou cadastre o plano em Planos preventivos.
                </span>
              )}
              {pkg && <span className="tp-help"><StepsTip packageId={pkg.id} tasks={pkg.taskCount} minutes={pkg.estimatedMinutes} suffix=" de execução" />{pkg.kitName ? ` · kit ${pkg.kitName}` : ''} · tolerância {pkg.toleranceBelowKm !== null && pkg.toleranceBelowKm !== pkg.toleranceKm ? `−${formatNumber(pkg.toleranceBelowKm)} / +${formatNumber(pkg.toleranceKm)}` : `±${formatNumber(pkg.toleranceKm)}`} km</span>}
            </div>
            <div className="tp-field" {...req.mark('sc-km')}>
              <label className="tp-label" htmlFor="sc-km">Km da janela <span className="tp-label__required">obrigatório</span></label>
              <KmInput id="sc-km" value={targetKm} onChange={setTargetKm} />
            </div>
            <div className="tp-field">
              <label className="tp-label" htmlFor="sc-date">Data da parada</label>
              <input id="sc-date" className="tp-input" type="date" value={plannedDate} onChange={(e) => setPlannedDate(e.target.value)} />
            </div>
            <div className="tp-field" {...req.mark('sc-time')}>
              <label className="tp-label" htmlFor="sc-time">A partir de</label>
              <input id="sc-time" className="tp-input" type="time" value={startTime} onChange={(e) => setStartTime(e.target.value)} />
            </div>
            {/* Quando o carro fica liberado da oficina: o início escolhido mais a duração do pacote (a mesma da simulação). */}
            {pkg && plannedDate && startTime && (
              <div className="is-full">
                <span className="tp-help">{releaseLine(plannedDate, startTime, pkg.estimatedMinutes > 0 ? stopHours(pkg.estimatedMinutes) : null)}</span>
              </div>
            )}
          </div>
        </div>
        <div className="sc-col">
          <ScheduleWhatIf
            request={whatIf}
            cars={1}
            pullOutDay={plannedDate || undefined}
            recalc="recalcula a cada troca de carro, dia ou hora"
            idle={vehicleId ? 'Escolha a data da parada para ver o que muda no mês.' : 'Escolha o carro para ver o que muda no mês.'}
          />

          {vehicleId && (
            <div className="tp-stack tp-stack--tight sc-backlog">
              <h3>Pendências do carro: entram nesta parada?</h3>
              {(backlog.data ?? []).length === 0 ? (
                <p className="tp-muted">O carro não tem pendências.</p>
              ) : (
                <div className="tp-stack tp-stack--tight sc-backlog__list">
                  {(backlog.data ?? []).map((b) => (
                    <label key={b.id} className="tp-check">
                      <input
                        type="checkbox"
                        checked={backlogIds.includes(b.id)}
                        onChange={(e) => setBacklogIds((prev) => (e.target.checked ? [...prev, b.id] : prev.filter((x) => x !== b.id)))}
                      />
                      <span>
                        {b.description}
                        <span className="tp-help" style={{ display: 'block' }}>{sourceLabel(b.source)} · {formatDate(b.createdAt)}</span>
                      </span>
                    </label>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {error && <div className="tp-alert tp-alert--danger">{error}</div>}
    </Drawer>
  );
}

function sourceLabel(s: string): string {
  return ({ DEFERRED_EVENT: 'adiado na triagem', INSPECTION: 'apontado na inspeção', CLEANING: 'avaria da limpeza', FIELD_SERVICE: 'constatado no socorro', MANUAL: 'avulso' } as Record<string, string>)[s] ?? s;
}
