import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { GarageActionResult, GarageSheetRow, TechnicianRow } from '@app/shared';
import { api } from '@/lib/api-client';
import { garagePost } from './garage-api';
import { ConfirmFooter, LeaderConfirmBlock, useLeaderConfirm } from './leader-confirm';
import { Loading, PanelShell, Seg, SummaryRow } from './panel-kit';

const firstName = (name: string) => name.trim().split(/\s+/)[0] ?? name;

/** "Iniciar serviço": o mecânico do último serviço do carro já vem escolhido; o Líder confirma. */
export function StartPanel({ row, taskId, onClose }: { row: GarageSheetRow; taskId?: string; onClose: () => void }) {
  // Um serviço da lista, ou todos os pendentes da ficha.
  const one = taskId ? row.tasks.find((t) => t.id === taskId) : undefined;
  const pendingCount = row.tasks.filter((t) => t.status === 'PENDING').length;
  const technicians = useQuery({
    queryKey: ['technicians', 'active'],
    queryFn: () => api.get<TechnicianRow[]>('/technicians?onlyActive=true'),
    staleTime: 60_000,
  });

  // Apelido = primeiro nome; quando dois têm o mesmo, nome inteiro + matrícula.
  const options = useMemo(() => {
    const list = (technicians.data ?? []).filter((t) => t.isActive);
    const count = new Map<string, number>();
    for (const t of list) count.set(firstName(t.name), (count.get(firstName(t.name)) ?? 0) + 1);
    return list
      .map((t) => ({ value: t.id, label: (count.get(firstName(t.name)) ?? 0) > 1 ? `${t.name} · ${t.registration}` : firstName(t.name) }))
      .sort((a, b) => a.label.localeCompare(b.label, 'pt-BR'));
  }, [technicians.data]);

  const suggested = row.suggestedTechnician;
  const [picked, setPicked] = useState<string | null>(suggested?.id ?? null);
  const [choosing, setChoosing] = useState(!suggested);
  // O sugerido só vale se ainda estiver ativo.
  const technicianId = picked && (technicians.isLoading || options.some((o) => o.value === picked)) ? picked : null;
  const chosen = options.find((o) => o.value === technicianId);

  const c = useLeaderConfirm<GarageActionResult>({
    fields: [{ id: 'gp-tech', label: 'Mecânico', ok: !!technicianId }],
    run: (confirmToken) => garagePost(`/garage/${row.workOrderId}/start-service`, { technicianId, ...(taskId ? { taskIds: [taskId] } : {}), confirmToken }),
    success: (r) => r.message,
    onDone: onClose,
  });

  const open = choosing || !technicianId;
  // Vários de uma vez: o título e o botão dizem quantos, para o clique nunca ser por engano.
  const bulk = !one && pendingCount > 1;

  return (
    <PanelShell row={row} title={bulk ? `Iniciar ${pendingCount} serviços` : 'Iniciar serviço'} onClose={onClose} footer={<ConfirmFooter c={c} label={bulk ? `Iniciar os ${pendingCount} serviços` : 'Iniciar serviço'} onCancel={onClose} />}>
      {one ? (
        <p className="gp-hint">
          <b>{one.code}</b> · {one.description}
        </p>
      ) : (
        bulk && (
          <p className="gp-hint">
            Todos os serviços pendentes desta ficha começam agora, com o mesmo mecânico:{' '}
            <b>
              {row.tasks
                .filter((t) => t.status === 'PENDING')
                .map((t) => t.code)
                .join(', ')}
            </b>
            .
          </p>
        )
      )}
      {open ? (
        <div className="gp-block" {...c.mark('gp-tech')}>
          <p className="gp-label">Mecânico</p>
          {technicians.isLoading ? (
            <Loading text="Carregando os mecânicos…" />
          ) : options.length === 0 ? (
            <p className="gp-hint">Nenhum mecânico ativo no cadastro de técnicos.</p>
          ) : (
            <Seg
              id="gp-tech"
              label="Mecânico"
              layout="grid"
              options={options}
              value={technicianId}
              onChange={(id) => {
                setPicked(id);
                setChoosing(false);
              }}
            />
          )}
        </div>
      ) : (
        <div className="gp-sum">
          <SummaryRow
            k="Mecânico"
            v={
              <>
                {chosen?.label ?? suggested?.name}
                {technicianId === suggested?.id && <small>o mesmo do último serviço</small>}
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
