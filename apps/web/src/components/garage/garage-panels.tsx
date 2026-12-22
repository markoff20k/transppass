import type { GarageSheetRow } from '@app/shared';
import { OperationOffPanel, OperationOnPanel } from './operation-panel';
import { PartInfoPanel, PartPanel, ReceivePartPanel } from './part-panel';
import { ReleasePanel } from './release-panel';
import { StartPanel, type StartScope } from './start-panel';
import { MechanicsPanel } from './mechanics-panel';
import { FinishTaskPanel } from './finish-task-panel';
import './garage-panels.css';

export type GaragePanelKind = 'start' | 'finish-task' | 'mechanics' | 'operation-on' | 'operation-off' | 'part' | 'stop-car' | 'part-info' | 'receive-part' | 'release';

export interface GaragePanelAction {
  kind: GaragePanelKind;
  row: GarageSheetRow;
  /** No 'start', um serviço da lista em vez de todos os pendentes; no 'finish-task', a tarefa a concluir. */
  taskId?: string;
  /** No 'start' sem serviço escolhido: só os da ficha ou só os da preventiva encaixada. */
  scope?: StartScope;
}

interface Props {
  /** A ação escolhida na planilha (botão "Iniciar serviço" ou caixinha O, A, B, L); nula = nada aberto. */
  action: GaragePanelAction | null;
  onClose: () => void;
  /** Troca o painel aberto por outro da mesma ficha (da caixinha A para o recebimento da peça). */
  onSwitch?: (kind: GaragePanelKind) => void;
}

/**
 * Painéis da Garagem: um diálogo central por ação, sem sair da planilha. Cada um pede só o
 * que falta e o PIN do Líder; depois de confirmar, a planilha e as telas ligadas se atualizam.
 */
export function GaragePanels({ action, onClose, onSwitch }: Props) {
  if (!action) return null;
  const { kind, row, taskId, scope } = action;
  // A chave refaz o painel (e limpa o rascunho) quando a ação ou a ficha muda.
  const key = `${kind}:${row.workOrderId}:${taskId ?? ''}:${scope ?? ''}`;

  switch (kind) {
    case 'start':
      return <StartPanel key={key} row={row} taskId={taskId} scope={scope} onClose={onClose} />;
    case 'mechanics':
      return taskId ? <MechanicsPanel key={key} row={row} taskId={taskId} onClose={onClose} /> : null;
    case 'finish-task':
      return taskId ? <FinishTaskPanel key={key} row={row} taskId={taskId} onClose={onClose} /> : null;
    case 'operation-on':
      return <OperationOnPanel key={key} row={row} onClose={onClose} />;
    case 'operation-off':
      return <OperationOffPanel key={key} row={row} onClose={onClose} />;
    case 'part':
      return <PartPanel key={key} row={row} stopCar={false} onClose={onClose} />;
    case 'stop-car':
      return <PartPanel key={key} row={row} stopCar onClose={onClose} />;
    case 'part-info':
      return <PartInfoPanel key={key} row={row} onClose={onClose} onReceive={onSwitch ? () => onSwitch('receive-part') : undefined} />;
    case 'receive-part':
      return <ReceivePartPanel key={key} row={row} onClose={onClose} />;
    case 'release':
      return <ReleasePanel key={key} row={row} onClose={onClose} />;
    default:
      return null;
  }
}
