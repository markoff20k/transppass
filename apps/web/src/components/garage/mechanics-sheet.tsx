import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { Filter as FilterIcon, X } from 'lucide-react';
import { TASK_STATUS_LABELS, type GarageMechanicRow, type GarageMechanicStatus, type GarageMechanics } from '@app/shared';
import { api } from '@/lib/api-client';
import { taskStatusTone } from '@/lib/tones';
import { usePager } from '@/lib/pager';
import { useTableFilters, type FilterCol } from '@/lib/table-filters';
import { useUiState } from '@/features/auth/use-ui-pref';
import { Pager } from '@/components/ui/pager';
import { FilterEmpty, FilterRow } from '@/components/ui/table-filters';
import { CarCode, useCarLabel } from '@/components/ui/car-code';
import { BrandLoader } from '@/components/brand/brand-loader';
import { CollapseButton, ProgressBar, RowToggle } from '@/components/queue/garage-sheet';

type StatusFilter = 'all' | GarageMechanicStatus;

const STATUS_LABEL: Record<GarageMechanicStatus, string> = { EM_SERVICO: 'Em serviço', LIVRE: 'Livre' };
const pad = (n: number) => String(n).padStart(2, '0');
const hm = (d: Date) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
/** "15:38" hoje; de outro dia, "11/12 15:38". */
const when = (iso: string | null) => {
  if (!iso) return '';
  const d = new Date(iso);
  return d.toDateString() === new Date().toDateString() ? hm(d) : `${pad(d.getDate())}/${pad(d.getMonth() + 1)} ${hm(d)}`;
};
/** "há 2h10", "há 35 min". */
const ago = (iso: string | null, now: number) => {
  if (!iso) return '';
  const min = Math.max(1, Math.round((now - new Date(iso).getTime()) / 60_000));
  if (min < 60) return `há ${min} min`;
  const h = Math.floor(min / 60);
  return h < 24 ? `há ${h}h${pad(min % 60)}` : `há ${Math.floor(h / 24)}d ${h % 24}h`;
};

/** TV: tudo numa página; as linhas encolhem para caber e, se não couber, a página troca sozinha. */
const TV_ROW_MAX = 50;
const TV_ROW_MIN = 34;
const TV_HEAD = 36;
const TV_PAGE_MS = 15_000;

/**
 * Alocação dos mecânicos: uma linha por mecânico, no mesmo desenho da Planilha da Garagem. O Líder
 * bate o olho e vê quem está em qual carro e tarefa, desde quando, quem está livre e a carga do dia.
 * Os contadores filtram; abrir a linha mostra as tarefas do mecânico. `tv`: só leitura, letra grande.
 */
