import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Check, Droplets } from 'lucide-react';
import { USER_ROLE_LABELS, type CleaningQueue, type CleaningQueueRow, type UserRole } from '@app/shared';
import { ApiError, api } from '@/lib/api-client';
import { formatMinutes } from '@/lib/format';
import { useAuth } from '@/features/auth/use-auth';
import { usePageHeader } from '@/components/shell/page-header.context';
import { BrandLoader } from '@/components/brand/brand-loader';
import { BusRender } from '@/components/bus/bus-render';
import { CarCode, useCarInfo, useCarLabel } from '@/components/ui/car-code';
import { Drawer } from '@/components/ui/drawer';
import { MissingHint } from '@/components/ui/missing-hint';
import { useRequired } from '@/lib/required';
import { RequestCleaningDrawer } from '@/components/cleaning/request-cleaning-drawer';
import { CAN_REQUEST_CLEANING } from '@/components/cleaning/can-request-cleaning';

const QUERY_KEY = ['work-orders', 'cleanings'] as const;
const formatTime = (iso: string) => new Date(iso).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
const minutesSince = (iso: string) => Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60_000));

/**
 * Limpeza: a tela da equipe da limpeza (terceirizada). Um cartão por carro que a
 * oficina já encerrou, com o checklist do contrato em itens grandes; marcar o primeiro
 * item já começa a limpeza, e o botão do fim do cartão conclui — e, para quem pode
 * liberar (Manutenção, RN-04), já devolve o carro à operação no mesmo lugar.
 * Também entram aqui as OS de limpeza ("Solicitar limpeza", CCO, PCM e Manutenção): o
 * carro que só precisa de limpeza, sem passar pela oficina.
 */
export function CleaningPage() {
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const [damageFor, setDamageFor] = useState<CleaningQueueRow | null>(null);
  const [requesting, setRequesting] = useState(false);
  const canRelease = user?.role === 'MANUTENCAO' || user?.role === 'ADMIN';
  const canRequest = CAN_REQUEST_CLEANING.includes(user?.role ?? '');
  const showOs = user?.role !== 'LIMPEZA';

  usePageHeader({
    eyebrow: 'Execução',
    title: 'Limpeza',
    description: 'Carros que esperam a limpeza do contrato: os que a oficina terminou e os pedidos de limpeza.',
    actions: canRequest ? (
      <button type="button" className="tp-btn tp-btn--primary tp-btn--sm" onClick={() => setRequesting(true)}>
        <Droplets size={14} aria-hidden /> Solicitar limpeza
      </button>
    ) : undefined,
  });

  const query = useQuery({
    queryKey: QUERY_KEY,
    queryFn: () => api.get<CleaningQueue>('/work-orders/cleanings'),
    refetchInterval: 30_000,
  });

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['work-orders'] });
    void queryClient.invalidateQueries({ queryKey: ['work-order'] });
    void queryClient.invalidateQueries({ queryKey: ['dashboard'] });
    void queryClient.invalidateQueries({ queryKey: ['fleet-panel'] });
  };

  if (query.isPending) return <BrandLoader size={44} label="Carregando a limpeza" />;
  const items = query.data?.items ?? [];
  const waiting = items.filter((i) => i.status === 'PENDING').length;
  const cleaning = items.filter((i) => i.status === 'IN_PROGRESS').length;
  const done = items.filter((i) => i.status === 'DONE').length;

  return (
    <>
      <div className="tp-kpi-row clean-kpis">
        <div className="tp-kpi">
          <span className="tp-kpi__label">Esperando limpeza</span>
          <strong className="tp-kpi__value">{waiting}</strong>
          <span className="tp-kpi__note">da oficina e pedidos</span>
        </div>
        {/* As mesmas cores do cartão: esperando âmbar, em limpeza azul, limpo verde. */}
        <div className={`tp-kpi ${cleaning > 0 ? 'tp-kpi--info' : ''}`}>
          <span className="tp-kpi__label">Em limpeza</span>
          <strong className="tp-kpi__value">{cleaning}</strong>
          <span className="tp-kpi__note">checklist começado</span>
        </div>
        <div className={`tp-kpi ${done > 0 ? 'tp-kpi--good' : ''}`}>
          <span className="tp-kpi__label">Limpos, para liberar</span>
          <strong className="tp-kpi__value">{done}</strong>
          <span className="tp-kpi__note">a Manutenção devolve à operação</span>
        </div>
        <div className="tp-kpi">
          <span className="tp-kpi__label">Limpezas hoje</span>
          <strong className="tp-kpi__value">{query.data?.doneToday ?? 0}</strong>
          <span className="tp-kpi__note">concluídas desde 0h</span>
        </div>
      </div>

      {items.length === 0 ? (
        <section className="tp-card clean-empty">
          <Droplets size={28} aria-hidden />
          <b>Nenhum carro esperando limpeza.</b>
          <span className="tp-muted">Quando a oficina encerrar uma OS ou alguém solicitar limpeza, o carro aparece aqui.</span>
        </section>
      ) : (
        <div className="clean-grid">
          {items.map((row) => (
            <CleaningCard key={row.workOrderId} row={row} canRelease={canRelease} showOs={showOs} onChanged={refresh} onDamage={() => setDamageFor(row)} />
          ))}
        </div>
      )}

      <DamageDrawer
        row={damageFor}
        onClose={() => setDamageFor(null)}
        onDone={() => {
          setDamageFor(null);
          refresh();
        }}
      />
      <RequestCleaningDrawer open={requesting} onClose={() => setRequesting(false)} />
    </>
  );
}

