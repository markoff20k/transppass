import { Fragment, useMemo, useState, type CSSProperties } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { X } from 'lucide-react';
import {
  MaterialRequestStatus,
  ReasonCodeList,
  isAwaitingWithdrawal,
  type MaterialQueue,
  type MaterialRequestRow,
  type ReasonCode,
} from '@app/shared';
import { ApiError, api } from '@/lib/api-client';
import { formatNumber } from '@/lib/format';
import { useAuth } from '@/features/auth/use-auth';
import { useUiState } from '@/features/auth/use-ui-pref';
import { useNow } from '@/features/alerts/alert-time';
import { BrandLoader } from '@/components/brand/brand-loader';
import { CarCode, useCarInfo, useCarLabel } from '@/components/ui/car-code';
import { MissingHint } from '@/components/ui/missing-hint';
import { Pager } from '@/components/ui/pager';
import { usePager } from '@/lib/pager';
import { useRequired } from '@/lib/required';
import { sinceText } from '@/lib/since';
import type { FilterCol } from '@/lib/table-filters';
import { queueFilterText, useQueueFilters } from '@/lib/queue-filters';
import { QueueFilterBar, QueueFilterEmpty, QueueFilterRow } from '@/components/ui/queue-filters';
import { EmptyState } from '@/components/ui/empty-state';
import { QueryError } from '@/components/ui/query-error';
import { MATERIAL_QUEUE_KEY } from './material-queue-key';


/** Os grupos da fila: são os contadores do topo, a legenda das placas e o filtro. */
type Group = 'separate' | 'deliver' | 'waiting' | 'withdraw' | 'awaitOs';
type Tone = 'PENDENTE' | 'SERVICO' | 'BACALHAU' | 'late';
type Kind = 'separate' | 'deliver' | 'noStock' | 'waiting' | 'withdraw' | 'awaitOs';

interface Situation {
  kind: Kind;
  group: Group;
  tone: Tone;
  label: string;
}

/** A situação do pedido para o balcão: uma placa e um próximo passo. */
function situationOf(r: MaterialRequestRow): Situation {
  if (r.status === MaterialRequestStatus.WAITING_PART) {
    return r.partWaiting?.isOverdue
      ? { kind: 'waiting', group: 'waiting', tone: 'late', label: 'Prazo vencido' }
      : { kind: 'waiting', group: 'waiting', tone: 'BACALHAU', label: 'Aguardando peça' };
  }
  if (isAwaitingWithdrawal(r)) return { kind: 'withdraw', group: 'withdraw', tone: 'PENDENTE', label: 'Busca no balcão' };
  // Pedido da triagem já separado: a entrega espera a OS da falha abrir.
  if (r.status === MaterialRequestStatus.SEPARATED && !r.workOrderId) return { kind: 'awaitOs', group: 'awaitOs', tone: 'PENDENTE', label: 'Aguarda a OS' };
  if (r.status === MaterialRequestStatus.SEPARATED) return { kind: 'deliver', group: 'deliver', tone: 'SERVICO', label: 'Levar à valeta' };
  // Pedido que segura o serviço e o saldo livre não cobre: falta a peça, ainda sem prazo informado.
  if (r.availableQty < r.quantity) return { kind: 'noStock', group: 'waiting', tone: 'BACALHAU', label: 'Sem saldo' };
  return { kind: 'separate', group: 'separate', tone: 'PENDENTE', label: 'A separar' };
}

const STATS: { group: Group; tone: Tone; label: string; tip: string }[] = [
  { group: 'separate', tone: 'PENDENTE', label: 'A separar', tip: 'Pedidos com saldo, esperando a separação' },
  { group: 'deliver', tone: 'SERVICO', label: 'Levar à valeta', tip: 'Peças separadas: o Almoxarifado leva até a valeta do carro' },
  { group: 'waiting', tone: 'BACALHAU', label: 'Aguardando peça', tip: 'Pedidos sem saldo: o serviço fica parado até a peça chegar' },
  { group: 'withdraw', tone: 'PENDENTE', label: 'Busca no balcão', tip: 'A peça tem saldo e o mecânico busca no balcão. Registre quando ele retirar.' },
];

/** As placas na ordem do placar, para o filtro da coluna Situação. */
const SITUATION_LABELS = ['A separar', 'Sem saldo', 'Levar à valeta', 'Aguardando peça', 'Prazo vencido', 'Busca no balcão', 'Aguarda a OS'];

