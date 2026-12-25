import { Fragment, useMemo, useState, type CSSProperties } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { X } from 'lucide-react';
import { EventStatus, FAST_TRACK_ENABLED, FieldServiceKind, PAM_LIMIT_MINUTES, type FailureEventSummary, type FieldStep, type Paginated } from '@app/shared';
import { ApiError, api } from '@/lib/api-client';
import { formatMinutes } from '@/lib/format';
import { useAuth } from '@/features/auth/use-auth';
import { useUiState } from '@/features/auth/use-ui-pref';
import { useNow } from '@/features/alerts/alert-time';
import { BrandLoader } from '@/components/brand/brand-loader';
import { CarCode, useCarInfo, useCarLabel } from '@/components/ui/car-code';
import { FailureFlags } from '@/components/ui/failure-flags';
import { Pager } from '@/components/ui/pager';
import { usePager } from '@/lib/pager';
import { useTvRowPages } from '@/lib/tv-row-pages';
import { sinceText } from '@/lib/since';
import type { FilterCol } from '@/lib/table-filters';
import { queueFilterText, useQueueFilters } from '@/lib/queue-filters';
import { QueueFilterBar, QueueFilterEmpty, QueueFilterRow } from '@/components/ui/queue-filters';
import { EmptyState } from '@/components/ui/empty-state';
import { QueryError } from '@/components/ui/query-error';
import { DispatchDrawer, EstimateDrawer, FieldDrawer, OutcomeDrawer } from './field-drawers';
import {
  FIELD_QUEUE_KEY,
  LATE_MINUTES,
  NEXT_STEP,
  STAGE_LABELS,
  STAGE_PLATE,
  dispatchedAt,
  estimateEnd,
  failureText,
  isLate,
  minutesSince,
  stageOf,
  timeOf,
} from './field-utils';

type Group = 'way' | 'car';
const STATS: { group: Group; tone: 'PENDENTE' | 'SERVICO'; label: string; tip: string }[] = [
  { group: 'way', tone: 'PENDENTE', label: 'A caminho', tip: 'Equipe despachada, ainda sem chegar ao carro' },
  { group: 'car', tone: 'SERVICO', label: 'Equipe no carro', tip: 'Equipe no carro: chegada apontada, reparo em curso ou terminado aguardando o desfecho' },
];
const groupOf = (e: FailureEventSummary): Group => (stageOf(e) === 'dispatched' ? 'way' : 'car');

/**
 * Painel aberto: o do atendimento ou um dos que saem dele. `fromRow` marca o desfecho aberto
 * direto pela linha: ao fechar, volta à fila em vez de ao painel do atendimento.
 */
type Panel = { id: string; view: 'field' | 'dispatch' | 'estimate' | 'outcome'; fromRow?: boolean };

/** Na TV, sem botões: o que o atendimento espera agora, em texto. */
const WAITING_FOR: Record<ReturnType<typeof stageOf>, string> = {
  dispatched: 'Aguarda a chegada',
  arrived: 'Aguarda o reparo',
  started: 'Aguarda o fim',
  finished: 'Aguarda o desfecho',
};

/**
 * Socorro: os atendimentos na rua em linhas, no padrão das filas do Almoxarifado e da Limpeza.
 * Placar = legenda + filtro; uma linha por carro, com a etapa na placa e o próximo passo à
 * direita. Clicar na linha abre o painel do atendimento. É a mesma fila da página e do Modo TV
 * (`tv`): na TV o rodapé vira frase e não há paginação.
 */
