import { useMemo, useState, type CSSProperties } from 'react';
import { Link } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, X } from 'lucide-react';
import { USER_ROLE_LABELS, type CleaningQueue, type CleaningQueueRow, type CleaningStatus, type UserRole } from '@app/shared';
import { api } from '@/lib/api-client';
import { useAuth } from '@/features/auth/use-auth';
import { useUiState } from '@/features/auth/use-ui-pref';
import { useNow } from '@/features/alerts/alert-time';
import { BrandLoader } from '@/components/brand/brand-loader';
import { CarCode, useCarInfo } from '@/components/ui/car-code';
import { sinceText } from '@/lib/since';
import { queueFilterText } from '@/lib/queue-filters';
import { QueueFilterBar, QueueFilterEmpty, QueueFilterRow } from '@/components/ui/queue-filters';
import { EmptyState } from '@/components/ui/empty-state';
import { QueryError } from '@/components/ui/query-error';
import { Pager } from '@/components/ui/pager';
import { usePager } from '@/lib/pager';
import { DamageDrawer } from './damage-drawer';
import { CLEANING_QUERY_KEY, useCleaningActions } from './use-cleaning-actions';
import { useCleaningFilters } from './use-cleaning-filters';

type Tone = 'PENDENTE' | 'SERVICO' | 'ENCERRADA';
const STATS: { status: CleaningStatus; tone: Tone; label: string; tip: string }[] = [
  { status: 'PENDING', tone: 'PENDENTE', label: 'Aguardando', tip: 'Carros esperando a limpeza começar' },
  { status: 'IN_PROGRESS', tone: 'SERVICO', label: 'Limpando', tip: 'Carros com a limpeza começada' },
  { status: 'DONE', tone: 'ENCERRADA', label: 'Prontas para liberar', tip: 'Limpeza concluída: a Manutenção devolve o carro à operação' },
];

const time = (iso: string) => new Date(iso).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
/** O item do contrato em poucas palavras, para o cabeçalho da coluna: "Limpeza de piso e corrimãos" vira "Piso e corrimãos". */
function shortItem(description: string): string {
  const cut = description.replace(/^(limpeza|higienização|lavagem)\s+(de|do|da|dos|das)\s+/i, '').replace(/\s+e recolhimento de\s+/i, ' e ');
  return cut.charAt(0).toUpperCase() + cut.slice(1);
}

/**
 * Limpeza: a fila em linhas, como a Garagem. Uma linha por carro e os itens do contrato em
 * caixinhas de marcar na própria linha: marcar a primeira já inicia a limpeza e, com todas
 * marcadas, "Concluir" acende. É a visão das telas largas e da TV da Limpeza (`tv`); no celular
 * a equipe segue com os cartões, com a mesma busca e os mesmos filtros (`useCleaningFilters`).
 */