export function MechanicsSheet({ tv = false }: { tv?: boolean }) {
  const carLabel = useCarLabel();
  const [filter, setFilter] = useUiState<StatusFilter>('garagem.mecanicos.status', 'all');
  const [filtersOpen, setFiltersOpen] = useUiState<boolean>('garagem.mecanicos.filtrosAbertos', false);
  const [openRow, setOpenRow] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, []);

  const query = useQuery({
    queryKey: ['garage', 'mechanics'],
    queryFn: () => api.get<GarageMechanics>('/garage/mechanics'),
    refetchInterval: 20_000,
  });

  const all = useMemo(() => query.data?.rows ?? [], [query.data]);
  const byStatus = useMemo(() => (filter === 'all' ? all : all.filter((r) => r.status === filter)), [all, filter]);

  const cols: FilterCol<GarageMechanicRow>[] = [
    { key: 'mech', kind: 'text', label: 'mecânico', get: (r) => `${r.name} ${r.registration}`, placeholder: 'Nome ou matrícula' },
    { key: 'spec', kind: 'select', label: 'especialidade', get: (r) => r.specialtyName },
    { key: 'status', kind: 'select', label: 'situação', get: (r) => STATUS_LABEL[r.status], options: [STATUS_LABEL.EM_SERVICO, STATUS_LABEL.LIVRE] },
    { key: 'car', kind: 'text', label: 'carro', get: (r) => r.tasks.map((t) => `${carLabel(t.vehicleCode)} ${t.vehicleCode}`).join(' '), placeholder: 'Nº' },
    { key: 'task', kind: 'text', label: 'tarefa', get: (r) => r.tasks.map((t) => `${t.code} ${t.description}`).join(' '), placeholder: 'Buscar tarefa' },
    { key: 'since', kind: 'none' },
    { key: 'today', kind: 'none' },
  ];
  const filters = useTableFilters('garagem.mecanicos', byStatus, cols);
  const pager = usePager('garagem.mecanicos', filters.rows.length, `${filter}|${filters.resetKey}`);

  // TV: a altura livre decide o tamanho da linha e quantas cabem.
  const tvBox = useRef<HTMLDivElement>(null);
  const [tvHeight, setTvHeight] = useState(0);
  useLayoutEffect(() => {
    const el = tvBox.current;
    if (!tv || !el) return;
    const measure = () => setTvHeight(el.clientHeight);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [tv, query.isPending]);
  const tvSpace = Math.max(0, tvHeight - TV_HEAD);
  const tvFit = Math.max(1, Math.floor(tvSpace / TV_ROW_MIN));
  const tvRows = Math.max(1, Math.min(filters.rows.length, tvFit));
  const tvRowH = tvHeight ? Math.max(TV_ROW_MIN, Math.min(TV_ROW_MAX, Math.floor(tvSpace / tvRows))) : TV_ROW_MAX;
  const tvPageRows = filters.rows.length <= tvFit ? Math.max(1, filters.rows.length) : tvFit;
  const tvPages = Math.max(1, Math.ceil(filters.rows.length / tvPageRows));
  const [tvPage, setTvPage] = useState(0);
  useEffect(() => {
    if (!tv || tvPages < 2) return;
    const id = window.setInterval(() => setTvPage((p) => (p + 1) % tvPages), TV_PAGE_MS);
    return () => window.clearInterval(id);
  }, [tv, tvPages]);
  const shownTvPage = Math.min(tvPage, tvPages - 1);
  const page = tv ? filters.rows.slice(shownTvPage * tvPageRows, (shownTvPage + 1) * tvPageRows) : pager.slice([...filters.rows]);

  if (query.isPending) return <BrandLoader size={44} label="Carregando os mecânicos" />;
  if (!query.data)
    return (
      <section className="tp-card">
        <div className="tp-table__empty">
          <p>Não foi possível carregar a alocação dos mecânicos.</p>
          <button type="button" className="tp-btn tp-btn--secondary tp-btn--sm" onClick={() => void query.refetch()}>
            Tentar novamente
          </button>
        </div>
      </section>
    );

  const c = query.data.counters;
  const pick = (key: StatusFilter) => setFilter(filter === key || key === 'all' ? 'all' : key);
  const showFilters = filtersOpen && !tv;
  const stats: { key: StatusFilter | null; label: string; n: number; tone?: string; tip: string }[] = [
    { key: 'all', label: 'Mecânicos', n: c.total, tip: 'Mecânicos ativos: mostra a lista inteira' },
    { key: 'EM_SERVICO', label: 'Em serviço', n: c.busy, tone: 'SERVICO', tip: 'Com tarefa em execução agora' },
    { key: 'LIVRE', label: 'Livres', n: c.free, tone: 'PENDENTE', tip: 'Sem tarefa em execução agora' },
    { key: null, label: 'Tarefas em execução', n: c.runningTasks, tip: 'Tarefas andando na garagem agora' },
    { key: null, label: 'Tarefas sem mecânico', n: c.unassigned, tone: c.unassigned ? 'BACALHAU' : undefined, tip: 'Tarefas a fazer nas fichas da garagem que ainda não têm mecânico' },
  ];

  return (
    <section
      className={`tp-card gs-card gm-card${tv ? ' gs-card--tv' : ''}`}
      style={tv ? ({ '--tv-row': `${tvRowH}px`, '--tv-text': `${Math.max(13, Math.round((17 * tvRowH) / TV_ROW_MAX))}px` } as CSSProperties) : undefined}
    >
      <div className="gs-stats gm-stats" role="group" aria-label="Filtrar pela situação">
        {stats.map((s) => {
          const active = s.key !== null && s.key !== 'all' && filter === s.key;
          const body = (
            <>
              <span className="gs-stat__cap">
                {s.tone && <i className="gs-dot" />}
                {s.label}
              </span>
              <span className="gs-stat__row">
                <b className="gs-stat__n">{s.n}</b>
                {active && (
                  <span className="gs-stat__clear">
                    <X size={12} strokeWidth={2.6} aria-hidden />
                    Limpar filtro
                  </span>
                )}
              </span>
            </>
          );
          return s.key === null ? (
            <div key={s.label} className="gs-stat" data-s={s.tone} title={s.tip}>
              {body}
            </div>
          ) : (
            <button key={s.label} type="button" className={`gs-stat${active ? ' is-active' : ''}`} data-s={s.tone} aria-pressed={active} title={s.tip} onClick={() => pick(s.key as StatusFilter)}>
              {body}
            </button>
          );
        })}
      </div>

      {!tv && (
        <div className="gs-bar">
          <div className="gs-attn">
            <span className="gs-attn__k">Alocação agora</span>
            <span className="gs-sum">
              <b>{c.busy}</b> de <b>{c.total}</b> em serviço
            </span>
            {c.unassigned > 0 && (
              <span className="gs-sum">
                <b>{c.unassigned}</b> {c.unassigned === 1 ? 'tarefa sem mecânico' : 'tarefas sem mecânico'}
              </span>
            )}
          </div>
          <div className="gs-tools">
            {filters.active && (
              <>
                <span className="tp-muted">
                  {filters.rows.length} de {filters.total}
                </span>
                <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" onClick={filters.clear}>
                  <X size={14} aria-hidden /> Limpar filtros
                </button>
              </>
            )}
            <button
              type="button"
              className={`tp-btn tp-btn--ghost tp-btn--sm gs-filterbtn${showFilters ? ' is-open' : ''}`}
              aria-expanded={showFilters}
              onClick={() => setFiltersOpen(!showFilters)}
              title={showFilters ? 'Esconder a linha de filtros' : 'Filtrar por coluna'}
            >
              <FilterIcon size={15} aria-hidden />
              <span>Filtros</span>
            </button>
          </div>
        </div>
      )}

      <div ref={tvBox} className="gs-scroll">
        <table className="tp-table gs-table gm-table">
          <colgroup>
            {/* Na TV a letra é maior: Desde e Tarefas ganham largura para nada encostar. */}
            <col style={{ width: tv ? 230 : 220 }} />
            <col style={{ width: tv ? 170 : 150 }} />
            <col style={{ width: 152 }} />
            <col style={{ width: tv ? 120 : 110 }} />
            <col />
            <col style={{ width: tv ? 250 : 190 }} />
            <col style={{ width: tv ? 150 : 132 }} />
          </colgroup>
          <thead>
            <tr>
              <th>Mecânico</th>
              <th>Especialidade</th>
              <th>Situação</th>
              <th>Carro</th>
              <th>Tarefa atual</th>
              <th title="Em serviço: início da tarefa. Livre: desde quando está sem tarefa hoje">Desde</th>
              <th title="Tarefas dele: concluídas hoje (verde), em execução (azul) e a fazer (cinza)">Tarefas</th>
            </tr>
            {showFilters && <FilterRow filters={filters} />}
          </thead>
          <tbody>
            {page.map((r) => {
              const open = !tv && openRow === r.technicianId;
              const total = r.today.done + r.today.running + r.today.todo;
              return (
                <MechanicLine
                  key={r.technicianId}
                  row={r}
                  open={open}
                  readOnly={tv}
                  now={now}
                  total={total}
                  onToggle={() => setOpenRow(open ? null : r.technicianId)}
                />
              );
            })}
            <FilterEmpty filters={filters} colSpan={7}>
              Nenhum mecânico com esses filtros.
            </FilterEmpty>
            {byStatus.length === 0 && (
              <tr>
                <td colSpan={7} className="gs-empty">
                  {all.length === 0 ? 'Nenhum mecânico ativo no cadastro de técnicos.' : 'Nenhum mecânico nesta situação agora.'}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {tv ? (
        <div className="gs-foot gs-foot--tv">
          <span>
            <b>{filters.rows.length}</b> {filters.rows.length === 1 ? 'mecânico' : 'mecânicos'}
          </span>
        </div>
      ) : (
        <div className="gs-foot">
          <Pager pager={pager} label="mecânicos" />
        </div>
      )}
    </section>
  );
}

function MechanicLine({
  row: r,
  open,
  readOnly,
  now,
  total,
  onToggle,
}: {
  row: GarageMechanicRow;
  open: boolean;
  readOnly: boolean;
  now: number;
  total: number;
  onToggle: () => void;
}) {
  const busy = r.status === 'EM_SERVICO';
  const cur = r.current;
  return (
    <>
      <tr
        data-s={busy ? 'SERVICO' : 'PENDENTE'}
        className={`gs-line${open ? ' is-open' : ''}`}
        tabIndex={readOnly ? undefined : 0}
        aria-expanded={readOnly ? undefined : open}
        onClick={(e) => {
          if (readOnly || (e.target as HTMLElement).closest('button, a')) return;
          onToggle();
        }}
        onKeyDown={(e) => {
          if (!readOnly && e.key === 'Enter' && e.target === e.currentTarget) onToggle();
        }}
      >
        <td className="gm-name">
          <span className="gs-car__in">
            {!readOnly && <RowToggle open={open} onToggle={onToggle} what={`as tarefas de ${r.nickname}`} />}
            <span className="gm-name__t" title={`${r.name} · RE ${r.registration}`}>
              <b>{r.nickname}</b>
              <small className="tp-chip">RE {r.registration}</small>
            </span>
          </span>
        </td>
        <td className="gs-num">{r.specialtyName}</td>
        <td className="gs-st">
          <span className="gs-status gm-status" data-s={busy ? 'SERVICO' : 'PENDENTE'}>
            {STATUS_LABEL[r.status]}
          </span>
        </td>
        <td className="gs-car">{cur ? <CarCode code={cur.vehicleCode} /> : <span className="gs-muted">—</span>}</td>
        <td className="gs-fail">
          {cur ? (
            <span title={`${cur.code} · ${cur.description} · ${cur.workOrderCode}`}>
              <b>{cur.code}</b> · {cur.description}
              {r.alsoRunning > 0 && <span className="tp-chip gm-more">+{r.alsoRunning}</span>}
            </span>
          ) : (
            <span className="gs-muted">Sem tarefa em execução</span>
          )}
        </td>
        <td className="gs-num" title={r.since ? new Date(r.since).toLocaleString('pt-BR') : undefined}>
          {busy ? (
            <>
              {when(r.since)} <span className="gs-muted">· {ago(r.since, now)}</span>
            </>
          ) : r.since ? (
            <span className="gs-muted">livre {ago(r.since, now)}</span>
          ) : (
            <span className="gs-muted">—</span>
          )}
        </td>
        <td className="gs-prog">
          <ProgressBar done={r.today.done} running={r.today.running} total={total} />
        </td>
      </tr>
      {open && (
        <tr className="gs-detail">
          <td colSpan={7}>
            <div className="gs-tasks">
              <div className="gs-tasks__head">
                <span className="gs-tasks__k">
                  Tarefas de {r.name} <b>{r.tasks.length}</b>
                </span>
                <CollapseButton onClick={onToggle} />
              </div>
              {r.tasks.length === 0 ? (
                <span className="gs-muted">Nenhuma tarefa aberta nem concluída hoje.</span>
              ) : (
                <ul className="gs-tasks__list">
                  {r.tasks.map((t) => (
                    <li key={t.taskId} className="gs-task gm-task">
                      <span className="gs-task__code">{t.code}</span>
                      <span className="gs-task__text" title={t.description}>
                        {t.description}
                      </span>
                      <span className="gs-task__who is-set">
                        <CarCode code={t.vehicleCode} /> ·{' '}
                        <Link className="gs-os" to={`/os/${t.workOrderId}`}>
                          {t.workOrderCode}
                        </Link>
                      </span>
                      <span className="gs-task__state">
                        <span className={`tp-badge ${taskStatusTone(t.status)}`}>{TASK_STATUS_LABELS[t.status]}</span>
                        <span className="gs-task__by">
                          {t.status === 'IN_PROGRESS' ? `desde ${when(t.startedAt)}` : t.finishedAt ? `concluída às ${when(t.finishedAt)}` : ''}
                        </span>
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </td>
        </tr>
      )}
    </>
  );
}
