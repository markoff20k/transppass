import { Fragment, useMemo, useState, type CSSProperties, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { X } from 'lucide-react';
import {
  KIT_TYPE_LABEL,
  MaterialRequestStatus,
  ReasonCodeList,
  ScheduleStatus,
  canDeliverPartial,
  isAwaitingWithdrawal,
  requestTypeLabel,
  scheduleDay,
  type KitQueueItem,
  type KitQueueRow,
  type KitReturnResult,
  type MaterialQueue,
  type MaterialRequestRow,
  type ReasonCode,
} from '@app/shared';
import { ApiError, api } from '@/lib/api-client';
import { formatNumber, formatScheduleDay } from '@/lib/format';
import { useAuth } from '@/features/auth/use-auth';
import { useUiState } from '@/features/auth/use-ui-pref';
import { useNow } from '@/features/alerts/alert-time';
import { BrandLoader } from '@/components/brand/brand-loader';
import { CarCode, useCarInfo, useCarLabel } from '@/components/ui/car-code';
import { MissingHint } from '@/components/ui/missing-hint';
import { Modal } from '@/components/ui/modal';
import { Pager } from '@/components/ui/pager';
import { usePager } from '@/lib/pager';
import { useRequired } from '@/lib/required';
import { sinceText } from '@/lib/since';
import { useTvRowPages } from '@/lib/tv-row-pages';
import type { FilterCol } from '@/lib/table-filters';
import { queueFilterText, useQueueFilters } from '@/lib/queue-filters';
import { QueueFilterBar, QueueFilterEmpty, QueueFilterRow } from '@/components/ui/queue-filters';
import { EmptyState } from '@/components/ui/empty-state';
import { QueryError } from '@/components/ui/query-error';
import { MATERIAL_QUEUE_KEY } from './material-queue-key';
import { PurchaseReceivedModal, purchaseArrivalOf, type PurchaseArrival } from './purchase-received';
import './request-queue.css';


/** Os grupos da fila: são os contadores do topo, a legenda das placas e o filtro. */
type Group = 'separate' | 'deliver' | 'waiting' | 'withdraw' | 'awaitOs' | 'return';
type Tone = 'PENDENTE' | 'SERVICO' | 'BACALHAU' | 'late';
type Kind = 'separate' | 'deliver' | 'noStock' | 'partial' | 'waiting' | 'withdraw' | 'awaitOs' | 'return';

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
  // O saldo livre cobre só uma parte: dá para entregar o que tem agora, e o que falta segue aguardando.
  if (canDeliverPartial(r)) return { kind: 'partial', group: 'waiting', tone: 'BACALHAU', label: 'Saldo parcial' };
  // Pedido que segura o serviço e o saldo livre não cobre: falta a peça, ainda sem prazo informado.
  if (r.availableQty < r.quantity) return { kind: 'noStock', group: 'waiting', tone: 'BACALHAU', label: 'Sem saldo' };
  return { kind: 'separate', group: 'separate', tone: 'PENDENTE', label: 'A separar' };
}

interface Stat {
  group: Group;
  tone: Tone;
  label: string;
  tip: string;
}
const STATS: Stat[] = [
  { group: 'separate', tone: 'PENDENTE', label: 'A separar', tip: 'Pedidos com saldo, esperando a separação' },
  { group: 'deliver', tone: 'SERVICO', label: 'Levar à valeta', tip: 'Peças separadas: o Almoxarifado leva até a valeta do carro' },
  { group: 'waiting', tone: 'BACALHAU', label: 'Aguardando peça', tip: 'Pedidos sem saldo: o serviço fica parado até a peça chegar' },
  { group: 'withdraw', tone: 'PENDENTE', label: 'Busca no balcão', tip: 'A peça tem saldo e o mecânico busca no balcão. Registre quando ele retirar.' },
  { group: 'awaitOs', tone: 'PENDENTE', label: 'Aguarda a OS', tip: 'Peças da triagem já separadas, esperando a OS abrir' },
];
/** Só entra no placar quando existe algum: o kit entregue de uma parada cancelada, com os itens fora do saldo. */
const RETURN_STAT: Stat = { group: 'return', tone: 'PENDENTE', label: 'A devolver', tip: 'Kits entregues de paradas canceladas: confira as peças e devolva os itens ao saldo' };

/** O kit da preventiva na fila: a situação vem decidida do servidor; aqui ela vira a placa e o grupo do placar. */
const KIT_SITUATIONS: Record<KitQueueRow['situation'], Situation> = {
  separate: { kind: 'separate', group: 'separate', tone: 'PENDENTE', label: 'A separar' },
  noStock: { kind: 'noStock', group: 'waiting', tone: 'BACALHAU', label: 'Sem saldo' },
  waiting: { kind: 'waiting', group: 'waiting', tone: 'BACALHAU', label: 'Aguardando peça' },
  overdue: { kind: 'waiting', group: 'waiting', tone: 'late', label: 'Prazo vencido' },
  deliver: { kind: 'deliver', group: 'deliver', tone: 'SERVICO', label: 'Levar à valeta' },
  return: { kind: 'return', group: 'return', tone: 'PENDENTE', label: 'A devolver' },
};

/** Uma linha da fila: o pedido de peça ou o kit de uma parada, na mesma ordem (o mais antigo primeiro). */
type Item =
  | { kind: 'req'; id: string; at: string; r: MaterialRequestRow; s: Situation }
  | { kind: 'kit'; id: string; at: string; k: KitQueueRow; s: Situation };

/** As placas na ordem do placar, para o filtro da coluna Situação. */
const SITUATION_LABELS = ['A separar', 'Sem saldo', 'Saldo parcial', 'Levar à valeta', 'Aguardando peça', 'Prazo vencido', 'Busca no balcão', 'Aguarda a OS'];

const shortDay = (iso: string) => new Date(iso).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' });
const time = (iso: string) => new Date(iso).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
const firstName = (name: string) => name.trim().split(/\s+/)[0] ?? name;
/** O dia de uma parada (ou da véspera dela) em DD/MM, no calendário de São Paulo. */
const stopDay = (iso: string) => formatScheduleDay(iso).slice(0, 5);
const kitsText = (n: number) => (n === 1 ? '1 kit' : `${formatNumber(n)} kits`);
const itemsText = (n: number) => (n === 1 ? '1 item' : `${formatNumber(n)} itens`);
/** O kit entregue de uma parada cancelada: os itens saíram do saldo e esperam a devolução. */
const kitToReturn = (k: KitQueueRow) => k.situation === 'return';
/** "O item volta ao saldo", "Os 3 itens voltam ao saldo". */
const returnText = (n: number) => (n === 1 ? 'O item volta ao saldo' : `Os ${formatNumber(n)} itens voltam ao saldo`);
/** A quantidade no campo: "28", "2,5". */
const qtyField = (n: number) => String(n).replace('.', ',');
/** O que foi digitado no campo de quantidade: "2,5" vale 2,5; vazio ou texto não vale. */
const parseQty = (text: string) => {
  const t = text.trim();
  if (!/^\d+(?:[.,]\d{1,3})?$/.test(t)) return NaN;
  return Number(t.replace(',', '.'));
};
/** O toast da devolução: inteira, em parte (o que voltou e o que ficou como usado) ou nenhuma (kit usado). */
function returnToast(result: KitReturnResult | undefined): string {
  if (result?.status === 'USED') return 'Kit baixado como usado';
  const back = result?.items.length ?? 0;
  const used = result?.usedItems?.length ?? 0;
  if (used === 0) return 'Kit devolvido ao saldo';
  return `${back === 1 ? '1 item devolvido' : `${formatNumber(back)} itens devolvidos`}; ${used === 1 ? '1 baixado como usado' : `${formatNumber(used)} baixados como usados`}`;
}
/** O que a entrega parcial leva agora e o que fica: o saldo livre e o resto do pedido. */
const partialOf = (r: MaterialRequestRow) => ({ now: r.availableQty, total: r.quantity, rest: Math.round((r.quantity - r.availableQty) * 1000) / 1000 });
/** "1 fica aguardando peça", "2 ficam aguardando peça". */
const staysText = (n: number) => (n === 1 ? 'fica' : 'ficam');
const lowerFirst = (text: string) => text.charAt(0).toLocaleLowerCase('pt-BR') + text.slice(1);
/** O nome do item no meio da frase: o cadastro em maiúsculas vira minúsculas; código com número ("15W40") fica como está. */
const inSentence = (text: string) => {
  if (text === text.toLocaleUpperCase('pt-BR')) return text.split(' ').map((w) => (/\d/.test(w) ? w : w.toLocaleLowerCase('pt-BR'))).join(' ');
  // "Filtro de ar" perde a maiúscula no meio da frase; sigla no começo ("APU") fica.
  return /^\p{Lu}\p{Ll}/u.test(text) ? lowerFirst(text) : text;
};
const startSentence = (text: string) => {
  const t = inSentence(text);
  return t.charAt(0).toLocaleUpperCase('pt-BR') + t.slice(1);
};

