import { useEffect, useRef } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { DemoPulseResult, DemoStatus } from '@app/shared';
import { api } from '@/lib/api-client';
import { toast } from '@/lib/toast';
import { useAuth } from '@/features/auth/use-auth';
import { useI18n } from '@/i18n/i18n.context';

export interface MobileSimulator {
  data: DemoStatus | undefined;
  /** A linha da Simulação aparece no Menu: sempre para ADMIN e PCM; para os demais, só com ela ligada. */
  visible: boolean;
  canToggle: boolean;
  toggle: (enabled: boolean) => void;
  toggling: boolean;
  pulse: () => void;
  pulsing: boolean;
}

/**
 * A Simulação no casco mobile: as mesmas consultas, os mesmos avisos e as mesmas regras do botão
 * do cabeçalho do computador (components/shell/header.tsx, SimulatorMenu), que não é montado no
 * celular. Fica ligado no casco inteiro, para o aviso de "garagem montada" chegar com o Menu fechado.
 */
export function useMobileSimulator(): MobileSimulator {
  const { user } = useAuth();
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const canToggle = user?.role === 'ADMIN' || user?.role === 'PCM';

  const status = useQuery({
    queryKey: ['demo-status'],
    queryFn: () => api.get<DemoStatus>('/demo'),
    refetchInterval: (q) => (q.state.data?.phase ? 3_000 : 60_000),
  });
  const phase = status.data?.phase ?? null;
  const prevPhase = useRef<DemoStatus['phase']>(null);
  useEffect(() => {
    if (prevPhase.current && !phase) {
      const error = status.data?.phaseError;
      if (error) toast.error(t.header.simulatorPhaseFailed, { description: error });
      else toast.success(prevPhase.current === 'building' ? t.header.simulatorBuilt : t.header.simulatorCleared);
      void queryClient.invalidateQueries();
    }
    prevPhase.current = phase;
  }, [phase, status.data?.phaseError, queryClient, t]);

  const toggle = useMutation({
    mutationFn: (enabled: boolean) => api.patch<DemoStatus>('/demo', { enabled }),
    meta: {
      success: (d: unknown) => ((d as DemoStatus).enabled ? t.header.simulatorToastOn : t.header.simulatorToastOff),
      description: t.header.simulatorToastHint,
    },
    onSuccess: (d) => {
      queryClient.setQueryData(['demo-status'], d);
    },
  });

  const pulse = useMutation({
    mutationFn: () => api.post<DemoPulseResult>('/demo/pulse'),
    onSuccess: (r) => {
      toast.success(t.header.simulatorToastPulse, { description: r.steps.length ? r.steps.join(' · ') : t.header.simulatorNothing });
      void queryClient.invalidateQueries();
    },
  });

  const data = status.data;
  return {
    data,
    visible: Boolean(data) && (canToggle || Boolean(data?.enabled)),
    canToggle,
    toggle: (enabled) => toggle.mutate(enabled),
    toggling: toggle.isPending,
    pulse: () => pulse.mutate(),
    pulsing: pulse.isPending,
  };
}
