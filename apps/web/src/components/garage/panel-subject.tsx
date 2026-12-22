import type { ReactNode } from 'react';
import type { GarageSheetTask } from '@app/shared';

export interface PanelSubject {
  k: string;
  v: ReactNode;
}

/**
 * A faixa do carro num painel de um serviço só: o serviço da falha mostra o defeito alegado (nada
 * a trocar); qualquer outro (preventiva encaixada, serviço lançado na ficha) mostra o próprio
 * serviço, para o Líder nunca ver o defeito da corretiva num serviço da preventiva.
 */
export function serviceSubject(task: GarageSheetTask | undefined): PanelSubject | undefined {
  if (!task || task.subsystemCode) return undefined;
  return {
    k: task.workOrderCode ? `Preventiva encaixada · ${task.workOrderCode}` : 'Serviço',
    v: (
      <>
        {task.code}
        <small> · {task.description}</small>
      </>
    ),
  };
}
