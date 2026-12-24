import { useState, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ClipboardList, Plus } from 'lucide-react';
import {
  AUDIT_AREAS,
  AUDIT_KIND_LABELS,
  AuditKind,
  auditCriteria,
  auditMaxPerItem,
  createAuditSchema,
  type AuditArea,
  type AuditAreaStatus,
  type AuditRow,
  type AuditSummary,
  type CreateAuditInput,
} from '@app/shared';
import { ApiError, api } from '@/lib/api-client';
import { formatDate, formatNumber } from '@/lib/format';
import { usePageHeader } from '@/components/shell/page-header.context';
import { Drawer } from '@/components/ui/drawer';
import { MissingHint } from '@/components/ui/missing-hint';
import { useRequired } from '@/lib/required';
import { InfoTip } from '@/components/ui/info-tip';
import { BrandLoader } from '@/components/brand/brand-loader';
import { CollapsibleCard } from '@/components/ui/collapsible-card';
import { EmptyState } from '@/components/ui/empty-state';
import { QueryError } from '@/components/ui/query-error';
import { Pager } from '@/components/ui/pager';
import { Kpi, KpiRow } from '@/components/ui/kpi-console';
import { usePager } from '@/lib/pager';
import { SortTh, useSortState, useSortedRows } from '@/components/ui/sort-th';
import { FilterEmpty, FilterRow, FilterTools } from '@/components/ui/table-filters';
import { useTableFilters } from '@/lib/table-filters';

type AuditSort = 'auditedAt' | 'kind' | 'area' | 'score' | 'auditor';

const tone = (score: number | null) => (score === null ? '' : score >= 80 ? 'is-good' : score >= 60 ? 'is-warn' : 'is-bad');

const kindLabel = (a: AuditRow) => (a.kind === 'FIVE_S' ? '5S' : 'Conformidade');

/** Os três critérios com a pior nota, como a célula mostra. */
const weakPoints = (a: AuditRow) =>
  a.items.filter((i) => i.score < i.max).sort((x, y) => x.score - y.score).slice(0, 3).map((w) => `${w.label} (${w.score}/${w.max})`).join('; ') || 'nenhum';

/**
 * Kaizen — auditorias do A3 §9: 5S mensal por área e conformidade de POPs
 * trimestral. A tela mostra o que está devendo, a nota de cada área e a
 * tendência; o registro é por critério, a nota é calculada.
 */
