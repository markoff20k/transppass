import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api-client';

type Specialty = { id: string; code: string; name: string };

/**
 * A decisão da Manutenção sobre uma avaria vista na limpeza. "Pode rodar" vai direto
 * para a próxima preventiva; "Consertar agora" pede a especialidade do serviço que vai
 * nascer na OS (corrimão é funilaria, lâmpada é elétrica…) e só confirma com ela escolhida.
 */
export function DamageDecisionActions({
  busy,
  deferLabel = 'Pode rodar',
  onDefer,
  onFix,
}: {
  busy: boolean;
  deferLabel?: string;
  onDefer: () => void;
  onFix: (specialtyId: string) => void;
}) {
  const [picking, setPicking] = useState(false);
  const [specialtyId, setSpecialtyId] = useState('');
  const specialties = useQuery({
    queryKey: ['specialties'],
    queryFn: () => api.get<Specialty[]>('/catalog/specialties'),
    enabled: picking,
    staleTime: 10 * 60_000,
  });

  if (!picking) {
    return (
      <div className="damage-decision">
        <button type="button" className="tp-btn tp-btn--secondary tp-btn--sm" disabled={busy} onClick={onDefer}>
          {deferLabel}
        </button>
        <button type="button" className="tp-btn tp-btn--primary tp-btn--sm" disabled={busy} onClick={() => setPicking(true)}>
          Consertar agora
        </button>
      </div>
    );
  }

  return (
    <div className="damage-decision is-picking">
      <span className="damage-decision__label">
        Quem conserta? <span className="tp-label__required">obrigatório</span>
      </span>
      <div className={`tp-segmented damage-decision__pick${specialtyId ? '' : ' is-missing'}`} role="radiogroup" aria-label="Especialidade do conserto">
        {specialties.isPending ? (
          <span className="tp-muted damage-decision__loading">Carregando especialidades…</span>
        ) : (
          (specialties.data ?? []).map((s) => (
            <button
              key={s.id}
              type="button"
              role="radio"
              aria-checked={specialtyId === s.id}
              className={`tp-segmented__item${specialtyId === s.id ? ' is-active' : ''}`}
              onClick={() => setSpecialtyId(s.id)}
            >
              {s.name}
            </button>
          ))
        )}
      </div>
      <div className="damage-decision__acts">
        <button
          type="button"
          className="tp-btn tp-btn--ghost tp-btn--sm"
          disabled={busy}
          onClick={() => {
            setPicking(false);
            setSpecialtyId('');
          }}
        >
          Cancelar
        </button>
        <button type="button" className="tp-btn tp-btn--primary tp-btn--sm" disabled={busy || !specialtyId} onClick={() => onFix(specialtyId)}>
          Confirmar conserto
        </button>
      </div>
    </div>
  );
}
