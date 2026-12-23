import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import type { BacklogItemRow, CreateScheduleInput, KmTimelineRow, PlanPackageRow, ScheduleDetail } from '@app/shared';
import { ApiError, api } from '@/lib/api-client';
import { formatDate, formatNumber } from '@/lib/format';
import { Drawer } from '@/components/ui/drawer';
import { MissingHint } from '@/components/ui/missing-hint';
import { useRequired } from '@/lib/required';
import { useCarLabel } from '@/components/ui/car-code';
import { StepsTip } from '@/components/scheduling/steps-tip';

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

/** O próximo dia de trabalho (amanhã; domingo passa para segunda), "AAAA-MM-DD". */
function nextWorkday(): string {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  if (d.getDay() === 0) d.setDate(d.getDate() + 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** O dia sugerido para a parada: o dia em que o carro chega à janela; com a janela já chegada, o próximo dia de trabalho. */
const suggestedDate = (row: KmTimelineRow): string | null => row.projectedWindowDate ?? (arrivedRow(row) ? nextWorkday() : null);

const seedOfRow = (row: KmTimelineRow): ScheduleSeed => ({
  vehicleId: row.vehicleId,
  packageId: row.nextPackageId,
  targetKm: row.nextWindowKm,
  plannedDate: suggestedDate(row),
});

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
  const [plannedDate, setPlannedDate] = useState(init?.plannedDate ? init.plannedDate.slice(0, 10) : '');
  const [backlogIds, setBacklogIds] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);

  // Ao abrir para um carro da linha do tempo, os campos vêm preenchidos.
  const [seededFor, setSeededFor] = useState<string | undefined>();
  if (init && seededFor !== initKey) {
    setSeededFor(initKey);
    setVehicleId(init.vehicleId);
    setPackageId(init.packageId ?? '');
    setTargetKm(init.targetKm ? String(init.targetKm) : '');
    setPlannedDate(init.plannedDate ? init.plannedDate.slice(0, 10) : '');
    setBacklogIds([]);
  }

  const timeline = useQuery({ queryKey: ['scheduling', 'timeline'], queryFn: () => api.get<KmTimelineRow[]>('/scheduling/timeline'), enabled: open });
  const packages = useQuery({ queryKey: ['scheduling', 'packages'], queryFn: () => api.get<PlanPackageRow[]>('/scheduling/packages'), enabled: open });
  const backlog = useQuery({ queryKey: ['scheduling', 'backlog', vehicleId], queryFn: () => api.get<BacklogItemRow[]>(`/scheduling/backlog/${vehicleId}`), enabled: open && Boolean(vehicleId) });

  const vehicle = (timeline.data ?? []).find((r) => r.vehicleId === vehicleId);
  // Só os pacotes do plano que vale para o carro (modelo e tecnologia, inclusive os por tempo); sem plano para o modelo, os da tecnologia, com o aviso.
  const noPlan = Boolean(vehicle && !vehicle.planId);
  const pkgs = (packages.data ?? []).filter((p) => !vehicle || (noPlan ? p.technology === vehicle.technology : p.planId === vehicle.planId));
  const pkg = pkgs.find((p) => p.id === packageId);
  const carLabel = useCarLabel();
  const req = useRequired([
    { id: 'sc-vehicle', label: 'Carro', ok: Boolean(vehicleId) },
    { id: 'sc-pkg', label: 'Pacote do plano vigente', ok: Boolean(packageId) },
    { id: 'sc-km', label: 'Km da janela', ok: Boolean(targetKm) },
  ]);

  const mutation = useMutation({
    meta: { success: 'Parada preventiva programada' },
    mutationFn: (body: CreateScheduleInput) => api.post<ScheduleDetail>('/scheduling', body),
    onSuccess: (d) => {
      setError(null);
      onCreated(d.id);
    },
    onError: (err) => setError(err instanceof ApiError ? err.message : 'Falha ao programar a parada'),
  });

  return (
    <Drawer
      open={open}
      onClose={onClose}
      eyebrow="Nova parada preventiva"
      title="Programar parada"
      description="Escopo = pacote vigente + backlog do carro.O carro só sai da escala com kit e equipe confirmados."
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
                plannedDate: plannedDate ? new Date(`${plannedDate}T08:00:00`) : undefined,
                backlogItemIds: backlogIds,
              });
            }}
          >
            {mutation.isPending ? 'Programando…' : 'Programar'}
          </button>
        </>
      }
    >
      <div className="tp-field" {...req.mark('sc-vehicle')}>
        <label className="tp-label" htmlFor="sc-vehicle">Carro <span className="tp-label__required">obrigatório</span></label>
        <select id="sc-vehicle" className="tp-select" value={vehicleId} onChange={(e) => { setVehicleId(e.target.value); setBacklogIds([]); const r = (timeline.data ?? []).find((x) => x.vehicleId === e.target.value); if (r) { setPackageId(r.nextPackageId ?? ''); setTargetKm(r.nextWindowKm ? String(r.nextWindowKm) : ''); setPlannedDate(suggestedDate(r)?.slice(0, 10) ?? ''); } }}>
          <option value="">Selecione…</option>
          {(timeline.data ?? []).filter((r) => !r.scheduleId).map((r) => (
            <option key={r.vehicleId} value={r.vehicleId}>{carLabel(r.vehicleCode)} · {formatNumber(r.currentKm)} km</option>
          ))}
        </select>
      </div>

      {vehicle && (
        <dl className="tp-facts">
          <div><dt>Km atual</dt><dd>{formatNumber(vehicle.currentKm)}</dd></div>
          <div><dt>Projetado hoje</dt><dd>{vehicle.projectedKm === null ? '—' : formatNumber(vehicle.projectedKm)}</dd></div>
          <div><dt>Média diária</dt><dd>{vehicle.avgDailyKm === null ? '—' : `${formatNumber(vehicle.avgDailyKm)} km`}</dd></div>
          <div><dt>Chega à janela</dt><dd>{arrivedRow(vehicle) ? 'já chegou' : vehicle.projectedWindowDate ? `${formatDate(vehicle.projectedWindowDate)} (${vehicle.daysToWindow}d)` : '—'}</dd></div>
        </dl>
      )}

      <div className="tp-facts">
        <div className="tp-field is-full" {...req.mark('sc-pkg')}>
          <label className="tp-label" htmlFor="sc-pkg">Pacote do plano vigente <span className="tp-label__required">obrigatório</span></label>
          <select id="sc-pkg" className="tp-select" value={packageId} onChange={(e) => setPackageId(e.target.value)}>
            <option value="">Selecione…</option>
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
          <input id="sc-km" className="tp-input tp-input--num" type="number" value={targetKm} onChange={(e) => setTargetKm(e.target.value)} />
        </div>
        <div className="tp-field">
          <label className="tp-label" htmlFor="sc-date">Data da parada</label>
          <input id="sc-date" className="tp-input" type="date" value={plannedDate} onChange={(e) => setPlannedDate(e.target.value)} />
        </div>
      </div>

      {vehicleId && (
        <div className="tp-stack tp-stack--tight">
          <h3>Backlog do carro — entra no escopo?</h3>
          {(backlog.data ?? []).length === 0 ? (
            <p className="tp-muted">Sem pendências no backlog.</p>
          ) : (
            (backlog.data ?? []).map((b) => (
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
            ))
          )}
        </div>
      )}

      {error && <div className="tp-alert tp-alert--danger">{error}</div>}
    </Drawer>
  );
}

function sourceLabel(s: string): string {
  return ({ DEFERRED_EVENT: 'deferido na triagem', INSPECTION: 'apontado na inspeção', CLEANING: 'avaria da limpeza', FIELD_SERVICE: 'constatado no socorro', MANUAL: 'manual' } as Record<string, string>)[s] ?? s;
}
