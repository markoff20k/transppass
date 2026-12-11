import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Check, X } from 'lucide-react';
import type { GarageReleaseCheck, GarageReleaseResult, GarageReleaseTask, GarageSheetRow } from '@app/shared';
import { api } from '@/lib/api-client';
import type { RequiredField } from '@/lib/required';
import { garagePost } from './garage-api';
import { ConfirmFooter, LeaderConfirmBlock, useLeaderConfirm } from './leader-confirm';
import { CloseFooter, Loading, PanelShell, Seg } from './panel-kit';

type Inspection = 'APPROVED' | 'REJECTED';
const OTHER = '__outro__';

/** Caixinha L: o que falta para liberar, ou a liberação de uma vez (causa, inspeção e senha). */
export function ReleasePanel({ row, onClose }: { row: GarageSheetRow; onClose: () => void }) {
  const check = useQuery({
    queryKey: ['garage', 'release-check', row.workOrderId],
    queryFn: () => api.get<GarageReleaseCheck>(`/garage/${row.workOrderId}/release-check`),
    staleTime: 0,
    gcTime: 0,
  });

  if (check.isLoading || check.isError || !check.data) {
    return (
      <PanelShell row={row} letter="L" title="Liberar o carro" onClose={onClose} footer={<CloseFooter onClose={onClose} />}>
        {check.isLoading ? <Loading text="Conferindo a ficha…" /> : <p className="gp-hint">Não foi possível conferir a ficha. Feche e marque o L de novo.</p>}
      </PanelShell>
    );
  }

  if (check.data.blockers.length > 0) return <Blocked row={row} check={check.data} onClose={onClose} />;
  return <ReleaseForm row={row} check={check.data} onClose={onClose} />;
}

function Blocked({ row, check, onClose }: { row: GarageSheetRow; check: GarageReleaseCheck; onClose: () => void }) {
  return (
    <PanelShell row={row} letter="L" title="Ainda não dá para liberar" width={620} still onClose={onClose} footer={<CloseFooter onClose={onClose} />}>
      <ul className="gp-blockers">
        {check.blockers.map((b, i) => (
          <li key={i} className="gp-blocker">
            <dl>
              <div>
                <dt>O que falta</dt>
                <dd className="gp-blocker__what">{b.what}</dd>
              </div>
              <div>
                <dt>Quem resolve</dt>
                <dd>{b.who}</dd>
              </div>
            </dl>
          </li>
        ))}
      </ul>
      <p className="gp-text gp-text--next">Depois disso, marque o L de novo para liberar.</p>
    </PanelShell>
  );
}

