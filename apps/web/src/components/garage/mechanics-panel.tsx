import { useState } from 'react';
import type { GarageActionResult, GarageSheetRow } from '@app/shared';
import { garagePost } from './garage-api';
import { ConfirmFooter, LeaderConfirmBlock, useLeaderConfirm } from './leader-confirm';
import { Loading, PanelShell, SegMulti } from './panel-kit';
import { serviceSubject } from './panel-subject';
import { namesText, useMechanicOptions } from './use-mechanic-options';

/**
 * "Mecânicos do serviço" (botão ao lado dos nomes na lista da ficha): o Líder marca quem está no
 * serviço. Todos no mesmo nível; marcar adiciona, desmarcar tira, as duas coisas juntas
 * substituem. Vale até a conclusão, inclusive com o serviço em execução. Confirma com o PIN.
 */
export function MechanicsPanel({ row, taskId, onClose }: { row: GarageSheetRow; taskId: string; onClose: () => void }) {
  const task = row.tasks.find((t) => t.id === taskId);
  const technicians = useMechanicOptions();
  const before = task?.technicians.map((m) => m.id) ?? [];
  const [picked, setPicked] = useState<string[]>(before);
  const names = picked.map((id) => technicians.options.find((o) => o.value === id)?.label ?? task?.technicians.find((m) => m.id === id)?.name ?? '');
  // Quem está no serviço e foi desativado no cadastro aparece na grade, para poder ser desmarcado.
  const options = [
    ...technicians.options,
    ...(task?.technicians ?? []).filter((m) => !technicians.options.some((o) => o.value === m.id)).map((m) => ({ value: m.id, label: `${m.name} (inativo)` })),
  ];

  const c = useLeaderConfirm<GarageActionResult>({
    fields: [{ id: 'gp-mech', label: 'Mecânicos', ok: picked.length > 0 }],
    run: (confirmToken) => garagePost(`/garage/${row.workOrderId}/task-mechanics`, { taskId, technicianIds: picked, confirmToken }),
    success: (r) => r.message,
    onDone: onClose,
  });

  return (
    <PanelShell
      row={row}
      title={task ? `Mecânicos do serviço ${task.code}` : 'Mecânicos do serviço'}
      subject={serviceSubject(task)}
      onClose={onClose}
      footer={<ConfirmFooter c={c} label="Salvar mecânicos" onCancel={onClose} />}
    >
      {task && !serviceSubject(task) && (
        <p className="gp-hint">
          <b>{task.code}</b> · {task.description}
        </p>
      )}
      <p className="gp-hint">
        {before.length ? (
          <>
            Hoje no serviço: <b>{namesText(task?.technicians.map((m) => m.name) ?? [])}</b>. Marque para adicionar, desmarque para tirar.
          </>
        ) : (
          'O serviço ainda não tem mecânico. Marque um ou mais.'
        )}
      </p>
      <div className="gp-block" {...c.mark('gp-mech')}>
        <p className="gp-label">
          Mecânicos <small className="gp-label__hint">{picked.length ? namesText(names) : 'marque um ou mais'}</small>
        </p>
        {technicians.isLoading ? (
          <Loading text="Carregando os mecânicos…" />
        ) : options.length === 0 ? (
          <p className="gp-hint">Nenhum mecânico ativo no cadastro de técnicos.</p>
        ) : (
          <SegMulti id="gp-mech" label="Mecânicos" layout="grid" options={options} value={picked} onChange={setPicked} />
        )}
      </div>
      <LeaderConfirmBlock c={c} />
    </PanelShell>
  );
}
