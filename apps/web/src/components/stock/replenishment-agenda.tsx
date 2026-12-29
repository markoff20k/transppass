import { Fragment, useMemo, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronDown, Filter as FilterIcon, X } from 'lucide-react';
import {
  REPLENISHMENT_BANDS,
  REPLENISHMENT_BAND_LABELS,
  REPLENISHMENT_DEMAND_DAYS,
  ReasonCodeList,
  UserRole,
  type PurchaseResult,
  type ReasonCode,
  type Replenishment,
  type ReplenishmentBand,
  type ReplenishmentNeed,
  type ReplenishmentRow,
  type ReplenishmentTone,
} from '@app/shared';
import { ApiError, api } from '@/lib/api-client';
import { formatNumber } from '@/lib/format';
import { usePager } from '@/lib/pager';
import { useRequired } from '@/lib/required';
import { sinceText } from '@/lib/since';
import { useTableFilters } from '@/lib/table-filters';
import { useAuth } from '@/features/auth/use-auth';
import { useUiState } from '@/features/auth/use-ui-pref';
import { useNow } from '@/features/alerts/alert-time';
import { BrandLoader } from '@/components/brand/brand-loader';
import { CarCode, useCarLabel } from '@/components/ui/car-code';
import { CollapsibleCard } from '@/components/ui/collapsible-card';
import { EmptyState } from '@/components/ui/empty-state';
import { InfoTip } from '@/components/ui/info-tip';
import { MissingHint } from '@/components/ui/missing-hint';
import { Modal } from '@/components/ui/modal';
import { Pager } from '@/components/ui/pager';
import { QueryError } from '@/components/ui/query-error';
import { QueueFilterRow } from '@/components/ui/queue-filters';
import { FilterTools } from '@/components/ui/table-filters';
import './replenishment-agenda.css';

const TITLE = 'Agenda de reposição';
const COLUMNS = 7;
const REPLENISHMENT_KEY = ['materials', 'replenishment'] as const;

/** A cor de cada faixa no placar e na linha de grupo: as cores de estado do sistema. */
const BAND_TONE: Record<ReplenishmentBand, string> = { now: 'danger', stop: 'BACALHAU', prev: 'late', demand: 'PENDENTE' };
/** O selo de Situação: vermelho só com carro parado, âmbar para falta com data, roxo para o que venceu, azul para a compra a caminho. */
const TONE: Record<ReplenishmentTone, string> = { danger: 'danger', warning: 'BACALHAU', late: 'late', neutral: 'PENDENTE', info: 'SERVICO' };

type Mode = 'agenda' | 'purchase' | 'deadline';
type Open = { id: string; mode: Mode } | null;

