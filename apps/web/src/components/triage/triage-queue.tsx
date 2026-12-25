import { useMemo, type CSSProperties } from 'react';
import { useQuery } from '@tanstack/react-query';
import { X } from 'lucide-react';
import { EVENT_ORIGIN_LABELS, FAST_TRACK_ENABLED, VEHICLE_TECHNOLOGY_LABELS, type FailureEventSummary, type Paginated } from '@app/shared';
import { api } from '@/lib/api-client';
import { formatDuration } from '@/lib/format';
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
import { TRIAGE_QUEUE_KEY } from './triage-queue-key';

/** SLA de decisão: passou disso, a espera fica roxa (prazo vencido). */
const SLA_SECONDS = 30 * 60;

/** A situação de cada evento: a placa da linha (cor e texto). */
type Group = 'waiting' | 'late' | 'safety';
type Tone = 'PENDENTE' | 'late' | 'danger';

const PLATES: Record<Group, { tone: Tone; plate: string }> = {
  waiting: { tone: 'PENDENTE', plate: 'Aguardando decisão' },
  late: { tone: 'late', plate: 'Espera vencida' },
  safety: { tone: 'danger', plate: 'Segurança' },
};

/**
 * Placar: "Aguardando decisão" (o total, fixo) abre a faixa; os dois do meio são legenda e filtro
 * das placas de alerta; "Espera mais longa" fecha, fixo, como o "… hoje" das outras filas.
 */
type FilterGroup = Exclude<Group, 'waiting'>;
const STATS: { group: FilterGroup; label: string; tip: string }[] = [
  { group: 'late', label: 'Espera vencida', tip: 'Eventos esperando decisão há mais de 30 min (prazo da triagem)' },
  { group: 'safety', label: 'Falhas de segurança', tip: 'Falhas de segurança: não voltam à linha nem podem esperar' },
];

const failureOf = (e: FailureEventSummary) => e.failureLabel ?? e.catalog?.description ?? e.reportedDescription ?? 'Falha não classificada';

interface Row {
  e: FailureEventSummary;
  /** Segundos de espera agora (o servidor manda o da leitura; a tela segue o relógio). */
  wait: number;
  group: Group;
}

/**
 * Triagem: a fila de decisão no padrão das filas de trabalho (Almoxarifado, Limpeza). Uma linha
 * por evento, segurança primeiro e depois quem espera há mais tempo, a situação numa placa e o
 * próximo passo na linha ("Decidir" abre o painel da triagem). É também a TV da Triagem (`tv`):
 * só leitura, sem botões de ação, a fila inteira rolando por dentro.
 */
