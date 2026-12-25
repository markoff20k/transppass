import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Check, Droplets, Tv } from 'lucide-react';
import { USER_ROLE_LABELS, type CleaningQueue, type CleaningQueueRow, type CleaningStatus, type UserRole } from '@app/shared';
import { api } from '@/lib/api-client';
import { formatMinutes } from '@/lib/format';
import { useAuth } from '@/features/auth/use-auth';
import { usePageHeader } from '@/components/shell/page-header.context';
import { BrandLoader } from '@/components/brand/brand-loader';
import { BusRender } from '@/components/bus/bus-render';
import { CarCode, useCarInfo } from '@/components/ui/car-code';
import { RequestCleaningDrawer } from '@/components/cleaning/request-cleaning-drawer';
import { CAN_REQUEST_CLEANING } from '@/components/cleaning/can-request-cleaning';
import { CleaningLines } from '@/components/cleaning/cleaning-queue';
import { CLEANING_PLATE, useCleaningFilters } from '@/components/cleaning/use-cleaning-filters';
import { QueueFilterBar } from '@/components/ui/queue-filters';
import { Kpi, KpiRow } from '@/components/ui/kpi-console';
import { EmptyState } from '@/components/ui/empty-state';
import { QueryError } from '@/components/ui/query-error';
import { DamageDrawer } from '@/components/cleaning/damage-drawer';
import { CLEANING_QUERY_KEY, useCleaningActions } from '@/components/cleaning/use-cleaning-actions';

const QUERY_KEY = CLEANING_QUERY_KEY;
const formatTime = (iso: string) => new Date(iso).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
const minutesSince = (iso: string) => Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60_000));