/** Itens do kit sem saldo livre e ainda sem prazo informado: é o que pede "Informar prazo". */
const kitMissing = (k: KitQueueRow) => (k.status === 'PENDING' ? k.items.filter((i) => !i.covered && !i.waiting) : []);
/** Itens do kit com prazo informado, esperando a peça chegar. */
const kitWaits = (k: KitQueueRow) => k.items.filter((i) => i.waiting);
/** "Revisão A · 15.000 km"; o pacote que já traz o km no nome não repete. */
const kitPackage = (k: KitQueueRow) => {
  const km = `${formatNumber(k.targetKm)} km`;
  return k.packageName.includes(km) ? k.packageName : `${k.packageName} · ${km}`;
};
const kitInShop = (k: KitQueueRow) => k.scheduleStatus === ScheduleStatus.IN_EXECUTION;
/** Quando é a parada, do jeito que o balcão fala: hoje, amanhã ou o dia. */
function kitStop(k: KitQueueRow): string {
  if (kitToReturn(k)) return 'Kit entregue';
  if (kitInShop(k)) return 'Na oficina';
  if (k.stopInDays === 0) return 'Parada hoje';
  if (k.stopInDays === 1) return 'Parada amanhã';
  return k.plannedDate ? `Parada em ${stopDay(k.plannedDate)}` : 'Parada sem data';
}
/** Até quando separar: a véspera da parada. Com o carro já na oficina, é agora. */
function kitDue(k: KitQueueRow): { text: string; late: boolean } | null {
  if (kitInShop(k)) return { text: 'separar agora', late: false };
  if (!k.dueDate) return null;
  const today = scheduleDay(new Date());
  const due = scheduleDay(k.dueDate);
  if (due === today) return { text: 'separar até hoje', late: false };
  return { text: `separar até ${stopDay(k.dueDate)}`, late: due < today };
}
/** O prazo mais próximo entre os itens que aguardam peça. */
function kitDeadline(k: KitQueueRow): { text: string; late: boolean } | null {
  const waits = kitWaits(k).map((i) => i.waiting!).sort((a, b) => a.expectedAt.localeCompare(b.expectedAt));
  const first = waits[0];
  return first ? { text: `prazo ${shortDay(first.expectedAt)}`, late: waits.some((w) => w.isOverdue) } : null;
}
/** A segunda linha da coluna Peça: quantos itens e como está o saldo deles. */
function kitSummary(k: KitQueueRow): ReactNode {
  const n = itemsText(k.items.length);
  if (kitToReturn(k)) {
    const delivered = k.items.length === 1 ? '1 item entregue' : `${formatNumber(k.items.length)} itens entregues`;
    return k.cancelledAt ? `parada cancelada em ${shortDay(k.cancelledAt)} · ${delivered}` : `parada cancelada · ${delivered}`;
  }
  if (k.status === 'SEPARATED') return `${n} · separado em ${k.separatedAt ? `${shortDay(k.separatedAt)} às ${time(k.separatedAt)}` : '—'}`;
  const missing = kitMissing(k);
  if (missing.length > 0) {
    return (
      <>
        {n} · <span className="sq-warn">{missing.length === 1 ? `falta ${inSentence(missing[0]!.materialDescription)}` : `faltam ${formatNumber(missing.length)} itens`}</span>
      </>
    );
  }
  const waits = kitWaits(k);
  if (waits.length > 0) return `${n} · aguarda ${waits.length === 1 ? inSentence(waits[0]!.materialDescription) : `${formatNumber(waits.length)} itens`}`;
  return `${n} · saldo para todos`;
}
/** O texto da linha do kit para a busca e os filtros por coluna. */
const kitWhoText = (k: KitQueueRow) =>
  `${kitToReturn(k) ? `parada cancelada ${k.deliveredAt ? shortDay(k.deliveredAt) : ''} ${k.cancelledAt ? shortDay(k.cancelledAt) : ''}` : ''} ${kitStop(k)} ${k.plannedDate ? stopDay(k.plannedDate) : ''} ${kitDue(k)?.text ?? ''} ${kitDeadline(k)?.text ?? ''} ${k.separatedByName ?? ''}`;

type StripMode = 'deliver' | 'wait' | 'return';
type Open = { id: string; mode: StripMode } | null;
type KitMode = 'items' | 'wait' | 'deliver' | 'return';
type KitAction = 'separate' | 'deliver' | 'wait' | 'arrived' | 'return' | 'used';
interface KitCall {
  id: string;
  action: KitAction;
  materialId?: string;
  body?: unknown;
}
const KIT_DONE: Record<KitAction, string> = {
  separate: 'Kit separado: pronto para levar à valeta',
  deliver: 'Kit entregue na valeta',
  wait: 'Prazo registrado: o kit aguarda a peça',
  arrived: 'Chegada registrada: o kit já pode ser separado',
  return: 'Kit devolvido ao saldo',
  used: 'Kit baixado como usado',
};

