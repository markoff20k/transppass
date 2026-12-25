import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import type { CleaningQueueRow } from '@app/shared';
import { ApiError, api } from '@/lib/api-client';
import { useCarLabel } from '@/components/ui/car-code';
import { Drawer } from '@/components/ui/drawer';
import { MissingHint } from '@/components/ui/missing-hint';
import { useRequired } from '@/lib/required';

/** Avaria vista na limpeza: a equipe só registra; a Manutenção é avisada e decide (consertar agora ou na preventiva). */
export function DamageDrawer({ row, onClose, onDone }: { row: CleaningQueueRow | null; onClose: () => void; onDone: () => void }) {
  const [description, setDescription] = useState('');
  const [error, setError] = useState<string | null>(null);
  const req = useRequired([{ id: 'cl-damage', label: 'O que foi encontrado', ok: description.trim().length >= 3 }]);
  const carLabel = useCarLabel();
  const mutation = useMutation({
    meta: { success: 'Avaria enviada para a Manutenção' },
    mutationFn: () => api.post(`/work-orders/${row?.workOrderId}/cleaning/damage`, { description: description.trim() }),
    onSuccess: () => {
      setError(null);
      setDescription('');
      onDone();
    },
    onError: (err) => setError(err instanceof ApiError ? err.message : 'Não foi possível registrar a avaria. Tente novamente.'),
  });
  if (!row) return null;
  return (
    <Drawer
      open
      onClose={onClose}
      eyebrow={`Limpeza · carro ${carLabel(row.vehicleCode)}`}
      title="Registrar avaria"
      description="Banco rasgado, vidro trincado, corrimão solto: conte o que viu. A Manutenção é avisada na hora e decide o que fazer."
      footer={
        <>
          <MissingHint req={req} />
          <button type="button" className="tp-btn tp-btn--ghost" onClick={onClose}>Cancelar</button>
          <button type="button" className="tp-btn tp-btn--primary" disabled={!req.complete || mutation.isPending} onClick={() => mutation.mutate()}>
            {mutation.isPending ? 'Registrando' : 'Registrar avaria'}
          </button>
        </>
      }
    >
      <label className="tp-field" {...req.mark('cl-damage')}>
        <span className="tp-label">O que foi encontrado <span className="tp-label__required">obrigatório</span></span>
        <textarea id="cl-damage" className="tp-textarea" rows={4} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Ex.: banco 12 com estofado rasgado" maxLength={500} autoFocus />
      </label>
      {error && <p className="tp-error">{error}</p>}
    </Drawer>
  );
}