/** "29/12" de um dia AAAA-MM-DD. */
const dm = (day: string) => `${day.slice(8, 10)}/${day.slice(5, 7)}`;
/** "29/12" de um instante, no calendário de São Paulo. */
const isoDm = (iso: string) => new Date(iso).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', timeZone: 'America/Sao_Paulo' });
const addDays = (day: string, n: number) => {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
/** "hoje, 28/12", "amanhã, 29/12" ou só a data. */
const dayText = (day: string, today: string) => (day === today ? `hoje, ${dm(day)}` : day === addDays(today, 1) ? `amanhã, ${dm(day)}` : dm(day));
/** "ter, 29/12": o dia da parada na agenda do material. */
const weekDay = (day: string) => `${new Date(`${day}T12:00:00Z`).toLocaleDateString('pt-BR', { weekday: 'short', timeZone: 'UTC' }).replace('.', '')}, ${dm(day)}`;
const qty = (n: number, unit: string) => `${formatNumber(n)} ${unit}`;
const plural = (n: number, one: string, many: string) => `${formatNumber(n)} ${n === 1 ? one : many}`;
/** "Revisão A — 10.000 km" na linha vira "Revisão A": o km fica para a agenda aberta. */
const shortPackage = (name: string) => name.split(/\s[—–-]\s/)[0] ?? name;
const money = (n: number) => `R$ ${Math.round(n).toLocaleString('pt-BR')}`;
const parseQty = (text: string) => {
  const n = Number(text.trim().replace(/\./g, '').replace(',', '.'));
  return Number.isFinite(n) ? n : NaN;
};

const stopNeeds = (r: ReplenishmentRow) => r.needs.filter((n) => n.kind === 'stop');
const prevNeeds = (r: ReplenishmentRow) => r.needs.filter((n) => n.kind === 'preventive');
const shortNeeds = (r: ReplenishmentRow) => r.needs.filter((n) => !n.covered);

/** Os carros em sequência: "81017", "81017 e 81409", "81017, 81409 e 80112"; acima de três, "e mais N". */
function Cars({ codes }: { codes: (string | null)[] }) {
  const list = [...new Set(codes.filter((c): c is string => Boolean(c)))];
  const shown = list.length > 3 ? list.slice(0, 2) : list;
  const rest = list.length - shown.length;
  return (
    <>
      {shown.map((code, i) => (
        <Fragment key={code}>
          {i > 0 && (i === shown.length - 1 && rest === 0 ? ' e ' : ', ')}
          <CarCode code={code} />
        </Fragment>
      ))}
      {rest > 0 && ` e mais ${formatNumber(rest)}`}
    </>
  );
}

/** Um trecho de linha; `wide` marca o que sai na área estreita e `wider` o que só cabe na larga (a linha aberta repete o dado). */
type Seg = ReactNode | { wide: ReactNode; wider?: boolean };
const isWide = (p: Seg): p is { wide: ReactNode; wider?: boolean } => typeof p === 'object' && p !== null && 'wide' in p;

/** Trechos separados por " · ": a linha só quebra entre um trecho e outro, nunca no meio de um. */
function Segs({ parts }: { parts: Seg[] }) {
  const list = parts.filter((p) => p !== false && p !== null && p !== undefined && p !== '');
  return (
    <>
      {list.map((p, i) => (
        <Fragment key={i}>
          {i > 0 && ' '}
          <span className={`rp-seg${isWide(p) ? (p.wider ? ' rp-wider' : ' rp-wide') : ''}`}>
            {isWide(p) ? p.wide : p}
            {i < list.length - 1 && ' ·'}
          </span>
        </Fragment>
      ))}
    </>
  );
}

/** A situação da preventiva sem parada, em palavras: para a agenda aberta e para a linha de um carro só. */
function preventiveText(n: ReplenishmentNeed): string {
  const p = n.preventive!;
  if (p.band === 'overdue') return p.kmToLimit !== null && p.kmToLimit < 0 ? `vencida, passou ${formatNumber(Math.abs(p.kmToLimit))} km do limite` : 'vencida';
  if (p.band === 'limit') return p.kmToLimit !== null ? `a ${formatNumber(p.kmToLimit)} km do limite` : 'próximo do limite';
  return p.band === 'due' ? 'dentro do prazo' : 'próximo ao prazo';
}

/**
 * Almoxarifado, aba Estoque: o que repor primeiro. Todo material sem saldo para o que vem pela
 * frente, em quatro faixas, do agora para o depois: já falta (pedido de OS esperando a peça),
 * falta para parada programada, falta para preventiva sem parada e zerado e muito pedido. O
 * placar repete as quatro contagens e filtra com um clique; cada faixa recolhe. A linha diz para
 * quem a peça faz falta, o saldo livre, quanto repor e os pedidos em 90 dias; o selo carrega o
 * prazo ou a urgência e há um botão só, o do próximo passo. Clicar na linha abre a agenda do
 * material carro a carro. "Informar compra" registra na própria linha a quantidade e a previsão
 * de chegada; com a compra em aberto o próximo passo vira "Compra chegou".
 */
export function ReplenishmentAgenda() {
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const carLabel = useCarLabel();
  const now = useNow(60_000);
  // Só o Almoxarifado registra chegada, prazo e compra (a API recusa os outros perfis); os demais acompanham.
  const canAct = user?.role === UserRole.ADMIN || user?.role === UserRole.ESTOQUE;
  const canOpenCatalog = canAct || user?.role === UserRole.PCM;

  const [savedBand, setBand] = useUiState<ReplenishmentBand | ''>('estoque.agenda.faixa', '');
  const [shut, setShut] = useUiState<ReplenishmentBand[]>('estoque.agenda.recolhidas', []);
  const [filtersOpen, setFiltersOpen] = useUiState<boolean>('estoque.agenda.filtrosAbertos', false);
  const [open, setOpen] = useState<Open>(null);
  const [arriving, setArriving] = useState<ReplenishmentRow | null>(null);
  const [receiving, setReceiving] = useState<ReplenishmentRow | null>(null);
  const [error, setError] = useState<{ id: string; text: string } | null>(null);

  const query = useQuery({
    queryKey: REPLENISHMENT_KEY,
    queryFn: () => api.get<Replenishment>('/materials/replenishment'),
    refetchInterval: 30_000,
  });
  const data = query.data;
  const today = data?.today ?? '';
  const purchases = data?.purchasesAvailable ?? false;
  const all = useMemo(() => data?.rows ?? [], [data]);

  const refresh = () => {
    for (const key of [['materials'], ['work-order'], ['work-orders'], ['queue'], ['pending'], ['plans']]) void queryClient.invalidateQueries({ queryKey: key });
  };
  const fail = (id: string) => (err: unknown) => setError({ id, text: err instanceof ApiError ? err.message : 'Não foi possível concluir. Tente novamente.' });
  const done = () => {
    setOpen(null);
    setArriving(null);
    setReceiving(null);
    setError(null);
  };

  const buy = useMutation({
    meta: { success: 'Compra registrada' },
    mutationFn: (v: { row: ReplenishmentRow; body: { quantity: number; expectedAt: string; note?: string } }) => api.post<PurchaseResult>(`/materials/${v.row.materialId}/purchases`, v.body),
    onSuccess: done,
    onError: (err, v) => fail(v.row.materialId)(err),
    onSettled: refresh,
  });
  const receive = useMutation({
    meta: { success: 'Compra recebida: saldo atualizado' },
    mutationFn: (row: ReplenishmentRow) => api.post<PurchaseResult>(`/materials/purchases/${row.purchase?.id}/receive`),
    onSuccess: done,
    onError: (err, row) => fail(row.materialId)(err),
    onSettled: refresh,
  });
  const cancel = useMutation({
    meta: { success: 'Compra cancelada' },
    mutationFn: (row: ReplenishmentRow) => api.post<PurchaseResult>(`/materials/purchases/${row.purchase?.id}/cancel`),
    onSuccess: done,
    onError: (err, row) => fail(row.materialId)(err),
    onSettled: refresh,
  });
  // As mesmas ações da seção "Pedidos aguardando peça": a chegada da peça e o prazo do pedido da OS.
  const arrive = useMutation({
    meta: { success: 'Chegada registrada: entregue na valeta para liberar o serviço' },
    mutationFn: (v: { row: ReplenishmentRow; requestId: string }) => api.post(`/materials/requests/${v.requestId}/arrived`),
    onSuccess: done,
    onError: (err, v) => fail(v.row.materialId)(err),
    onSettled: refresh,
  });
  const wait = useMutation({
    meta: { success: 'Prazo registrado: o serviço aguarda a peça' },
    mutationFn: (v: { row: ReplenishmentRow; requestId: string; body: { reasonCodeId: string; expectedAt: string } }) => api.post(`/materials/requests/${v.requestId}/wait-for-part`, v.body),
    onSuccess: done,
    onError: (err, v) => fail(v.row.materialId)(err),
    onSettled: refresh,
  });
  const busy = buy.isPending || receive.isPending || cancel.isPending || arrive.isPending || wait.isPending;

  const band = REPLENISHMENT_BANDS.includes(savedBand as ReplenishmentBand) ? (savedBand as ReplenishmentBand) : '';
  const byBand = useMemo(() => (band ? all.filter((r) => r.band === band) : all), [all, band]);
  const needsText = (r: ReplenishmentRow) =>
    r.needs.map((n) => `${n.vehicleCode ? `${carLabel(n.vehicleCode)} ${n.vehicleCode}` : ''} ${n.request?.reference ?? ''} ${n.stop?.packageName ?? ''} ${n.preventive?.packageName ?? ''} ${n.stop?.day ? dm(n.stop.day) : ''}`).join(' ');
  const filters = useTableFilters('estoque-agenda', byBand, [
    { key: 'material', kind: 'text', label: 'material', get: (r) => `${r.description} ${r.code} ${r.supplierName ?? 'sem fornecedor'}`, placeholder: 'Material ou código' },
    { key: 'for', kind: 'text', label: 'carro ou preventiva', get: needsText, placeholder: 'Carro, preventiva ou OS' },
    { key: 'free', kind: 'number', label: 'saldo livre', get: (r) => r.freeQty, placeholder: '0' },
    { key: 'replenish', kind: 'number', label: 'quantidade a repor', get: (r) => r.replenishQty, placeholder: '>10' },
    { key: 'demand', kind: 'number', label: 'pedidos em 90 dias', get: (r) => r.demand.requests, placeholder: '>20' },
    { key: 'situation', kind: 'select', label: 'situação', get: (r) => r.situation.label, all: 'Todas' },
    { key: 'action', kind: 'none' },
  ]);
  const closed = (b: ReplenishmentBand) => shut.includes(b);
  // Faixa recolhida some da página (o título dela fica); a paginação conta só o que está aberto.
  const listed = useMemo(() => filters.rows.filter((r) => !shut.includes(r.band)), [filters.rows, shut]);
  const pager = usePager('estoque-agenda', listed.length, `${band}|${filters.resetKey}|${shut.join(',')}`);
  const page = pager.slice([...listed]);
  // O mais pedido entre os que não têm carro esperando: é a linha que a faixa "Zerado e muito pedido" destaca.
  const topDemand = useMemo(() => all.find((r) => r.band === 'demand' && !r.purchase && r.demand.requests > 0)?.materialId ?? null, [all]);

  const toggleBand = (b: ReplenishmentBand) => setShut((prev) => (prev.includes(b) ? prev.filter((x) => x !== b) : [...prev, b]));
  const toggle = (id: string, mode: Mode) => {
    setError(null);
    setOpen((o) => (o?.id === id && o.mode === mode ? null : { id, mode }));
  };

  const failed = !data && (query.isError || query.errorUpdateCount > 0);
  const loading = query.isPending && !failed;
  const empty = !loading && !failed && all.length === 0;
  const summary = data?.summary;

  /** O número do placar, a nota ao lado dele e o resumo da linha de grupo de cada faixa. */
  const bandInfo = (b: ReplenishmentBand): { note: ReactNode; late?: boolean; sum: string } => {
    if (!summary) return { note: '', sum: '' };
    if (b === 'now') {
      const s = summary.now;
      const cars = s.stoppedCars > 0 ? plural(s.stoppedCars, 'carro parado', 'carros parados') : '';
      return { note: cars || (s.count > 0 ? 'OS aguardando a peça' : 'nenhuma OS esperando'), sum: `peça que uma OS pediu e o Almoxarifado não tem${cars ? ` · ${cars}` : ''}` };
    }
    if (b === 'stop') {
      const s = summary.stop;
      const first = s.firstMissingDay ? dayText(s.firstMissingDay, today) : '';
      return {
        note: s.count === 0 ? 'paradas com a peça' : first ? `primeira falta ${first}` : 'carro já na oficina',
        sum: `${plural(s.stops, 'parada', 'paradas')}${s.lastDay ? ` até ${dm(s.lastDay)}` : ''}${first ? ` · a primeira sem peça é ${first}` : ''}`,
      };
    }
    if (b === 'prev') {
      const s = summary.prev;
      const late = s.overdue > 0 ? plural(s.overdue, 'vencida', 'vencidas') : '';
      return {
        note: late || (s.count > 0 ? 'nenhuma vencida' : 'sem falta prevista'),
        late: s.overdue > 0,
        sum: `${plural(s.cars, 'carro', 'carros')} na tolerância ou perto do prazo, ainda sem data${late ? ` · ${late}` : ''}`,
      };
    }
    return { note: 'sem carro esperando', sum: `saldo zerado ou no ponto de pedido, sem carro esperando · do mais pedido para o menos pedido em ${REPLENISHMENT_DEMAND_DAYS} dias` };
  };

  /** A compra em aberto na segunda linha de "Faz falta para": quanto e quando chega. */
  const purchaseParts = (r: ReplenishmentRow): Seg[] => {
    const p = r.purchase!;
    return [
      `compra de ${qty(p.quantity, r.unit)}`,
      p.overdue ? (
        <span className="sq-late">
          <span className="rp-wide">previsão </span>venceu em {dm(p.expectedDay)}
        </span>
      ) : `chega ${p.expectedDay === today || p.expectedDay === addDays(today, 1) ? dayText(p.expectedDay, today) : `em ${dm(p.expectedDay)}`}`,
    ];
  };
  const purchaseLine = (r: ReplenishmentRow) => <Segs parts={purchaseParts(r)} />;

  /** Para quem a peça faz falta: a primeira linha diz o carro; a segunda, o contexto. */
  const forWhom = (r: ReplenishmentRow): { main: ReactNode; sub: ReactNode } => {
    const short = shortNeeds(r);
    const first = short[0];
    if (r.band === 'now' && first?.request) {
      const q = first.request;
      const others = short.length - 1;
      const main = (
        <Segs
          parts={[
            <>
              {first.vehicleCode ? <CarCode code={first.vehicleCode} /> : q.reference}{' '}
              {q.partial ? `recebeu ${formatNumber(q.partial.deliveredQty)} de ${formatNumber(q.partial.totalQty)}` : q.stopped ? 'parado' : 'aguarda a peça'}
            </>,
            others > 0 && <span className="rp-more">mais {plural(others, 'carro', 'carros')}</span>,
          ]}
        />
      );
      const deadline = !q.expectedAt ? 'sem prazo' : q.overdue ? <span className="sq-late">prazo venceu em {isoDm(q.expectedAt)}</span> : `prazo ${isoDm(q.expectedAt)}`;
      // Na área estreita a linha fica com a OS e o prazo (ou com a compra); o tempo do pedido segue na linha aberta.
      return {
        main,
        sub: r.purchase ? <Segs parts={[{ wide: q.reference, wider: true }, ...purchaseParts(r)]} /> : <Segs parts={[q.reference, { wide: sinceText(q.requestedAt, now) }, deadline]} />,
      };
    }
    if (r.band === 'stop' && first?.stop) {
      const covered = stopNeeds(r).filter((n) => n.covered);
      const more = short.slice(1);
      const moreStops = more.filter((n) => n.kind === 'stop');
      const morePrev = more.filter((n) => n.kind === 'preventive');
      const overdue = morePrev.filter((n) => n.preventive?.band === 'overdue').length;
      const lastDay = moreStops.map((n) => n.stop?.day).filter((d): d is string => Boolean(d)).sort().pop();
      let sub: ReactNode;
      if (covered.length > 0) {
        const count = plural(covered.length, 'parada', 'paradas');
        const named = (
          <>
            <Cars codes={covered.map((n) => n.vehicleCode)} />
            {covered.length === 1 && covered[0]!.stop?.day ? ` em ${dm(covered[0]!.stop.day)}` : ''}
          </>
        );
        sub = (
          <Segs
            parts={[
              // Com mais carros sem peça, a área estreita conta as paradas cobertas; os carros estão na linha aberta.
              <>
                saldo cobre{' '}
                {covered.length > 2 ? (
                  count
                ) : more.length === 0 ? (
                  named
                ) : (
                  <>
                    <span className="rp-wide">{named}</span>
                    <span className="rp-narrow">{count}</span>
                  </>
                )}
              </>,
              more.length > 0 && `mais ${formatNumber(more.length)} sem peça`,
            ]}
          />
        );
      } else if (more.length > 0) {
        const stops = moreStops.length > 0 ? `mais ${plural(moreStops.length, 'parada', 'paradas')}${lastDay ? ` até ${dm(lastDay)}` : ''}` : '';
        const allOverdue = overdue === morePrev.length;
        const n = allOverdue ? overdue : morePrev.length;
        // "1 preventiva vencida"; ao lado das paradas, a área estreita diz "1 vencida".
        const prev =
          morePrev.length === 0 ? null : (
            <>
              {formatNumber(n)} <span className={stops ? 'rp-wide' : undefined}>{n === 1 ? 'preventiva ' : 'preventivas '}</span>
              {allOverdue ? (n === 1 ? 'vencida' : 'vencidas') : 'sem parada'}
            </>
          );
        sub =
          stops && prev ? (
            <>
              {stops} e {prev}
            </>
          ) : (
            stops || <>mais {prev}</>
          );
      } else sub = 'só esta parada usa a peça';
      return {
        main: (
          <>
            {first.vehicleCode && <CarCode code={first.vehicleCode} />} · {shortPackage(first.stop.packageName)}
          </>
        ),
        sub: r.purchase ? purchaseLine(r) : sub,
      };
    }
    if (r.band === 'prev' && first?.preventive) {
      const list = prevNeeds(r);
      const head = list[0]!;
      const packages = [...new Set(list.map((n) => shortPackage(n.preventive!.packageName)))];
      const each = list.every((n) => n.quantity === head.quantity) ? `${qty(head.quantity, r.unit)} cada` : '';
      const coveredCars = list.filter((n) => n.covered).length;
      if (list.length === 1) {
        return {
          main: (
            <>
              {head.vehicleCode && <CarCode code={head.vehicleCode} />} · {packages[0]}
            </>
          ),
          sub: r.purchase ? purchaseLine(r) : preventiveText(head),
        };
      }
      const lead = packages.length === 1 ? packages[0]! : each || plural(list.length, 'preventiva', 'preventivas');
      const overdueCars = list.filter((n) => n.preventive!.band === 'overdue').length;
      const hint =
        overdueCars > 0
          ? plural(overdueCars, 'preventiva vencida', 'preventivas vencidas')
          : head.preventive!.band === 'limit' && head.preventive!.kmToLimit !== null
            ? `o primeiro a ${formatNumber(head.preventive!.kmToLimit)} km do limite`
            : coveredCars > 0
              ? `o saldo cobre ${plural(coveredCars, 'carro', 'carros')}`
              : packages.length === 1 && each
                ? each
                : '';
      return { main: <Cars codes={list.map((n) => n.vehicleCode)} />, sub: r.purchase ? purchaseLine(r) : <Segs parts={[lead, hint]} /> };
    }
    const coveredCars = new Set(r.needs.filter((n) => n.covered).map((n) => n.vehicleCode)).size;
    return {
      main: coveredCars > 0 ? `O saldo cobre ${plural(coveredCars, 'carro', 'carros')}` : 'Nenhum carro esperando',
      sub: r.purchase ? (
        purchaseLine(r)
      ) : r.reorderPoint === null ? (
        <span className="sq-warn">sem ponto de pedido no cadastro</span>
      ) : r.materialId === topDemand ? (
        'o mais pedido da faixa'
      ) : (
        'sem pedido de OS nem preventiva próxima'
      ),
    };
  };

  const catalogLink = (r: ReplenishmentRow, className = 'tp-btn tp-btn--secondary sq-btn') => (
    <Link to={`/cadastros/materiais?material=${encodeURIComponent(r.code)}`} className={className} onClick={(e) => e.stopPropagation()}>
      Abrir cadastro
    </Link>
  );

  /** O botão do próximo passo: um só por linha, em laranja; com a linha aberta vira "Fechar". */
  const nextStep = (r: ReplenishmentRow) => {
    if (open?.id === r.materialId) {
      return (
        <button type="button" className="tp-btn tp-btn--secondary sq-btn" aria-expanded onClick={() => setOpen(null)}>
          Fechar
        </button>
      );
    }
    const a = r.action;
    if (a.kind === 'catalog' || (a.kind === 'purchase' && !purchases)) return canOpenCatalog ? catalogLink(r) : <span className="sq-wait">Cadastro define</span>;
    if (!canAct) return <span className="sq-wait">Almoxarifado resolve</span>;
    const primary = (label: string, onClick: () => void) => (
      <button type="button" className="tp-btn tp-btn--primary sq-btn" disabled={busy} onClick={onClick}>
        {label}
      </button>
    );
    if (a.kind === 'arrived') return primary('Material chegou', () => setArriving(r));
    if (a.kind === 'deadline') return primary('Informar prazo', () => toggle(r.materialId, 'deadline'));
    if (a.kind === 'received') return primary('Compra chegou', () => setReceiving(r));
    return primary('Informar compra', () => toggle(r.materialId, 'purchase'));
  };

  const rowHtml = (r: ReplenishmentRow) => {
    const mode = open?.id === r.materialId ? open.mode : null;
    const who = forWhom(r);
    const demandTip = `${plural(r.demand.applied.count, 'peça aplicada nas OS', 'peças aplicadas nas OS')} e ${plural(r.demand.requested.count, 'pedido no sistema', 'pedidos no sistema')} em ${REPLENISHMENT_DEMAND_DAYS} dias`;
    return (
      <Fragment key={r.materialId}>
        <tr
          className={`fsq-row rp-row${mode ? ' is-open' : ''}`}
          tabIndex={0}
          aria-expanded={Boolean(mode)}
          onClick={() => toggle(r.materialId, mode ?? 'agenda')}
          onKeyDown={(e) => e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), toggle(r.materialId, mode ?? 'agenda'))}
        >
          <td className="sq-part">
            <b>{r.description}</b>
            <span className="sq-sub">
              {r.code} · {r.supplierName ?? 'sem fornecedor'}
            </span>
          </td>
          <td className="rp-why">
            <span>{who.main}</span>
            <span className="sq-sub">{who.sub}</span>
          </td>
          <td className="rp-num">
            <b className={r.freeQty <= 0 ? 'sq-warn' : undefined}>{formatNumber(r.freeQty)}</b>
            <small>{r.unit}</small>
            <span className="sq-sub">{r.reorderPoint === null ? 'sem ponto' : `ponto ${formatNumber(r.reorderPoint)}`}</span>
          </td>
          <td className="rp-num">
            {r.replenishQty === null ? (
              <>
                <b>—</b>
                <span className="sq-sub">a definir</span>
              </>
            ) : (
              <>
                <b className="rp-strong">{formatNumber(r.replenishQty)}</b>
                <small>{r.unit}</small>
                <span className="sq-sub">{r.missingQty > 0 ? `falta ${formatNumber(r.missingQty)}` : 'lote'}</span>
              </>
            )}
          </td>
          <td className="rp-num" title={demandTip}>
            <b>{formatNumber(r.demand.requests)}</b>
            <span className="sq-sub">{qty(r.demand.quantity, r.unit)}</span>
          </td>
          <td>
            <span className="gs-status sq-status" data-s={TONE[r.situation.tone]}>
              {r.situation.label}
            </span>
          </td>
          <td className="sq-act" onClick={(e) => e.stopPropagation()}>
            {nextStep(r)}
          </td>
        </tr>
        {mode && (
          <tr className="sq-panel rp-panel">
            <td colSpan={COLUMNS}>
              {mode === 'purchase' ? (
                <PurchasePanel row={r} today={today} pending={buy.isPending} onConfirm={(body) => buy.mutate({ row: r, body })} />
              ) : mode === 'deadline' && r.action.kind === 'deadline' ? (
                <DeadlinePanel
                  row={r}
                  today={today}
                  pending={wait.isPending}
                  onConfirm={(body) => r.action.kind === 'deadline' && wait.mutate({ row: r, requestId: r.action.requestId, body })}
                />
              ) : (
                <AgendaPanel
                  row={r}
                  today={today}
                  now={now}
                  actions={
                    <>
                      {canOpenCatalog && catalogLink(r)}
                      {canAct && purchases && r.purchase && (
                        <button type="button" className="tp-btn tp-btn--secondary sq-btn" disabled={busy} onClick={() => cancel.mutate(r)}>
                          Cancelar compra
                        </button>
                      )}
                      {canAct && r.action.kind === 'arrived' && (
                        <button type="button" className="tp-btn tp-btn--primary sq-btn" disabled={busy} onClick={() => setArriving(r)}>
                          Material chegou
                        </button>
                      )}
                      {canAct && r.action.kind === 'deadline' && (
                        <button type="button" className="tp-btn tp-btn--primary sq-btn" disabled={busy} onClick={() => setOpen({ id: r.materialId, mode: 'deadline' })}>
                          Informar prazo
                        </button>
                      )}
                      {canAct && purchases && r.purchase && (
                        <button type="button" className={`tp-btn ${r.action.kind === 'received' ? 'tp-btn--primary' : 'tp-btn--secondary'} sq-btn`} disabled={busy} onClick={() => setReceiving(r)}>
                          Compra chegou
                        </button>
                      )}
                      {canAct && purchases && r.action.kind === 'purchase' && (
                        <button type="button" className="tp-btn tp-btn--primary sq-btn" disabled={busy} onClick={() => setOpen({ id: r.materialId, mode: 'purchase' })}>
                          Informar compra
                        </button>
                      )}
                    </>
                  }
                />
              )}
              {error?.id === r.materialId && (
                <p className="tp-alert tp-alert--danger" role="alert">
                  {error.text}
                </p>
              )}
            </td>
          </tr>
        )}
      </Fragment>
    );
  };

  const shownBands = REPLENISHMENT_BANDS.filter((b) => !band || b === band);
  const arrivingNeed = arriving?.action.kind === 'arrived' ? arriving.needs.find((n) => n.request?.id === (arriving.action as { requestId: string }).requestId) : undefined;

  return (
    <CollapsibleCard
      id="estoque.agenda"
      className="tp-card gs-card gs-card--head sq-card rp"
      headClassName="tp-card__head gs-head"
      label={TITLE}
      head={
        <>
          <div>
            <h3>
              {TITLE}
              <InfoTip label="Como a ordem é definida" align="start">
                <b>O que vem primeiro</b>
                <ol>
                  <li>
                    <i>1</i>
                    <span>
                      <b>Já falta:</b> peça que uma OS pediu e o Almoxarifado não tem. Carro parado vem antes.
                    </span>
                  </li>
                  <li>
                    <i>2</i>
                    <span>
                      <b>Parada programada:</b> item do kit de uma preventiva com data. Vale a data da primeira parada que fica sem a peça.
                    </span>
                  </li>
                  <li>
                    <i>3</i>
                    <span>
                      <b>Preventiva sem parada:</b> carro na tolerância ou perto do prazo, ainda sem data. A vencida vem antes.
                    </span>
                  </li>
                  <li>
                    <i>4</i>
                    <span>
                      <b>Zerado e muito pedido:</b> saldo zerado ou no ponto de pedido, sem carro esperando.
                    </span>
                  </li>
                </ol>
                <p>O saldo livre atende nessa ordem. No empate, vem antes o material mais pedido nos últimos {REPLENISHMENT_DEMAND_DAYS} dias.</p>
              </InfoTip>
            </h3>
            <span className="chart__hint">
              {all.length > 0 ? `${plural(all.length, 'material', 'materiais')} sem saldo para o que vem pela frente, na ordem em que ${all.length === 1 ? 'vai' : 'vão'} fazer falta` : 'materiais sem saldo para o que vem pela frente, na ordem em que vão fazer falta'}
            </span>
          </div>
          {all.length > 0 && (
            <>
              <FilterTools filters={filters} />
              <button
                type="button"
                className={`tp-btn tp-btn--ghost tp-btn--sm gs-filterbtn rp-filterbtn${filtersOpen ? ' is-open' : ''}`}
                aria-expanded={filtersOpen}
                onClick={() => setFiltersOpen(!filtersOpen)}
                title={filtersOpen ? 'Esconder os filtros' : 'Buscar e filtrar'}
              >
                <FilterIcon size={15} aria-hidden />
                <span>Filtros</span>
              </button>
            </>
          )}
        </>
      }
    >
      <div className="gs-stats" role="group" aria-label="Filtrar pela faixa">
        {REPLENISHMENT_BANDS.map((b) => {
          const on = band === b;
          const info = bandInfo(b);
          return (
            <button key={b} type="button" className={`gs-stat${on ? ' is-active' : ''}`} data-s={BAND_TONE[b]} aria-pressed={on} onClick={() => setBand(on ? '' : b)}>
              <span className="gs-stat__cap">
                <i className="gs-dot" />
                {REPLENISHMENT_BAND_LABELS[b].short}
              </span>
              <span className="gs-stat__row">
                <b className="gs-stat__n">{summary ? formatNumber(summary[b].count) : '—'}</b>
                {on ? (
                  <span className="gs-stat__clear">
                    <X size={12} strokeWidth={2.6} aria-hidden />
                    Limpar filtro
                  </span>
                ) : info.late ? (
                  <span className="gs-stat__x">{info.note}</span>
                ) : (
                  <span className="sq-stat__note">{info.note}</span>
                )}
              </span>
            </button>
          );
        })}
      </div>

      {loading ? (
        <div className="sq-state">
          <BrandLoader size={40} label="Carregando a agenda" />
        </div>
      ) : failed ? (
        <div className="sq-state">
          <QueryError onRetry={() => void query.refetch()} busy={query.isFetching} />
        </div>
      ) : empty ? (
        <div className="sq-state">
          <EmptyState title="Nenhum material para repor agora" hint="O saldo cobre os pedidos das OS e as preventivas dos próximos dias." />
        </div>
      ) : (
        <>
          <div className="sq-scroll">
            <table className="sq-table sq-table--fixed rp-table">
              <thead>
                <tr>
                  <th className="rp-c-mat">Material</th>
                  <th>Faz falta para</th>
                  <th className="rp-c-num rp-c-free">Saldo livre</th>
                  <th className="rp-c-num rp-c-rep">Repor</th>
                  <th className="rp-c-dem">
                    Pedidos em{' '}
                    <br />
                    {REPLENISHMENT_DEMAND_DAYS} dias
                  </th>
                  <th className="rp-c-st">Situação</th>
                  <th className="rp-c-act">Próximo passo</th>
                </tr>
                {filtersOpen && <QueueFilterRow filters={filters} />}
              </thead>
              <tbody>
                {filters.rows.length === 0 && (
                  <tr>
                    <td colSpan={COLUMNS} className="sq-empty">
                      {filters.active ? (
                        <>
                          Nenhum material com esses filtros.{' '}
                          <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" onClick={filters.clear}>
                            Limpar filtros
                          </button>
                        </>
                      ) : (
                        <>
                          Nenhum material nesta faixa.{' '}
                          <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" onClick={() => setBand('')}>
                            Ver todas
                          </button>
                        </>
                      )}
                    </td>
                  </tr>
                )}
                {shownBands.map((b) => {
                  const inBand = filters.rows.filter((r) => r.band === b);
                  if (inBand.length === 0) return null;
                  const total = all.filter((r) => r.band === b).length;
                  const isShut = closed(b);
                  const rows = page.filter((r) => r.band === b);
                  // Em outra página e aberta: o título da faixa acompanha as linhas dela.
                  if (!isShut && rows.length === 0) return null;
                  return (
                    <Fragment key={b}>
                      <tr className={`rp-band${isShut ? ' is-shut' : ''}`} data-s={BAND_TONE[b]} onClick={() => toggleBand(b)}>
                        <td colSpan={COLUMNS}>
                          <div className="rp-band__in">
                            <i className="gs-dot" />
                            <span className="rp-band__t">{REPLENISHMENT_BAND_LABELS[b].title}</span>
                            <span className="rp-band__n">{inBand.length === total ? plural(total, 'material', 'materiais') : `${formatNumber(inBand.length)} de ${plural(total, 'material', 'materiais')}`}</span>
                            <span className="rp-band__s">{bandInfo(b).sum}</span>
                            <button
                              type="button"
                              className="tp-btn tp-btn--ghost tp-btn--sm rp-band__tg"
                              aria-expanded={!isShut}
                              title={isShut ? 'Expandir' : 'Recolher'}
                              aria-label={`${isShut ? 'Expandir' : 'Recolher'}: ${REPLENISHMENT_BAND_LABELS[b].title}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                toggleBand(b);
                              }}
                            >
                              <ChevronDown size={16} aria-hidden />
                            </button>
                          </div>
                        </td>
                      </tr>
                      {!isShut && rows.map(rowHtml)}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="gs-foot rp-foot-bar">
            {listed.length > 0 ? <Pager pager={pager} label={listed.length === 1 ? 'material' : 'materiais'} /> : <span className="rp-allshut">Todas as faixas estão recolhidas.</span>}
          </div>
        </>
      )}

      {arriving && arriving.action.kind === 'arrived' && (
        <Modal
          open
          onClose={() => !arrive.isPending && setArriving(null)}
          title="Material chegou"
          description={`${arriving.code} — ${arriving.description} · ${qty(arrivingNeed?.quantity ?? 1, arriving.unit)} para a ${arrivingNeed?.request?.reference ?? 'OS'}${arrivingNeed?.vehicleCode ? ` · carro ${carLabel(arrivingNeed.vehicleCode)}` : ''}`}
          footer={
            <>
              <button type="button" className="tp-btn tp-btn--ghost" disabled={arrive.isPending} onClick={() => setArriving(null)}>
                Cancelar
              </button>
              <button type="button" className="tp-btn tp-btn--primary" disabled={arrive.isPending} onClick={() => arriving.action.kind === 'arrived' && arrive.mutate({ row: arriving, requestId: arriving.action.requestId })}>
                {arrive.isPending ? 'Registrando' : 'Registrar a chegada'}
              </button>
            </>
          }
        >
          <ul className="pvr__join">
            <li>O saldo sobe {qty(arrivingNeed?.quantity ?? 1, arriving.unit)} e o pedido fica separado para a entrega na valeta.</li>
            <li>Se nada mais falta para a OS, ela deixa de aguardar peça e o carro volta ao serviço.</li>
            <li>Manutenção e PCM são avisados. O serviço volta a andar quando a peça for entregue na valeta.</li>
          </ul>
          {error?.id === arriving.materialId && (
            <p className="tp-alert tp-alert--danger" role="alert">
              {error.text}
            </p>
          )}
        </Modal>
      )}

      {receiving?.purchase && (
        <Modal
          open
          onClose={() => !receive.isPending && setReceiving(null)}
          title="Compra chegou"
          description={`${receiving.code} — ${receiving.description} · compra de ${qty(receiving.purchase.quantity, receiving.unit)}, prevista para ${dm(receiving.purchase.expectedDay)}`}
          footer={
            <>
              <button type="button" className="tp-btn tp-btn--ghost" disabled={receive.isPending} onClick={() => setReceiving(null)}>
                Cancelar
              </button>
              <button type="button" className="tp-btn tp-btn--primary" disabled={receive.isPending} onClick={() => receive.mutate(receiving)}>
                {receive.isPending ? 'Registrando' : 'Registrar a chegada'}
              </button>
            </>
          }
        >
          <ul className="pvr__join">
            <li>
              O saldo sobe {qty(receiving.purchase.quantity, receiving.unit)}: de {qty(receiving.stockQty, receiving.unit)} para {qty(receiving.stockQty + receiving.purchase.quantity, receiving.unit)}.
            </li>
            <li>A compra sai da agenda. O material continua nela só se o novo saldo ainda não cobrir quem precisa.</li>
            <li>PCM e Manutenção são avisados.</li>
          </ul>
          {error?.id === receiving.materialId && (
            <p className="tp-alert tp-alert--danger" role="alert">
              {error.text}
            </p>
          )}
        </Modal>
      )}
    </CollapsibleCard>
  );
}

/** A agenda do material, carro a carro: quando, qual carro, para quê, quanto precisa e se o saldo de hoje cobre. */
function AgendaPanel({ row: r, today, now, actions }: { row: ReplenishmentRow; today: string; now: number; actions: ReactNode }) {
  const hasRequest = r.needs.some((n) => n.kind === 'request');
  const covered = r.needs.filter((n) => n.covered);
  const lastCovered = covered[covered.length - 1];
  const short = shortNeeds(r);
  const when = (n: ReplenishmentNeed) => {
    if (n.kind === 'request') return 'agora';
    if (n.kind === 'preventive') return 'sem parada';
    if (n.stop?.inShop || !n.stop?.day) return 'na oficina';
    return n.stop.day === today ? `hoje, ${dm(n.stop.day)}` : weekDay(n.stop.day);
  };
  const what = (n: ReplenishmentNeed) => {
    if (n.kind === 'request') {
      const q = n.request!;
      const tail = [q.stopped ? 'carro parado' : null, `pedido ${sinceText(q.requestedAt, now)}`, q.partial ? `${formatNumber(q.partial.deliveredQty)} de ${formatNumber(q.partial.totalQty)} já entregues` : null].filter(Boolean).join(' · ');
      return (
        <>
          {q.reference}
          <span className="rp-mut">· {tail}</span>
        </>
      );
    }
    if (n.kind === 'stop') return n.stop!.packageName;
    return (
      <>
        {n.preventive!.packageName}
        <span className="rp-mut">· {preventiveText(n)}</span>
      </>
    );
  };
  const p = r.purchase;
  return (
    <div className="sq-panel__in rp-detail">
      {r.needs.length > 0 && (
        <div className="rp-need" role="table" aria-label={`Agenda de ${r.description}`}>
          <span className="rp-need__h">Quando</span>
          <span className="rp-need__h">Carro</span>
          <span className="rp-need__h">{hasRequest ? 'OS ou preventiva' : 'Preventiva'}</span>
          <span className="rp-need__h rp-need__n">Precisa</span>
          <span className="rp-need__h">Com o saldo livre</span>
          {r.needs.map((n, i) => {
            const last = i === r.needs.length - 1 ? ' is-last' : '';
            return (
              <Fragment key={`${n.kind}-${n.vehicleCode}-${i}`}>
                <span className={`${n.kind === 'stop' ? '' : 'rp-need__soft'}${last}`}>{when(n)}</span>
                <span className={last}>{n.vehicleCode ? <CarCode code={n.vehicleCode} /> : '—'}</span>
                <span className={last}>{what(n)}</span>
                <span className={`rp-need__n${last}`}>{qty(n.quantity, r.unit)}</span>
                <span className={`${n.covered ? 'rp-need__ok' : 'rp-need__no'}${last}`}>{n.covered ? 'coberto' : `falta ${qty(n.missing, r.unit)}`}</span>
              </Fragment>
            );
          })}
        </div>
      )}
      <div className="rp-foot">
        <p>
          {r.needs.length === 0 ? (
            'Nenhum carro espera esta peça hoje. '
          ) : lastCovered && short.length > 0 ? (
            <>
              O saldo livre de <b>{qty(r.freeQty, r.unit)}</b> cobre até {lastCovered.vehicleCode ? <CarCode code={lastCovered.vehicleCode} /> : 'o pedido'}
              {lastCovered.stop?.day ? `, em ${dm(lastCovered.stop.day)}` : ''}. <b>{r.missingQty === 1 ? 'Falta' : 'Faltam'} {qty(r.missingQty, r.unit)}</b> para os seguintes.{' '}
            </>
          ) : short.length > 0 ? (
            <>
              Sem saldo livre para quem precisa: <b>{r.missingQty === 1 ? 'falta' : 'faltam'} {qty(r.missingQty, r.unit)}</b>.{' '}
            </>
          ) : (
            <>
              O saldo livre de <b>{qty(r.freeQty, r.unit)}</b> cobre quem precisa hoje.{' '}
            </>
          )}
          <br />
          {r.reorderQty ? (
            <>
              Lote de reposição no cadastro: <b>{qty(r.reorderQty, r.unit)}</b>
              {r.avgCost ? `, cerca de ${money(r.reorderQty * r.avgCost)} pelo custo médio` : ''}.{' '}
            </>
          ) : (
            'Sem lote de reposição no cadastro. '
          )}
          Pedidos em {REPLENISHMENT_DEMAND_DAYS} dias: <b>{formatNumber(r.demand.requests)}</b> ({plural(r.demand.applied.count, 'peça aplicada nas OS', 'peças aplicadas nas OS')} e {plural(r.demand.requested.count, 'pedido no sistema', 'pedidos no sistema')}), {qty(r.demand.quantity, r.unit)} ao todo.
          {p && (
            <>
              <br />
              Compra de <b>{qty(p.quantity, r.unit)}</b> registrada em {isoDm(p.createdAt)}
              {p.createdByName ? ` por ${p.createdByName}` : ''}, {p.overdue ? <span className="sq-late">com previsão vencida em {dm(p.expectedDay)}</span> : `com chegada prevista para ${dm(p.expectedDay)}`}.{p.note ? ` Observação: ${p.note}` : ''}
            </>
          )}
        </p>
        <span className="rp-foot__go">{actions}</span>
      </div>
    </div>
  );
}

const SHORTCUTS = [
  { days: 1, label: 'Amanhã' },
  { days: 3, label: 'Em 3 dias' },
  { days: 7, label: 'Em 7 dias' },
];

/** O dia previsto: os três atalhos e o campo de data, como no "Informar prazo" da Fila. */
function DayField({ id, value, today, onChange, mark, label }: { id: string; value: string; today: string; onChange: (day: string) => void; mark: { 'data-missing'?: 'true' }; label: string }) {
  return (
    <>
      <div className="tp-segmented sq-seg" role="group" aria-label={label}>
        {SHORTCUTS.map((s) => {
          const day = addDays(today, s.days);
          return (
            <button key={s.days} type="button" aria-pressed={value === day} className={`tp-segmented__item${value === day ? ' is-active' : ''}`} onClick={() => onChange(day)}>
              {s.label}
            </button>
          );
        })}
      </div>
      <span className="tp-field sq-panel__input sq-panel__input--date" {...mark}>
        <input id={id} className="tp-input" type="date" value={value} min={today} onChange={(e) => onChange(e.target.value)} aria-label={label} />
      </span>
    </>
  );
}

/** "Informar compra", na própria linha: quanto foi comprado (já vem o Repor), quando chega e uma observação. */
function PurchasePanel({ row: r, today, pending, onConfirm }: { row: ReplenishmentRow; today: string; pending: boolean; onConfirm: (body: { quantity: number; expectedAt: string; note?: string }) => void }) {
  const [quantity, setQuantity] = useState(r.replenishQty === null ? '' : String(r.replenishQty).replace('.', ','));
  const [expectedAt, setExpectedAt] = useState('');
  const [note, setNote] = useState('');
  const qtyId = `rp-qty-${r.materialId}`;
  const dateId = `rp-date-${r.materialId}`;
  const amount = parseQty(quantity);
  const req = useRequired([
    { id: qtyId, label: 'Quantidade', ok: amount > 0 },
    { id: dateId, label: 'Previsão de chegada', ok: Boolean(expectedAt) && expectedAt >= today },
  ]);
  return (
    <div className="sq-panel__in rp-buy">
      <div className="sq-panel__field">
        <strong>Quanto foi comprado?</strong>
        <span className="tp-field sq-panel__input rp-buy__qty" {...req.mark(qtyId)}>
          <input id={qtyId} className="tp-input" inputMode="decimal" value={quantity} onChange={(e) => setQuantity(e.target.value)} aria-label={`Quantidade comprada, em ${r.unit}`} maxLength={10} autoFocus />
        </span>
        <span className="rp-buy__unit">{r.unit}</span>
      </div>
      <div className="sq-panel__field">
        <strong>Chega quando?</strong>
        <DayField id={dateId} value={expectedAt} today={today} onChange={setExpectedAt} mark={req.mark(dateId)} label="Previsão de chegada" />
      </div>
      <div className="sq-panel__field rp-buy__notefield">
        <strong>Observação</strong>
        <span className="tp-field sq-panel__input rp-buy__note">
          <input className="tp-input" value={note} onChange={(e) => setNote(e.target.value)} placeholder="Opcional: pedido, nota ou fornecedor" aria-label="Observação da compra" maxLength={255} />
        </span>
      </div>
      <div className="sq-panel__go">
        <MissingHint req={req} />
        <button type="button" className="tp-btn tp-btn--primary sq-btn" disabled={!req.complete || pending} onClick={() => onConfirm({ quantity: amount, expectedAt, note: note.trim() || undefined })}>
          {pending ? 'Registrando' : 'Registrar compra'}
        </button>
      </div>
    </div>
  );
}

/** "Informar prazo" do pedido da OS: o motivo e o prazo previsto. O serviço fica parado até a peça chegar. */
function DeadlinePanel({ row: r, today, pending, onConfirm }: { row: ReplenishmentRow; today: string; pending: boolean; onConfirm: (body: { reasonCodeId: string; expectedAt: string }) => void }) {
  const [reasonCodeId, setReasonCodeId] = useState('');
  const [expectedAt, setExpectedAt] = useState('');
  const reasons = useQuery({
    queryKey: ['reason-codes', ReasonCodeList.PART_WAITING],
    queryFn: () => api.get<ReasonCode[]>(`/catalog/reason-codes?list=${ReasonCodeList.PART_WAITING}`),
    staleTime: 300_000,
  });
  const reasonId = `rp-reason-${r.materialId}`;
  const dateId = `rp-deadline-${r.materialId}`;
  const req = useRequired([
    { id: reasonId, label: 'Motivo', ok: Boolean(reasonCodeId) },
    { id: dateId, label: 'Prazo previsto', ok: Boolean(expectedAt) && expectedAt >= today },
  ]);
  return (
    <div className="sq-panel__in">
      <div className="sq-panel__field">
        <strong>Por que falta?</strong>
        {reasons.isPending ? (
          <span className="tp-muted">Carregando os motivos</span>
        ) : (
          <div className="tp-segmented sq-seg" role="radiogroup" aria-label="Motivo" id={reasonId} tabIndex={-1} {...req.mark(reasonId)}>
            {(reasons.data ?? []).filter((x) => x.isActive !== false).map((x) => (
              <button key={x.id} type="button" role="radio" aria-checked={reasonCodeId === x.id} className={`tp-segmented__item${reasonCodeId === x.id ? ' is-active' : ''}`} onClick={() => setReasonCodeId(x.id)}>
                {x.description}
              </button>
            ))}
          </div>
        )}
      </div>
      <div className="sq-panel__field">
        <strong>Chega quando?</strong>
        <DayField id={dateId} value={expectedAt} today={today} onChange={setExpectedAt} mark={req.mark(dateId)} label="Prazo previsto" />
      </div>
      <div className="sq-panel__go">
        <MissingHint req={req} />
        <button type="button" className="tp-btn tp-btn--primary sq-btn" disabled={!req.complete || pending} onClick={() => onConfirm({ reasonCodeId, expectedAt: new Date(`${expectedAt}T12:00:00`).toISOString() })}>
          {pending ? 'Registrando' : 'Confirmar prazo'}
        </button>
      </div>
    </div>
  );
}