/**
 * Almoxarifado: a fila do balcão. Uma linha por pedido ou por kit de preventiva, o mais antigo em cima, com a situação
 * numa placa e um botão só, o do próximo passo (Separar, Entregar na valeta, Registrar retirada,
 * Falta peça, Peça chegou). Com saldo para uma parte do pedido ("Saldo parcial"), o próximo passo é
 * entregar o que tem: o que falta vira outra linha, no mesmo lugar da fila, e segue aguardando a peça. Tudo se resolve na linha; a entrega, a retirada e "Falta peça" abrem uma faixa logo abaixo, sem sair da
 * tela. Embaixo da OS, o tipo: Corretiva, Preventiva, Pedido na triagem ou Kit da preventiva. O kit
 * abre os itens no centro da tela ("Ver itens") e só baixa o saldo na entrega. O kit entregue de uma parada
 * cancelada depois volta para a fila como "A devolver": "Devolver kit" soma os itens de volta ao saldo, na
 * quantidade informada para cada um, e "Kit foi usado" tira o kit da fila sem mexer no saldo. Quando a peça
 * que falta tem compra a caminho, "Peça chegou" dá lugar a "Compra chegou": a chegada entra pelo recebimento
 * da compra, que soma o saldo uma vez só.
 * É a mesma leitura da Garagem, e é o que vai para a TV do Almoxarifado (`tv`): lá a fila mostra só
 * linhas inteiras, em páginas que trocam sozinhas, e os painéis abrem no centro.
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
  const [kitOpen, setKitOpen] = useState<{ id: string; mode: KitMode } | null>(null);
  // Itens do kit com o prazo recém-informado: o painel passa ao próximo sem esperar a fila recarregar.
  const [kitDone, setKitDone] = useState<string[]>([]);
  const [error, setError] = useState<{ id: string; text: string } | null>(null);
  // A compra a caminho cuja chegada está sendo confirmada ("Compra chegou").
  const [receiving, setReceiving] = useState<PurchaseArrival | null>(null);

  const query = useQuery({
    queryKey: MATERIAL_QUEUE_KEY,
    queryFn: () => api.get<MaterialQueue>('/materials/queue'),
    refetchInterval: 20_000,
  });

  const call = useMutation({
    meta: {
      success: (_d: unknown, v: unknown) => {
        const path = (v as { path?: string } | undefined)?.path;
        if (path === 'deliver-partial') {
          const p = (v as { partial?: { now: number; total: number; rest: number } }).partial;
          return p ? `${formatNumber(p.now)} de ${formatNumber(p.total)} ${p.now === 1 ? 'entregue' : 'entregues'}: ${formatNumber(p.rest)} ${staysText(p.rest)} aguardando peça` : 'Entrega parcial registrada';
        }
        if (path === 'deliver') return (v as { withdrawal?: boolean }).withdrawal ? 'Retirada registrada' : 'Peça entregue na valeta';
        if (path === 'separate') return 'Peça separada: pronta para entregar';
        if (path === 'arrived') return 'Chegada registrada: a peça está pronta para entregar';
        if (path === 'wait-for-part') return 'Falta registrada: o serviço aguarda a peça';
        return 'Pedido atualizado';
      },
    },
    mutationFn: ({ id, path, body }: { id: string; path: string; body?: unknown; withdrawal?: boolean; partial?: { now: number; total: number; rest: number } }) => api.post(`/materials/requests/${id}/${path}`, body ?? {}),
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

  // O kit da preventiva: separar, entregar (é aqui que o saldo baixa), informar o prazo do item em falta e registrar a chegada.
  const kitCall = useMutation({
    meta: {
      success: (d: unknown, v: unknown) => {
        const action = (v as KitCall).action;
        // Chegou um item e outro segue sem saldo ou com prazo: o kit ainda não pode ser separado.
        if (action === 'arrived' && (d as KitQueueRow | undefined)?.situation && (d as KitQueueRow).situation !== 'separate') return 'Chegada registrada: o kit ainda aguarda peça';
        if (action === 'return' || action === 'used') return returnToast(d as KitReturnResult | undefined);
        return KIT_DONE[action];
      },
    },
    mutationFn: ({ id, action, materialId, body }: KitCall) =>
      api.post(action === 'wait' || action === 'arrived' ? `/materials/kits/${id}/items/${materialId}/${action}` : `/materials/kits/${id}/${action}`, body ?? {}),
    onSuccess: (_d, v) => {
      setError(null);
      setOpen(null);
      if (v.action === 'separate' || v.action === 'deliver' || v.action === 'return' || v.action === 'used') setKitOpen(null);
      if (v.action === 'wait' && v.materialId) setKitDone((d) => [...d, v.materialId!]);
    },
    onError: (err, v) => setError({ id: v.id, text: err instanceof ApiError ? err.message : 'Não foi possível concluir. Tente novamente.' }),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ['materials'] });
      void queryClient.invalidateQueries({ queryKey: ['scheduling'] });
    },
  });

  // Pedidos e kits numa fila só, o mais antigo primeiro: o kit entra pela data em que passou a valer para o balcão.
  const all = useMemo<Item[]>(() => {
    const reqs: Item[] = (query.data?.rows ?? []).map((r) => ({ kind: 'req', id: r.id, at: r.requestedAt, r, s: situationOf(r) }));
    const kits: Item[] = (query.data?.kits ?? []).map((k) => ({ kind: 'kit', id: k.id, at: k.queuedAt, k, s: KIT_SITUATIONS[k.situation] }));
    return [...reqs, ...kits].sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime());
  }, [query.data]);
  // Cada linha conta uma vez, o kit também (um kit, não um por item): o placar soma as linhas da fila.
  const { counts, kitCounts } = useMemo(() => {
    const c: Record<Group, number> = { separate: 0, deliver: 0, waiting: 0, withdraw: 0, awaitOs: 0, return: 0 };
    const kc: Record<Group, number> = { separate: 0, deliver: 0, waiting: 0, withdraw: 0, awaitOs: 0, return: 0 };
    for (const x of all) {
      c[x.s.group] += 1;
      if (x.kind === 'kit') kc[x.s.group] += 1;
    }
    return { counts: c, kitCounts: kc };
  }, [all]);
  const late = all.filter((x) => x.s.tone === 'late').length;
  // "A devolver" só aparece no placar (e no filtro) quando há kit a devolver: sem nenhum, o placar fica como sempre.
  const stats = counts.return > 0 ? [...STATS, RETURN_STAT] : STATS;
  const active = stats.some((s) => s.group === filter) ? (filter as Group) : '';
  const byStatus = active ? all.filter((x) => x.s.group === active) : all;
  // Busca e filtros por coluna, como na Planilha da Garagem; a TV segue o recorte salvo na conta.
  const car = (code: string | null) => (code ? `${carLabel(code)} ${code} ${carInfo(code)}` : '');
  const cols: FilterCol<Item>[] = [
    {
      key: 'car',
      kind: 'text',
      label: 'carro',
      // O tipo (Corretiva, Preventiva, Pedido na triagem, Kit da preventiva) também se busca aqui.
      get: (x) =>
        x.kind === 'kit'
          ? `${car(x.k.vehicleCode)} ${kitPackage(x.k)} ${KIT_TYPE_LABEL}`
          : `${car(x.r.vehicleCode)} ${x.r.taskNumber ?? ''} ${x.r.workOrderCode ?? ''} ${x.r.eventCode ?? ''} ${requestTypeLabel(x.r)}`,
      placeholder: 'Prefixo ou tipo',
    },
    {
      key: 'part',
      kind: 'text',
      label: 'peça',
      get: (x) =>
        x.kind === 'kit' ? `${x.k.kitName} ${x.k.items.map((i) => `${i.materialDescription} ${i.materialCode}`).join(' ')}` : `${x.r.materialDescription} ${x.r.materialCode}`,
      placeholder: 'Peça, kit ou código',
    },
    { key: 'qty', kind: 'number', label: 'quantidade', get: (x) => (x.kind === 'kit' ? 1 : x.r.quantity), placeholder: 'Nº' },
    {
      key: 'who',
      kind: 'text',
      label: 'pedido',
      get: (x) =>
        x.kind === 'kit'
          ? kitWhoText(x.k)
          : `${x.r.technicianName ?? ''} ${x.r.requestedByName ?? ''} ${shortDay(x.r.requestedAt)}${x.r.partWaiting ? ` ${shortDay(x.r.partWaiting.expectedAt)}` : ''}`,
      placeholder: 'Nome ou data',
    },
    { key: 'sit', kind: 'select', label: 'situação', get: (x) => x.s.label, options: counts.return > 0 ? [...SITUATION_LABELS, RETURN_STAT.label] : SITUATION_LABELS },
    { key: 'act', kind: 'none' },
  ];
  const q = useQueueFilters('estoque.fila', byStatus, cols, (x) => (x.kind === 'kit' ? x.k.vehicleCode : x.r.vehicleCode));
  const shown = q.filters.rows;
  const pager = usePager('estoque-fila', shown.length, `${active}|${q.filters.resetKey}`);

  // TV: só linhas inteiras; o que não cabe vai para a página seguinte, que troca sozinha (como Triagem e Socorro).
  // O que muda o texto das linhas (lista, leitura, hora, nomes dos carros) pede medida nova.
  const tvIds = shown.map((x) => x.id).join(',');
  const tvToken = useMemo(
    () => [tvIds, now, query.dataUpdatedAt, carInfo, carLabel],
    [tvIds, now, query.dataUpdatedAt, carInfo, carLabel],
  );
  const tvPager = useTvRowPages(tv, shown, tvToken);
  const page = tv ? tvPager.rows : pager.slice([...shown]);
  const tvFilter = tv ? queueFilterText(q.filters) : '';
  const shownKits = shown.filter((x) => x.kind === 'kit').length;
  const shownReqs = shown.length - shownKits;
  // Sem resposta do servidor não há contagem: travessão, nunca zero.
  const noData = !query.data;
  // A carga falhou e ainda não há dado: o erro fica na tela também durante a nova tentativa, sem voltar ao carregador.
  const failed = !query.data && (query.isError || query.errorUpdateCount > 0);
  const loading = query.isPending && !failed;
  // Fila vazia fora da TV: só o aviso, sem cabeçalho nem linha de filtros.
  const bare = !tv && byStatus.length === 0;

  const toggle = (id: string, mode: StripMode) => {
    setError(null);
    setOpen((o) => (o?.id === id && o.mode === mode ? null : { id, mode }));
  };
  const busy = (id: string) => (call.isPending && call.variables?.id === id) || (kitCall.isPending && kitCall.variables?.id === id);
  // Na TV a página é medida linha a linha: a faixa abaixo da linha passaria da tela, então lá o mesmo conteúdo abre no centro.
  const stripOf = (id: string) => (!tv && open?.id === id ? open.mode : null);
  const showKit = (id: string, mode: KitMode) => {
    setError(null);
    setOpen(null);
    setKitDone([]);
    setKitOpen({ id, mode });
  };
  // "Compra chegou": a confirmação abre no centro; a faixa e o painel do kit fecham para dar lugar a ela.
  const receivePurchase = (arrival: PurchaseArrival) => {
    setError(null);
    setOpen(null);
    setKitOpen(null);
    setReceiving(arrival);
  };

  const actions = (r: MaterialRequestRow, s: Situation) => {
    if (!canAct) return <span className="sq-wait">Almoxarifado resolve</span>;
    const openHere = stripOf(r.id);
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
    const deliverBtn = (withdrawal: boolean, label = withdrawal ? 'Registrar retirada' : 'Entregar na valeta') => (
      <button
        type="button"
        className={`tp-btn ${openHere === 'deliver' ? 'tp-btn--secondary' : 'tp-btn--primary'} sq-btn`}
        aria-expanded={openHere === 'deliver'}
        onClick={() => toggle(r.id, 'deliver')}
      >
        {openHere === 'deliver' ? 'Fechar' : label}
      </button>
    );
    // Com compra a caminho, a chegada entra pelo recebimento da compra: "Peça chegou" somaria o saldo outra vez.
    const purchase = r.openPurchase;
    const arrivedBtn = (primary: boolean) => (
      <button
        type="button"
        className={`tp-btn ${primary ? 'tp-btn--primary' : 'tp-btn--secondary'} sq-btn`}
        disabled={busy(r.id)}
        onClick={() => (purchase ? receivePurchase(purchaseArrivalOf(r, purchase)) : call.mutate({ id: r.id, path: 'arrived' }))}
      >
        {purchase ? 'Compra chegou' : 'Peça chegou'}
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
        // Com compra a caminho o apoio diz "Compra chegou", mais comprido que "Peça chegou": o par se alinha pela direita.
        return purchase ? (
          <span className="sq-act__pair sq-act__pair--buy">
            {openHere !== 'wait' && arrivedBtn(false)}
            {waitBtn('Informar prazo', true)}
          </span>
        ) : (
          <>
            {openHere !== 'wait' && arrivedBtn(false)}
            {waitBtn('Informar prazo', true)}
          </>
        );
      case 'partial':
        // Tem saldo para uma parte: o próximo passo é entregar o que tem; o prazo do que falta fica ao lado.
        // Os dois rótulos são os mais compridos da fila: o par se alinha pela direita, como as outras linhas.
        return (
          <span className="sq-act__pair">
            {openHere !== 'deliver' && waitBtn('Informar prazo')}
            {openHere !== 'wait' && deliverBtn(false, `Entregar ${formatNumber(r.availableQty)} agora`)}
          </span>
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

  // O kit usa os mesmos dois lugares dos pedidos: à esquerda "Ver itens", à direita o próximo passo, em laranja.
  const kitActions = (k: KitQueueRow) => {
    const items = (
      <button type="button" className="tp-btn tp-btn--secondary sq-btn" onClick={() => showKit(k.id, 'items')}>
        Ver itens
      </button>
    );
    if (!canAct) return items;
    const next = (label: string, onClick: () => void, on = true) => (
      <button type="button" className={`tp-btn ${on ? 'tp-btn--primary' : 'tp-btn--secondary'} sq-btn`} disabled={busy(k.id)} onClick={onClick}>
        {label}
      </button>
    );
    const waits = kitWaits(k);
    switch (k.situation) {
      case 'separate':
        return <>{items}{next('Separar kit', () => kitCall.mutate({ id: k.id, action: 'separate' }))}</>;
      case 'noStock':
        return <>{items}{next('Informar prazo', () => showKit(k.id, 'wait'))}</>;
      case 'waiting':
      case 'overdue':
        // Um item só aguardando: a chegada se registra na linha (pela compra, se ele tem compra a caminho).
        // Mais de um: o painel mostra qual chegou.
        if (waits.length === 1) {
          const one = waits[0]!;
          const purchase = one.openPurchase;
          return (
            <>
              {items}
              {purchase
                ? next('Compra chegou', () => receivePurchase(purchaseArrivalOf(one, purchase)))
                : next('Peça chegou', () => kitCall.mutate({ id: k.id, action: 'arrived', materialId: one.materialId }))}
            </>
          );
        }
        return (
          <>
            {items}
            {next(waits.every((i) => i.openPurchase) ? 'Compra chegou' : 'Peça chegou', () => showKit(k.id, 'items'))}
          </>
        );
      case 'deliver': {
        const openHere = stripOf(k.id) === 'deliver';
        return (
          <>
            {items}
            <button
              type="button"
              className={`tp-btn ${openHere ? 'tp-btn--secondary' : 'tp-btn--primary'} sq-btn`}
              aria-expanded={tv ? undefined : openHere}
              onClick={() => (tv ? showKit(k.id, 'deliver') : toggle(k.id, 'deliver'))}
            >
              {openHere ? 'Fechar' : 'Entregar kit'}
            </button>
          </>
        );
      }
      case 'return': {
        const openHere = stripOf(k.id) === 'return';
        return (
          <>
            {items}
            <button
              type="button"
              className={`tp-btn ${openHere ? 'tp-btn--secondary' : 'tp-btn--primary'} sq-btn`}
              aria-expanded={tv ? undefined : openHere}
              onClick={() => (tv ? showKit(k.id, 'return') : toggle(k.id, 'return'))}
            >
              {openHere ? 'Fechar' : 'Devolver kit'}
            </button>
          </>
        );
      }
    }
  };

  const sub = (r: MaterialRequestRow, s: Situation) => {
    const serial = r.isSerialized ? ' · peça com série' : '';
    if (s.kind === 'partial') {
      return (
        <span className="sq-sub">
          {r.materialCode} · <span className="sq-warn">tem {formatNumber(r.availableQty)} de {formatNumber(r.quantity)}</span>
          {serial}
        </span>
      );
    }
    // O que faltou de uma entrega parcial: quanto falta do pedido inteiro e quanto já saiu.
    if (r.partial && (s.kind === 'noStock' || s.kind === 'waiting')) {
      return (
        <span className="sq-sub">
          <span className="sq-warn">falta {formatNumber(r.quantity)} de {formatNumber(r.partial.totalQty)}</span> · {formatNumber(r.partial.deliveredQty)} já {r.partial.deliveredQty === 1 ? 'entregue' : 'entregues'}
          {s.kind === 'waiting' && r.partWaiting ? ` · ${lowerFirst(r.partWaiting.reasonDescription)}` : ''}
        </span>
      );
    }
    if (s.kind === 'waiting') return <span className="sq-sub">{r.materialCode} · {r.partWaiting?.reasonDescription}{serial}</span>;
    if (s.kind === 'deliver' || s.kind === 'awaitOs') return <span className="sq-sub">{r.materialCode} · separada às {r.separatedAt ? time(r.separatedAt) : '—'}{serial}</span>;
    return (
      <span className="sq-sub">
        {r.materialCode} · <span className={r.stockQty < r.quantity ? 'sq-warn' : undefined}>saldo {formatNumber(r.stockQty)}</span>
        {serial}
      </span>
    );
  };

  // A entrega: inteira (valeta ou balcão) ou, com saldo parcial, só o que há; o resto vira outra linha da fila.
  const deliver = (r: MaterialRequestRow, s: Situation, body: { receivedByName: string; serialNumber?: string }) => {
    if (s.kind !== 'partial') return call.mutate({ id: r.id, path: 'deliver', body, withdrawal: s.kind === 'withdraw' });
    const partial = partialOf(r);
    return call.mutate({ id: r.id, path: 'deliver-partial', body: { ...body, quantity: partial.now }, partial });
  };

  const errorRow = (id: string) =>
    !tv && error?.id === id && kitOpen?.id !== id && (
      <tr className="sq-panel">
        <td colSpan={6}>
          <p className="tp-alert tp-alert--danger" role="alert">{error.text}</p>
        </td>
      </tr>
    );

  const requestRow = (r: MaterialRequestRow, s: Situation) => {
    const strip = stripOf(r.id);
    const who = r.technicianName ?? r.requestedByName;
    return (
      <Fragment key={r.id}>
        <tr className={strip ? 'is-open' : undefined} data-tv-row={tv ? '' : undefined}>
          <td className="sq-car">
            {r.vehicleCode ? <CarCode code={r.vehicleCode} /> : '—'}
            {/* A sub-OS que pediu: "OS-2026-000006/01"; o pedido da triagem ainda sem OS cita a falha. */}
            <span className="sq-sub" title={!r.workOrderCode && r.eventCode ? `Falha ${r.eventCode}: pedido na triagem, a OS ainda não abriu` : undefined}>
              {r.taskNumber ?? r.workOrderCode ?? r.eventCode}
            </span>
            <span className="sq-type">{requestTypeLabel(r)}</span>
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
        {strip && (
          <tr className="sq-panel">
            <td colSpan={6}>
              {strip === 'deliver' ? (
                <DeliverPanel
                  request={r}
                  withdrawal={s.kind === 'withdraw'}
                  partial={s.kind === 'partial' ? partialOf(r) : undefined}
                  pending={busy(r.id)}
                  onConfirm={(body) => deliver(r, s, body)}
                />
              ) : (
                <WaitPanel pending={busy(r.id)} onConfirm={(body) => call.mutate({ id: r.id, path: 'wait-for-part', body })} />
              )}
            </td>
          </tr>
        )}
        {errorRow(r.id)}
      </Fragment>
    );
  };

  // O kit é uma linha como as outras, da mesma altura: o que muda é o que cada coluna diz.
  const kitRow = (k: KitQueueRow, s: Situation) => {
    const strip = stripOf(k.id);
    const deadline = kitDeadline(k);
    const due = kitDue(k);
    return (
      <Fragment key={k.id}>
        <tr className={strip ? 'is-open' : undefined} data-tv-row={tv ? '' : undefined}>
          <td className="sq-car">
            <CarCode code={k.vehicleCode} />
            <span className="sq-sub">{kitPackage(k)}</span>
            <span className="sq-type">{KIT_TYPE_LABEL}</span>
          </td>
          <td className="sq-part">
            <b title={k.kitName}>{k.kitName}</b>
            <span className="sq-sub">{kitSummary(k)}</span>
          </td>
          <td className="sq-qty">1</td>
          <td className="sq-who">
            <span className="sq-who__name">{kitStop(k)}</span>
            {kitToReturn(k) ? (
              <span className="sq-sub">{k.deliveredAt ? `em ${shortDay(k.deliveredAt)}` : 'parada cancelada'}</span>
            ) : k.status === 'SEPARATED' ? (
              <span className="sq-sub">{k.separatedByName ? `${firstName(k.separatedByName)} separou` : 'kit separado'}</span>
            ) : deadline ? (
              <span className={`sq-sub${deadline.late ? ' sq-late' : ''}`}>{deadline.text}</span>
            ) : (
              due && <span className={`sq-sub${due.late ? ' sq-late' : ''}`}>{due.text}</span>
            )}
          </td>
          <td>
            <span className="gs-status sq-status" data-s={s.tone}>{s.label}</span>
          </td>
          <td className="sq-act">{kitActions(k)}</td>
        </tr>
        {strip === 'deliver' && (
          <tr className="sq-panel">
            <td colSpan={6}>
              <KitDeliverPanel kit={k} pending={busy(k.id)} onConfirm={(body) => kitCall.mutate({ id: k.id, action: 'deliver', body })} />
            </td>
          </tr>
        )}
        {strip === 'return' && (
          <tr className="sq-panel">
            <td colSpan={6}>
              <KitReturnPanel kit={k} pending={busy(k.id)} onReturn={(body) => kitCall.mutate({ id: k.id, action: 'return', body })} onUsed={(body) => kitCall.mutate({ id: k.id, action: 'used', body })} />
            </td>
          </tr>
        )}
        {errorRow(k.id)}
      </Fragment>
    );
  };

  // Os painéis do centro da tela: os itens do kit (em qualquer tela) e, na TV, a entrega e a falta de peça do pedido.
  const kitShown = kitOpen ? all.find((x): x is Extract<Item, { kind: 'kit' }> => x.kind === 'kit' && x.id === kitOpen.id) : undefined;
  const tvRequest = tv && open ? all.find((x): x is Extract<Item, { kind: 'req' }> => x.kind === 'req' && x.id === open.id) : undefined;
  const closeDialog = () => {
    setOpen(null);
    setKitOpen(null);
    setError(null);
  };
  const tvErrorAlone = tv && error && !kitShown && !tvRequest;

  return (
    <section className={`tp-card gs-card sq-card sq-card--stock${tv ? ' sq-card--tv' : ''}${stats.length > STATS.length ? ' sq-card--7' : ''}`} style={{ '--sq-n': stats.length + 1 } as CSSProperties}>
      <div className="gs-stats" role="group" aria-label="Filtrar pela situação">
        {stats.map((s) => {
          const on = active === s.group;
          // No "A devolver" todas as linhas são kits: a nota "inclui N kits" não diz nada.
          const kitNote = s.group !== 'return' && kitCounts[s.group] > 0;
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
                ) : s.group === 'waiting' && late > 0 && kitNote ? (
                  // As duas notas juntas ficam empilhadas ao lado do número: nenhuma cai sozinha para a linha de baixo.
                  <span className="sq-stat__notes">
                    <span className="gs-stat__x">{late} com prazo vencido</span>
                    <span className="sq-stat__note">inclui {kitsText(kitCounts[s.group])}</span>
                  </span>
                ) : (
                  <>
                    {s.group === 'waiting' && late > 0 && <span className="gs-stat__x">{late} com prazo vencido</span>}
                    {kitNote && <span className="sq-stat__note">inclui {kitsText(kitCounts[s.group])}</span>}
                  </>
                )}
              </span>
            </button>
          );
        })}
        <div className="gs-stat" data-s="ENCERRADA" title="Peças e kits entregues na valeta ou retirados no balcão desde 0h">
          <span className="gs-stat__cap">
            <i className="gs-dot" />
            Entregues hoje
          </span>
          <span className="gs-stat__row">
            <b className="gs-stat__n">{query.data?.deliveredToday ?? '—'}</b>
            {(query.data?.deliveredKitsToday ?? 0) > 0 && <span className="sq-stat__note">inclui {kitsText(query.data!.deliveredKitsToday)}</span>}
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
        <div className="sq-scroll" ref={tvPager.ref}>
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
              {page.map((x) => (x.kind === 'kit' ? kitRow(x.k, x.s) : requestRow(x.r, x.s)))}
            </tbody>
          </table>
        </div>
      )}
      {!loading && (tv ? (
        <div className="gs-foot--tv">
          <span>
            {shownReqs > 0 || shownKits === 0 ? (
              <>
                <b>{shownReqs}</b> {shownReqs === 1 ? 'pedido' : 'pedidos'}
              </>
            ) : null}
            {shownKits > 0 && (
              <>
                {shownReqs > 0 ? ' e ' : ''}
                <b>{shownKits}</b> {shownKits === 1 ? 'kit' : 'kits'}
              </>
            )}
            {active ? ` · só ${stats.find((s) => s.group === active)?.label.toLowerCase()}` : ''} · mais antigo primeiro
            {tvFilter && <span className="gs-foot__filters"> · filtrado na tela: {tvFilter}</span>}
          </span>
          {tvPager.pages > 1 && (
            <span>
              página <b>{tvPager.page + 1}</b> de <b>{tvPager.pages}</b>
            </span>
          )}
        </div>
      ) : (
        !noData && !bare && <Pager pager={pager} label="na fila" />
      ))}

      {kitShown && kitOpen && (
        <KitModal
          kit={kitShown.k}
          mode={kitOpen.mode}
          done={kitDone}
          canAct={canAct}
          pending={busy(kitShown.id)}
          error={error?.id === kitShown.id ? error.text : null}
          onMode={(mode) => {
            setError(null);
            setKitOpen({ id: kitShown.id, mode });
          }}
          onCall={(action, materialId, body) => kitCall.mutate({ id: kitShown.id, action, materialId, body })}
          onReceive={receivePurchase}
          onClose={closeDialog}
        />
      )}
      {receiving && <PurchaseReceivedModal arrival={receiving} onClose={() => setReceiving(null)} />}
      {tvRequest && open && (
        <Modal
          open
          onClose={closeDialog}
          width={760}
          className="sq-modal"
          title={
            <>
              {open.mode === 'wait'
                ? tvRequest.s.kind === 'noStock' || tvRequest.s.kind === 'partial' ? 'Informar prazo' : 'Falta peça'
                : tvRequest.s.kind === 'withdraw' ? 'Registrar retirada' : tvRequest.s.kind === 'partial' ? `Entregar ${formatNumber(tvRequest.r.availableQty)} agora` : 'Entregar na valeta'}
              {tvRequest.r.vehicleCode && <> · <CarCode code={tvRequest.r.vehicleCode} /></>}
            </>
          }
          description={`${tvRequest.r.materialDescription} · ${tvRequest.r.materialCode} · quantidade ${formatNumber(tvRequest.r.quantity)}`}
        >
          {open.mode === 'deliver' ? (
            <DeliverPanel
              request={tvRequest.r}
              withdrawal={tvRequest.s.kind === 'withdraw'}
              partial={tvRequest.s.kind === 'partial' ? partialOf(tvRequest.r) : undefined}
              pending={busy(tvRequest.id)}
              onConfirm={(body) => deliver(tvRequest.r, tvRequest.s, body)}
            />
          ) : (
            <WaitPanel pending={busy(tvRequest.id)} onConfirm={(body) => call.mutate({ id: tvRequest.id, path: 'wait-for-part', body })} />
          )}
          {error?.id === tvRequest.id && <p className="tp-alert tp-alert--danger" role="alert">{error.text}</p>}
        </Modal>
      )}
      {tvErrorAlone && (
        <Modal
          open
          onClose={closeDialog}
          width={520}
          className="sq-modal"
          title="Não foi possível concluir"
          footer={<button type="button" className="tp-btn tp-btn--primary sq-btn" onClick={closeDialog}>Entendi</button>}
        >
          <p className="tp-alert tp-alert--danger" role="alert">{error.text}</p>
        </Modal>
      )}
    </section>
  );
}