export function TriageQueue({
  tv = false,
  selectedId,
  onPick,
}: {
  tv?: boolean;
  selectedId?: string | null;
  /** Abre o painel de decisão do evento; sem ele (TV), a fila é só leitura. */
  onPick?: (event: FailureEventSummary) => void;
}) {
  const now = useNow(30_000);
  const carInfo = useCarInfo();
  const carLabel = useCarLabel();
  const [filter, setFilter] = useUiState<FilterGroup | ''>('triagem.fila.filtro', '');
  const readOnly = tv || !onPick;

  const query = useQuery({
    queryKey: TRIAGE_QUEUE_KEY,
    queryFn: () => api.get<Paginated<FailureEventSummary>>('/events?pendingTriage=true&perPage=100'),
    refetchInterval: 20_000,
  });

  const all = useMemo<Row[]>(() => {
    const fetchedAt = query.dataUpdatedAt || now;
    return (query.data?.data ?? [])
      .map((e) => {
        const wait = e.waitingSeconds + Math.max(0, Math.round((now - fetchedAt) / 1000));
        const group: Group = e.flags.isSafety ? 'safety' : wait > SLA_SECONDS ? 'late' : 'waiting';
        return { e, wait, group };
      })
      // Segurança primeiro; dentro de cada parte, quem espera há mais tempo.
      .sort((a, b) => Number(b.e.flags.isSafety) - Number(a.e.flags.isSafety) || b.wait - a.wait);
  }, [query.data, query.dataUpdatedAt, now]);

  const count = (g: Group) => all.filter((r) => r.group === g).length;
  const longest = all.reduce<Row | null>((a, r) => (!a || r.wait > a.wait ? r : a), null);
  const longestLate = Boolean(longest && longest.wait > SLA_SECONDS);
  const active = STATS.some((s) => s.group === filter) ? (filter as FilterGroup) : '';
  const byStatus = active ? all.filter((r) => r.group === active) : all;
  // Busca e filtros por coluna, como na Planilha da Garagem; a TV segue o recorte salvo na conta.
  const cols: FilterCol<Row>[] = [
    { key: 'car', kind: 'text', label: 'carro', get: (r) => `${carLabel(r.e.vehicleCode)} ${r.e.vehicleCode} ${carInfo(r.e.vehicleCode)} ${r.e.vehicleModel ?? ''}`, placeholder: 'Prefixo' },
    { key: 'ev', kind: 'text', label: 'evento', get: (r) => `${r.e.code} ${EVENT_ORIGIN_LABELS[r.e.origin]}`, placeholder: 'Código ou origem' },
    { key: 'fail', kind: 'text', label: 'falha', get: (r) => `${failureOf(r.e)}${r.e.flags.isSafety ? ' segurança' : ''}`, placeholder: 'Buscar falha' },
    { key: 'wait', kind: 'number', label: 'minutos de espera', get: (r) => Math.floor(r.wait / 60), placeholder: '>30 min' },
    { key: 'sit', kind: 'select', label: 'situação', get: (r) => PLATES[r.group].plate, options: Object.values(PLATES).map((p) => p.plate) },
    { key: 'act', kind: 'none' },
  ];
  const q = useQueueFilters('triagem.fila', byStatus, cols, (r) => r.e.vehicleCode);
  const shown = q.filters.rows;
  const pager = usePager('triagem-fila', shown.length, `${active}|${q.filters.resetKey}`);

  // TV: o texto aparece inteiro e a linha cresce; as páginas saem da altura medida de cada linha.
  // O que muda o texto das linhas (lista, leitura, hora, nomes dos carros) pede medida nova.
  const tvIds = shown.map((r) => r.e.id).join(',');
  const tvToken = useMemo(
    () => [tvIds, now, query.dataUpdatedAt, carInfo, carLabel],
    [tvIds, now, query.dataUpdatedAt, carInfo, carLabel],
  );
  const tvPager = useTvRowPages(tv, shown, tvToken);
  const tvPages = tvPager.pages;
  const tvAt = tvPager.page;
  const page = tv ? tvPager.rows : pager.slice([...shown]);
  const tvFilter = tv ? queueFilterText(q.filters) : '';
  // Sem resposta do servidor não há contagem: travessão, nunca zero.
  const noData = !query.data;
  // A carga falhou e ainda não há dado: o erro fica na tela também durante a nova tentativa, sem voltar ao carregador.
  const failed = !query.data && (query.isError || query.errorUpdateCount > 0);
  const loading = query.isPending && !failed;
  // Fila vazia fora da TV: só o aviso, sem cabeçalho nem linha de filtros.
  const bare = !tv && byStatus.length === 0;

  return (
    <section
      className={`tp-card gs-card sq-card tri-queue${tv ? ' sq-card--tv' : ''}`}
      style={{ '--sq-n': STATS.length + 2 } as CSSProperties}
    >
      <div className="gs-stats" role="group" aria-label="Filtrar pela situação">
        <div className="gs-stat" data-s="PENDENTE" title="Eventos registrados pelo CCO, ainda sem destino">
          <span className="gs-stat__cap">
            <i className="gs-dot" />
            Aguardando decisão
          </span>
          <span className="gs-stat__row">
            <b className="gs-stat__n">{noData ? '—' : all.length}</b>
            {longest && <span className="sq-stat__note">mais antigo {sinceText(longest.e.reportedAt, now)}</span>}
          </span>
        </div>
        {STATS.map((s) => {
          const on = active === s.group;
          const n = count(s.group);
          return (
            <button
              key={s.group}
              type="button"
              className={`gs-stat${on ? ' is-active' : ''}`}
              data-s={PLATES[s.group].tone}
              aria-pressed={on}
              title={s.tip}
              onClick={() => setFilter(on ? '' : s.group)}
            >
              <span className="gs-stat__cap">
                <i className="gs-dot" />
                {s.label}
              </span>
              <span className="gs-stat__row">
                <b className="gs-stat__n">{noData ? '—' : n}</b>
                {on ? (
                  <span className="gs-stat__clear">
                    <X size={12} strokeWidth={2.6} aria-hidden />
                    Limpar filtro
                  </span>
                ) : s.group === 'late' && n > 0 ? (
                  <span className="gs-stat__x">acima de 30 min</span>
                ) : s.group === 'safety' && n > 0 ? (
                  <span className="sq-stat__note">não podem esperar</span>
                ) : null}
              </span>
            </button>
          );
        })}
        <div
          className="gs-stat"
          data-s={longestLate ? 'late' : 'PENDENTE'}
          title={longest ? `Registrado há ${formatDuration(longest.wait)}, ainda sem destino` : 'Nenhum evento esperando decisão'}
        >
          <span className="gs-stat__cap">
            <i className="gs-dot" />
            Espera mais longa
          </span>
          <span className="gs-stat__row">
            <b className="gs-stat__n">{longest ? formatDuration(longest.wait) : '—'}</b>
            {longest && <span className={longestLate ? 'gs-stat__x' : 'sq-stat__note'}>carro {carLabel(longest.e.vehicleCode)}</span>}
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
              title="Nenhum evento nesta situação"
              action={<button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" onClick={() => setFilter('')}>Ver todos</button>}
            />
          ) : (
            <EmptyState title="Nenhum evento aguardando triagem" hint="Quando o CCO registrar uma falha, ela aparece aqui para decidir o destino." />
          )}
        </div>
      ) : (
        <div className="sq-scroll" ref={tvPager.ref}>
          <table className="sq-table sq-table--fixed">
            <thead>
              <tr>
                <th className="sq-c-car">Carro</th>
                <th className="tri-c-ev">Evento · registro</th>
                <th>Falha</th>
                <th className="tri-c-wait">Espera</th>
                <th className="sq-c-st">Situação</th>
                <th className="sq-c-act">Próximo passo</th>
              </tr>
              {q.open && !tv && <QueueFilterRow filters={q.filters} />}
            </thead>
            <tbody>
              <QueueFilterEmpty q={q} base={byStatus.length} colSpan={6} tv={tv}>Nenhum evento com esses filtros.</QueueFilterEmpty>
              {byStatus.length === 0 && (
                <tr>
                  <td colSpan={6} className="sq-empty">
                    {active ? (
                      <>
                        Nenhum evento nesta situação.{' '}
                        <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" onClick={() => setFilter('')}>Ver todos</button>
                      </>
                    ) : (
                      'Nenhum evento aguardando triagem. Quando o CCO registrar uma falha, ela aparece aqui para decidir o destino.'
                    )}
                  </td>
                </tr>
              )}
              {page.map(({ e, wait, group: g }) => {
                const s = PLATES[g];
                const info = carInfo(e.vehicleCode) || [e.vehicleModel, VEHICLE_TECHNOLOGY_LABELS[e.vehicleTechnology]].filter(Boolean).join(' · ');
                const failure = failureOf(e);
                const pick = readOnly ? undefined : () => onPick?.(e);
                return (
                  <tr
                    key={e.id}
                    data-tv-row={tv ? '' : undefined}
                    className={`${readOnly ? '' : 'tri-row'}${selectedId === e.id ? ' is-open' : ''}`.trim() || undefined}
                    onClick={pick}
                    tabIndex={readOnly ? undefined : 0}
                    onKeyDown={pick ? (ev) => ev.key === 'Enter' && ev.target === ev.currentTarget && pick() : undefined}
                    title={readOnly ? undefined : 'Decidir o destino'}
                  >
                    <td className="sq-car">
                      <CarCode code={e.vehicleCode} />
                      {info && <span className="sq-sub">{info}</span>}
                    </td>
                    <td className="sq-part">
                      <b>{e.code}</b>
                      <span className="sq-sub">
                        {EVENT_ORIGIN_LABELS[e.origin]} · {sinceText(e.reportedAt, now)}
                      </span>
                    </td>
                    <td className="sq-part tri-fail">
                      <b title={failure}>{failure}</b>
                      <FailureFlags safety={e.flags.isSafety} fastTrack={FAST_TRACK_ENABLED && e.catalog?.isFastTrack} />
                    </td>
                    <td className="sq-part tri-wait">
                      <b className={wait > SLA_SECONDS ? 'sq-late' : undefined}>{formatDuration(wait)}</b>
                      <span className={`sq-sub${wait > SLA_SECONDS ? ' sq-late' : ''}`}>
                        {wait > SLA_SECONDS ? 'Prazo vencido' : `vence em ${formatDuration(SLA_SECONDS - wait)}`}
                      </span>
                    </td>
                    <td>
                      <span className="gs-status sq-status" data-s={s.tone}>{s.plate}</span>
                    </td>
                    <td className="sq-act">
                      {readOnly ? (
                        <span className="sq-wait">PCM decide o destino</span>
                      ) : (
                        <button
                          type="button"
                          // Laranja só na próxima a decidir (a fila já vem pela urgência); as outras em cinza.
                          className={`tp-btn ${e.id === shown[0]?.e.id ? 'tp-btn--primary' : 'tp-btn--ghost'} sq-btn`}
                          onClick={(ev) => {
                            ev.stopPropagation();
                            onPick?.(e);
                          }}
                        >
                          Decidir
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {!loading && (tv ? (
        <div className="gs-foot--tv">
          <span>
            <b>{shown.length}</b> {shown.length === 1 ? 'evento' : 'eventos'}
            {active ? ` · só ${STATS.find((x) => x.group === active)!.label.toLowerCase()}` : ''} · segurança primeiro, depois quem espera há mais tempo
            {tvFilter && <span className="gs-foot__filters"> · filtrado na tela: {tvFilter}</span>}
          </span>
          {tvPages > 1 && (
            <span>
              página <b>{tvAt + 1}</b> de <b>{tvPages}</b>
            </span>
          )}
        </div>
      ) : (
        !noData && !bare && <Pager pager={pager} label="eventos" />
      ))}
    </section>
  );
}
