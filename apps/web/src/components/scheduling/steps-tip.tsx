import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { PreventiveStep } from '@app/shared';
import { api } from '@/lib/api-client';
import { formatMinutes } from '@/lib/format';
import { joinTimeText } from '@/lib/preventive-range';
import { InfoTip } from '@/components/ui/info-tip';

/**
 * "N passos · ~Xh": o texto abre (hover, foco ou toque) a lista dos passos da
 * preventiva com a duração de cada um. A lista só é pedida quando alguém abre.
 * Com a parada já programada do mesmo pacote, os passos são o escopo dela.
 */
export function StepsTip({
  packageId,
  scheduleId,
  tasks,
  minutes,
  suffix = '',
}: {
  packageId: string;
  scheduleId?: string | null;
  tasks: number;
  minutes: number;
  /** O que vem depois do tempo no texto, ex.: " a mais na previsão". */
  suffix?: string;
}) {
  const [open, setOpen] = useState(false);
  const steps = useQuery({
    queryKey: ['scheduling', 'steps', packageId, scheduleId ?? ''],
    queryFn: () => api.get<PreventiveStep[]>(`/scheduling/steps?packageId=${packageId}${scheduleId ? `&scheduleId=${scheduleId}` : ''}`),
    enabled: open,
    staleTime: 5 * 60_000,
  });
  const text = `${tasks} ${tasks === 1 ? 'tarefa' : 'tarefas'} · ${joinTimeText(minutes)}`;
  const list = steps.data ?? [];
  return (
    <InfoTip label={`Ver as tarefas: ${text}`} align="start" wide trigger={`${text}${suffix}`} onOpen={() => setOpen(true)}>
      <b>{text}</b>
      {steps.isError ? (
        <span>Não foi possível carregar as tarefas. Tente novamente.</span>
      ) : !steps.data ? (
        <span>Carregando as tarefas</span>
      ) : (
        <>
          <ol className="steps-tip__list">
            {list.map((s, i) => (
              <li key={i}>
                <span>
                  {s.description}
                  {s.specialtyName && <small>{s.specialtyName}</small>}
                </span>
                <span>
                  {formatMinutes(s.minutes)}
                  {!s.estimated && '*'}
                </span>
              </li>
            ))}
          </ol>
          {list.some((s) => !s.estimated) && <small className="tp-muted">* sem estimativa no plano: conta 1h na previsão</small>}
        </>
      )}
    </InfoTip>
  );
}