/**
 * Os itens do kit da preventiva, no centro da tela: código, item, quantidade e saldo livre. O item
 * sem saldo aparece em âmbar e pede o prazo; o que já tem prazo mostra a data e "Peça chegou".
 * O mesmo painel recebe o prazo (motivo e data, item a item) e a entrega do kit (quem recebeu).
 * Kit com mais de 12 itens ganha largura e duas colunas, nunca rolagem.
 */
function KitModal({
  kit,
  mode,
  done,
  canAct,
  pending,
  error,
  onMode,
  onCall,
  onReceive,
  onClose,
}: {
  kit: KitQueueRow;
  mode: KitMode;
  done: string[];
  canAct: boolean;
  pending: boolean;
  error: string | null;
  onMode: (mode: KitMode) => void;
  onCall: (action: KitAction, materialId?: string, body?: unknown) => void;
  /** "Compra chegou" do item com compra a caminho: a confirmação do recebimento da compra. */
  onReceive: (arrival: PurchaseArrival) => void;
  onClose: () => void;
}) {
  const missing = kitMissing(kit);
  const waits = kitWaits(kit);
  // O item da vez no "Informar prazo": o primeiro em falta que ainda não recebeu prazo nesta abertura.
  const todo = missing.filter((i) => !done.includes(i.materialId));
  const target = todo[0];
  const toReturn = kitToReturn(kit);
  const view: KitMode =
    !canAct ? 'items' : mode === 'wait' && !target ? 'items' : mode === 'deliver' && kit.status !== 'SEPARATED' ? 'items' : mode === 'return' && !toReturn ? 'items' : mode;
  // Na devolução cada item ganha um campo: a lista vai para duas colunas mais cedo, para o painel não crescer para baixo.
  const wide = kit.items.length > 12 || (view === 'return' && kit.items.length > RETURN_COLS_FROM);
  const act = canAct && waits.length > 0;
  const due = kitDue(kit);
  const stop = toReturn
    ? kit.cancelledAt ? `parada cancelada em ${shortDay(kit.cancelledAt)}` : 'parada cancelada'
    : kitInShop(kit)
    ? 'na oficina'
    : kit.plannedDate
      ? kit.stopInDays === 0
        ? `parada hoje, ${stopDay(kit.plannedDate)}`
        : kit.stopInDays === 1
          ? `parada amanhã, ${stopDay(kit.plannedDate)}`
          : `parada em ${stopDay(kit.plannedDate)}`
      : 'parada sem data';
  const tail = toReturn
    ? kit.deliveredAt ? `entregue em ${shortDay(kit.deliveredAt)} às ${time(kit.deliveredAt)}` : 'kit entregue'
    : kit.status === 'SEPARATED'
      ? `separado em ${kit.separatedAt ? `${shortDay(kit.separatedAt)} às ${time(kit.separatedAt)}` : '—'}${kit.separatedByName ? ` por ${firstName(kit.separatedByName)}` : ''}`
      : due?.text;

  const back = (
    <button type="button" className="tp-btn tp-btn--secondary sq-btn" onClick={() => onMode('items')}>
      Voltar aos itens
    </button>
  );
  const cells = (i: KitQueueItem, split = false) => (
    <Fragment key={i.materialId}>
      <span className={`sq-kit-items__code${split ? ' sq-kit-items__split' : ''}`}>{i.materialCode}</span>
      <b>{i.materialDescription}</b>
      <span className="sq-kit-items__n">{formatNumber(i.quantity)}</span>
      <span className="sq-kit-items__n">
        {i.waiting ? (
          <span className={i.waiting.isOverdue ? 'sq-late' : 'sq-warn'}>prazo {shortDay(i.waiting.expectedAt)}</span>
        ) : i.covered || kit.status === 'SEPARATED' ? (
          formatNumber(i.availableQty)
        ) : i.availableQty <= 0 ? (
          <span className="sq-warn">sem saldo</span>
        ) : (
          <span className="sq-warn">{formatNumber(i.availableQty)} de {formatNumber(i.quantity)}</span>
        )}
      </span>
      {act && (
        <span className="sq-kit-items__act">
          {i.waiting && (
            <button
              type="button"
              className="tp-btn tp-btn--secondary tp-btn--sm"
              disabled={pending}
              onClick={() => (i.openPurchase ? onReceive(purchaseArrivalOf(i, i.openPurchase)) : onCall('arrived', i.materialId))}
            >
              {i.openPurchase ? 'Compra chegou' : 'Peça chegou'}
            </button>
          )}
        </span>
      )}
    </Fragment>
  );
  const head = (key: string, split = false) => (
    <Fragment key={key}>
      <span className={`sq-kit-items__h${split ? ' sq-kit-items__split' : ''}`}>Código</span>
      <span className="sq-kit-items__h">Item</span>
      <span className="sq-kit-items__h sq-kit-items__n">{toReturn ? 'Entregue' : 'Qtd'}</span>
      <span className="sq-kit-items__h sq-kit-items__n">Saldo livre</span>
      {act && <span />}
    </Fragment>
  );
  // Duas colunas: a primeira metade à esquerda, a segunda à direita, linha a linha (as linhas ficam alinhadas).
  const half = Math.ceil(kit.items.length / 2);
  const grid = wide ? (
    <div className={`sq-kit-items sq-kit-items--cols${act ? ' sq-kit-items--act' : ''}`}>
      {head('h1')}
      {head('h2', true)}
      {kit.items.slice(0, half).map((i, n) => {
        const right = kit.items[n + half];
        return (
          <Fragment key={i.materialId}>
            {cells(i)}
            {right ? cells(right, true) : <span className="sq-kit-items__gap" />}
          </Fragment>
        );
      })}
    </div>
  ) : (
    <div className={`sq-kit-items${act ? ' sq-kit-items--act' : ''}`}>
      {head('h')}
      {kit.items.map((i) => cells(i))}
    </div>
  );

  const footer =
    view !== 'items' || !canAct ? undefined : kit.situation === 'separate' ? (
      <button type="button" className="tp-btn tp-btn--primary sq-btn" disabled={pending} onClick={() => onCall('separate')}>
        {pending ? 'Registrando' : 'Separar kit'}
      </button>
    ) : kit.situation === 'noStock' ? (
      <button type="button" className="tp-btn tp-btn--primary sq-btn" onClick={() => onMode('wait')}>
        Informar prazo
      </button>
    ) : kit.situation === 'deliver' ? (
      <button type="button" className="tp-btn tp-btn--primary sq-btn" onClick={() => onMode('deliver')}>
        Entregar kit
      </button>
    ) : toReturn ? (
      <button type="button" className="tp-btn tp-btn--primary sq-btn" onClick={() => onMode('return')}>
        Devolver kit
      </button>
    ) : undefined;

  return (
    <Modal
      open
      onClose={onClose}
      width={wide ? 1040 : 720}
      className="sq-modal sq-kit"
      title={
        <>
          {kit.kitName} · <CarCode code={kit.vehicleCode} />
        </>
      }
      description={[kitPackage(kit), stop, tail].filter(Boolean).join(' · ')}
      footer={footer}
    >
      {view === 'items' && (
        <>
          {grid}
          {waits.length > 0 && (
            <ul className="sq-kit-waits">
              {waits.map((i) => (
                <li key={i.materialId}>
                  <b>{startSentence(i.materialDescription)}</b>: {lowerFirst(i.waiting!.reasonDescription)},{' '}
                  <span className={i.waiting!.isOverdue ? 'sq-late' : undefined}>
                    {i.waiting!.isOverdue ? 'prazo vencido em' : 'prazo'} {shortDay(i.waiting!.expectedAt)}
                  </span>
                  .
                </li>
              ))}
            </ul>
          )}
          {missing.length > 0 && (
            <p className="sq-kit-alert">
              <b>{missing.length === 1 ? `${startSentence(missing[0]!.materialDescription)} sem saldo.` : `${formatNumber(missing.length)} itens sem saldo.`}</b>{' '}
              {missing.length === 1 ? 'Informe o prazo' : 'Informe o prazo de cada um'}: o PCM vê a falta antes de confirmar a parada.
            </p>
          )}
        </>
      )}
      {view === 'wait' && target && (
        <>
          <p className="sq-kit-target">
            <b>{startSentence(target.materialDescription)}</b>
            <span>
              {target.materialCode} · quantidade {formatNumber(target.quantity)} · saldo livre {formatNumber(target.availableQty)}
              {todo.length + done.length > 1 ? ` · item ${done.length + 1} de ${todo.length + done.length} sem saldo` : ''}
            </span>
          </p>
          <WaitPanel
            key={target.materialId}
            pending={pending}
            confirmLabel="Confirmar prazo"
            back={back}
            onConfirm={(body) => onCall('wait', target.materialId, body)}
          />
        </>
      )}
      {view === 'deliver' && <KitDeliverPanel kit={kit} pending={pending} back={back} onConfirm={(body) => onCall('deliver', undefined, body)} />}
      {view === 'return' && <KitReturnPanel kit={kit} pending={pending} back={back} onReturn={(body) => onCall('return', undefined, body)} onUsed={(body) => onCall('used', undefined, body)} />}
      {error && <p className="tp-alert tp-alert--danger" role="alert">{error}</p>}
    </Modal>
  );
}

