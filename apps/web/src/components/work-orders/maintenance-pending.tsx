import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowRight } from 'lucide-react';
import { MAINTENANCE_PENDING_KINDS, type MaintenancePending, type MaintenancePendingItem, type MaintenancePendingKind } from '@app/shared';
import { api } from '@/lib/api-client';
import { formatRelative } from '@/lib/format';
import { useAuth } from '@/features/auth/use-auth';
import { useUiState } from '@/features/auth/use-ui-pref';
import { CollapsibleCard } from '@/components/ui/collapsible-card';

const KIND_LABEL: Record<MaintenancePendingKind, string> = {
  damage: 'Decidir avaria',
  rework: 'Refazer',
  overdue: 'Atrasadas',
  release: 'Liberar',
  close: 'Encerrar',
  material: 'Material',
  queue: 'Fila',
  unassigned: 'Sem técnico',
  inspection: 'Inspeção',
  backlog: 'Preventiva',
};
/** Quantas linhas aparecem antes do "Mostrar todas". */
const FIRST = 6;

/**
 * Pendências da Manutenção, no topo das Ordens de serviço: tudo o que espera a oficina
 * agora, do mais urgente ao menos, com a ação no próprio item (decidir a avaria da
 * limpeza, liberar o carro) ou um toque para a OS. Recolhe e filtra, salvo na conta.
 */
export function MaintenancePendingCard() {
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const canAct = user?.role === 'MANUTENCAO' || user?.role === 'ADMIN';
  const [kind, setKind] = useUiState<MaintenancePendingKind | ''>('os.pending.kind', '');
  const [all, setAll] = useState(false);

  const query = useQuery({
    queryKey: ['work-orders', 'maintenance-pending'],
    queryFn: () => api.get<MaintenancePending>('/work-orders/maintenance-pending'),
    refetchInterval: 30_000,
  });
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['work-orders'] });
    void queryClient.invalidateQueries({ queryKey: ['work-order'] });
    void queryClient.invalidateQueries({ queryKey: ['dashboard'] });
  };
  const act = useMutation({
    meta: {
      success: (_d: unknown, v: unknown) => {
        const { path, body } = v as { path: string; body?: { decision: string } };
        if (path.endsWith('/release')) return 'Carro liberado para a linha';
        return body?.decision === 'FIX_NOW' ? 'Avaria vira serviço: o carro volta à oficina' : 'Avaria vai para a próxima preventiva';
      },
    },
    mutationFn: ({ path, body }: { path: string; body?: { decision: string } }) => api.post(`/work-orders/${path}`, body),
    onSettled: refresh,
  });

  const items = query.data?.items ?? [];
  const kinds = MAINTENANCE_PENDING_KINDS.filter((k) => items.some((i) => i.kind === k));
  const current = kind && kinds.includes(kind) ? kind : '';
  const filtered = current ? items.filter((i) => i.kind === current) : items;
  const shown = all ? filtered : filtered.slice(0, FIRST);
  const urgent = items.filter((i) => i.severity !== 'info').length;

  return (
    <CollapsibleCard
      id="os.pending"
      className="tp-card mpend"
      label="Pendências da Manutenção"
      head={
        <div>
          <h3>
            Pendências da Manutenção{' '}
            {items.length > 0 && <span className={`mpend__total${urgent > 0 ? ' is-urgent' : ''}`}>{urgent > 0 ? `${urgent} para agir` : `${items.length}`}</span>}
          </h3>
          <span className="chart__hint">o que espera a oficina agora, do mais urgente ao menos; a ação está no próprio item</span>
        </div>
      }
    >
      {query.isPending ? (
        <div className="mpend__empty">Carregando…</div>
      ) : items.length === 0 ? (
        <div className="mpend__empty">Nada pendente: nenhuma avaria, atraso, material ou carro esperando a Manutenção.</div>
      ) : (
        <>
          <div className="tp-segmented mpend__filter" role="radiogroup" aria-label="Tipo de pendência">
            <button type="button" role="radio" aria-checked={current === ''} className={`tp-segmented__item${current === '' ? ' is-active' : ''}`} onClick={() => setKind('')}>
              Todas · {items.length}
            </button>
            {kinds.map((k) => (
              <button key={k} type="button" role="radio" aria-checked={current === k} className={`tp-segmented__item${current === k ? ' is-active' : ''}`} onClick={() => setKind(k)}>
                {KIND_LABEL[k]} · {items.filter((i) => i.kind === k).length}
              </button>
            ))}
          </div>
          <ul className="mpend__list">
            {shown.map((item) => (
              <PendingRow key={item.id} item={item} canAct={canAct} busy={act.isPending} onAct={(path, body) => act.mutate({ path, body })} />
            ))}
          </ul>
          {filtered.length > FIRST && (
            <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm mpend__more" onClick={() => setAll(!all)}>
              {all ? 'Mostrar menos' : `Mostrar todas (${filtered.length})`}
            </button>
          )}
        </>
      )}
    </CollapsibleCard>
  );
}

function PendingRow({
  item,
  canAct,
  busy,
  onAct,
}: {
  item: MaintenancePendingItem;
  canAct: boolean;
  busy: boolean;
  onAct: (path: string, body?: { decision: string }) => void;
}) {
  const to = item.kind === 'backlog' ? '/preventiva' : item.workOrderId ? `/os/${item.workOrderId}` : null;
  return (
    <li className={`mpend__item is-${item.severity}`}>
      <i className="mpend__dot" aria-hidden />
      <span className="mpend__car">{item.vehicleCode}</span>
      <div className="mpend__body">
        <span className="mpend__kind">
          {KIND_LABEL[item.kind]}
          {item.workOrderCode && ` · ${item.workOrderCode}`} · {formatRelative(item.since)}
        </span>
        <b>{item.title}</b>
        <span className="mpend__detail">{item.detail}</span>
      </div>
      <div className="mpend__acts">
        {item.kind === 'damage' && item.damageId && canAct ? (
          <>
            <button type="button" className="tp-btn tp-btn--secondary tp-btn--sm" disabled={busy} onClick={() => onAct(`cleaning/damage/${item.damageId}/decide`, { decision: 'DEFER' })}>
              Pode rodar
            </button>
            <button type="button" className="tp-btn tp-btn--primary tp-btn--sm" disabled={busy} onClick={() => onAct(`cleaning/damage/${item.damageId}/decide`, { decision: 'FIX_NOW' })}>
              Consertar agora
            </button>
          </>
        ) : item.kind === 'release' && canAct ? (
          <button type="button" className="tp-btn tp-btn--primary tp-btn--sm" disabled={busy} onClick={() => onAct(`${item.workOrderId}/release`)}>
            Liberar carro
          </button>
        ) : (
          to && (
            <Link to={to} className="tp-btn tp-btn--secondary tp-btn--sm">
              {item.kind === 'backlog' ? 'Preventiva' : 'Abrir OS'} <ArrowRight size={14} aria-hidden />
            </Link>
          )
        )}
      </div>
    </li>
  );
}