export function AuditsPage() {
  const queryClient = useQueryClient();
  const [panel, setPanel] = useState<{ kind: AuditKind; area?: AuditArea } | null>(null);
  usePageHeader({
    eyebrow: 'Gestão',
    title: 'Auditorias',
    description: '5S mensal por área e conformidade dos POPs a cada trimestre. A nota sai dos critérios, nunca é digitada.',
    actions: (
      <>
        <button type="button" className="tp-btn tp-btn--secondary tp-btn--sm" onClick={() => setPanel({ kind: AuditKind.COMPLIANCE })}><Plus size={14} /> Conformidade</button>
        <button type="button" className="tp-btn tp-btn--primary tp-btn--sm" onClick={() => setPanel({ kind: AuditKind.FIVE_S })}><Plus size={14} /> Auditoria 5S</button>
      </>
    ),
  });
  const summary = useQuery({ queryKey: ['audits', 'summary'], queryFn: () => api.get<AuditSummary>('/audits/summary') });
  const history = useQuery({ queryKey: ['audits', 'list'], queryFn: () => api.get<AuditRow[]>('/audits') });
  const invalidate = () => void queryClient.invalidateQueries({ queryKey: ['audits'] });
  const s = summary.data;
  const areaState: ReactNode = summary.isError ? (
    <QueryError onRetry={() => void summary.refetch()} busy={summary.isFetching} />
  ) : summary.isPending ? (
    <BrandLoader size={40} label="Carregando" />
  ) : null;
  const fiveS = s?.averageFiveS ?? null;
  const compliance = s?.averageCompliance ?? null;

  const [sort, toggleSort] = useSortState<AuditSort>('auditorias.sort', { key: 'auditedAt', dir: 'desc' }, { auditedAt: 'desc', score: 'desc' });
  // Filtros por coluna, salvos na conta: os cartões do topo contam todas as auditorias, a tabela só o que passa.
  const filters = useTableFilters('auditorias', history.data ?? [], [
    { key: 'auditedAt', kind: 'text', label: 'data', get: (a) => formatDate(a.auditedAt), placeholder: 'dd/mm' },
    { key: 'kind', kind: 'select', label: 'tipo', get: kindLabel, options: ['5S', 'Conformidade'] },
    { key: 'area', kind: 'select', label: 'área', get: (a) => a.area, options: AUDIT_AREAS, all: 'Todas' },
    { key: 'score', kind: 'number', label: 'nota', get: (a) => a.score },
    { key: 'weak', kind: 'text', label: 'pontos fracos', get: weakPoints },
    { key: 'actions', kind: 'text', label: 'plano de ação', get: (a) => a.actions },
    { key: 'auditor', kind: 'text', label: 'auditor', get: (a) => a.auditorName },
  ]);
  const sortedHistory = useSortedRows(filters.rows, sort, {
    auditedAt: (a) => a.auditedAt,
    kind: kindLabel,
    area: (a) => a.area,
    score: (a) => a.score,
    auditor: (a) => a.auditorName ?? null,
  });
  const pager = usePager('auditorias', filters.rows.length, `${filters.resetKey}|${sort.key}:${sort.dir}`);
  return (
    <>
      <KpiRow label="Indicadores das auditorias" loading={summary.isPending}>
        <Kpi
          name="5S, média das áreas"
          tip={
            <InfoTip label="Como a nota é calculada" align="start" className="fleet-tip">
              <b>Auditoria 5S</b>
              <span>Dez critérios (dois por senso), nota 0 a 4 cada. A nota da área é a soma sobre 40, em porcentagem. Mensal, por área, começando pelo Almoxarifado e áreas críticas.</span>
            </InfoTip>
          }
          value={fiveS === null ? null : fiveS.toLocaleString('pt-BR')}
          unit="%"
          tone={fiveS === null ? 'neutral' : fiveS >= 80 ? 'good' : 'warn'}
          gauge={fiveS === null ? undefined : { value: fiveS, total: 100 }}
          reading="última nota de cada área"
        />
        <Kpi
          name="Conformidade de POPs"
          value={compliance === null ? null : compliance.toLocaleString('pt-BR')}
          unit="%"
          tone={compliance === null ? 'neutral' : compliance >= 80 ? 'good' : 'warn'}
          gauge={compliance === null ? undefined : { value: compliance, total: 100 }}
          reading="dez procedimentos"
          readingExtra=" por trimestre, conforme ou não"
        />
        <Kpi
          name="Auditorias devendo"
          value={s?.overdue}
          tone={!s ? 'neutral' : s.overdue ? 'pending' : 'good'}
          reading="área sem auditoria ou com a data vencida"
        />
      </KpiRow>

      <div className="tp-split audit-boards">
        <AreaBoard id="auditorias.5s" title={AUDIT_KIND_LABELS.FIVE_S} hint="nota 0–100 por área; clique para auditar" rows={s?.fiveS} state={areaState} onAudit={(area) => setPanel({ kind: AuditKind.FIVE_S, area })} />
        <AreaBoard id="auditorias.conformidade" title={AUDIT_KIND_LABELS.COMPLIANCE} hint="POPs conformes por área; clique para auditar" rows={s?.compliance} state={areaState} onAudit={(area) => setPanel({ kind: AuditKind.COMPLIANCE, area })} />
      </div>

      <CollapsibleCard
        id="auditorias.historico"
        className="tp-card"
        label="Histórico"
        head={
          <>
            <div><h3>Histórico</h3><span className="chart__hint">as mais recentes primeiro, com o plano de ação</span></div>
            <FilterTools filters={filters}>{history.data ? `${formatNumber(history.data.length)} ${history.data.length === 1 ? 'auditoria' : 'auditorias'}` : null}</FilterTools>
          </>
        }
      >
        {history.isError ? (
          <QueryError onRetry={() => void history.refetch()} busy={history.isFetching} />
        ) : history.isPending ? <BrandLoader size={40} label="Carregando" /> : (history.data ?? []).length === 0 ? (
          <EmptyState
            title="Nenhuma auditoria registrada"
            hint="A primeira 5S começa pelo Almoxarifado."
            action={<button type="button" className="tp-btn tp-btn--secondary tp-btn--sm" onClick={() => setPanel({ kind: AuditKind.FIVE_S })}><Plus size={14} aria-hidden /> Auditoria 5S</button>}
          />
        ) : (
          <div className="tp-table-wrap">
            <table className="tp-table tp-table--compact tp-table--filters audit-table">
              <thead>
                <tr>
                  <SortTh col="auditedAt" sort={sort} onSort={toggleSort}>Quando</SortTh>
                  <SortTh col="kind" sort={sort} onSort={toggleSort}>Tipo</SortTh>
                  <SortTh col="area" sort={sort} onSort={toggleSort}>Área</SortTh>
                  <SortTh col="score" sort={sort} onSort={toggleSort} className="is-num">Nota</SortTh>
                  <th>Pontos fracos</th>
                  <th>Plano de ação</th>
                  <SortTh col="auditor" sort={sort} onSort={toggleSort}>Auditor</SortTh>
                </tr>
                <FilterRow filters={filters} />
              </thead>
              <tbody>
                <FilterEmpty filters={filters} colSpan={7}>Nenhuma auditoria com esses filtros.</FilterEmpty>
                {pager.slice(sortedHistory).map((a) => {
                  const weak = weakPoints(a);
                  return (
                    <tr key={a.id}>
                      <td className="tp-muted">{formatDate(a.auditedAt)}</td>
                      <td>{kindLabel(a)}</td>
                      <td className="is-strong">{a.area}</td>
                      <td className={`is-num audit-score ${tone(a.score)}`}>{a.score}%</td>
                      <td className="tp-muted">{weak}</td>
                      <td className="tp-muted">{a.actions ?? '—'}</td>
                      <td className="tp-muted">{a.auditorName ?? '—'}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            <Pager pager={pager} label="auditorias" />
          </div>
        )}
      </CollapsibleCard>

      <AuditDrawer target={panel} onClose={() => setPanel(null)} onDone={() => { setPanel(null); invalidate(); }} />
    </>
  );
}

/** Notas por área de um tipo de auditoria. `state` é o carregador ou o erro da consulta, dentro do cartão. */
function AreaBoard({ id, title, hint, rows, state, onAudit }: { id: string; title: string; hint: string; rows: AuditAreaStatus[] | undefined; state: ReactNode; onAudit: (area: AuditArea) => void }) {
  return (
    <CollapsibleCard id={id} className="tp-card" label={title} head={<div><h3>{title}</h3><span className="chart__hint">{hint}</span></div>}>
      {state ?? (
      <ul className="audit-areas">
        {(rows ?? []).map((r) => (
          <li key={r.area} className={`audit-area${r.isOverdue ? ' is-overdue' : ''}`}>
            <button type="button" className="audit-area__btn" onClick={() => onAudit(r.area)}>
              <span className="audit-area__name">{r.area}</span>
              <span className={`audit-area__score ${tone(r.lastScore)}`}>{r.lastScore === null ? '—' : `${r.lastScore}%`}</span>
              <span className="audit-area__meta">
                {r.lastScore !== null && r.previousScore !== null && <span className={r.lastScore >= r.previousScore ? 'is-good' : 'is-bad'}>{r.lastScore >= r.previousScore ? '▲' : '▼'} {Math.abs(r.lastScore - r.previousScore)} pp</span>}
                {r.lastAt ? <span>última {formatDate(r.lastAt)}</span> : <span>nunca auditada</span>}
                {r.nextDueAt && <span className={r.isOverdue ? 'tp-pending-text' : ''}>{r.isOverdue ? 'venceu' : 'próxima'} {formatDate(r.nextDueAt)}</span>}
              </span>
              <span className={`audit-area__bar ${tone(r.lastScore)}`} aria-hidden><i style={{ width: `${r.lastScore ?? 0}%` }} /></span>
            </button>
          </li>
        ))}
      </ul>
      )}
    </CollapsibleCard>
  );
}

function AuditDrawer({ target, onClose, onDone }: { target: { kind: AuditKind; area?: AuditArea } | null; onClose: () => void; onDone: () => void }) {
  const [area, setArea] = useState<string>(target?.area ?? AUDIT_AREAS[0]);
  const [scores, setScores] = useState<Record<string, { score: number; note: string }>>({});
  const [actions, setActions] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [lastKey, setLastKey] = useState<string | null>(null);
  if (target && lastKey !== `${target.kind}:${target.area ?? ''}`) {
    setLastKey(`${target.kind}:${target.area ?? ''}`);
    setArea(target.area ?? AUDIT_AREAS[0]);
    setScores({});
    setActions('');
    setError(null);
  }
  const kind = target?.kind ?? AuditKind.FIVE_S;
  const criteria = auditCriteria(kind);
  const max = auditMaxPerItem(kind);
  const get = (k: string) => scores[k] ?? { score: max, note: '' };
  const total = criteria.reduce((s, c) => s + get(c.key).score, 0);
  const pct = Math.round((total / (criteria.length * max)) * 100);
  const save = useMutation({
    meta: { success: 'Auditoria registrada' },
    mutationFn: (input: CreateAuditInput) => api.post('/audits', input),
    onSuccess: onDone,
    onError: (err) => setError(err instanceof ApiError ? err.message : 'Não foi possível registrar'),
  });
  // Notas e área já vêm preenchidas; a regra fica para o caso de a área sumir da lista.
  const req = useRequired([{ id: 'au-area', label: 'Área', ok: Boolean(area) }]);
  const submit = () => {
    const parsed = createAuditSchema.safeParse({ kind, area, items: criteria.map((c) => ({ key: c.key, score: get(c.key).score, note: get(c.key).note || undefined })), actions: actions || undefined });
    if (!parsed.success) return setError(parsed.error.issues[0]?.message ?? 'Dados inválidos');
    setError(null);
    save.mutate(parsed.data);
  };
  return (
    <Drawer open={Boolean(target)} onClose={onClose} eyebrow={AUDIT_KIND_LABELS[kind]} title={`Auditar ${area}`} description={kind === 'FIVE_S' ? 'Dois critérios por senso, nota 0 a 4. Tudo começa em 4; baixe o que não está no padrão.' : 'Cada procedimento é conforme (1) ou não (0). Tudo começa conforme; marque o que falhou.'}
      footer={<><MissingHint req={req} /><span className={`audit-score audit-score--big ${tone(pct)}`}>{pct}%</span><span style={{ flex: 1 }} /><button type="button" className="tp-btn tp-btn--ghost" onClick={onClose}>Cancelar</button><button type="button" className="tp-btn tp-btn--primary" disabled={!req.complete || save.isPending} onClick={submit}><ClipboardList size={14} /> Registrar auditoria</button></>}>
      <div className="tp-stack">
        <label className="tp-field" {...req.mark('au-area')}><span className="tp-label">Área <span className="tp-label__required">obrigatório</span></span>
          <select id="au-area" className="tp-select" value={area} onChange={(e) => setArea(e.target.value)}>
            {AUDIT_AREAS.map((a) => <option key={a} value={a}>{a}</option>)}
          </select>
        </label>
        <div className="dc-items">
          {criteria.map((c) => {
            const cur = get(c.key);
            return (
              <div key={c.key} className={`dc-item${cur.score < max ? ' is-nok' : ''}`}>
                <div className="dc-item__text"><b>{c.label}</b><span>{c.hint}</span></div>
                <div className="tp-segmented dc-item__seg" role="radiogroup" aria-label={c.label}>
                  {Array.from({ length: max + 1 }, (_, n) => n).map((n) => (
                    <button key={n} type="button" role="radio" className={`tp-segmented__item${cur.score === n ? ' is-active' : ''}`} aria-checked={cur.score === n} onClick={() => setScores((s) => ({ ...s, [c.key]: { ...cur, score: n } }))}>{max === 1 ? (n ? 'Conforme' : 'Não conforme') : n}</button>
                  ))}
                </div>
                {cur.score < max && <input className="tp-input dc-item__note" placeholder="Evidência (opcional)" value={cur.note} onChange={(e) => setScores((s) => ({ ...s, [c.key]: { ...cur, note: e.target.value } }))} />}
              </div>
            );
          })}
        </div>
        <label className="tp-field"><span className="tp-label">Plano de ação</span><textarea className="tp-textarea" rows={3} value={actions} onChange={(e) => setActions(e.target.value)} placeholder="O que será feito, por quem e até quando" /></label>
        {error && <p className="tp-error">{error}</p>}
      </div>
    </Drawer>
  );
}