const shortDay = (iso: string) => new Date(iso).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' });
const time = (iso: string) => new Date(iso).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
const firstName = (name: string) => name.trim().split(/\s+/)[0] ?? name;

type Open = { id: string; mode: 'deliver' | 'wait' } | null;

/**
 * Almoxarifado: a fila do balcão. Uma linha por pedido, o mais antigo em cima, com a situação
 * numa placa e um botão só, o do próximo passo (Separar, Entregar na valeta, Registrar retirada,
 * Falta peça, Peça chegou). Tudo se resolve na linha; a entrega, a retirada e "Falta peça" abrem uma faixa logo abaixo, sem sair da
 * tela. É a mesma leitura da Garagem, e é o que vai para a TV do Almoxarifado (`tv`).
 */
export function RequestQueue({ tv = false }: { tv?: boolean }) {
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const now = useNow(30_000);
  const carLabel = useCarLabel();
  const carInfo = useCarInfo();
  // Só o Almoxarifado mexe no pedido (a API recusa os outros perfis); os demais acompanham a fila.
  const canAct = user?.role === 'ADMIN' || user?.role === 'ESTOQUE';
  const [filter, setFilter] = useUiState<Group | ''>('estoque.fila.filtro', '');
  const [open, setOpen] = useState<Open>(null);
  const [error, setError] = useState<{ id: string; text: string } | null>(null);

  const query = useQuery({
    queryKey: MATERIAL_QUEUE_KEY,
    queryFn: () => api.get<MaterialQueue>('/materials/queue'),
    refetchInterval: 20_000,
  });

  const call = useMutation({
    meta: {
      success: (_d: unknown, v: unknown) => {
        const path = (v as { path?: string } | undefined)?.path;
        if (path === 'deliver') return (v as { withdrawal?: boolean }).withdrawal ? 'Retirada registrada' : 'Peça entregue na valeta';
        if (path === 'separate') return 'Peça separada: pronta para entregar';
        if (path === 'arrived') return 'Chegada registrada: a peça está pronta para entregar';
        if (path === 'wait-for-part') return 'Falta registrada: o serviço aguarda a peça';
        return 'Pedido atualizado';
      },
    },
    mutationFn: ({ id, path, body }: { id: string; path: string; body?: unknown; withdrawal?: boolean }) => api.post(`/materials/requests/${id}/${path}`, body ?? {}),
    onSuccess: () => {
      setOpen(null);
      setError(null);
    },
    onError: (err, v) => setError({ id: v.id, text: err instanceof ApiError ? err.message : 'Não foi possível concluir. Tente novamente.' }),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ['materials'] });
      void queryClient.invalidateQueries({ queryKey: ['work-order'] });
    },
  });

  const all = useMemo(() => (query.data?.rows ?? []).map((r) => ({ r, s: situationOf(r) })), [query.data]);
  const counts = useMemo(() => {
    const c: Record<Group, number> = { separate: 0, deliver: 0, waiting: 0, withdraw: 0, awaitOs: 0 };
    for (const x of all) c[x.s.group] += 1;
    return c;
  }, [all]);
  const late = all.filter((x) => x.s.tone === 'late').length;
  const active = STATS.some((s) => s.group === filter) ? (filter as Group) : '';
  const byStatus = active ? all.filter((x) => x.s.group === active) : all;
  // Busca e filtros por coluna, como na Planilha da Garagem; a TV segue o recorte salvo na conta.
  type Item = (typeof all)[number];
  const cols: FilterCol<Item>[] = [
    {
      key: 'car',
      kind: 'text',
      label: 'carro',
      get: ({ r }) => (r.vehicleCode ? `${carLabel(r.vehicleCode)} ${r.vehicleCode} ${carInfo(r.vehicleCode)}` : '') + ` ${r.taskNumber ?? ''} ${r.workOrderCode ?? ''} ${r.eventCode ?? ''}`,
      placeholder: 'Prefixo',
    },
    { key: 'part', kind: 'text', label: 'peça', get: ({ r }) => `${r.materialDescription} ${r.materialCode}`, placeholder: 'Peça ou código' },
    { key: 'qty', kind: 'number', label: 'quantidade', get: ({ r }) => r.quantity, placeholder: 'Nº' },
    {
      key: 'who',
      kind: 'text',
      label: 'pedido',
      get: ({ r }) => `${r.technicianName ?? ''} ${r.requestedByName ?? ''} ${shortDay(r.requestedAt)}${r.partWaiting ? ` ${shortDay(r.partWaiting.expectedAt)}` : ''}`,
      placeholder: 'Nome ou data',
    },
    { key: 'sit', kind: 'select', label: 'situação', get: ({ s }) => s.label, options: SITUATION_LABELS },
    { key: 'act', kind: 'none' },
  ];
  const q = useQueueFilters('estoque.fila', byStatus, cols, ({ r }) => r.vehicleCode);
  const shown = q.filters.rows;
  const pager = usePager('estoque-fila', shown.length, `${active}|${q.filters.resetKey}`);
  const page = tv ? shown : pager.slice([...shown]);
  const tvFilter = tv ? queueFilterText(q.filters) : '';
  // Sem resposta do servidor não há contagem: travessão, nunca zero.
  const noData = !query.data;
  // A carga falhou e ainda não há dado: o erro fica na tela também durante a nova tentativa, sem voltar ao carregador.
  const failed = !query.data && (query.isError || query.errorUpdateCount > 0);
  const loading = query.isPending && !failed;
  // Fila vazia fora da TV: só o aviso, sem cabeçalho nem linha de filtros.
  const bare = !tv && byStatus.length === 0;

  const toggle = (id: string, mode: 'deliver' | 'wait') => {
    setError(null);
    setOpen((o) => (o?.id === id && o.mode === mode ? null : { id, mode }));
  };
  const busy = (id: string) => call.isPending && call.variables?.id === id;

  const actions = (r: MaterialRequestRow, s: Situation) => {
    if (!canAct) return <span className="sq-wait">Almoxarifado resolve</span>;
    const openHere = open?.id === r.id ? open.mode : null;
    const waitBtn = (label: string, primary = false) => (
      <button
        type="button"
        className={`tp-btn ${openHere !== 'wait' && primary ? 'tp-btn--primary' : 'tp-btn--secondary'} sq-btn`}
        aria-expanded={openHere === 'wait'}
        onClick={() => toggle(r.id, 'wait')}
      >
        {openHere === 'wait' ? 'Fechar' : label}
      </button>
    );
    const deliverBtn = (withdrawal: boolean) => (
      <button
        type="button"
        className={`tp-btn ${openHere === 'deliver' ? 'tp-btn--secondary' : 'tp-btn--primary'} sq-btn`}
        aria-expanded={openHere === 'deliver'}
        onClick={() => toggle(r.id, 'deliver')}
      >
        {openHere === 'deliver' ? 'Fechar' : withdrawal ? 'Registrar retirada' : 'Entregar na valeta'}
      </button>
    );
    const arrivedBtn = (primary: boolean) => (
      <button
        type="button"
        className={`tp-btn ${primary ? 'tp-btn--primary' : 'tp-btn--secondary'} sq-btn`}
        disabled={busy(r.id)}
        onClick={() => call.mutate({ id: r.id, path: 'arrived' })}
      >
        Peça chegou
      </button>
    );
    switch (s.kind) {
      case 'separate':
        return (
          <>
            {waitBtn('Falta peça')}
            {openHere !== 'wait' && (
              <button type="button" className="tp-btn tp-btn--primary sq-btn" disabled={busy(r.id)} onClick={() => call.mutate({ id: r.id, path: 'separate' })}>
                Separar
              </button>
            )}
          </>
        );
      case 'noStock':
        // Sem saldo e sem prazo, o próximo passo é informar o prazo: ele é o botão laranja, à direita.
        return (
          <>
            {openHere !== 'wait' && arrivedBtn(false)}
            {waitBtn('Informar prazo', true)}
          </>
        );
      case 'waiting':
        return arrivedBtn(true);
      case 'deliver':
        return deliverBtn(false);
      case 'awaitOs':
        return <span className="sq-wait">Entrega quando a OS abrir</span>;
      case 'withdraw':
        return (
          <>
            {openHere !== 'deliver' && waitBtn('Falta peça')}
            {openHere !== 'wait' && deliverBtn(true)}
          </>
        );
    }
  };

  const sub = (r: MaterialRequestRow, s: Situation) => {
    const serial = r.isSerialized ? ' · peça com série' : '';
    if (s.kind === 'waiting') return <span className="sq-sub">{r.materialCode} · {r.partWaiting?.reasonDescription}{serial}</span>;
    if (s.kind === 'deliver' || s.kind === 'awaitOs') return <span className="sq-sub">{r.materialCode} · separada às {r.separatedAt ? time(r.separatedAt) : '—'}{serial}</span>;
    return (
      <span className="sq-sub">
        {r.materialCode} · <span className={r.stockQty < r.quantity ? 'sq-warn' : undefined}>saldo {formatNumber(r.stockQty)}</span>
        {serial}
      </span>
    );
  };

  return (
    <section className={`tp-card gs-card sq-card${tv ? ' sq-card--tv' : ''}`} style={{ '--sq-n': STATS.length + 1 } as CSSProperties}>
      <div className="gs-stats" role="group" aria-label="Filtrar pela situação">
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
                {s.label}
              </span>
              <span className="gs-stat__row">
                <b className="gs-stat__n">{noData ? '—' : counts[s.group]}</b>
                {on ? (
                  <span className="gs-stat__clear">
                    <X size={12} strokeWidth={2.6} aria-hidden />
                    Limpar filtro
                  </span>
                ) : (
                  s.group === 'waiting' && late > 0 && <span className="gs-stat__x">{late} com prazo vencido</span>
                )}
              </span>
            </button>
          );
        })}
        <div className="gs-stat" data-s="ENCERRADA" title="Peças entregues na valeta ou retiradas no balcão desde 0h">
          <span className="gs-stat__cap">
            <i className="gs-dot" />
            Entregues hoje
          </span>
          <span className="gs-stat__row">
            <b className="gs-stat__n">{query.data?.deliveredToday ?? '—'}</b>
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
              title="Nenhum pedido nesta situação"
              action={<button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" onClick={() => setFilter('')}>Ver todos</button>}
            />
          ) : (
            <EmptyState title="Nenhum pedido em aberto" hint="Quando a oficina solicitar uma peça, ela aparece aqui." />
          )}
        </div>
      ) : (
        <div className="sq-scroll">
          <table className="sq-table sq-table--fixed">
            <thead>
              <tr>
                <th className="sq-c-car">Carro · OS</th>
                <th>Peça</th>
                <th className="sq-c-qty">Qtd</th>
                <th className="sq-c-who">Pedido</th>
                <th className="sq-c-st">Situação</th>
                <th className="sq-c-act">Próximo passo</th>
              </tr>
              {q.open && !tv && <QueueFilterRow filters={q.filters} />}
            </thead>
            <tbody>
              <QueueFilterEmpty q={q} base={byStatus.length} colSpan={6} tv={tv}>Nenhum pedido com esses filtros.</QueueFilterEmpty>
              {byStatus.length === 0 && (
                <tr>
                  <td colSpan={6} className="sq-empty">
                    {active ? (
                      <>
                        Nenhum pedido nesta situação.{' '}
                        <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" onClick={() => setFilter('')}>Ver todos</button>
                      </>
                    ) : (
                      'Nenhum pedido em aberto. Quando a oficina solicitar uma peça, ela aparece aqui.'
                    )}
                  </td>
                </tr>
              )}
              {page.map(({ r, s }) => {
                const isOpen = open?.id === r.id;
                const who = r.technicianName ?? r.requestedByName;
                return (
                  <Fragment key={r.id}>
                    <tr className={isOpen ? 'is-open' : undefined}>
                      <td className="sq-car">
                        {r.vehicleCode ? <CarCode code={r.vehicleCode} /> : '—'}
                        {/* A sub-OS que pediu: "OS-2026-000006/01"; o pedido da triagem ainda sem OS cita a falha. */}
                        <span className="sq-sub" title={!r.workOrderCode && r.eventCode ? `Falha ${r.eventCode}: pedido na triagem, a OS ainda não abriu` : undefined}>
                          {r.taskNumber ?? r.workOrderCode ?? r.eventCode}
                        </span>
                      </td>
                      <td className="sq-part">
                        <b title={r.materialDescription}>{r.materialDescription}</b>
                        {sub(r, s)}
                      </td>
                      <td className="sq-qty">{formatNumber(r.quantity)}</td>
                      <td className="sq-who">
                        <span className="sq-who__name">{who ? firstName(who) : '—'}</span>
                        {r.partWaiting && s.kind === 'waiting' ? (
                          <span className={`sq-sub${r.partWaiting.isOverdue ? ' sq-late' : ''}`}>
                            prazo {shortDay(r.partWaiting.expectedAt)}
                          </span>
                        ) : (
                          <span className="sq-sub">{sinceText(r.requestedAt, now)}</span>
                        )}
                      </td>
                      <td>
                        <span className="gs-status sq-status" data-s={s.tone}>{s.label}</span>
                      </td>
                      <td className="sq-act">{actions(r, s)}</td>
                    </tr>
                    {isOpen && (
                      <tr className="sq-panel">
                        <td colSpan={6}>
                          {open.mode === 'deliver' ? (
                            <DeliverPanel
                              request={r}
                              withdrawal={s.kind === 'withdraw'}
                              pending={busy(r.id)}
                              onConfirm={(body) => call.mutate({ id: r.id, path: 'deliver', body, withdrawal: s.kind === 'withdraw' })}
                            />
                          ) : (
                            <WaitPanel
                              pending={busy(r.id)}
                              onConfirm={(body) => call.mutate({ id: r.id, path: 'wait-for-part', body })}
                            />
                          )}
                        </td>
                      </tr>
                    )}
                    {error?.id === r.id && (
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
      {!loading && (tv ? (
        <div className="gs-foot--tv">
          <span>
            <b>{shown.length}</b> {shown.length === 1 ? 'pedido' : 'pedidos'}
            {active ? ` · só ${STATS.find((s) => s.group === active)?.label.toLowerCase()}` : ''} · mais antigo primeiro
            {tvFilter && <span className="gs-foot__filters"> · filtrado na tela: {tvFilter}</span>}
          </span>
        </div>
      ) : (
        !noData && !bare && <Pager pager={pager} label="pedidos" />
      ))}
    </section>
  );
}

/**
 * Entrega na valeta ou retirada no balcão: quem recebeu (o mecânico do serviço já vem marcado) e,
 * na peça com série, o número. A conta é a mesma; muda só o que o Almoxarifado registra.
 */
function DeliverPanel({
  request,
  withdrawal,
  pending,
  onConfirm,
}: {
  request: MaterialRequestRow;
  withdrawal: boolean;
  pending: boolean;
  onConfirm: (body: { receivedByName: string; serialNumber?: string }) => void;
}) {
  // O serviço pode ter vários mecânicos ("Ana Souza, Bruno Lima"): uma opção para cada um.
  const names = [...new Set([...(request.technicianName?.split(', ') ?? []), request.requestedByName].filter((n): n is string => Boolean(n)))];
  const [picked, setPicked] = useState<string | null>(names[0] ?? null);
  const [other, setOther] = useState('');
  const [serial, setSerial] = useState('');
  const needsSerial = request.isSerialized && !request.serialNumber;
  const receivedByName = picked ?? other.trim();
  const req = useRequired([
    { id: `sq-name-${request.id}`, label: withdrawal ? 'Quem retirou' : 'Quem recebeu', ok: receivedByName.length >= 2 },
    ...(needsSerial ? [{ id: `sq-serial-${request.id}`, label: 'Número de série', ok: serial.trim().length > 0 }] : []),
  ]);
  return (
    <div className="sq-panel__in">
      <div className="sq-panel__field">
        <strong>{withdrawal ? 'Quem retirou?' : 'Quem recebeu?'}</strong>
        {names.length > 0 && (
          <div className="tp-segmented sq-seg" role="radiogroup" aria-label={withdrawal ? 'Quem retirou' : 'Quem recebeu'}>
            {names.map((n) => (
              <button key={n} type="button" role="radio" aria-checked={picked === n} className={`tp-segmented__item${picked === n ? ' is-active' : ''}`} onClick={() => setPicked(n)}>
                {n}
              </button>
            ))}
            <button type="button" role="radio" aria-checked={picked === null} className={`tp-segmented__item${picked === null ? ' is-active' : ''}`} onClick={() => setPicked(null)}>
              Outra pessoa
            </button>
          </div>
        )}
        {picked === null && (
          <span className="tp-field sq-panel__input" {...req.mark(`sq-name-${request.id}`)}>
            <input
              id={`sq-name-${request.id}`}
              className="tp-input"
              value={other}
              onChange={(e) => setOther(e.target.value)}
              placeholder={withdrawal ? 'Nome de quem retirou' : 'Nome de quem recebeu'}
              aria-label={withdrawal ? 'Nome de quem retirou' : 'Nome de quem recebeu'}
              maxLength={120}
              autoFocus
            />
          </span>
        )}
      </div>
      {request.isSerialized && (
        <div className="sq-panel__field">
          <strong>Número de série</strong>
          <span className="tp-field sq-panel__input" {...req.mark(`sq-serial-${request.id}`)}>
            <input
              id={`sq-serial-${request.id}`}
              className="tp-input"
              value={serial}
              onChange={(e) => setSerial(e.target.value)}
              placeholder={request.serialNumber ?? (withdrawal ? 'Série da peça retirada' : 'Série da peça entregue')}
              aria-label={withdrawal ? 'Número de série retirado' : 'Número de série entregue'}
              maxLength={64}
            />
          </span>
        </div>
      )}
      <div className="sq-panel__go">
        <MissingHint req={req} />
        <button
          type="button"
          className="tp-btn tp-btn--primary sq-btn"
          disabled={!req.complete || pending}
          onClick={() => onConfirm({ receivedByName, serialNumber: serial.trim() || undefined })}
        >
          {pending ? 'Registrando' : withdrawal ? 'Confirmar retirada' : 'Confirmar entrega'}
        </button>
      </div>
    </div>
  );
}

const DAY = 86_400_000;
const isoDay = (ms: number) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const DEADLINES = [
  { days: 1, label: 'Amanhã' },
  { days: 3, label: 'Em 3 dias' },
  { days: 7, label: 'Em 7 dias' },
];

/** Falta peça: o motivo e o prazo previsto. O serviço fica parado até a peça chegar. */
function WaitPanel({ pending, onConfirm }: { pending: boolean; onConfirm: (body: { reasonCodeId: string; expectedAt: string }) => void }) {
  const [reasonCodeId, setReasonCodeId] = useState('');
  const [expectedAt, setExpectedAt] = useState('');
  const reasons = useQuery({
    queryKey: ['reason-codes', ReasonCodeList.PART_WAITING],
    queryFn: () => api.get<ReasonCode[]>(`/catalog/reason-codes?list=${ReasonCodeList.PART_WAITING}`),
    staleTime: 300_000,
  });
  const req = useRequired([
    { id: 'sq-reason', label: 'Motivo', ok: Boolean(reasonCodeId) },
    { id: 'sq-date', label: 'Prazo previsto', ok: Boolean(expectedAt) },
  ]);
  const today = Date.now();
  return (
    <div className="sq-panel__in">
      <div className="sq-panel__field">
        <strong>Por que falta?</strong>
        {reasons.isPending ? (
          <span className="tp-muted">Carregando os motivos</span>
        ) : (
          <div className="tp-segmented sq-seg" role="radiogroup" aria-label="Motivo" id="sq-reason" tabIndex={-1} {...req.mark('sq-reason')}>
            {(reasons.data ?? []).filter((r) => r.isActive !== false).map((r) => (
              <button key={r.id} type="button" role="radio" aria-checked={reasonCodeId === r.id} className={`tp-segmented__item${reasonCodeId === r.id ? ' is-active' : ''}`} onClick={() => setReasonCodeId(r.id)}>
                {r.description}
              </button>
            ))}
          </div>
        )}
      </div>
      <div className="sq-panel__field">
        <strong>Chega quando?</strong>
        <div className="tp-segmented sq-seg" role="group" aria-label="Prazo previsto">
          {DEADLINES.map((d) => {
            const day = isoDay(today + d.days * DAY);
            return (
              <button key={d.days} type="button" aria-pressed={expectedAt === day} className={`tp-segmented__item${expectedAt === day ? ' is-active' : ''}`} onClick={() => setExpectedAt(day)}>
                {d.label}
              </button>
            );
          })}
        </div>
        <span className="tp-field sq-panel__input sq-panel__input--date" {...req.mark('sq-date')}>
          <input id="sq-date" className="tp-input" type="date" value={expectedAt} min={isoDay(today)} onChange={(e) => setExpectedAt(e.target.value)} aria-label="Prazo previsto" />
        </span>
      </div>
      <div className="sq-panel__go">
        <MissingHint req={req} />
        <button
          type="button"
          className="tp-btn tp-btn--primary sq-btn"
          disabled={!req.complete || pending}
          onClick={() => onConfirm({ reasonCodeId, expectedAt: new Date(`${expectedAt}T12:00:00`).toISOString() })}
        >
          {pending ? 'Registrando' : 'Confirmar falta'}
        </button>
      </div>
    </div>
  );
}
