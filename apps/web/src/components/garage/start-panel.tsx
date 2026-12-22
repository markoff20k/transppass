import { useState } from 'react';
import type { GarageActionResult, GarageSheetRow } from '@app/shared';
import { garagePost } from './garage-api';
import { ConfirmFooter, LeaderConfirmBlock, useLeaderConfirm } from './leader-confirm';
import { Loading, PanelShell, SegMulti, SummaryRow } from './panel-kit';
import { serviceSubject } from './panel-subject';
import { namesText, useMechanicOptions } from './use-mechanic-options';

/** Qual parte da ficha começa: os serviços dela ('own') ou os da preventiva encaixada ('prev'). */
export type StartScope = 'own' | 'prev';
/** "S01, S02", ou "P01 a P19" quando a lista é longa. */
const codes = (tasks: { code: string }[]) =>
  tasks.length > 4 ? `${tasks[0]!.code} a ${tasks[tasks.length - 1]!.code}` : tasks.map((t) => t.code).join(', ');

/** "Iniciar serviço": o mecânico do último serviço do carro já vem escolhido; o Líder confirma. */
export function StartPanel({ row, taskId, scope, onClose }: { row: GarageSheetRow; taskId?: string; scope?: StartScope; onClose: () => void }) {
  // Um serviço da lista, os da ficha, os da preventiva encaixada, ou todos os pendentes.
  const one = taskId ? row.tasks.find((t) => t.id === taskId) : undefined;
  const pending = row.tasks.filter((t) => t.status === 'PENDING' && (!scope || (scope === 'prev') === !!t.workOrderCode));
  const pendingCount = pending.length;
  const prev = scope === 'prev';
  // A preventiva encaixada que fica para depois, com o mecânico dela.
  const later = scope === 'own' ? row.tasks.filter((t) => t.status === 'PENDING' && !!t.workOrderCode) : [];
  const technicians = useMechanicOptions();
  const options = technicians.options;

  // Um ou vários mecânicos, todos no mesmo nível. Vêm marcados os que o serviço já tem (definidos
  // pelo botão "Mecânicos do serviço" ou antes do retrabalho); sem nenhum, o do último serviço do carro.
  const starting = one ? [one] : pending;
  const current = [...new Map(starting.flatMap((t) => t.technicians).map((m) => [m.id, m])).values()];
  const suggested = row.suggestedTechnician;
  const initial = current.length ? current.map((m) => m.id) : suggested ? [suggested.id] : [];
  const [picked, setPicked] = useState<string[]>(initial);
  const [choosing, setChoosing] = useState(initial.length === 0);
  // Fora do cadastro ativo só fica quem já está no serviço; o sugerido inativo sai.
  const technicianIds = technicians.isLoading ? picked : picked.filter((id) => options.some((o) => o.value === id) || current.some((m) => m.id === id));
  const nameOf = (id: string) => options.find((o) => o.value === id)?.label ?? current.find((m) => m.id === id)?.name ?? (id === suggested?.id ? (suggested.name.trim().split(/\s+/)[0] ?? '') : '');
  const chosenNames = technicianIds.map(nameOf).filter(Boolean);
  // Quem já está no serviço e foi desativado aparece na grade para poder ser desmarcado.
  const gridOptions = [...options, ...current.filter((m) => !options.some((o) => o.value === m.id)).map((m) => ({ value: m.id, label: `${m.name} (inativo)` }))];

  const c = useLeaderConfirm<GarageActionResult>({
    fields: [{ id: 'gp-tech', label: 'Mecânico', ok: technicianIds.length > 0 }],
    run: (confirmToken) => garagePost(`/garage/${row.workOrderId}/start-service`, { technicianIds, ...(taskId ? { taskIds: [taskId] } : scope ? { taskIds: pending.map((t) => t.id) } : {}), confirmToken }),
    success: (r) => r.message,
    onDone: onClose,
  });

  const open = choosing || technicianIds.length === 0;
  // Vários de uma vez: o título e o botão dizem quantos, para o clique nunca ser por engano.
  const bulk = !one && pendingCount > 1;
  const title = prev ? 'Iniciar preventiva' : bulk ? `Iniciar ${pendingCount} serviços` : 'Iniciar serviço';
  const confirmLabel = prev ? 'Iniciar preventiva' : bulk ? `Iniciar os ${pendingCount} serviços` : 'Iniciar serviço';
  // Um só serviço da ficha: mostra qual é, como no "Iniciar" da lista.
  const single = one ?? (scope === 'own' && pendingCount === 1 ? pending[0] : undefined);
  // A faixa do carro: o defeito alegado só no serviço da falha; preventiva e outros serviços mostram o serviço.
  const subject = single
    ? serviceSubject(single)
    : prev
      ? { k: `Preventiva encaixada${pending[0]?.workOrderCode ? ` · ${pending[0].workOrderCode}` : ''}`, v: <>{pendingCount === 1 ? '1 serviço' : `${pendingCount} serviços`}<small> · {codes(pending)}</small></> }
      : undefined;

  return (
    <PanelShell row={row} title={title} subject={subject} onClose={onClose} footer={<ConfirmFooter c={c} label={confirmLabel} onCancel={onClose} />}>
      {single ? (
        !subject && (
          <p className="gp-hint">
            <b>{single.code}</b> · {single.description}
          </p>
        )
      ) : prev ? (
        <p className="gp-hint">{pendingCount === 1 ? 'O serviço da preventiva começa agora.' : 'Os serviços da preventiva começam agora, com o mesmo mecânico.'}</p>
      ) : (
        bulk && (
          <p className="gp-hint">
            {scope === 'own' ? 'Os serviços desta ficha' : 'Todos os serviços pendentes desta ficha'} começam agora, com o mesmo mecânico: <b>{codes(pending)}</b>.
          </p>
        )
      )}
      {later.length > 0 && (
        <p className="gp-hint">
          A preventiva encaixada ({codes(later)}) continua pendente. O mecânico dela se escolhe depois, em <b>Iniciar preventiva</b>.
        </p>
      )}
      {open ? (
        <div className="gp-block" {...c.mark('gp-tech')}>
          <p className="gp-label">
            Mecânicos <small className="gp-label__hint">marque um ou mais</small>
          </p>
          {technicians.isLoading ? (
            <Loading text="Carregando os mecânicos…" />
          ) : options.length === 0 ? (
            <p className="gp-hint">Nenhum mecânico ativo no cadastro de técnicos.</p>
          ) : (
            <SegMulti id="gp-tech" label="Mecânicos" layout="grid" options={gridOptions} value={technicianIds} onChange={setPicked} />
          )}
        </div>
      ) : (
        <div className="gp-sum">
          <SummaryRow
            k={technicianIds.length > 1 ? 'Mecânicos' : 'Mecânico'}
            v={
              <>
                {namesText(chosenNames)}
                {current.length > 0 ? <small>os que já estão no serviço</small> : technicianIds.length === 1 && technicianIds[0] === suggested?.id && <small>o mesmo do último serviço</small>}
              </>
            }
            onChange={() => setChoosing(true)}
          />
        </div>
      )}
      <LeaderConfirmBlock c={c} />
    </PanelShell>
  );
}