/** Entrega do kit na valeta: quem recebeu. É na entrega que o saldo de cada item baixa. */
function KitDeliverPanel({
  kit,
  pending,
  back,
  onConfirm,
}: {
  kit: KitQueueRow;
  pending: boolean;
  back?: ReactNode;
  onConfirm: (body: { receivedByName: string }) => void;
}) {
  const [name, setName] = useState('');
  const id = `sq-kit-name-${kit.id}`;
  const req = useRequired([{ id, label: 'Quem recebeu', ok: name.trim().length >= 2 }]);
  return (
    <div className="sq-panel__in">
      <div className="sq-panel__field">
        <strong>Quem recebeu?</strong>
        <span className="tp-field sq-panel__input" {...req.mark(id)}>
          <input
            id={id}
            className="tp-input"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Nome de quem recebeu"
            aria-label="Nome de quem recebeu o kit"
            maxLength={120}
            autoFocus
          />
        </span>
      </div>
      <div className="sq-panel__go">
        {back}
        <MissingHint req={req} />
        <button type="button" className="tp-btn tp-btn--primary sq-btn" disabled={!req.complete || pending} onClick={() => onConfirm({ receivedByName: name.trim() })}>
          {pending ? 'Registrando' : 'Confirmar entrega'}
        </button>
      </div>
    </div>
  );
}