export function FieldQueue({ tv = false }: { tv?: boolean }) {
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const carLabel = useCarLabel();
  const carInfo = useCarInfo();
  const now = useNow(30_000);
  // A API aceita o apontamento do Socorro, do PCM e do administrador; os demais acompanham.
  const canAct = user?.role === 'ADMIN' || user?.role === 'SOCORRO' || user?.role === 'PCM';
  // A TV é só leitura: sem botões e sem abrir painel.
  const readOnly = tv;
  const [filter, setFilter] = useUiState<Group | ''>('socorro.fila.filtro', '');
  const [panel, setPanel] = useState<Panel | null>(null);
  const [error, setError] = useState<{ id: string; text: string } | null>(null);

  const query = useQuery({
    queryKey: FIELD_QUEUE_KEY,
    queryFn: () => api.get<Paginated<FailureEventSummary>>(`/events?status=${EventStatus.FIELD_SERVICE}&perPage=100`),
    refetchInterval: 15_000,
  });

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['events'] });
    void queryClient.invalidateQueries({ queryKey: ['queue'] });
    void queryClient.invalidateQueries({ queryKey: ['fleet-panel'] });
    void queryClient.invalidateQueries({ queryKey: ['dashboard'] });
  };

  const step = useMutation({
    meta: { success: 'Etapa do socorro apontada' },
    mutationFn: ({ id, step: s }: { id: string; step: FieldStep }) => api.post(`/events/${id}/field/step`, { step: s }),
    onSuccess: () => setError(null),
    onError: (err, v) => setError({ id: v.id, text: err instanceof ApiError ? err.message : 'Não foi possível registrar o apontamento. Tente novamente.' }),
    onSettled: refresh,
  });

  // Quem está na rua há mais tempo primeiro.
  const rows = useMemo(
    () => [...(query.data?.data ?? [])].sort((a, b) => dispatchedAt(a).localeCompare(dispatchedAt(b))),
    [query.data],
  );
  const counts = useMemo(() => {
    const c: Record<Group, number> = { way: 0, car: 0 };
    for (const r of rows) c[groupOf(r)] += 1;
    return c;
  }, [rows]);
  const pam = rows.filter((r) => r.fieldService?.kind === FieldServiceKind.PAM).length;
  const oldest = rows.find((r) => stageOf(r) !== 'finished') ?? rows[0] ?? null;
  const oldestMinutes = oldest ? minutesSince(dispatchedAt(oldest), now) : null;
  const oldestLate = oldestMinutes !== null && oldestMinutes > LATE_MINUTES;
  const lateCount = rows.filter((r) => isLate(r, now)).length;

  const active = STATS.some((s) => s.group === filter) ? (filter as Group) : '';
  const byStatus = active ? rows.filter((r) => groupOf(r) === active) : rows;
  // Busca e filtros por coluna, como na Planilha da Garagem; a TV segue o recorte salvo na conta.
  const cols: FilterCol<FailureEventSummary>[] = [
    { key: 'car', kind: 'text', label: 'carro', get: (e) => `${carLabel(e.vehicleCode)} ${e.vehicleCode} ${carInfo(e.vehicleCode)} ${e.vehicleModel ?? ''}`, placeholder: 'Prefixo' },
    {
      key: 'ev',
      kind: 'text',
      label: 'evento',
      get: (e) => `${e.code} ${e.fieldService?.kind === FieldServiceKind.PAM ? 'PAM' : 'Socorro'} ${e.fieldService?.supportVehicleCode ?? 'sem viatura'}`,
      placeholder: 'Código ou PAM',
    },
    { key: 'fail', kind: 'text', label: 'falha', get: (e) => `${failureText(e)}${e.flags.isSafety ? ' segurança' : ''}`, placeholder: 'Buscar falha' },
    { key: 'time', kind: 'number', label: 'minutos na rua', get: (e) => minutesSince(dispatchedAt(e), now), placeholder: '>30 min' },
    { key: 'sit', kind: 'select', label: 'situação', get: (e) => STAGE_LABELS[stageOf(e)], options: [...new Set(Object.values(STAGE_LABELS))] },
    { key: 'act', kind: 'none' },
  ];
  const q = useQueueFilters('socorro.fila', byStatus, cols, (e) => e.vehicleCode);
  const shown = q.filters.rows;
  const pager = usePager('socorro-fila', shown.length, `${active}|${q.filters.resetKey}`);

  // TV: o texto aparece inteiro e a linha cresce; as páginas saem da altura medida de cada linha.
  // O que muda o texto das linhas (lista, leitura, hora, nomes dos carros) pede medida nova.
  const tvIds = shown.map((e) => e.id).join(',');
  const tvToken = useMemo(
    () => [tvIds, now, query.dataUpdatedAt, carInfo, carLabel],
    [tvIds, now, query.dataUpdatedAt, carInfo, carLabel],
  );
  const tvPager = useTvRowPages(tv, shown, tvToken);
  const tvPages = tvPager.pages;
  const shownTvPage = tvPager.page;
  const page = tv ? tvPager.rows : pager.slice([...shown]);
  const tvFilter = tv ? queueFilterText(q.filters) : '';
  // Sem resposta do servidor não há contagem: travessão, nunca zero.
  const noData = !query.data;
  // A carga falhou e ainda não há dado: o erro fica na tela também durante a nova tentativa, sem voltar ao carregador.
  const failed = !query.data && (query.isError || query.errorUpdateCount > 0);
  const loading = query.isPending && !failed;
  // Fila vazia fora da TV: só o aviso, sem cabeçalho nem linha de filtros.
  const bare = !tv && byStatus.length === 0;

  // O painel segue a linha viva: a cada apontamento o atendimento chega atualizado.
  const current = panel ? (rows.find((r) => r.id === panel.id) ?? null) : null;
  const backToField = () => setPanel((p) => (p ? (p.fromRow ? null : { ...p, view: 'field' }) : null));
  const busy = (id: string) => step.isPending && step.variables?.id === id;

  const actions = (event: FailureEventSummary) => {
    if (readOnly) return <span className="sq-wait">{WAITING_FOR[stageOf(event)]}</span>;
    if (!canAct) return <span className="sq-wait">Socorro aponta</span>;
    const next = NEXT_STEP[stageOf(event)];
    const outcome = (primary: boolean) => (
      <button
        type="button"
        className={`tp-btn ${primary ? 'tp-btn--primary' : 'tp-btn--secondary'} sq-btn`}
        onClick={(e) => {
          e.stopPropagation();
          setPanel({ id: event.id, view: 'outcome', fromRow: true });
        }}
      >
        {primary ? 'Registrar desfecho' : 'Desfecho'}
      </button>
    );
    if (!next) return outcome(true);
    return (
      <>
        {outcome(false)}
        <button
          type="button"
          className="tp-btn tp-btn--primary sq-btn"
          disabled={busy(event.id)}
          onClick={(e) => {
            e.stopPropagation();
            setError(null);
            step.mutate({ id: event.id, step: next.step });
          }}
        >
          {busy(event.id) ? 'Registrando' : next.label}
        </button>
      </>
    );
  };

  return (
    <>
      <section className={`tp-card gs-card sq-card sq-card--field${tv ? ' sq-card--tv' : ''}`} style={{ '--sq-n': STATS.length + 2 } as CSSProperties}>
        <div className="gs-stats" role="group" aria-label="Filtrar pela situação">
          <div className="gs-stat" data-s="mark" title="Atendimentos na rua agora, PAM e Socorro">
            <span className="gs-stat__cap">
              <i className="gs-dot" />
              <span>Em curso</span>
            </span>
            <span className="gs-stat__row">
              <b className="gs-stat__n">{noData ? '—' : rows.length}</b>
              {rows.length > 0 && <span className="sq-stat__note">{pam} PAM · {rows.length - pam} Socorro</span>}
            </span>
          </div>
          {STATS.map((s) => {
            const on = active === s.group;
            return (
              <button
                key={s.group}
                type="button"
                className={`gs-stat${on ? ' is-active' : ''}`}
                data-s={s.tone}
                aria-pressed={on}
                title={s.tip}
                onClick={() => setFilter(on ? '' : s.group)}
              >
                <span className="gs-stat__cap">
                  <i className="gs-dot" />
                  <span>{s.label}</span>
                </span>
                <span className="gs-stat__row">
                  <b className="gs-stat__n">{noData ? '—' : counts[s.group]}</b>
                  {on && (
                    <span className="gs-stat__clear">
                      <X size={12} strokeWidth={2.6} aria-hidden />
                      Limpar filtro
                    </span>
                  )}
                </span>
              </button>
            );
          })}
          <div
            className="gs-stat"
            data-s={oldestLate ? 'late' : 'PENDENTE'}
            title={`Acima de ${LATE_MINUTES} min na rua o tempo fica roxo`}
          >
            <span className="gs-stat__cap">
              <i className="gs-dot" />
              <span>Na rua há mais tempo</span>
            </span>
            <span className="gs-stat__row">
              <b className="gs-stat__n">{oldestMinutes === null ? '—' : formatMinutes(oldestMinutes)}</b>
              {oldest &&
                (lateCount > 0 ? (
                  <span className="gs-stat__x">carro {carLabel(oldest.vehicleCode)}{lateCount > 1 ? ` · ${lateCount} atrasados` : ''}</span>
                ) : (
                  <span className="sq-stat__note">carro {carLabel(oldest.vehicleCode)}</span>
                ))}
            </span>
          </div>
        </div>

        {!tv && <QueueFilterBar q={q} toggle={!loading && !failed && !bare} />}

        {loading ? (
          <BrandLoader size={44} label="Carregando a fila" />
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
              <EmptyState title="Nenhum carro na rua" hint="Quando a Triagem mandar uma equipe ao carro, o atendimento aparece aqui." />
            )}
          </div>
        ) : (
          <div className="sq-scroll" ref={tvPager.ref}>
            <table className="sq-table sq-table--fixed">
              <thead>
                <tr>
                  <th className="sq-c-car">Carro</th>
                  <th className="fsq-c-ev">Evento · despacho</th>
                  <th>Falha</th>
                  <th className="fsq-c-time">Na rua</th>
                  <th className="sq-c-st">Situação</th>
                  <th className="sq-c-act">Próximo passo</th>
                </tr>
                {q.open && !tv && <QueueFilterRow filters={q.filters} />}
              </thead>
              <tbody>
                <QueueFilterEmpty q={q} base={byStatus.length} colSpan={6} tv={tv}>Nenhum atendimento com esses filtros.</QueueFilterEmpty>
                {byStatus.length === 0 && (
                  <tr>
                    <td colSpan={6} className="sq-empty">
                      {active ? (
                        <>
                          Nenhum carro nesta situação.{' '}
                          <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" onClick={() => setFilter('')}>Ver todos</button>
                        </>
                      ) : (
                        'Nenhum carro na rua. Quando a Triagem mandar uma equipe ao carro, o atendimento aparece aqui.'
                      )}
                    </td>
                  </tr>
                )}
                {page.map((event) => {
                  const stage = stageOf(event);
                  const field = event.fieldService;
                  const elapsed = minutesSince(dispatchedAt(event), now);
                  const late = isLate(event, now);
                  const info = carInfo(event.vehicleCode);
                  const open = readOnly ? undefined : () => setPanel({ id: event.id, view: 'field' });
                  return (
                    <Fragment key={event.id}>
                      <tr
                        data-tv-row={tv ? '' : undefined}
                        className={readOnly ? undefined : `fsq-row${panel?.id === event.id ? ' is-open' : ''}`}
                        onClick={open}
                        tabIndex={open ? 0 : undefined}
                        onKeyDown={open ? (e) => e.key === 'Enter' && e.target === e.currentTarget && open() : undefined}
                        title={open ? 'Abrir o atendimento' : undefined}
                      >
                        <td className="sq-car">
                          <CarCode code={event.vehicleCode} />
                          {info && <span className="sq-sub">{info}</span>}
                        </td>
                        <td className="sq-part">
                          <b>{event.code}</b>
                          <span className="sq-sub">
                            <KindText field={field} now={now} />
                            {' · '}
                            {field?.supportVehicleCode ?? 'sem viatura'}
                            {' · '}
                            <span className="sq-nb">{sinceText(dispatchedAt(event), now)}</span>
                          </span>
                        </td>
                        <td className="sq-part fsq-failure">
                          <b title={failureText(event)}>{failureText(event)}</b>
                          <FailureFlags safety={event.flags.isSafety} fastTrack={FAST_TRACK_ENABLED && event.catalog?.isFastTrack} />
                        </td>
                        <td className="sq-part fsq-time">
                          <b className={late ? 'sq-late' : undefined}>{formatMinutes(elapsed)}</b>
                          <TimeSub event={event} now={now} late={late} />
                        </td>
                        <td>
                          <span className="gs-status sq-status" data-s={STAGE_PLATE[stage]}>{STAGE_LABELS[stage]}</span>
                        </td>
                        <td className="sq-act">{actions(event)}</td>
                      </tr>
                      {error?.id === event.id && (
                        <tr className="sq-panel">
                          <td colSpan={6}>
                            <p className="tp-alert tp-alert--danger" role="alert">{error.text}</p>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        {!loading &&
          (tv ? (
            <div className="gs-foot--tv">
              <span>
                <b>{shown.length}</b> {shown.length === 1 ? 'atendimento' : 'atendimentos'}
                {active ? ` · só ${STATS.find((s) => s.group === active)?.label.toLowerCase()}` : ''} · na rua há mais tempo primeiro
                {tvFilter && <span className="gs-foot__filters"> · filtrado na tela: {tvFilter}</span>}
                {tvPages > 1 && (
                  <>
                    {' · '}página <b>{shownTvPage + 1}</b> de <b>{tvPages}</b>
                  </>
                )}
              </span>
            </div>
          ) : (
            !noData && !bare && <Pager pager={pager} label="atendimentos" />
          ))}
      </section>

      {current && panel?.view === 'field' && (
        <FieldDrawer
          key={current.id}
          event={current}
          now={now}
          onClose={() => setPanel(null)}
          onChanged={refresh}
          onOpen={(view) => setPanel({ id: current.id, view })}
        />
      )}
      {current && panel?.view === 'dispatch' && (
        <DispatchDrawer
          event={current}
          onClose={backToField}
          onDone={() => {
            backToField();
            refresh();
          }}
        />
      )}
      {current?.fieldService && panel?.view === 'estimate' && (
        <EstimateDrawer
          event={current}
          field={current.fieldService}
          onClose={backToField}
          onDone={() => {
            backToField();
            refresh();
          }}
        />
      )}
      {current && panel?.view === 'outcome' && (
        <OutcomeDrawer
          event={current}
          onClose={backToField}
          onDone={() => {
            // Com o desfecho o carro sai da rua: o painel fecha junto.
            setPanel(null);
            refresh();
          }}
        />
      )}
    </>
  );
}

/** PAM mostra quanto falta dos 30 minutos (âmbar nos últimos 5); o Socorro diz se veio de um PAM. */
function KindText({ field, now }: { field: FailureEventSummary['fieldService']; now: number }) {
  if (!field) return <>Socorro</>;
  if (field.kind === FieldServiceKind.PAM) {
    const left = Math.max(0, PAM_LIMIT_MINUTES - minutesSince(field.dispatchedAt, now));
    return <span className={left <= 5 ? 'sq-warn' : undefined}>PAM · faltam {left} min</span>;
  }
  return <>{field.reclassifiedAt ? 'Socorro · ex-PAM' : 'Socorro'}</>;
}

/** Linha de baixo do tempo na rua: término previsto, atraso ou hora em que o reparo terminou. */
function TimeSub({ event, now, late }: { event: FailureEventSummary; now: number; late: boolean }) {
  const field = event.fieldService;
  if (field?.finishedAt) return <span className="sq-sub">terminou às {timeOf(field.finishedAt)}</span>;
  const end = field ? estimateEnd(field) : null;
  if (end && now > end.getTime()) return <span className="sq-sub sq-late">prazo vencido</span>;
  if (end) return <span className="sq-sub">previsto {timeOf(end.toISOString())}</span>;
  if (late) return <span className="sq-sub sq-late">prazo vencido</span>;
  return <span className="sq-sub">sem estimativa</span>;
}