export function CleaningLines({ tv = false }: { tv?: boolean }) {
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const now = useNow(30_000);
  const [damageFor, setDamageFor] = useState<CleaningQueueRow | null>(null);
  const [filter, setFilter] = useUiState<CleaningStatus | ''>('limpeza.fila.filtro', '');
  const canRelease = user?.role === 'MANUTENCAO' || user?.role === 'ADMIN';
  const showOs = user?.role !== 'LIMPEZA';

  const query = useQuery({
    queryKey: CLEANING_QUERY_KEY,
    queryFn: () => api.get<CleaningQueue>('/work-orders/cleanings'),
    refetchInterval: 30_000,
  });
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['work-orders'] });
    void queryClient.invalidateQueries({ queryKey: ['work-order'] });
    void queryClient.invalidateQueries({ queryKey: ['dashboard'] });
    void queryClient.invalidateQueries({ queryKey: ['fleet-panel'] });
  };

  const items = useMemo(() => query.data?.items ?? [], [query.data]);
  // As colunas são os itens do contrato, na ordem em que aparecem; carro sem o item fica com traço.
  const columns = useMemo(() => {
    const seen: string[] = [];
    for (const it of items) for (const c of it.checklist) if (!seen.includes(c.description)) seen.push(c.description);
    return seen;
  }, [items]);
  const count = (s: CleaningStatus) => items.filter((i) => i.status === s).length;
  const oldest = items.filter((i) => i.status === 'PENDING').map((i) => i.waitingSince).sort()[0];
  const active = STATS.some((s) => s.status === filter) ? (filter as CleaningStatus) : '';
  const byStatus = active ? items.filter((i) => i.status === active) : items;
  // Busca e filtros por coluna, como na Planilha da Garagem; a TV segue o recorte salvo na conta.
  const q = useCleaningFilters(byStatus);
  const shown = q.filters.rows;
  // Fora da TV a fila tem páginas, como as outras filas (20 por página, tamanho à escolha).
  const pager = usePager('limpeza-fila', shown.length, `${active}|${q.filters.resetKey}`);
  const page = tv ? shown : pager.slice([...shown]);
  const tvFilter = tv ? queueFilterText(q.filters) : '';
  const span = columns.length + 4;
  // Sem resposta do servidor não há contagem: travessão, nunca zero.
  const noData = !query.data;
  // A carga falhou e ainda não há dado: o erro fica na tela também durante a nova tentativa, sem voltar ao carregador.
  const failed = !query.data && (query.isError || query.errorUpdateCount > 0);
  const loading = query.isPending && !failed;
  // Fila vazia fora da TV: só o aviso, sem cabeçalho nem linha de filtros.
  const bare = !tv && byStatus.length === 0;

  return (
    <>
      <section className={`tp-card gs-card sq-card sq-card--clean${tv ? ' sq-card--tv' : ''}`} style={{ '--sq-n': STATS.length + 1 } as CSSProperties}>
        <div className="gs-stats" role="group" aria-label="Filtrar pela situação">
          {STATS.map((s) => {
            const on = active === s.status;
            return (
              <button
                key={s.status}
                type="button"
                className={`gs-stat${on ? ' is-active' : ''}`}
                data-s={s.tone}
                aria-pressed={on}
                title={s.tip}
                onClick={() => setFilter(on ? '' : s.status)}
              >
                <span className="gs-stat__cap">
                  <i className="gs-dot" />
                  {s.label}
                </span>
                <span className="gs-stat__row">
                  <b className="gs-stat__n">{noData ? '—' : count(s.status)}</b>
                  {on ? (
                    <span className="gs-stat__clear">
                      <X size={12} strokeWidth={2.6} aria-hidden />
                      Limpar filtro
                    </span>
                  ) : (
                    s.status === 'PENDING' && oldest && <span className="sq-stat__note">mais antigo {sinceText(oldest, now)}</span>
                  )}
                </span>
              </button>
            );
          })}
          <div className="gs-stat" data-s="ENCERRADA" title="Limpezas concluídas desde 0h">
            <span className="gs-stat__cap">
              <i className="gs-dot" />
              Limpezas hoje
            </span>
            <span className="gs-stat__row">
              <b className="gs-stat__n">{query.data?.doneToday ?? '—'}</b>
            </span>
          </div>
        </div>

        {!tv && <QueueFilterBar q={q} toggle={!loading && !failed && !bare} />}

        {loading ? (
          <BrandLoader size={44} label="Carregando a limpeza" />
        ) : failed && tv ? (
          // Modo TV: desenho aprovado, a frase de sempre (a TV já mostra a faixa "Sem conexão").
          <div className="tp-table__empty">Não foi possível carregar a fila. Nova tentativa automática em instantes.</div>
        ) : failed ? (
          <div className="sq-state">
            <QueryError message="Não foi possível carregar a fila." onRetry={() => void query.refetch()} busy={query.isFetching} />
          </div>
        ) : bare ? (
          <div className="sq-state">
            {active ? (
              <EmptyState
                title="Nenhum carro nesta situação"
                action={<button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" onClick={() => setFilter('')}>Ver todos</button>}
              />
            ) : (
              <EmptyState title="Nenhum carro esperando limpeza" hint="Quando a oficina encerrar uma OS ou alguém solicitar limpeza, o carro aparece aqui." />
            )}
          </div>
        ) : (
          <div className="sq-scroll">
            <table className="sq-table">
              <thead>
                <tr>
                  <th className="sq-c-car">Carro</th>
                  <th>Pedido · espera</th>
                  {columns.map((c) => (
                    <th key={c} className="sq-c-ck" title={c}>{shortItem(c)}</th>
                  ))}
                  <th className="sq-c-st">Situação</th>
                  <th className="sq-c-act">Próximo passo</th>
                </tr>
                {q.open && !tv && <QueueFilterRow filters={q.filters} spans={{ items: columns.length }} />}
              </thead>
              <tbody>
                <QueueFilterEmpty q={q} base={byStatus.length} colSpan={span} tv={tv}>Nenhum carro com esses filtros.</QueueFilterEmpty>
                {byStatus.length === 0 && (
                  <tr>
                    <td colSpan={span} className="sq-empty">
                      {active ? (
                        <>
                          Nenhum carro nesta situação.{' '}
                          <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" onClick={() => setFilter('')}>Ver todos</button>
                        </>
                      ) : (
                        'Nenhum carro esperando limpeza. Quando a oficina encerrar uma OS ou alguém solicitar limpeza, o carro aparece aqui.'
                      )}
                    </td>
                  </tr>
                )}
                {page.map((row) => (
                  <CleaningLine key={row.workOrderId} row={row} columns={columns} now={now} canRelease={canRelease} showOs={showOs} onChanged={refresh} onDamage={() => setDamageFor(row)} />
                ))}
              </tbody>
            </table>
          </div>
        )}
        {!loading && (tv ? (
          <div className="gs-foot--tv">
            <span>
              <b>{shown.length}</b> {shown.length === 1 ? 'carro' : 'carros'}
              {active ? ` · só ${STATS.find((s) => s.status === active)?.label.toLowerCase()}` : ''} · quem espera há mais tempo primeiro
              {tvFilter && <span className="gs-foot__filters"> · filtrado na tela: {tvFilter}</span>}
            </span>
          </div>
        ) : (
          !noData && !bare && <Pager pager={pager} label="carros" />
        ))}
      </section>

      <DamageDrawer
        row={damageFor}
        onClose={() => setDamageFor(null)}
        onDone={() => {
          setDamageFor(null);
          refresh();
        }}
      />
    </>
  );
}