function CleaningCard({
  row,
  canRelease,
  showOs,
  onChanged,
  onDamage,
}: {
  row: CleaningQueueRow;
  canRelease: boolean;
  showOs: boolean;
  onChanged: () => void;
  onDamage: () => void;
}) {
  const queryClient = useQueryClient();
  const carLabel = useCarLabel();
  const car = carLabel(row.vehicleCode);
  // Prefixo em cima, modelo e tecnologia embaixo: é como a limpeza reconhece o carro (a placa fica na ficha).
  const info = useCarInfo()(row.vehicleCode);
  const total = row.checklist.length;
  const checked = row.checklist.filter((c) => c.isChecked).length;
  const allChecked = total > 0 && checked === total;
  const isDone = row.status === 'DONE';
  // Quem pode liberar e já tem a inspeção aprovada conclui e devolve o carro num toque só.
  const releaseHere = canRelease && row.inspectionDone && row.pendingDamages === 0;
  // A OS aberta à mão não tirou o carro da linha: o fim dela é concluir a OS, não liberar o carro.
  const manual = row.isManual;

  const toggle = useMutation({
    mutationFn: ({ id, isChecked }: { id: string; isChecked: boolean }) => api.patch(`/work-orders/cleaning/checklist/${id}`, { isChecked }),
    // O item vira na hora; se o servidor recusar, a lista volta como estava.
    onMutate: async ({ id, isChecked }) => {
      await queryClient.cancelQueries({ queryKey: QUERY_KEY });
      const previous = queryClient.getQueryData<CleaningQueue>(QUERY_KEY);
      queryClient.setQueryData<CleaningQueue>(QUERY_KEY, (q) =>
        q
          ? {
              ...q,
              items: q.items.map((it) =>
                it.workOrderId === row.workOrderId
                  ? { ...it, status: it.status === 'PENDING' && isChecked ? 'IN_PROGRESS' : it.status, checklist: it.checklist.map((c) => (c.id === id ? { ...c, isChecked } : c)) }
                  : it,
              ),
            }
          : q,
      );
      return { previous };
    },
    onError: (_e, _v, ctx) => {
      if (ctx?.previous) queryClient.setQueryData(QUERY_KEY, ctx.previous);
    },
    onSettled: onChanged,
  });

  const finish = useMutation({
    meta: {
      success: (_d: unknown, release: unknown) =>
        release
          ? manual
            ? `Carro ${car} limpo e ${row.workOrderCode} concluída`
            : `Carro ${car} limpo e liberado para a linha`
          : `Limpeza do carro ${car} concluída`,
    },
    mutationFn: async (release: boolean) => {
      if (!isDone) await api.post(`/work-orders/${row.workOrderId}/cleaning/finish`);
      if (release) await api.post(`/work-orders/${row.workOrderId}/release`);
    },
    onSettled: onChanged,
  });

  const waitingMin = minutesSince(row.waitingSince);
  const tone = isDone ? 'is-done' : row.status === 'IN_PROGRESS' ? 'is-cleaning' : 'is-waiting';

  return (
    <article className={`tp-card clean-card ${tone}`}>
      <header className="clean-card__head">
        <div className="clean-card__bus">
          <BusRender vehicleClass={row.vehicleClass} technology={row.technology} code={row.vehicleCode} width={170} title={`Carro ${car}`} />
        </div>
        <div className="clean-card__id">
          <span className="clean-card__code"><CarCode code={row.vehicleCode} /></span>
          <span className="clean-card__sub">
            {/* Modelo e tecnologia numa linha, a OS na de baixo: sem separador solto quando a linha quebra. */}
            {info && <span className="clean-card__model">{info}</span>}
            {showOs && (
              <>
                {/* A OS de limpeza que nasceu no encerramento técnico; sem ela (limpeza antiga ou avulsa), a OS do carro. */}
                {row.cleaningOrder ? (
                  <Link to={`/os/${row.cleaningOrder.id}`} className="tp-ref" title={`OS de limpeza ligada à ${row.workOrderCode}`}>
                    {row.cleaningOrder.code}
                  </Link>
                ) : (
                  <Link to={`/os/${row.workOrderId}`} className="tp-ref">{row.workOrderCode}</Link>
                )}
              </>
            )}
          </span>
          <span className="clean-card__since">
            {isDone
              ? manual
                ? 'limpo, aguardando a conclusão da OS'
                : 'limpo, aguardando a liberação'
              : waitingMin < 1
                ? 'chegou agora'
                : row.status === 'IN_PROGRESS'
                  ? `chegou há ${formatMinutes(waitingMin)}`
                  : `esperando há ${formatMinutes(waitingMin)}`}
          </span>
        </div>
        <span className={`tp-badge tp-badge--status ${isDone ? 'tp-badge--success' : row.status === 'IN_PROGRESS' ? 'tp-badge--info' : ''}`}>
          {isDone ? 'Limpo' : row.status === 'IN_PROGRESS' ? 'Em limpeza' : 'Esperando'}
        </span>
      </header>

      {row.request && (
        <p className="clean-card__ask">
          <Droplets size={16} aria-hidden />
          <span className="clean-card__ask-text">
            <b>Pedido de limpeza</b>
            {row.request.reason ? ` · ${row.request.reason}` : ''}
          </span>
          <span className="clean-card__ask-who">
            {USER_ROLE_LABELS[row.request.byRole as UserRole] ?? row.request.byRole} · {formatTime(row.request.at)}
          </span>
        </p>
      )}

      <div className="clean-card__progress" aria-hidden>
        <i style={{ width: `${total ? Math.round((checked / total) * 100) : 0}%` }} />
      </div>
      <span className="clean-card__count">{checked} de {total} itens</span>

      <ul className="clean-list">
        {row.checklist.map((item) => (
          <li key={item.id}>
            <label className={`clean-item${item.isChecked ? ' is-checked' : ''}${isDone ? ' is-locked' : ''}`}>
              <input
                type="checkbox"
                checked={item.isChecked}
                disabled={isDone || toggle.isPending}
                onChange={(e) => toggle.mutate({ id: item.id, isChecked: e.target.checked })}
              />
              <span className="clean-item__box" aria-hidden>
                <Check size={18} strokeWidth={3} />
              </span>
              <span className="clean-item__text">{item.description}</span>
            </label>
          </li>
        ))}
      </ul>

      <footer className="clean-card__foot">
        {!isDone && (
          <button type="button" className="tp-btn tp-btn--secondary tp-btn--touch clean-card__damage" onClick={onDamage}>
            <AlertTriangle size={18} aria-hidden /> Registrar avaria
            {row.damageCount > 0 && <span className="clean-card__damage-n">{row.damageCount}</span>}
          </button>
        )}
        <div className="clean-card__action">
          {!isDone ? (
            <>
              <button
                type="button"
                className="tp-btn tp-btn--primary tp-btn--touch"
                disabled={!allChecked || finish.isPending}
                onClick={() => finish.mutate(releaseHere)}
              >
                {finish.isPending ? 'Concluindo…' : releaseHere ? (manual ? 'Concluir limpeza e OS' : 'Concluir e liberar o carro') : 'Concluir limpeza'}
              </button>
              {!allChecked && (
                <span className="clean-card__hint">
                  {total - checked === 1 ? 'Falta marcar 1 item' : `Falta marcar ${total - checked} itens`}
                </span>
              )}
            </>
          ) : releaseHere ? (
            <button type="button" className="tp-btn tp-btn--primary tp-btn--touch" disabled={finish.isPending} onClick={() => finish.mutate(true)}>
              {finish.isPending ? (manual ? 'Concluindo…' : 'Liberando…') : manual ? 'Concluir OS' : 'Liberar carro'}
            </button>
          ) : (
            <span className="clean-card__waiting">
              {row.pendingDamages > 0
                ? 'Avaria aguardando a decisão da Manutenção'
                : row.inspectionDone
                  ? manual
                    ? 'A Manutenção conclui a OS'
                    : 'A Manutenção libera o carro'
                  : 'Aguardando a inspeção do serviço'}
            </span>
          )}
        </div>
      </footer>
    </article>
  );
}