/** A partir de quantos itens a lista da devolução se divide em duas colunas. */
const RETURN_COLS_FROM = 6;

/**
 * Devolução do kit entregue de uma parada cancelada. Cada item tem a quantidade que volta ao saldo: já
 * vem a que saiu na entrega, e aceita de 0 até ela; o que não volta fica registrado como usado. Com
 * todos em 0, o botão vira "Confirmar: kit foi usado". "Kit foi usado" é a saída direta para o kit
 * consumido na oficina: pede a confirmação e não mexe no saldo. A observação é opcional.
 * Acima de 6 itens a lista se divide em duas colunas, para a faixa não crescer para baixo.
 */
function KitReturnPanel({
  kit,
  pending,
  back,
  onReturn,
  onUsed,
}: {
  kit: KitQueueRow;
  pending: boolean;
  back?: ReactNode;
  onReturn: (body: { items: { materialId: string; quantity: number }[]; note?: string }) => void;
  onUsed: (body: { note?: string }) => void;
}) {
  const [qty, setQty] = useState<Record<string, string>>(() => Object.fromEntries(kit.items.map((i) => [i.materialId, qtyField(i.quantity)])));
  const [note, setNote] = useState('');
  const [confirmUsed, setConfirmUsed] = useState(false);
  const fieldId = (i: KitQueueItem) => `sq-ret-${kit.id}-${i.materialId}`;
  const amounts = kit.items.map((i) => ({ item: i, n: parseQty(qty[i.materialId] ?? '') }));
  const valid = (a: { item: KitQueueItem; n: number }) => Number.isFinite(a.n) && a.n >= 0 && a.n <= a.item.quantity;
  const req = useRequired(amounts.map((a) => ({ id: fieldId(a.item), label: startSentence(a.item.materialDescription), ok: valid(a) })));
  const returning = amounts.filter((a) => valid(a) && a.n > 0).length;
  const used = amounts.filter((a) => valid(a) && a.n < a.item.quantity).length;
  // Todos em zero: nada volta, é a baixa do kit como usado.
  const none = req.complete && returning === 0;
  const noteBody = note.trim() ? { note: note.trim() } : {};
  const over = amounts.find((a) => Number.isFinite(a.n) && a.n > a.item.quantity);

  const noteField = (
    <div className="sq-panel__field sq-ret__note">
      <strong>Observação</strong>
      <span className="tp-field sq-panel__input">
        <input className="tp-input" value={note} onChange={(e) => setNote(e.target.value)} placeholder="Opcional: o que aconteceu com o kit" aria-label="Observação da devolução" maxLength={255} />
      </span>
    </div>
  );

  if (confirmUsed) {
    return (
      <div className="sq-panel__in sq-ret">
        <p className="sq-panel__sum">
          <b>Kit foi usado.</b> Nenhum item volta ao saldo. Use quando o kit foi consumido na oficina.
        </p>
        {noteField}
        <div className="sq-panel__go">
          <button type="button" className="tp-btn tp-btn--secondary sq-btn" disabled={pending} onClick={() => setConfirmUsed(false)}>
            Voltar
          </button>
          <button type="button" className="tp-btn tp-btn--primary sq-btn sq-ret__ok" disabled={pending} onClick={() => onUsed(noteBody)}>
            {pending ? 'Registrando' : 'Confirmar: kit foi usado'}
          </button>
        </div>
      </div>
    );
  }

  const cols = kit.items.length > RETURN_COLS_FROM;
  const half = Math.ceil(kit.items.length / 2);
  const head = (key: string, split = false) => (
    <Fragment key={key}>
      <span className={`sq-kit-items__h${split ? ' sq-kit-items__split' : ''}`}>Código</span>
      <span className="sq-kit-items__h">Item</span>
      <span className="sq-kit-items__h sq-kit-items__n">Entregue</span>
      <span className="sq-kit-items__h sq-ret__qh">Devolver</span>
    </Fragment>
  );
  const cells = (i: KitQueueItem, split = false) => (
    <Fragment key={i.materialId}>
      <span className={`sq-kit-items__code${split ? ' sq-kit-items__split' : ''}`}>{i.materialCode}</span>
      <b>{i.materialDescription}</b>
      <span className="sq-kit-items__n">
        {formatNumber(i.quantity)} {i.unit}
      </span>
      <span className="sq-ret__q">
        <span className="tp-field sq-ret__field" {...req.mark(fieldId(i))}>
          <input
            id={fieldId(i)}
            className="tp-input"
            inputMode="decimal"
            value={qty[i.materialId] ?? ''}
            onChange={(e) => setQty((q) => ({ ...q, [i.materialId]: e.target.value }))}
            aria-label={`Quantidade de ${i.materialDescription} que volta ao saldo, de 0 a ${formatNumber(i.quantity)}`}
            maxLength={7}
          />
        </span>
        <span className="sq-ret__unit">{i.unit}</span>
      </span>
    </Fragment>
  );

  return (
    <div className="sq-panel__in sq-ret">
      <p className="sq-panel__sum">
        {none ? (
          <>
            <b>Nenhum item volta ao saldo</b>; o kit sai da fila como usado
          </>
        ) : !req.complete ? (
          <>
            <b>Quanto volta ao saldo?</b> {over ? `De 0 até a quantidade entregue (${formatNumber(over.item.quantity)} ${over.item.unit}).` : 'Informe de 0 até a quantidade entregue de cada item.'}
          </>
        ) : used === 0 ? (
          <>
            <b>{returnText(kit.items.length)}</b>; confira o material e ajuste a quantidade do que foi usado
          </>
        ) : (
          <>
            <b>{returning === 1 ? '1 item volta ao saldo' : `${formatNumber(returning)} itens voltam ao saldo`}</b>; {used === 1 ? '1 fica registrado como usado' : `${formatNumber(used)} ficam registrados como usados`}
          </>
        )}
      </p>
      {cols ? (
        <div className="sq-kit-items sq-ret__items sq-ret__items--cols">
          {head('h1')}
          {head('h2', true)}
          {kit.items.slice(0, half).map((i, n) => {
            const right = kit.items[n + half];
            return (
              <Fragment key={i.materialId}>
                {cells(i)}
                {right ? cells(right, true) : <span className="sq-kit-items__gap" />}
              </Fragment>
            );
          })}
        </div>
      ) : (
        // A lista curta fica na largura de leitura, sozinha na linha: a observação e os botões vêm embaixo.
        <div className="sq-ret__row">
          <div className="sq-kit-items sq-ret__items">
            {head('h')}
            {kit.items.map((i) => cells(i))}
          </div>
        </div>
      )}
      {noteField}
      <div className="sq-panel__go">
        {back}
        <MissingHint req={req} />
        {!none && (
          <button type="button" className="tp-btn tp-btn--secondary sq-btn" disabled={pending} onClick={() => setConfirmUsed(true)}>
            Kit foi usado
          </button>
        )}
        <button
          type="button"
          className="tp-btn tp-btn--primary sq-btn sq-ret__ok"
          disabled={!req.complete || pending}
          onClick={() => (none ? onUsed(noteBody) : onReturn({ items: amounts.map((a) => ({ materialId: a.item.materialId, quantity: a.n })), ...noteBody }))}
        >
          {pending ? 'Registrando' : none ? 'Confirmar: kit foi usado' : 'Confirmar devolução'}
        </button>
      </div>
    </div>
  );
}