/**
 * Limpeza: a tela da equipe da limpeza (terceirizada). Na tela larga e na TV é a fila em
 * linhas (CleaningLines), com os itens do contrato em caixinhas; no celular, um cartão por
 * carro com o checklist em itens grandes e a mesma busca da fila (os filtros salvos na conta
 * valem para as duas visões). Nos dois, marcar o primeiro item já começa a
 * limpeza e o botão conclui — e, para quem pode liberar (Manutenção), já devolve o carro
 * à operação no mesmo lugar.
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
    description: 'Carros que esperam a limpeza do contrato: os que a oficina terminou e as limpezas solicitadas.',
    actions: (
      <>
        {canRequest && (
          <button type="button" className="tp-btn tp-btn--primary tp-btn--sm" onClick={() => setRequesting(true)}>
            <Droplets size={14} aria-hidden /> Solicitar limpeza
          </button>
        )}
        {/* A TV da Limpeza: a mesma fila em tela cheia, com as ações na linha. */}
        <Link to="/limpeza/tv" className="tp-btn tp-btn--secondary tp-btn--sm clean-tv-link">
          <Tv size={14} aria-hidden /> Modo TV
        </Link>
      </>
    ),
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

  const items = query.data?.items ?? [];
  // A mesma busca e os mesmos filtros da fila em linhas (salvos na conta em `limpeza.fila`).
  const q = useCleaningFilters(items);
  const shown = q.filters.rows;
  // Depois de uma falha a página fica montada: o erro aparece no cartão e a nova tentativa não volta ao carregador de página inteira.
  const failed = !query.data && (query.isError || query.errorUpdateCount > 0);
  if (query.isPending && !failed) return <BrandLoader size={44} label="Carregando a limpeza" />;
  const waiting = items.filter((i) => i.status === 'PENDING').length;
  const cleaning = items.filter((i) => i.status === 'IN_PROGRESS').length;
  const done = items.filter((i) => i.status === 'DONE').length;
  // Sem resposta do servidor não há contagem: travessão, nunca zero.
  const noData = !query.data;
  // Os números do topo levam à lista: a peça liga o filtro de situação da fila (salvo na conta); de novo, limpa.
  const sit = q.filters.values.sit ?? '';
  const bySit = (status: CleaningStatus, n: number) => {
    const on = sit === CLEANING_PLATE[status];
    if (n === 0 && !on) return {};
    return {
      action: { label: n === 1 ? 'Ver o carro' : `Ver os ${n.toLocaleString('pt-BR')} carros`, short: 'Ver', onClick: () => (on ? q.filters.set('sit', '') : q.filters.only('sit', CLEANING_PLATE[status])) },
      selected: on,
    };
  };

  return (
    <>
      <div className="clean-switch">
      {/* Com largura para as caixinhas: a fila em linhas, a mesma da TV. */}
      <div className="clean-wide">
        <CleaningLines />
      </div>

      {/* Celular e tela estreita: os cartões com os itens grandes. */}
      <div className="clean-narrow">
      {/* As cores de estado do sistema: espera cinza, em limpeza azul, limpo verde. */}
      <KpiRow label="Indicadores da limpeza">
        <Kpi name="Esperando limpeza" value={noData ? '—' : waiting} reading="da oficina e solicitadas" {...bySit('PENDING', waiting)} />
        <Kpi name="Em limpeza" value={noData ? '—' : cleaning} tone="info" reading="checklist começado" {...bySit('IN_PROGRESS', cleaning)} />
        <Kpi name="Limpos, para liberar" value={noData ? '—' : done} tone="good" reading="a Manutenção libera" readingExtra=" e devolve à operação" {...bySit('DONE', done)} />
        <Kpi name="Limpezas hoje" value={query.data?.doneToday ?? '—'} reading="concluídas desde 0h" />
      </KpiRow>

      {failed ? (
        <section className="tp-card clean-empty">
          <QueryError message="Não foi possível carregar a limpeza." onRetry={() => void query.refetch()} busy={query.isFetching} />
        </section>
      ) : items.length === 0 ? (
        <section className="tp-card clean-empty">
          <EmptyState icon={<Droplets aria-hidden />} title="Nenhum carro esperando limpeza" hint="Quando a oficina encerrar uma OS ou alguém solicitar limpeza, o carro aparece aqui." />
        </section>
      ) : (
        <>
        {/* Busca e filtros: a barra das filas, com os campos empilhados para o toque. */}
        <section className="tp-card gs-card sq-card clean-filters">
          <QueueFilterBar q={q} panel="always" />
        </section>
        {shown.length === 0 && (
          <section className="tp-card clean-empty">
            <EmptyState
              title="Nenhum carro com esses filtros"
              action={
                <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" onClick={q.filters.clear}>
                  Limpar filtros
                </button>
              }
            />
          </section>
        )}
        <div className="clean-grid">
          {shown.map((row) => (
            <CleaningCard key={row.workOrderId} row={row} canRelease={canRelease} showOs={showOs} onChanged={refresh} onDamage={() => setDamageFor(row)} />
          ))}
        </div>
        </>
      )}

      <DamageDrawer
        row={damageFor}
        onClose={() => setDamageFor(null)}
        onDone={() => {
          setDamageFor(null);
          refresh();
        }}
      />
      </div>
      </div>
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
  const { car, total, checked, allChecked, isDone, releaseHere, manual, toggle, finish } = useCleaningActions(row, canRelease, onChanged);
  // Prefixo em cima, modelo e tecnologia embaixo: é como a limpeza reconhece o carro (a placa fica na ficha).
  const info = useCarInfo()(row.vehicleCode);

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
          {/* As mesmas palavras da fila em linhas e do filtro de situação. */}
          {CLEANING_PLATE[row.status]}
        </span>
      </header>

      {row.request && (
        <p className="clean-card__ask">
          <Droplets size={16} aria-hidden />
          <span className="clean-card__ask-text">
            <b>Limpeza solicitada</b>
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
                <Check size={20} strokeWidth={3} />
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
                {finish.isPending ? 'Concluindo' : releaseHere ? (manual ? 'Concluir limpeza e OS' : 'Concluir e liberar o carro') : 'Concluir limpeza'}
              </button>
              {!allChecked && (
                <span className="clean-card__hint">
                  {total - checked === 1 ? 'Falta marcar 1 item' : `Falta marcar ${total - checked} itens`}
                </span>
              )}
            </>
          ) : releaseHere ? (
            <button type="button" className="tp-btn tp-btn--primary tp-btn--touch" disabled={finish.isPending} onClick={() => finish.mutate(true)}>
              {finish.isPending ? (manual ? 'Concluindo' : 'Liberando') : manual ? 'Concluir OS' : 'Liberar carro'}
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