function CleaningLine({
  row,
  columns,
  now,
  canRelease,
  showOs,
  onChanged,
  onDamage,
}: {
  row: CleaningQueueRow;
  columns: string[];
  now: number;
  canRelease: boolean;
  showOs: boolean;
  onChanged: () => void;
  onDamage: () => void;
}) {
  const { total, checked, allChecked, isDone, releaseHere, manual, toggle, finish } = useCleaningActions(row, canRelease, onChanged);
  const info = useCarInfo()(row.vehicleCode);
  const cleaning = row.status === 'IN_PROGRESS';
  const left = total - checked;

  return (
    <tr>
      <td className="sq-car">
        <CarCode code={row.vehicleCode} />
        {info && <span className="sq-sub">{info}</span>}
      </td>
      <td className="sq-part">
        <b>{row.request ? 'Pedido de limpeza' : 'Fim da manutenção'}</b>
        <span className="sq-sub">
          {row.request ? (
            <>
              {USER_ROLE_LABELS[row.request.byRole as UserRole] ?? row.request.byRole}
              {row.request.reason ? ` · ${row.request.reason}` : ''}
              {' · '}
            </>
          ) : (
            showOs && (
              <>
                <Link to={`/os/${row.cleaningOrder?.id ?? row.workOrderId}`} className="sq-link">
                  {row.cleaningOrder?.code ?? row.workOrderCode}
                </Link>
                {' · '}
              </>
            )
          )}
          {/* Há quanto tempo o carro espera; depois de pronta, a hora em que a limpeza terminou. */}
          {isDone ? (row.finishedAt ? `pronta às ${time(row.finishedAt)}` : 'pronta') : sinceText(row.waitingSince, now)}
        </span>
      </td>
      {columns.map((c) => {
        const item = row.checklist.find((i) => i.description === c);
        return (
          <td key={c} className="sq-ck">
            {item ? (
              <button
                type="button"
                role="checkbox"
                aria-checked={item.isChecked}
                aria-label={`${c}, carro ${row.vehicleCode}`}
                title={c}
                className={`gs-box${item.isChecked ? ' is-on' : ''}`}
                data-s={isDone ? 'ENCERRADA' : 'mark'}
                disabled={isDone || toggle.isPending}
                onClick={() => toggle.mutate({ id: item.id, isChecked: !item.isChecked })}
              >
                {item.isChecked && <X size={18} strokeWidth={3} aria-hidden />}
              </button>
            ) : (
              <span className="tp-muted">—</span>
            )}
          </td>
        );
      })}
      <td>
        <span className="gs-status sq-status" data-s={isDone ? 'ENCERRADA' : cleaning ? 'SERVICO' : 'PENDENTE'}>
          {isDone ? 'Pronta' : cleaning ? `Limpando · ${checked} de ${total}` : 'Aguardando'}
        </span>
      </td>
      <td className="sq-act">
        {!isDone ? (
          <>
            <button type="button" className="tp-btn tp-btn--secondary sq-btn sq-btn--side" onClick={onDamage} title="Registrar avaria encontrada no carro">
              <AlertTriangle size={16} aria-hidden /> Avaria
              {row.damageCount > 0 && <span className="sq-btn__n">{row.damageCount}</span>}
            </button>
            <button
              type="button"
              className="tp-btn tp-btn--primary sq-btn"
              disabled={!allChecked || finish.isPending}
              title={allChecked ? undefined : left === 1 ? 'Falta marcar 1 item' : `Falta marcar ${left} itens`}
              onClick={() => finish.mutate(releaseHere)}
            >
              {finish.isPending ? 'Concluindo' : releaseHere ? (manual ? 'Concluir limpeza e OS' : 'Concluir e liberar') : 'Concluir'}
            </button>
          </>
        ) : releaseHere ? (
          <button type="button" className="tp-btn tp-btn--primary sq-btn" disabled={finish.isPending} onClick={() => finish.mutate(true)}>
            {finish.isPending ? (manual ? 'Concluindo' : 'Liberando') : manual ? 'Concluir OS' : 'Liberar carro'}
          </button>
        ) : (
          <span className="sq-wait">
            {row.pendingDamages > 0
              ? 'Avaria aguardando a Manutenção'
              : row.inspectionDone
                ? manual
                  ? 'Manutenção conclui a OS'
                  : 'Manutenção libera'
                : 'Aguardando a inspeção'}
          </span>
        )}
      </td>
    </tr>
  );
}