/** Avaria vista na limpeza: a equipe só registra; a Manutenção é avisada e decide (consertar agora ou na preventiva). */
function DamageDrawer({ row, onClose, onDone }: { row: CleaningQueueRow | null; onClose: () => void; onDone: () => void }) {
  const [description, setDescription] = useState('');
  const [error, setError] = useState<string | null>(null);
  const req = useRequired([{ id: 'cl-damage', label: 'O que foi encontrado', ok: description.trim().length >= 3 }]);
  const carLabel = useCarLabel();
  const mutation = useMutation({
    meta: { success: 'Avaria enviada para a Manutenção' },
    mutationFn: () => api.post(`/work-orders/${row?.workOrderId}/cleaning/damage`, { description: description.trim() }),
    onSuccess: () => {
      setError(null);
      setDescription('');
      onDone();
    },
    onError: (err) => setError(err instanceof ApiError ? err.message : 'Falha ao registrar a avaria'),
  });
  if (!row) return null;
  return (
    <Drawer
      open
      onClose={onClose}
      eyebrow={`Limpeza · carro ${carLabel(row.vehicleCode)}`}
      title="Registrar avaria"
      description="Banco rasgado, vidro trincado, corrimão solto: conte o que viu. A Manutenção é avisada na hora e decide o que fazer."
      footer={
        <>
          <MissingHint req={req} />
          <button type="button" className="tp-btn tp-btn--ghost" onClick={onClose}>Cancelar</button>
          <button type="button" className="tp-btn tp-btn--primary" disabled={!req.complete || mutation.isPending} onClick={() => mutation.mutate()}>
            {mutation.isPending ? 'Registrando…' : 'Registrar avaria'}
          </button>
        </>
      }
    >
      <label className="tp-field" {...req.mark('cl-damage')}>
        <span className="tp-label">O que foi encontrado <span className="tp-label__required">obrigatório</span></span>
        <textarea id="cl-damage" className="tp-textarea" rows={4} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Ex.: banco 12 com estofado rasgado" maxLength={500} autoFocus />
      </label>
      {error && <p className="tp-error">{error}</p>}
    </Drawer>
  );
}