/**
 * Entrega na valeta ou retirada no balcão: quem recebeu (o mecânico do serviço já vem marcado) e,
 * na peça com série, o número. Na entrega parcial, a faixa diz antes o que sai agora e o que fica. A conta é a mesma; muda só o que o Almoxarifado registra.
 */
function DeliverPanel({
  request,
  withdrawal,
  partial,
  pending,
  onConfirm,
}: {
  request: MaterialRequestRow;
  withdrawal: boolean;
  /** Entrega parcial: o que sai agora e o que fica aguardando a peça. */
  partial?: { now: number; rest: number };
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
      {partial && (
        <p className="sq-panel__sum">
          <b>Entrega {formatNumber(partial.now)} agora</b>; {formatNumber(partial.rest)} {staysText(partial.rest)} aguardando peça
        </p>
      )}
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
          {pending ? 'Registrando' : withdrawal ? 'Confirmar retirada' : partial ? `Confirmar entrega de ${formatNumber(partial.now)}` : 'Confirmar entrega'}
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
function WaitPanel({
  pending,
  onConfirm,
  confirmLabel = 'Confirmar falta',
  back,
}: {
  pending: boolean;
  onConfirm: (body: { reasonCodeId: string; expectedAt: string }) => void;
  confirmLabel?: string;
  back?: ReactNode;
}) {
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
        {back}
        <MissingHint req={req} />
        <button
          type="button"
          className="tp-btn tp-btn--primary sq-btn"
          disabled={!req.complete || pending}
          onClick={() => onConfirm({ reasonCodeId, expectedAt: new Date(`${expectedAt}T12:00:00`).toISOString() })}
        >
          {pending ? 'Registrando' : confirmLabel}
        </button>
      </div>
    </div>
  );
}
