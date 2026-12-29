import { useMemo, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { UserRole, WORK_ORDER_TYPE_LABELS, canDeliverPartial, type MaterialRequestRow } from '@app/shared';
import { api } from '@/lib/api-client';
import { formatDate, formatDateTime, formatNumber } from '@/lib/format';
import { usePager } from '@/lib/pager';
import { useTableFilters } from '@/lib/table-filters';
import { useAuth } from '@/features/auth/use-auth';
import { CarCode, useCarLabel } from '@/components/ui/car-code';
import { CollapsibleCard } from '@/components/ui/collapsible-card';
import { BrandLoader } from '@/components/brand/brand-loader';
import { Modal } from '@/components/ui/modal';
import { Pager } from '@/components/ui/pager';
import { FilterEmpty, FilterRow, FilterTools } from '@/components/ui/table-filters';
import { EmptyState } from '@/components/ui/empty-state';
import { QueryError } from '@/components/ui/query-error';
import { PurchaseReceivedModal, purchaseArrivalOf, type PurchaseArrival } from './purchase-received';

const TITLE = 'Pedidos aguardando peça';
const NO_STOCK = 'Sem saldo';
const WAITING = 'Aguardando peça';
/** O saldo livre cobre só uma parte do pedido: a fila do balcão entrega o que tem. */
const PARTIAL = 'Saldo parcial';
const COLUMNS = 8;

/**
 * Em falta: o pedido segura o serviço e o almoxarifado não tem a peça livre para ele
 * (o saldo menos o que outros pedidos já reservaram), ou ele já está aguardando peça.
 */
export const isMissing = (r: MaterialRequestRow) =>
  r.blocksTask && (r.status === 'WAITING_PART' || (r.status === 'REQUESTED' && r.availableQty < r.quantity));

const situation = (r: MaterialRequestRow) => (r.status === 'WAITING_PART' ? WAITING : canDeliverPartial(r) ? PARTIAL : NO_STOCK);

/**
 * Almoxarifado: o que falta para OS em atendimento (corretiva, socorro,
 * preventiva) e segura o carro. "Material chegou" registra a entrada da peça:
 * o saldo sobe, o pedido sai separado, a espera termina e a OS deixa de
 * aguardar peça; Manutenção e PCM são avisados. A entrega na valeta, que solta
 * a sub-OS, segue no painel do pedido. Clicar na linha abre esse painel.
 * Quando o material tem compra a caminho, o botão da linha é "Compra chegou": a
 * chegada entra pelo recebimento da compra, que soma o saldo uma vez só.
 */
export function MissingMaterials({ rows, onOpen, loading = false, error = false, onRetry }: { rows: MaterialRequestRow[]; onOpen: (row: MaterialRequestRow) => void; /** Pedidos ainda chegando: o cartão fica no lugar com o próprio loader. */ loading?: boolean; /** A carga dos pedidos falhou: erro no cartão, nunca "nenhum material em falta". */ error?: boolean; onRetry?: () => void }) {
  const { user } = useAuth();
  const carLabel = useCarLabel();
  const qc = useQueryClient();
  // A API só deixa o Almoxarifado (e o ADMIN) registrar a chegada.
  const canAct = user?.role === UserRole.ADMIN || user?.role === UserRole.ESTOQUE;
  const [arriving, setArriving] = useState<MaterialRequestRow | null>(null);
  // A compra a caminho cuja chegada está sendo confirmada ("Compra chegou").
  const [receiving, setReceiving] = useState<PurchaseArrival | null>(null);

  // A espera mais antiga primeiro: é a que segura carro há mais tempo.
  const missing = useMemo(() => rows.filter(isMissing).sort((a, b) => a.requestedAt.localeCompare(b.requestedAt)), [rows]);
  const filters = useTableFilters('estoque-falta', missing, [
    { key: 'vehicle', kind: 'text', label: 'carro', get: (r) => (r.vehicleCode ? `${r.vehicleCode} ${carLabel(r.vehicleCode)}` : null), placeholder: 'Prefixo' },
    { key: 'workOrder', kind: 'text', label: 'ordem de serviço', get: (r) => `${r.taskNumber ?? r.workOrderCode ?? ''} ${r.workOrderType ? WORK_ORDER_TYPE_LABELS[r.workOrderType] : ''}`, placeholder: 'Código, tipo' },
    { key: 'material', kind: 'text', label: 'material', get: (r) => `${r.materialCode} — ${r.materialDescription}` },
    { key: 'quantity', kind: 'number', label: 'quantidade', get: (r) => r.quantity },
    { key: 'situation', kind: 'select', label: 'situação', get: situation, options: [NO_STOCK, PARTIAL, WAITING], all: 'Todas' },
    { key: 'expected', kind: 'text', label: 'prazo', get: (r) => (r.partWaiting ? `${formatDate(r.partWaiting.expectedAt)}${r.partWaiting.isOverdue ? ' vencido' : ''}` : 'sem prazo'), placeholder: 'dd/mm' },
    { key: 'requestedAt', kind: 'text', label: 'pedido em', get: (r) => formatDateTime(r.requestedAt), placeholder: 'dd/mm' },
    { key: 'action', kind: 'none' },
  ], { car: (r) => r.vehicleCode });
  const pager = usePager('estoque-falta', filters.rows.length, filters.resetKey);

  const arrive = useMutation({
    meta: {
      success: (d: unknown) => {
        const r = d as MaterialRequestRow;
        if (!r.workOrderCode && r.eventCode) return `Chegada registrada para a falha ${r.eventCode}: a peça fica separada até a OS abrir`;
        return `Chegada registrada${r.workOrderCode ? ` para a ${r.workOrderCode}` : ''}: entregue na valeta para liberar o serviço`;
      },
    },
    mutationFn: (r: MaterialRequestRow) => api.post<MaterialRequestRow>(`/materials/requests/${r.id}/arrived`),
    onSuccess: () => {
      for (const key of [['materials'], ['work-order'], ['work-orders'], ['queue'], ['pending']]) void qc.invalidateQueries({ queryKey: key });
      setArriving(null);
    },
  });

  return (
    <CollapsibleCard
      id="estoque.falta"
      className="tp-card"
      headClassName="tp-card__head"
      label={TITLE}
      head={
        <>
          <div>
            <h3>{TITLE}</h3>
            <span className="chart__hint">peças que as OS pediram e o Almoxarifado não tem; informe a chegada para liberar o serviço</span>
          </div>
          {missing.length > 0 && <FilterTools filters={filters} />}
        </>
      }
    >
      {loading ? (
        <BrandLoader size={40} label="Carregando" />
      ) : error ? (
        <QueryError onRetry={onRetry} />
      ) : missing.length === 0 ? (
        <EmptyState title="Nenhum pedido aguardando peça" hint="Toda peça pedida pelas OS tem saldo. Material com saldo zerado, ainda sem pedido, aparece na Agenda de reposição, logo acima." />
      ) : (
        <div className="tp-table-wrap">
          <table className="tp-table tp-table--filters">
            <thead>
              <tr>
                <th>Carro</th>
                <th>OS</th>
                <th>Material</th>
                <th className="is-num">Qtd</th>
                <th>Situação</th>
                <th>Prazo</th>
                <th>Pedido em</th>
                <th className="is-action" aria-label="Ações" />
              </tr>
              <FilterRow filters={filters} />
            </thead>
            <tbody>
              <FilterEmpty filters={filters} colSpan={COLUMNS}>Nenhum material com esses filtros.</FilterEmpty>
              {pager.slice([...filters.rows]).map((r) => (
                <tr
                  key={r.id}
                  className={`is-clickable${r.partWaiting?.isOverdue ? ' is-pending' : ''}`}
                  onClick={() => onOpen(r)}
                  tabIndex={0}
                  onKeyDown={(e) => e.key === 'Enter' && onOpen(r)}
                >
                  <td className="is-strong">{r.vehicleCode ? <CarCode code={r.vehicleCode} /> : '—'}</td>
                  <td>
                    {r.taskNumber ?? r.workOrderCode ? (
                      <span className="tp-ref">{r.taskNumber ?? r.workOrderCode}</span>
                    ) : r.eventCode ? (
                      <span className="tp-ref">Falha {r.eventCode}</span>
                    ) : (
                      '—'
                    )}
                    {r.workOrderType ? <span className="mat-sub">{WORK_ORDER_TYPE_LABELS[r.workOrderType]}</span> : r.eventCode && <span className="mat-sub">sem OS</span>}
                  </td>
                  <td className="stock-mat">
                    <span className="stock-mat__code">{r.materialCode}</span>
                    <span className="stock-mat__name">{r.materialDescription}</span>
                    <span className="mat-sub">
                      <span className={r.availableQty <= 0 ? 'sq-warn' : undefined}>saldo livre {formatNumber(r.availableQty)}</span>
                      {/* O que faltou de uma entrega parcial: quanto do pedido inteiro já saiu. */}
                      {r.partial ? ` · ${formatNumber(r.partial.deliveredQty)} de ${formatNumber(r.partial.totalQty)} já ${r.partial.deliveredQty === 1 ? 'entregue' : 'entregues'}` : ''}
                    </span>
                  </td>
                  <td className="is-num">{formatNumber(r.quantity)}</td>
                  <td>
                    <span className="tp-badge tp-badge--status tp-badge--warning">{situation(r)}</span>
                  </td>
                  <td className="tp-muted">
                    {r.partWaiting ? (
                      <>
                        {formatDate(r.partWaiting.expectedAt)}
                        {r.partWaiting.isOverdue && <span className="mat-sub" style={{ color: 'var(--color-pending-text)' }}>Vencido</span>}
                      </>
                    ) : (
                      'sem prazo'
                    )}
                  </td>
                  <td className="tp-muted stock-nowrap">{formatDateTime(r.requestedAt)}</td>
                  <td className="is-action" onClick={(e) => e.stopPropagation()}>
                    {/* Com saldo parcial a chegada somaria o pedido inteiro ao saldo: lá na Fila, entrega-se o que tem e a chegada vale para o que falta. */}
                    {/* Com compra a caminho, a chegada entra pelo recebimento da compra: soma o saldo uma vez e libera os pedidos. */}
                    {canAct && r.openPurchase ? (
                      <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" onClick={() => setReceiving(purchaseArrivalOf(r, r.openPurchase!))}>
                        Compra chegou
                      </button>
                    ) : (
                      canAct &&
                      !canDeliverPartial(r) && (
                        <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" onClick={() => setArriving(r)}>
                          Material chegou
                        </button>
                      )
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <Pager pager={pager} label="materiais" />
        </div>
      )}

      {arriving && (
        <Modal
          open
          onClose={() => !arrive.isPending && setArriving(null)}
          title="Material chegou"
          description={`${arriving.materialCode} — ${arriving.materialDescription} · ${formatNumber(arriving.quantity)} para a ${arriving.taskNumber ?? arriving.workOrderCode ?? 'OS'}${arriving.vehicleCode ? ` · carro ${carLabel(arriving.vehicleCode)}` : ''}`}
          footer={
            <>
              <button type="button" className="tp-btn tp-btn--ghost" disabled={arrive.isPending} onClick={() => setArriving(null)}>
                Cancelar
              </button>
              <button type="button" className="tp-btn tp-btn--primary" disabled={arrive.isPending} onClick={() => arrive.mutate(arriving)}>
                {arrive.isPending ? 'Registrando' : 'Registrar a chegada'}
              </button>
            </>
          }
        >
          <ul className="pvr__join">
            <li>O saldo sobe {formatNumber(arriving.quantity)} e o pedido fica separado para a entrega na valeta.</li>
            <li>Se nada mais falta para a {arriving.workOrderCode ?? 'OS'}, ela deixa de aguardar peça e o carro volta ao serviço (ou para a fila da garagem, se ainda não entrou na valeta).</li>
            <li>Manutenção e PCM são avisados. O serviço volta a andar quando a peça for entregue na valeta.</li>
          </ul>
        </Modal>
      )}
      {receiving && <PurchaseReceivedModal arrival={receiving} onClose={() => setReceiving(null)} />}
    </CollapsibleCard>
  );
}