function ReleaseForm({ row, check, onClose }: { row: GarageSheetRow; check: GarageReleaseCheck; onClose: () => void }) {
  const withCause = check.ready ? [] : check.tasks.filter((t) => t.needsCause);
  const inspects = !check.ready && check.tasks.length > 0;

  // Nada vem pré-marcado.
  const [causes, setCauses] = useState<Record<string, string>>({});
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [inspection, setInspection] = useState<Inspection | null>(null);
  const [reasonId, setReasonId] = useState<string | null>(null);
  const rejected = inspection === 'REJECTED';

  const fields: RequiredField[] = [
    ...withCause.map((t, i) => ({
      id: `gp-cause-${t.id}`,
      label: withCause.length > 1 ? `Causa do serviço ${i + 1}` : 'Causa do serviço',
      ok: !!causes[t.id],
    })),
    ...(inspects ? [{ id: 'gp-inspection', label: 'Inspeção', ok: !!inspection }] : []),
    ...(inspects && rejected ? [{ id: 'gp-reason', label: 'Motivo da reprovação', ok: !!reasonId }] : []),
  ];

  const c = useLeaderConfirm<GarageReleaseResult>({
    fields,
    run: (confirmToken) =>
      garagePost(`/garage/${row.workOrderId}/release`, {
        causes: withCause.map((t) => ({ taskId: t.id, failureModeCode: causes[t.id], ...(t.subsystemCode ? { subsystemCode: t.subsystemCode } : {}) })),
        ...(inspects && inspection ? { inspection: { result: inspection, ...(rejected && reasonId ? { reasonCodeId: reasonId } : {}) } } : {}),
        confirmToken,
      }),
    success: (r) => r.message,
    onDone: onClose,
  });

  const toCleaning = inspects && check.cleaningPending;
  const label = rejected ? 'Voltar para retrabalho' : toCleaning ? 'Enviar para a limpeza' : 'Liberar';

  return (
    <PanelShell row={row} letter="L" title="Liberar o carro" width={660} still onClose={onClose} footer={<ConfirmFooter c={c} label={label} onCancel={onClose} />}>
      {check.ready && <p className="gp-text">Serviços concluídos, inspeção aprovada e limpeza feita. Falta só a confirmação do Líder.</p>}

      {withCause.length > 0 && (
        <div className="gp-block">
          <p className="gp-label">{withCause.length > 1 ? 'Causa de cada serviço' : 'Causa do serviço'}</p>
          <div className="gp-svcs">
            {withCause.map((t, i) => (
              <Cause
                key={t.id}
                n={i + 1}
                task={t}
                failure={withCause.length === 1 && row.typeLetter === 'C' ? row.failure : null}
                value={causes[t.id] ?? null}
                expanded={!!expanded[t.id]}
                mark={c.mark(`gp-cause-${t.id}`)}
                onExpand={() => setExpanded((e) => ({ ...e, [t.id]: true }))}
                onChange={(code) => setCauses((v) => ({ ...v, [t.id]: code }))}
              />
            ))}
          </div>
        </div>
      )}

      {inspects && (
        <div className="gp-block" {...c.mark('gp-inspection')}>
          <p className="gp-label">Inspeção</p>
          <Seg<Inspection>
            id="gp-inspection"
            label="Inspeção"
            layout="tall"
            value={inspection}
            onChange={setInspection}
            options={[
              {
                value: 'APPROVED',
                label: (
                  <>
                    <Check size={20} aria-hidden /> Aprovado
                  </>
                ),
                hint: toCleaning ? 'Segue para a limpeza' : 'Libera o carro',
              },
              {
                value: 'REJECTED',
                label: (
                  <>
                    <X size={20} aria-hidden /> Reprovado
                  </>
                ),
                hint: 'Volta para retrabalho',
              },
            ]}
          />
        </div>
      )}

      {inspects && rejected && (
        <div className="gp-block" {...c.mark('gp-reason')}>
          <p className="gp-label">Motivo da reprovação</p>
          {check.rejectionReasons.length === 0 ? (
            <p className="gp-hint">Nenhum motivo de reprovação cadastrado. Peça ao PCM para cadastrar em Catálogos.</p>
          ) : (
            <Seg
              id="gp-reason"
              label="Motivo da reprovação"
              value={reasonId}
              onChange={setReasonId}
              options={check.rejectionReasons.map((r) => ({ value: r.id, label: r.description }))}
            />
          )}
        </div>
      )}

      {check.leftover.length > 0 && (
        <p className="gp-note">
          <b>
            {check.leftover.length === 1 ? '1 serviço não iniciado fica' : `${check.leftover.length} serviços não iniciados ficam`} para a próxima parada do carro
          </b>
          {': '}
          {check.leftover
            .slice(0, 4)
            .map((t) => t.code)
            .join(', ')}
          {check.leftover.length > 4 ? ` e mais ${check.leftover.length - 4}` : ''}. Saem desta ficha e voltam como pendência.
        </p>
      )}
      <LeaderConfirmBlock c={c} />
    </PanelShell>
  );
}

interface CauseProps {
  n: number;
  task: GarageReleaseTask;
  /** A falha da linha, quando este é o serviço dela. */
  failure: GarageSheetRow['failure'] | null;
  value: string | null;
  expanded: boolean;
  mark: { 'data-missing'?: 'true' };
  onExpand: () => void;
  onChange: (code: string) => void;
}

/** A causa do serviço em um toque: as mais comuns e "Outro", que abre todos os modos de falha. */
function Cause({ n, task, failure, value, expanded, mark, onExpand, onChange }: CauseProps) {
  // O serviço da falha (o único com causa a informar) leva o nome que a planilha mostra, e não
  // o texto de cadastro do serviço; com mais de um serviço, cada um mantém a própria descrição.
  const name = failure?.title ?? task.description;
  const detail = failure ? failure.detail : task.subsystemName && !task.description.includes(task.subsystemName) ? task.subsystemName : null;
  const hasMore = task.allCauses.length > task.causes.length;
  // A escolhida fora das mais comuns mantém a lista inteira aberta.
  const full = expanded || task.causes.length === 0 || (!!value && !task.causes.some((o) => o.code === value));
  const shown = full ? task.allCauses : task.causes;
  const options = [...shown.map((o) => ({ value: o.code, label: o.name })), ...(!full && hasMore ? [{ value: OTHER, label: 'Outro' }] : [])];

  return (
    <div className="gp-svc" {...mark}>
      <p className="gp-svc__name">
        <span className="gp-svc__n">{n}</span>
        <span>
          {name}
          {detail && <small> · {detail}</small>}
        </span>
      </p>
      <Seg id={`gp-cause-${task.id}`} label={`Causa do serviço ${n}`} options={options} value={value} onChange={(code) => (code === OTHER ? onExpand() : onChange(code))} />
    </div>
  );
}
