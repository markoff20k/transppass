import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Check, X } from 'lucide-react';
import { TASK_STATUSES_SETTLED, type GarageReleaseCheck, type GarageReleaseResult, type GarageReleaseTask, type GarageSheetRow } from '@app/shared';
import { api } from '@/lib/api-client';
import type { RequiredField } from '@/lib/required';
import { garagePost } from './garage-api';
import { ConfirmFooter, LeaderConfirmBlock, useLeaderConfirm } from './leader-confirm';
import { CloseFooter, Loading, PanelShell, Seg } from './panel-kit';
import { RepeatAlert } from './workshop-advice';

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
        {check.isLoading ? <Loading text="Abrindo a ficha" /> : <p className="gp-hint">Não foi possível abrir a ficha. Feche o painel e tente novamente.</p>}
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
      <p className="gp-text gp-text--next">Resolvidas as pendências, marque o L novamente para liberar.</p>
    </PanelShell>
  );
}

function ReleaseForm({ row, check, onClose }: { row: GarageSheetRow; check: GarageReleaseCheck; onClose: () => void }) {
  const withCause = check.ready ? [] : check.tasks.filter((t) => t.needsCause);
  const inspects = !check.ready && check.tasks.length > 0;
  // Corretiva ainda aberta (iniciada ou não): só libera com o Líder marcando como concluída.
  const toConclude = check.ready ? [] : check.tasks.filter((t) => t.corrective && !TASK_STATUSES_SETTLED.includes(t.status));
  // Ficha com um serviço só (contam todos os da ficha, não só os que faltam): o defeito já está na
  // faixa do carro e não se repete. Com mais de um, cada bloco diz de qual serviço fala.
  const soleService = row.typeLetter === 'C' && row.tasks.length === 1 && check.tasks.length <= 1;

  // Nada vem pré-marcado.
  const [done, setDone] = useState<Record<string, boolean>>({});
  const [causes, setCauses] = useState<Record<string, string>>({});
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [inspection, setInspection] = useState<Inspection | null>(null);
  const [reasonId, setReasonId] = useState<string | null>(null);
  const rejected = inspection === 'REJECTED';

  const fields: RequiredField[] = [
    ...toConclude.map((t) => ({
      id: `gp-done-${t.id}`,
      label: toConclude.length > 1 ? `Corretiva ${t.code} concluída` : 'Corretiva concluída',
      ok: !!done[t.id],
    })),
    ...withCause.map((t, i) => ({
      id: `gp-cause-${t.id}`,
      label: withCause.length > 1 ? `Defeito constatado ${i + 1}` : 'Defeito constatado',
      ok: !!causes[t.id],
    })),
    ...(inspects ? [{ id: 'gp-inspection', label: 'Inspeção', ok: !!inspection }] : []),
    ...(inspects && rejected ? [{ id: 'gp-reason', label: 'Motivo da reprovação', ok: !!reasonId }] : []),
  ];

  const c = useLeaderConfirm<GarageReleaseResult>({
    fields,
    run: (confirmToken) =>
      garagePost(`/garage/${row.workOrderId}/release`, {
        correctiveDone: toConclude.filter((t) => done[t.id]).map((t) => t.id),
        // Com a tabela de defeitos constatados do sistema, vai o código dela; sem ela, o modo de falha.
        causes: withCause.map((t) => ({
          taskId: t.id,
          ...(t.found.length ? { foundCode: causes[t.id] } : { failureModeCode: causes[t.id] }),
          ...(t.subsystemCode ? { subsystemCode: t.subsystemCode } : {}),
        })),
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
      {/* A mesma falha voltando: o Líder vê antes de soltar o carro. Não trava a liberação. */}
      <RepeatAlert vehicleId={row.vehicleId} compact />
      {check.ready && <p className="gp-text">Serviços concluídos, inspeção aprovada e limpeza feita. Falta só a confirmação do Líder.</p>}

      {toConclude.length > 0 && (
        <div className="gp-block">
          <p className="gp-label">Corretiva</p>
          <div className="gp-svcs">
            {toConclude.map((t) => {
              const inStrip = soleService;
              const note = t.rework ? 'retrabalho' : t.status === 'PENDING' ? 'não marcada como iniciada' : null;
              return (
              <div key={t.id} className="gp-svc" {...c.mark(`gp-done-${t.id}`)}>
                {inStrip ? (
                  note && (
                    <p className="gp-hint">
                      {t.code} · {note}
                    </p>
                  )
                ) : (
                  <p className="gp-svc__name">
                    <span className="gp-svc__n">{t.code}</span>
                    <span>
                      {t.description}
                      {note && <small> · {note}</small>}
                    </span>
                  </p>
                )}
                <Seg
                  id={`gp-done-${t.id}`}
                  label={`Corretiva ${t.code} concluída`}
                  layout="tall"
                  value={done[t.id] ? 'done' : null}
                  onChange={() => setDone((v) => ({ ...v, [t.id]: !v[t.id] }))}
                  options={[
                    {
                      value: 'done',
                      label: (
                        <>
                          <Check size={20} aria-hidden /> Concluída
                        </>
                      ),
                      hint: 'O mecânico avisou que terminou a correção',
                    },
                  ]}
                />
              </div>
              );
            })}
          </div>
        </div>
      )}

      {withCause.length > 0 && (
        <div className="gp-block">
          <p className="gp-label">{withCause.length > 1 ? 'Defeito constatado em cada serviço' : 'Defeito constatado'}</p>
          <div className="gp-svcs">
            {withCause.map((t, i) => (
              <Cause
                key={t.id}
                n={i + 1}
                task={t}
                failure={soleService ? row.failure : null}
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
                tone: 'success',
              },
              {
                value: 'REJECTED',
                label: (
                  <>
                    <X size={20} aria-hidden /> Reprovado
                  </>
                ),
                hint: 'Volta para retrabalho',
                tone: 'danger',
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
            {check.leftover.length === 1 ? '1 serviço da preventiva não iniciado fica' : `${check.leftover.length} serviços da preventiva não iniciados ficam`} para a próxima parada do carro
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

/**
 * O defeito constatado em um toque: os mais vistos para o sistema na tabela da Transppass e
 * "Outro", que abre o grupo inteiro. Sistema sem tabela: os modos de falha, como antes.
 */
function Cause({ n, task, failure, value, expanded, mark, onExpand, onChange }: CauseProps) {
  // O serviço da falha (o único com causa a informar) leva o nome que a planilha mostra, e não
  // o texto de cadastro do serviço; com mais de um serviço, cada um mantém a própria descrição.
  const name = failure?.title ?? task.description;
  const detail = failure ? failure.detail : task.subsystemName && !task.description.includes(task.subsystemName) ? task.subsystemName : null;
  const useFound = task.found.length > 0;
  const top = useFound ? task.found : task.causes;
  const every = useFound ? task.allFound : task.allCauses;
  const hasMore = every.length > top.length;
  // A escolhida fora das mais comuns mantém a lista inteira aberta.
  const full = expanded || top.length === 0 || (!!value && !top.some((o) => o.code === value));
  const shown = full ? every : top;
  const options = [...shown.map((o) => ({ value: o.code, label: o.name })), ...(!full && hasMore ? [{ value: OTHER, label: 'Outro' }] : [])];

  return (
    <div className="gp-svc" {...mark}>
      {/* Um serviço só: o defeito alegado já está na faixa do carro. */}
      {!failure && (
        <p className="gp-svc__name">
          <span className="gp-svc__n">{n}</span>
          <span>
            {name}
            {detail && <small> · {detail}</small>}
          </span>
        </p>
      )}
      <Seg id={`gp-cause-${task.id}`} label={`Defeito constatado ${n}`} layout="grid" options={options} value={value} onChange={(code) => (code === OTHER ? onExpand() : onChange(code))} />
    </div>
  );
}
