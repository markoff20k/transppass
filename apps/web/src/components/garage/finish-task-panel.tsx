import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { subsystemByCode, type FoundDefectOptions, type GarageActionResult, type GarageSheetRow } from '@app/shared';
import { api } from '@/lib/api-client';
import { garagePost } from './garage-api';
import { ConfirmFooter, LeaderConfirmBlock, useLeaderConfirm } from './leader-confirm';
import { Loading, PanelShell, Seg } from './panel-kit';
import { serviceSubject } from './panel-subject';

const OTHER = '__outro__';

/**
 * "Concluir" de uma tarefa da lista da ficha: o mecânico avisou que terminou e o Líder conclui
 * aqui, sem ir à OS. A tarefa da falha pede o defeito constatado (tabela da Transppass, os mais
 * vistos primeiro e "Outro" para o grupo inteiro); a tarefa da preventiva só pede a senha.
 */
export function FinishTaskPanel({ row, taskId, onClose }: { row: GarageSheetRow; taskId: string; onClose: () => void }) {
  const task = row.tasks.find((t) => t.id === taskId);
  const systemCode = subsystemByCode(task?.subsystemCode ?? null)?.systemCode ?? '';
  const found = useQuery({
    queryKey: ['catalog', 'found-defects', systemCode],
    queryFn: () => api.get<FoundDefectOptions>(`/catalog/found-defects?system=${systemCode}`),
    enabled: Boolean(systemCode),
    staleTime: 5 * 60_000,
  });
  const needsFound = (found.data?.all.length ?? 0) > 0;
  const [foundCode, setFoundCode] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);

  const c = useLeaderConfirm<GarageActionResult>({
    fields: needsFound ? [{ id: 'gp-found', label: 'Defeito constatado', ok: !!foundCode }] : [],
    run: (confirmToken) =>
      garagePost(`/garage/${row.workOrderId}/finish-task`, { taskId, ...(needsFound && foundCode ? { foundCode } : {}), confirmToken }),
    success: (r) => r.message,
    onDone: onClose,
  });

  const top = found.data?.top ?? [];
  const all = found.data?.all ?? [];
  const full = expanded || top.length === 0 || (!!foundCode && !top.some((o) => o.code === foundCode));
  const options = [...(full ? all : top).map((o) => ({ value: o.code, label: o.name })), ...(!full && all.length > top.length ? [{ value: OTHER, label: 'Outro' }] : [])];

  return (
    <PanelShell
      row={row}
      letter="L"
      title={task ? `Concluir o serviço ${task.code}` : 'Concluir o serviço'}
      subject={serviceSubject(task)}
      onClose={onClose}
      footer={<ConfirmFooter c={c} label="Concluir o serviço" onCancel={onClose} />}
    >
      {task &&
        (serviceSubject(task) ? (
          task.technicianName && (
            <p className="gp-hint">
              Mecânico: <b>{task.technicianName}</b>
            </p>
          )
        ) : (
          <p className="gp-hint">
            <b>{task.code}</b> · {task.description}
            {task.technicianName && <> · {task.technicianName}</>}
          </p>
        ))}
      {systemCode && found.isLoading && <Loading text="Abrindo os defeitos do sistema" />}
      {needsFound && (
        <div className="gp-block" {...c.mark('gp-found')}>
          <p className="gp-label">Defeito constatado</p>
          <Seg
            id="gp-found"
            label="Defeito constatado"
            layout="grid"
            options={options}
            value={foundCode}
            onChange={(code) => (code === OTHER ? setExpanded(true) : setFoundCode(code))}
          />
        </div>
      )}
      <LeaderConfirmBlock c={c} />
    </PanelShell>
  );
}
