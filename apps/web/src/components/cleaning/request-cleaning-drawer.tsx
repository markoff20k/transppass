import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Info } from 'lucide-react';
import type { Paginated, Vehicle, WorkOrderDetail } from '@app/shared';
import { api, ApiError } from '@/lib/api-client';
import { useRequired } from '@/lib/required';
import { Drawer } from '@/components/ui/drawer';
import { MissingHint } from '@/components/ui/missing-hint';
import { VehiclePicker, type PickerVehicle } from '@/components/ui/vehicle-picker';
import { useCarLabel } from '@/components/ui/car-code';

const REASON_MAX = 300;

/**
 * "Solicitar limpeza": abre a OS de limpeza. O carro fica parado (causa limpeza) até a
 * equipe terminar o checklist e a Manutenção liberar. Só o carro é obrigatório; o
 * motivo é texto livre. Com `vehicle`, o carro vem escolhido e travado (ficha do carro).
 */
export function RequestCleaningDrawer({ open, vehicle, onClose }: { open: boolean; vehicle?: PickerVehicle; onClose: () => void }) {
  const queryClient = useQueryClient();
  const carLabel = useCarLabel();
  const [vehicleId, setVehicleId] = useState(vehicle?.id ?? '');
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);

  // Cada abertura começa limpa: o pedido anterior não vaza para o próximo.
  const fixedId = vehicle?.id ?? '';
  useEffect(() => {
    if (!open) return;
    setVehicleId(fixedId);
    setReason('');
    setError(null);
  }, [open, fixedId]);

  const vehicles = useQuery({
    queryKey: ['vehicles', 'select'],
    queryFn: () => api.get<Paginated<Vehicle>>('/vehicles?perPage=500'),
    enabled: open && !vehicle,
  });
  const pickerVehicles: PickerVehicle[] = vehicle ? [vehicle] : (vehicles.data?.data ?? []).filter((v) => v.isActive);

  const req = useRequired([{ id: 'rc-vehicle', label: 'Carro', ok: Boolean(vehicleId) }]);
  const tooLong = reason.trim().length > REASON_MAX;

  const mutation = useMutation({
    // O erro aparece dentro do painel, junto do formulário: o toast repetiria a mesma frase.
    meta: {
      success: (d) => `Limpeza solicitada: carro ${carLabel((d as WorkOrderDetail).vehicleCode)} (${(d as WorkOrderDetail).code})`,
      silentError: true,
    },
    mutationFn: () => api.post<WorkOrderDetail>('/work-orders/cleaning-request', { vehicleId, reason: reason.trim() || undefined }),
    onSuccess: () => {
      setError(null);
      for (const key of [['work-orders'], ['work-order'], ['vehicle', 'overview'], ['fleet-panel'], ['dashboard'], ['queue']]) {
        void queryClient.invalidateQueries({ queryKey: key });
      }
      onClose();
    },
    onError: (err) => setError(err instanceof ApiError ? err.message : 'Não foi possível solicitar a limpeza. Tente novamente.'),
  });

  return (
    <Drawer
      open={open}
      onClose={onClose}
      eyebrow="Limpeza"
      title="Solicitar limpeza"
      description="Abre uma OS de limpeza. O carro fica parado até a limpeza terminar e a Manutenção liberar."
      footer={
        <>
          <MissingHint req={req} />
          <button type="button" className="tp-btn tp-btn--ghost" onClick={onClose}>Cancelar</button>
          <button type="button" className="tp-btn tp-btn--primary" disabled={!req.complete || tooLong || mutation.isPending} onClick={() => mutation.mutate()}>
            {mutation.isPending ? 'Solicitando' : 'Solicitar limpeza'}
          </button>
        </>
      }
    >
      <div className="tp-field" {...req.mark('rc-vehicle')}>
        <label className="tp-label" htmlFor="rc-vehicle">
          Carro <span className="tp-label__required">obrigatório</span>
        </label>
        <VehiclePicker
          id="rc-vehicle"
          value={vehicleId}
          onChange={(id) => {
            setVehicleId(id);
            setError(null);
          }}
          vehicles={pickerVehicles}
          disabled={Boolean(vehicle)}
        />
      </div>

      <label className="tp-field">
        <span className="tp-label">Motivo</span>
        <textarea
          className="tp-textarea"
          rows={3}
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          placeholder="Ex.: vômito nos bancos do fundo"
        />
        {tooLong && <span className="tp-error">O motivo cabe em até {REASON_MAX} letras: aqui tem {reason.trim().length}.</span>}
      </label>

      <p className="tp-note">
        <Info size={14} aria-hidden />
        <span>Limpeza não conta no MKBF, nas quebras nem nos números da oficina. O tempo parado entra na disponibilidade como limpeza.</span>
      </p>

      {error && (
        <div className="tp-alert tp-alert--danger" role="alert">
          {error}
        </div>
      )}
    </Drawer>
  );
}
