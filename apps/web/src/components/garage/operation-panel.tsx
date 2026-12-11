import { useState } from 'react';
import type { GarageActionResult, GarageSheetRow } from '@app/shared';
import { garagePost } from './garage-api';
import { ConfirmFooter, LeaderConfirmBlock, useLeaderConfirm } from './leader-confirm';
import { PanelShell, Stepper } from './panel-kit';

const STEP_MS = 30 * 60_000;
/** Previsão de saída assumida na volta do carro: agora + 3 h (a mesma da API). */
const RETURN_HOURS = 3;

const hm = new Intl.DateTimeFormat('pt-BR', { hour: '2-digit', minute: '2-digit' });
const dm = new Intl.DateTimeFormat('pt-BR', { day: '2-digit', month: '2-digit' });

function dayLabel(at: number): string {
  const startOfDay = (t: number) => new Date(t).setHours(0, 0, 0, 0);
  const days = Math.round((startOfDay(at) - startOfDay(Date.now())) / 86_400_000);
  return days === 0 ? 'hoje' : days === 1 ? 'amanhã' : dm.format(at);
}

/** Caixinha O marcada: o carro sai para rodar com a ficha aberta. */
export function OperationOnPanel({ row, onClose }: { row: GarageSheetRow; onClose: () => void }) {
  const c = useLeaderConfirm<GarageActionResult>({
    run: (confirmToken) => garagePost(`/garage/${row.workOrderId}/operation`, { on: true, confirmToken }),
    success: (r) => r.message,
    onDone: onClose,
  });

  return (
    <PanelShell row={row} letter="O" title="Carro sai para rodar" onClose={onClose} footer={<ConfirmFooter c={c} label="Confirmar saída" onCancel={onClose} />}>
      <p className="gp-text">A ficha continua aberta. Quando o carro voltar, desmarque a caixinha O para fazer o serviço.</p>
      <LeaderConfirmBlock c={c} />
    </PanelShell>
  );
}

/** Caixinha O desmarcada: o carro voltou e entra na fila com a previsão de saída. */
export function OperationOffPanel({ row, onClose }: { row: GarageSheetRow; onClose: () => void }) {
  // Agora + 3 h, na próxima meia hora cheia; a menor previsão aceita é a próxima meia hora.
  const [floor] = useState(() => Math.ceil(Date.now() / STEP_MS) * STEP_MS);
  const [eta, setEta] = useState(() => Math.ceil((Date.now() + RETURN_HOURS * 3_600_000) / STEP_MS) * STEP_MS);

  const c = useLeaderConfirm<GarageActionResult>({
    run: (confirmToken) =>
      garagePost(`/garage/${row.workOrderId}/operation`, { on: false, estimatedCompletionAt: new Date(eta).toISOString(), confirmToken }),
    success: (r) => r.message,
    onDone: onClose,
  });

  return (
    <PanelShell row={row} letter="O" title="O carro voltou" onClose={onClose} footer={<ConfirmFooter c={c} label="Confirmar retorno" onCancel={onClose} />}>
      <p className="gp-text">A ficha entra na fila da garagem para fazer o serviço.</p>
      <div className="gp-sum">
        <div className="gp-row">
          <div className="gp-row__txt">
            <p className="gp-row__k">Previsão de saída</p>
            <p className="gp-row__v">{dayLabel(eta)}</p>
          </div>
          <Stepper
            label="Previsão de saída, em passos de 30 minutos"
            value={hm.format(eta)}
            onMinus={() => setEta((v) => Math.max(floor, v - STEP_MS))}
            onPlus={() => setEta((v) => v + STEP_MS)}
            minusDisabled={eta <= floor}
          />
        </div>
      </div>
      <LeaderConfirmBlock c={c} />
    </PanelShell>
  );
}
