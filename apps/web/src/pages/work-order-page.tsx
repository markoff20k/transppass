import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { ArrowLeft, ArrowRight, CalendarClock, Check, Combine, HardHat, Lock, LogIn, Package, Plus, Unlock } from 'lucide-react';
import {
  DOWNTIME_CAUSE_LABELS,
  InspectionResult,
  ReasonCodeList,
  TASK_STATUS_LABELS,
  TaskStatus,
  WORK_ORDER_TYPE_LABELS,
  WorkOrderStatus,
  type FailureCatalogItem,
  type MaterialOption,
  type MaterialRequestRow,
  type Paginated,
  type ReasonCode,
  type TaskRow,
  type TechnicianRow,
  type WorkOrderDetail,
  WorkOrderExecution,
  isAwaitingWithdrawal,
  materialRequestLabel,
  subsystemByCode,
  type FoundDefectOptions,
  MATERIAL_REQUEST_ROLES,
} from '@app/shared';
import { ApiError, api } from '@/lib/api-client';
import { formatDateTime, formatMinutes, toLocalInput } from '@/lib/format';
import { useAuth } from '@/features/auth/use-auth';
import { useUiPref } from '@/features/auth/use-ui-pref';
import { usePageHeader } from '@/components/shell/page-header.context';
import { Drawer } from '@/components/ui/drawer';
import { FailureCodePicker } from '@/components/failure-code/failure-code-picker';
import { EMPTY_FAILURE_CODE, toCodeFields, type FailureCodeValue } from '@/components/failure-code/failure-code.utils';
import { BrandLoader } from '@/components/brand/brand-loader';
import { BusRender } from '@/components/bus/bus-render';
import { CarCode, useCarInfo, useCarLabel } from '@/components/ui/car-code';
import { SearchSelect } from '@/components/ui/search-select';
import { materialRequestTone, taskStatusTone } from '@/lib/tones';
import { OfficeStatusBadge } from '@/components/garage/office-status';
import { useOfficeStatus } from '@/components/garage/use-office-status';
import { MissingHint } from '@/components/ui/missing-hint';
import { useRequired } from '@/lib/required';
import { DamageDecisionActions } from '@/components/work-orders/damage-decision';
import { RepeatAlert } from '@/components/garage/workshop-advice';
import { CollapsibleCard } from '@/components/ui/collapsible-card';
import { EmptyState } from '@/components/ui/empty-state';

type Panel =
  | { kind: 'closed' }
  | { kind: 'add-task' }
  | { kind: 'estimate' }
  | { kind: 'enter' }
  | { kind: 'cancel' }
  | { kind: 'finish-task'; task: TaskRow }
  | { kind: 'technician'; task: TaskRow }
  | { kind: 'material'; task: TaskRow }
  | { kind: 'receive'; task: TaskRow; material: TaskMaterial }
  | { kind: 'inspect'; task: TaskRow };

type TaskMaterial = TaskRow['materials'][number];

/** Quem pede material na OS é quem confirma o recebimento da peça a retirar. */
const SHOP_FLOOR_ROLES: readonly string[] = ['ADMIN', 'MANUTENCAO', 'MECANICO'];

interface NextStep {
  tone: 'brand' | 'success' | 'warning' | 'danger' | 'pending';
  title: string;
  text: string;
  /** Botão principal: ou executa, ou abre o painel, ou leva a um ponto da tela. */
  action?: { label: string; run: () => void };
  link?: { label: string; to: string };
}

const settledStatuses: TaskStatus[] = [TaskStatus.DONE, TaskStatus.IN_INSPECTION, TaskStatus.APPROVED];
const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);
/** Atalhos da previsão: horas a partir de agora. */
const QUICK_HOURS = [2, 4, 8, 24] as const;

function scrollTo(id: string) {
  const el = document.getElementById(id);
  // A âncora que fica no cabeçalho de um cartão vale pelo cartão inteiro.
  (el?.closest('.ccard__head')?.parentElement ?? el)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

/**
 * O que a pessoa precisa fazer agora nesta OS, em uma frase, com um botão.
 * Segue a ordem real do processo: serviço → encerramento técnico → inspeção
 * → limpeza → liberação. O servidor continua sendo quem bloqueia; aqui só se
 * aponta o caminho.
 */
function nextStepFor(
  d: WorkOrderDetail,
  ctx: { isInspector: boolean; canRelease: boolean; canEnter: boolean; post: (path: string) => void; open: (p: Panel) => void; reveal: (card: 'servicos' | 'limpeza', id: string) => void },
): NextStep {
  // OS aberta à mão nunca conta o carro como parado: os textos não falam de relógio nem de indisponibilidade.
  const manual = d.isManual;
  if (d.releasedAt) {
    return { tone: 'success', title: manual ? 'OS concluída' : 'Carro liberado', text: `${manual ? 'Concluída' : 'Liberado'} em ${formatDateTime(d.releasedAt)} por ${d.releasedByName ?? '—'}.${manual ? '' : ` Indisponibilidade total de ${formatMinutes(d.downtimeMinutes)}.`}` };
  }
  if (d.status === WorkOrderStatus.CANCELLED) {
    // O motivo já vem escrito, inclusive o "Incorporada à OS-…" da que foi executada junto com outra.
    return { tone: 'brand', title: 'OS cancelada', text: `Esta OS foi cancelada${d.cancelledAt ? ` em ${formatDateTime(d.cancelledAt)}` : ''}.${d.cancelReason ? ` Motivo: ${d.cancelReason}` : ''}` };
  }
  if (d.status === WorkOrderStatus.AWAITING_ENTRY) {
    // A OS só sinaliza o serviço. Iniciar (juntando ou entrando na fila) e cancelar ficam no cabeçalho; aqui, o que a atuação vai encontrar.
    const holding = d.entry?.activeWorkOrder ?? null;
    const blocker = d.entry?.blocker ?? null;
    if (blocker) {
      // O impedimento vem escrito do servidor e aparece como veio; com outra OS segurando o carro, o atalho até ela.
      const link = holding ? { label: `Abrir a ${holding.code}`, to: `/os/${holding.id}` } : undefined;
      return holding?.canReceiveServices
        ? { tone: 'brand', title: `Inicie a atuação junto com a ${holding.code}`, text: blocker, link }
        : { tone: 'brand', title: 'A atuação ainda não pode começar', text: blocker, link };
    }
    return { tone: 'brand', title: 'Inicie a atuação quando a oficina for executar', text: 'Esta OS só sinaliza o serviço: o carro segue disponível e não conta como parado em nenhum momento. A previsão começa no início da atuação, quando a OS entra na fila da garagem.', action: ctx.canEnter ? { label: 'Iniciar atuação', run: () => ctx.open({ kind: 'enter' }) } : undefined };
  }

  const tasks = d.tasks.filter((t) => t.status !== TaskStatus.CANCELLED);
  // OS de limpeza sem serviço (a avulsa e a ligada, que nasce no encerramento técnico): não há
  // atendimento nem serviço a iniciar; o caminho é limpeza e liberação.
  const cleaningOnly = d.type === 'CLEANING' && tasks.length === 0;
  // OS ligada (preventiva encaixada): o carro, o encerramento e a liberação são da OS de origem.
  const origin = d.origin;
  const toOrigin = origin ? { label: `Abrir a ${origin.code}`, to: `/os/${origin.id}` } : undefined;
  if (d.status === WorkOrderStatus.OPEN && !cleaningOnly) {
    const first = tasks.find((t) => t.status === TaskStatus.PENDING);
    if (!first && origin) {
      return { tone: 'brand', title: 'Serviços da preventiva parados', text: `Nenhum serviço desta OS pode começar agora. Ela segue junto com a ${origin.code}, que segura o carro.`, link: toOrigin };
    }
    return first
      ? { tone: 'brand', title: `Inicie o serviço ${first.number}`, text: `${first.isEventItem ? 'O serviço da falha do evento já está na OS. ' : ''}Defina o mecânico e solicite o material no cartão do serviço. ${manual ? 'Iniciar tira a OS da fila da garagem.' : 'Iniciar tira o carro da fila e o relógio passa a contar como execução.'}`, action: { label: `Iniciar ${first.number}`, run: () => ctx.post(`tasks/${first.id}/start`) } }
      : { tone: 'brand', title: 'Inicie o atendimento', text: manual ? 'Tira a OS da fila da garagem e o serviço começa.' : 'Tira o carro da fila: o relógio passa de espera para execução e o carro fica "em serviço".', action: { label: 'Iniciar atendimento', run: () => ctx.post(`${d.id}/start`) } };
  }
  if (tasks.length === 0 && !cleaningOnly) {
    return d.eventCode
      ? { tone: 'brand', title: 'Registre o serviço do evento', text: `Esta OS foi aberta sem o serviço da falha. Um clique cria o S01 com a falha do evento ${d.eventCode}; depois é seguir no cartão: mecânico, material, início e conclusão.`, action: { label: 'Criar o serviço do evento', run: () => ctx.post(`${d.id}/event-task`) } }
      : { tone: 'brand', title: 'Acrescente o serviço a executar', text: 'A OS ainda não tem serviço. Cada especialidade (mecânica, elétrica, funilaria e as demais) recebe o seu, com mecânico, material e checklist.', action: { label: 'Adicionar serviço', run: () => ctx.open({ kind: 'add-task' }) } };
  }
  const startable = tasks.find((t) => t.status === TaskStatus.PENDING && t.reopenedCount === 0);
  if (startable && tasks.some((t) => t.status === TaskStatus.BLOCKED_BY_MATERIAL)) {
    return { tone: 'brand', title: `Inicie o serviço ${startable.number} (${startable.specialtyName})`, text: 'Outro serviço espera material do Almoxarifado; este já pode começar.', action: { label: `Iniciar ${startable.number}`, run: () => ctx.post(`tasks/${startable.id}/start`) } };
  }
  const blocked = tasks.find((t) => t.status === TaskStatus.BLOCKED_BY_MATERIAL);
  if (blocked) {
    return { tone: 'warning', title: `${blocked.number} está parado aguardando material`, text: 'O Almoxarifado precisa separar e entregar a peça. Quando o material chega, o serviço volta a ficar liberado para o mecânico.', link: { label: 'Ver no Almoxarifado', to: '/estoque' } };
  }
  const reopened = tasks.find((t) => t.status === TaskStatus.PENDING && t.reopenedCount > 0);
  if (reopened) {
    return { tone: 'danger', title: `${reopened.code} foi reprovado na inspeção: refaça o serviço`, text: `${reopened.lastInspection?.reasonDescription ?? 'A inspeção reprovou o serviço'}. Reinicie o serviço, corrija e conclua de novo.`, action: { label: `Reiniciar ${reopened.code}`, run: () => ctx.post(`tasks/${reopened.id}/start`) } };
  }
  const pending = tasks.find((t) => t.status === TaskStatus.PENDING);
  if (pending) {
    return { tone: 'brand', title: `Inicie o serviço ${pending.code} (${pending.specialtyName})`, text: `O mecânico começa o serviço${manual ? '' : ' e o relógio passa a contar como execução'}.${pending.pendingWithdrawals > 0 ? ' A peça solicitada tem saldo: retire no Almoxarifado e confirme o recebimento na OS.' : ''}`, action: { label: `Iniciar ${pending.code}`, run: () => ctx.post(`tasks/${pending.id}/start`) } };
  }
  const inProgress = tasks.find((t) => t.status === TaskStatus.IN_PROGRESS);
  if (inProgress) {
    const missing = inProgress.checklist.filter((c) => !c.isChecked).length;
    if (missing > 0) {
      return { tone: 'brand', title: `Marque o checklist da ${inProgress.code}`, text: `${missing} ${plural(missing, 'item ainda não marcado', 'itens ainda não marcados')}. Com o checklist completo, o serviço pode ser concluído com a causa constatada.`, action: { label: `Ir para a ${inProgress.code}`, run: () => ctx.reveal('servicos', `task-${inProgress.id}`) } };
    }
    return { tone: 'brand', title: `Conclua o serviço ${inProgress.code}`, text: 'Registre a causa constatada: o serviço fica pronto para a inspeção.', action: { label: `Concluir ${inProgress.code}`, run: () => ctx.open({ kind: 'finish-task', task: inProgress }) } };
  }
  // OS de origem com a preventiva encaixada ainda em aberto: os serviços dela seguram o encerramento.
  const openLinked = d.linked.find((l) => l.type === 'PREVENTIVE' && l.status !== WorkOrderStatus.RELEASED && l.status !== WorkOrderStatus.CANCELLED);
  if (!d.techClosedAt && !origin && openLinked && !d.gates.allTasksSettled) {
    return { tone: 'brand', title: `Conclua os serviços da preventiva ${openLinked.code}`, text: 'Os serviços desta OS terminaram; falta a preventiva encaixada, que sai junto com ela. Na Garagem eles aparecem na mesma ficha (P01, P02 e seguintes).', link: { label: `Abrir a ${openLinked.code}`, to: `/os/${openLinked.id}` } };
  }
  if (!d.techClosedAt && origin) {
    return { tone: 'brand', title: 'Serviços da preventiva concluídos', text: `O encerramento técnico, a inspeção e a liberação desta OS acontecem junto com a ${origin.code}, que segura o carro.`, link: toOrigin };
  }
  if (!d.techClosedAt) {
    return { tone: 'brand', title: 'Encerre tecnicamente a OS', text: 'Todo o serviço terminou. O encerramento manda o carro para a inspeção e abre o checklist de limpeza.', action: { label: 'Encerrar tecnicamente', run: () => ctx.post(`${d.id}/tech-close`) } };
  }
  const toInspect = tasks.find((t) => settledStatuses.includes(t.status) && t.status !== TaskStatus.APPROVED);
  if (toInspect) {
    return ctx.isInspector
      ? { tone: 'brand', title: `Inspecione a ${toInspect.number}`, text: 'Aprove ou reprove o serviço feito. Reprovar reabre o serviço automaticamente para o mecânico corrigir.', action: { label: `Inspecionar ${toInspect.number}`, run: () => ctx.open({ kind: 'inspect', task: toInspect }) } }
      : { tone: 'brand', title: `Aguardando a inspeção da ${toInspect.number}`, text: 'Um inspetor precisa aprovar o serviço antes de o carro seguir. Seu perfil acompanha, não inspeciona.' };
  }
  const pendingDamage = d.cleaning?.damageReports.filter((r) => r.decision === 'PENDING') ?? [];
  if (pendingDamage.length > 0) {
    return ctx.canRelease
      ? { tone: 'brand', title: pendingDamage.length === 1 ? 'Avaria vista na limpeza: decida antes de liberar' : `${pendingDamage.length} avarias vistas na limpeza: decida antes de liberar`, text: 'A equipe da limpeza registrou o que encontrou. Decida se o carro volta à oficina agora ou se a avaria fica para a próxima preventiva.', action: { label: 'Ver a avaria', run: () => ctx.reveal('limpeza', 'limpeza') } }
      : { tone: 'brand', title: 'Avaria da limpeza aguardando a Manutenção', text: 'A Manutenção decide se o carro volta à oficina agora ou se a avaria fica para a próxima preventiva.' };
  }
  const cleaning = d.cleaning;
  if (cleaning && cleaning.status !== 'DONE') {
    // A limpeza é da equipe terceirizada, na tela Limpeza; a OS só acompanha.
    const missing = cleaning.checklist.filter((c) => !c.isChecked).length;
    const after = manual ? 'a OS pode ser concluída' : 'o carro pode ser liberado';
    return cleaning.status === 'PENDING'
      ? { tone: 'brand', title: 'Carro na fila da limpeza', text: `Serviço aprovado. A equipe da limpeza faz o checklist do contrato na tela Limpeza; depois ${after}.`, link: { label: 'Abrir a Limpeza', to: '/limpeza' } }
      : { tone: 'brand', title: 'Carro em limpeza', text: `A equipe da limpeza está no checklist: ${missing === 1 ? 'falta 1 item' : `faltam ${missing} itens`}. Concluída a limpeza, ${after}.`, link: { label: 'Abrir a Limpeza', to: '/limpeza' } };
  }
  if (d.gates.canRelease) {
    return ctx.canRelease
      ? { tone: 'success', title: manual ? 'Tudo pronto: conclua a OS' : 'Tudo pronto: libere o carro', text: manual ? 'Serviços aprovados e limpeza concluída. Concluir encerra a OS; o carro seguiu disponível o tempo todo.' : 'Serviços aprovados e limpeza concluída. Liberar devolve o carro à operação e trava o relógio de indisponibilidade.', action: { label: manual ? 'Concluir OS' : 'Liberar carro', run: () => ctx.post(`${d.id}/release`) } }
      : manual
        ? { tone: 'brand', title: 'Aguardando a Manutenção concluir', text: 'As três etapas estão concluídas. Só a Manutenção conclui a OS.' }
        : { tone: 'brand', title: 'Aguardando a Manutenção liberar', text: 'As três etapas estão concluídas. Só a Manutenção libera o carro.' };
  }
  return { tone: 'brand', title: manual ? 'Ainda falta algo para concluir' : 'Ainda falta algo para liberar', text: d.gates.blockingReasons.join('; ') || 'Confira as etapas ao lado.' };
}

/**
 * RF-17 a RF-22 — a OS-mãe e seus portões.
 *
 * O relógio único no topo; ao lado do botão de liberar, exatamente o que
 * ainda falta. Concluir sub-OS e inspecionar abrem o painel lateral. O
 * bloqueio de verdade é do servidor; aqui só se torna visível.
 */
export function WorkOrderPage() {
  const { id = '' } = useParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { user } = useAuth();
  const [panel, setPanel] = useState<Panel>({ kind: 'closed' });
  // O Próximo passo leva a algo dentro de um cartão que recolhe: recolhido, o cartão abre antes,
  // e a tela só rola quando o conteúdo já tem altura (a abertura leva 320 ms).
  const [tasksCollapsed, setTasksCollapsed] = useUiPref<boolean>('collapsed.os.detalhe.servicos', false);
  const [cleaningCollapsed, setCleaningCollapsed] = useUiPref<boolean>('collapsed.os.detalhe.limpeza', false);
  const reveal = (card: 'servicos' | 'limpeza', anchor: string) => {
    const collapsed = card === 'servicos' ? tasksCollapsed : cleaningCollapsed;
    if (!collapsed) return scrollTo(anchor);
    (card === 'servicos' ? setTasksCollapsed : setCleaningCollapsed)(false);
    window.setTimeout(() => scrollTo(anchor), 340);
  };
  const [error, setError] = useState<string | null>(null);
  const carLabel = useCarLabel();
  const carInfo = useCarInfo();
  // O selo da OS com os nomes da Garagem (Pendente, Serviço, Bacalhau...): o mesmo de toda tela.
  const office = useOfficeStatus();

  const { data, isPending } = useQuery({
    queryKey: ['work-order', id],
    queryFn: () => api.get<WorkOrderDetail>(`/work-orders/${id}`),
    refetchInterval: 30_000,
  });

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ['work-order', id] });
    void queryClient.invalidateQueries({ queryKey: ['work-orders'] });
    void queryClient.invalidateQueries({ queryKey: ['queue'] });
    void queryClient.invalidateQueries({ queryKey: ['fleet-panel'] });
    void queryClient.invalidateQueries({ queryKey: ['dashboard'] });
  };
  // Entrada, cancelamento e "executar junto" mudam também a ficha do carro, a operação e a outra OS do carro.
  const invalidateEntry = () => {
    invalidate();
    void queryClient.invalidateQueries({ queryKey: ['work-order'] });
    void queryClient.invalidateQueries({ queryKey: ['vehicle'] });
    void queryClient.invalidateQueries({ queryKey: ['operations'] });
  };

  const action = useMutation({
    meta: { success: (_d: unknown, v: unknown) => String(v).endsWith('/release') ? (data?.isManual ? 'OS concluída' : 'Carro liberado para a linha') : String(v).includes('?d=FIX_NOW') ? 'Avaria vira serviço: o carro volta à oficina' : String(v).endsWith('?d=DEFER') ? 'Avaria vai para a próxima preventiva' : String(v).endsWith('/event-task') ? 'Serviço do evento criado' : String(v).endsWith('/request-kit') ? 'Kit da falha pedido ao Almoxarifado' : String(v).startsWith('tasks/') && String(v).endsWith('/start') ? 'Serviço iniciado' : String(v).endsWith('/start') ? 'Atendimento iniciado' : String(v).endsWith('/cleaning/start') ? 'Limpeza iniciada' : String(v).endsWith('/cleaning/finish') ? 'Limpeza concluída' : 'OS atualizada' },
    mutationFn: (path: string) => {
      // Decisão da avaria: o caminho traz a escolha (?d=FIX_NOW|DEFER&s=especialidade), que vai no corpo.
      const [base, query] = path.split('?d=');
      if (!query) return api.post<WorkOrderDetail>(`/work-orders/${path}`);
      const [decision, specialtyId] = query.split('&s=');
      return api.post<WorkOrderDetail>(`/work-orders/${base}`, { decision, specialtyId });
    },
    onSuccess: () => {
      setError(null);
      invalidate();
    },
    onError: (err) => setError(err instanceof ApiError ? err.message : 'Não foi possível concluir. Tente novamente.'),
  });

  const canRelease = user?.role === 'MANUTENCAO' || user?.role === 'ADMIN';
  // Aguardando entrada: a OS só sinaliza o serviço e o carro segue rodando. Nada de execução vale para ela.
  const awaiting = data?.status === WorkOrderStatus.AWAITING_ENTRY;
  const cancelled = data?.status === WorkOrderStatus.CANCELLED;
  const isOpen = data && !awaiting && data.status !== WorkOrderStatus.RELEASED && data.status !== WorkOrderStatus.CANCELLED;
  // A OS de limpeza ligada (nasce no encerramento técnico) não recebe serviço: o serviço vai na OS de origem.
  const canEdit = isOpen && data.status !== WorkOrderStatus.TECH_CLOSED && !(data.origin && data.type === 'CLEANING');
  // Preparar (sub-OS, técnico, material) vale também antes da entrada; executar, não.
  const canPrepare = canEdit || awaiting;
  // Entrada, cancelamento e "executar junto": os mesmos perfis que a API aceita.
  const canEnter = user?.role === 'ADMIN' || user?.role === 'PCM' || user?.role === 'MANUTENCAO';
  const entry = data?.entry ?? null;
  // O carro já está na garagem por outra OS que ainda recebe serviço: o caminho é levar os serviços para ela.
  const mergeTarget = entry?.activeWorkOrder?.canReceiveServices ? entry.activeWorkOrder : null;

  // Ações da OS; a de voltar vem antes, em toda OS.
  const headerActions = awaiting ? (
    canEnter ? (
      <>
        <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" onClick={() => setPanel({ kind: 'cancel' })}>
          Cancelar OS
        </button>
        {/* Juntar ou entrar na fila se escolhe no painel. Sem caminho nenhum o botão fica apagado; o motivo está no "Próximo passo". */}
        <button type="button" className="tp-btn tp-btn--primary tp-btn--sm" disabled={!mergeTarget && Boolean(entry?.blocker)} title={!mergeTarget ? entry?.blocker ?? undefined : undefined} onClick={() => setPanel({ kind: 'enter' })}>
          <LogIn size={14} /> Iniciar atuação
        </button>
      </>
    ) : undefined
  ) : data && isOpen ? (
    <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" onClick={() => setPanel({ kind: 'estimate' })}>
      <CalendarClock size={14} /> Previsão
    </button>
  ) : undefined;

  const carLine = carInfo(data?.vehicleCode);
  const carLead = carLine ? `${carLine} · ` : '';
  usePageHeader({
    eyebrow: 'Execução',
    title: data ? `${data.code} · carro ${carLabel(data.vehicleCode)}` : 'Ordem de serviço',
    // Modelo e tecnologia na frente: a placa fica só na ficha do carro.
    description: !data ? undefined : `${carLead}${awaiting ? `aguarda atuação · ${data.entry?.activeWorkOrder ? `o carro já tem a ${data.entry.activeWorkOrder.code} em atuação` : 'o carro segue disponível'}` : cancelled ? 'OS cancelada' : `${data.execution === WorkOrderExecution.THIRD_PARTY ? `executada por terceiro${data.supplierName ? ` (${data.supplierName})` : ''} · ` : ''}${data.isManual ? 'OS avulsa · o carro segue disponível' : 'relógio único de indisponibilidade'}`}`,
    crumbs: [{ label: 'Ordens de serviço', to: '/os' }],
    // Voltar leva à lista como ela estava: visão, filtros e ordem ficam salvos na conta.
    actions: (
      <>
        <Link to="/os" className="tp-btn tp-btn--ghost tp-btn--sm"><ArrowLeft size={14} /> Ordens de serviço</Link>
        {headerActions}
      </>
    ),
  });

  if (isPending) return <BrandLoader size={44} label="Carregando OS" />;
  if (!data) return <div className="tp-alert tp-alert--danger">OS não encontrada.</div>;

  const isInspector = user?.role === 'INSPETOR' || user?.role === 'ADMIN';
  const step = nextStepFor(data, { isInspector, canRelease, canEnter, post: (path) => action.mutate(path), open: setPanel, reveal });
  const settledCount = data.tasks.filter((t) => settledStatuses.includes(t.status)).length;
  const approvedCount = data.tasks.filter((t) => t.status === TaskStatus.APPROVED).length;
  // Cancelada sem nunca ter entrado: sem relógio e sem previsão, como a que ainda aguarda.
  const neverEntered = awaiting || (cancelled && !data.estimatedCompletionAt);
  // OS aberta à mão não para o carro em nenhum estado: sem relógio de indisponibilidade.
  const manual = data.isManual;
  // OS de limpeza sem serviço (avulsa ou ligada): o caminho é só a limpeza e a liberação.
  const cleaningPath = data.type === 'CLEANING' && data.tasks.length === 0;
  const fullPath = [
    // OS aberta à mão: o início da atuação é o primeiro passo e põe a OS na fila da oficina; o carro segue disponível.
    ...(awaiting || manual ? [{ label: 'Início da atuação', done: !awaiting, hint: awaiting ? (data.entry?.activeWorkOrder ? `o carro já tem a ${data.entry.activeWorkOrder.code} em atuação` : 'o carro segue disponível') : formatDateTime(data.openedAt) }] : []),
    { label: 'Serviço', done: data.tasks.length > 0 && data.gates.allTasksSettled, hint: data.tasks.length ? `${settledCount} de ${data.tasks.length} ${plural(data.tasks.length, 'serviço concluído', 'serviços concluídos')}` : 'nenhum serviço ainda' },
    { label: 'Encerramento técnico', done: Boolean(data.techClosedAt), hint: data.techClosedAt ? formatDateTime(data.techClosedAt) : 'manda o carro para a inspeção' },
    { label: 'Inspeção', done: data.tasks.length > 0 && data.gates.allInspectionsApproved, hint: `${approvedCount} de ${data.tasks.length} ${plural(data.tasks.length, 'aprovada', 'aprovadas')}` },
    { label: 'Limpeza', done: data.gates.cleaningDone, hint: data.cleaning ? (data.cleaning.status === 'DONE' ? 'checklist fechado' : data.cleaning.status === 'IN_PROGRESS' ? 'em andamento' : 'ainda não iniciada') : 'abre com o encerramento técnico' },
    { label: manual ? 'Conclusão' : 'Liberação', done: Boolean(data.releasedAt), hint: data.releasedAt ? `${formatDateTime(data.releasedAt)} · ${data.releasedByName ?? '—'}` : manual ? (canRelease ? 'a Manutenção conclui' : 'só a Manutenção conclui') : canRelease ? 'a Manutenção libera' : 'só a Manutenção libera' },
  ];
  const path = cleaningPath ? fullPath.filter((p) => p.label === 'Limpeza' || p.label === 'Liberação' || p.label === 'Conclusão') : fullPath;
  const currentIndex = path.findIndex((p) => !p.done);

  const done = data.tasks.filter((t) => t.status === TaskStatus.APPROVED || t.status === TaskStatus.DONE).length;
  return (
    <>
      <section className={`wo-next wo-next--${step.tone}`} aria-live="polite">
        <div className="wo-next__body">
          <span className="wo-next__eyebrow">{data.releasedAt || cancelled ? 'Situação' : 'Próximo passo'}</span>
          <h2 className="wo-next__title">{step.title}</h2>
          <p className="wo-next__text">{step.text}</p>
          {error && <div className="tp-alert tp-alert--danger">{error}</div>}
        </div>
        {step.action && (
          <button type="button" className="tp-btn tp-btn--primary wo-next__btn" disabled={action.isPending} onClick={step.action.run}>
            {step.action.label} <ArrowRight size={16} />
          </button>
        )}
        {step.link && (
          <Link to={step.link.to} className="tp-btn tp-btn--secondary wo-next__btn">
            {step.link.label} <ArrowRight size={16} />
          </Link>
        )}
      </section>

      {/* Quem é o carro e o estado da OS numa faixa só: o espaço de cima fica para os serviços. */}
      <section className={`tp-card wo-band${data.isOverdue ? ' wo-band--overdue' : ''}`}>
        <Link to={`/frota/${data.vehicleId}`} className="wo-band__car" title="Abrir a ficha do carro">
          <BusRender vehicleClass={data.vehicleClass} technology={data.technology} code={data.vehicleCode} width={150} title={`Carro ${carLabel(data.vehicleCode)}`} />
          <span className="wo-band__id">
            <b>Carro <CarCode code={data.vehicleCode} /></b>
            {carLine && <span>{carLine}</span>}
          </span>
        </Link>
        <dl className="wo-band__facts wo-band__facts--os">
          <div className="wo-band__clock">
            <dt>Relógio</dt>
            <dd className={manual || neverEntered ? 'is-empty' : data.isOverdue ? 'tp-pending-text' : undefined}>{manual || neverEntered ? '—' : formatMinutes(data.downtimeMinutes)}</dd>
            <span>{manual ? 'OS avulsa não conta o carro como parado' : neverEntered ? 'o carro não chegou a parar' : data.releasedAt ? 'travado na liberação' : 'correndo desde a abertura'}</span>
          </div>
          <div className="wo-band__due">
            <dt>Previsão</dt>
            <dd className={!data.estimatedCompletionAt ? 'is-empty' : data.isOverdue ? 'tp-pending-text' : undefined}>{data.estimatedCompletionAt ? formatDateTime(data.estimatedCompletionAt) : '—'}</dd>
            {awaiting && <span className="wo-band__note">definida no início da atuação</span>}
          </div>
          <div>
            <dt>{neverEntered ? 'Sinalizada em' : data.signalledAt ? 'Início da atuação' : 'Aberta em'}</dt>
            <dd>{formatDateTime(neverEntered ? data.signalledAt ?? data.openedAt : data.openedAt)}</dd>
            {!neverEntered && data.signalledAt && data.signalledAt !== data.openedAt && <span className="wo-band__note">sinalizada em {formatDateTime(data.signalledAt)}</span>}
          </div>
          <div>
            <dt>Tipo</dt>
            <dd>{WORK_ORDER_TYPE_LABELS[data.type]}</dd>
          </div>
          {/* Vínculos na mesma faixa: tudo o que identifica a OS num lugar só (R17, 24/12/2026). */}
          {data.eventCode && (
            <div>
              <dt>Evento</dt>
              <dd><span className="tp-ref wo-band__ref">{data.eventCode}</span></dd>
            </div>
          )}
          {(data.origin || data.jbWorkOrderNumber) && (
            <div>
              <dt>{data.origin ? 'OS de origem' : 'OS no sistema anterior'}</dt>
              <dd>
                {data.origin ? (
                  <Link to={`/os/${data.origin.id}`} className="tp-ref wo-band__ref">{data.origin.code}</Link>
                ) : (
                  <span className="tp-ref wo-band__ref">{data.jbWorkOrderNumber}</span>
                )}
              </dd>
            </div>
          )}
        </dl>
        <div className="wo-band__foot">
          <div className="wo-hero__chips">
            <OfficeStatusBadge of={office(data.id, data.status)} />
            {data.isOverdue && <span className="tp-badge tp-badge--status tp-badge--pending">Atrasada</span>}
            {data.execution === WorkOrderExecution.THIRD_PARTY && <span className="tp-badge tp-badge--warning">Terceiro{data.supplierName ? ` · ${data.supplierName}` : ''}</span>}
          </div>
          <p className="wo-band__reason">
            <span>Motivo</span> {data.reason ?? '—'}
          </p>
          {/* OS ligada: a limpeza do encerramento e a preventiva encaixada saem junto com a OS de origem. */}
          {data.origin && (
            <p className="wo-band__link">
              <span>Ligada à</span>
              <Link to={`/os/${data.origin.id}`}>{data.origin.code}</Link> ({WORK_ORDER_TYPE_LABELS[data.origin.type]}): sai junto com ela, e o
              relógio do carro corre nela.
            </p>
          )}
          {data.linked.length > 0 && (
            <p className="wo-band__link">
              <span>{data.linked.length === 1 ? 'OS ligada' : 'OS ligadas'}</span>
              {data.linked.map((l, i) => (
                <span key={l.id}>
                  {i > 0 && ' · '}
                  <Link to={`/os/${l.id}`}>{l.code}</Link> {WORK_ORDER_TYPE_LABELS[l.type]}, {office(l.id, l.status).label.toLowerCase()}
                </span>
              ))}
            </p>
          )}
        </div>
      </section>

      {/* A mesma falha voltando no carro: o aviso aparece na OS aberta, antes do serviço. */}
      {!data.releasedAt && !cancelled && <RepeatAlert vehicleId={data.vehicleId} />}

      <div className="wo-layout">
        <div className="tp-stack">
          <CollapsibleCard
            id="os.detalhe.servicos"
            className="tp-card wo-ccard"
            headClassName="wo-head"
            label="Serviços desta OS"
            head={
              <>
              <div>
                <h3>Serviços desta OS</h3>
                <span className="chart__hint">{awaiting ? 'dá para preparar antes: serviços, mecânico e material. A execução começa no início da atuação' : cancelled ? (data.tasks.length ? 'OS cancelada: os serviços ficam só para consulta' : 'OS cancelada: os serviços seguiram para a OS que recebeu o carro') : `${done} de ${data.tasks.length} ${plural(data.tasks.length, 'concluído', 'concluídos')} · ${data.eventCode ? 'o serviço da falha já vem na OS; ' : ''}cada serviço segue o mesmo modelo`}</span>
              </div>
              {canPrepare && (
                <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" onClick={() => setPanel({ kind: 'add-task' })}>
                  <Plus size={14} /> Adicionar serviço
                </button>
              )}
              </>
            }
          >

            {data.correctiveKit && !data.tasks.some((t) => t.isEventItem) && (
              <div className="wo-kit">
                <Package size={15} aria-hidden />
                <div>
                  <b>Kit corretivo da falha: {data.correctiveKit.name}</b>
                  <span>{data.correctiveKit.items.map((i) => `${i.materialCode} ${i.materialDescription} × ${i.quantity} ${i.unit}`).join(' · ')}</span>
                </div>
              </div>
            )}
            {data.tasks.length === 0 ? (
              <EmptyState
                title={cancelled ? 'Nenhum serviço ficou nesta OS' : 'Nenhum serviço registrado ainda'}
                hint={cancelled ? undefined : canPrepare ? 'Acrescente o serviço pelo botão Adicionar serviço, no alto deste cartão.' : undefined}
              />
            ) : (
              <div className="tp-stack">
                {data.tasks.map((task) => (
                  <TaskCard
                    key={task.id}
                    task={task}
                    eventCode={data.eventCode}
                    kit={data.correctiveKit}
                    canEdit={Boolean(canPrepare)}
                    signalOnly={awaiting}
                    busy={action.isPending}
                    onRequestKit={() => action.mutate(`tasks/${task.id}/request-kit`)}
                    onChanged={invalidate}
                    onTechnician={() => setPanel({ kind: 'technician', task })}
                    onMaterial={() => setPanel({ kind: 'material', task })}
                    onReceive={(material) => setPanel({ kind: 'receive', task, material })}
                    onFinish={() => setPanel({ kind: 'finish-task', task })}
                    onInspect={() => setPanel({ kind: 'inspect', task })}
                  />
                ))}
              </div>
            )}
          </CollapsibleCard>

          {data.cleaning && (
            <CollapsibleCard
              id="os.detalhe.limpeza"
              className="tp-card wo-ccard"
              headClassName="wo-head"
              label="Limpeza"
              head={
                <>
                <div id="limpeza">
                  <h3>Limpeza</h3>
                  <span className="chart__hint">feita pela equipe da limpeza, na tela Limpeza</span>
                </div>
                <span className={`tp-badge tp-badge--status ${data.cleaning.status === 'DONE' ? 'tp-badge--success' : data.cleaning.status === 'IN_PROGRESS' ? 'tp-badge--info' : 'tp-badge--warning'}`}>
                  {data.cleaning.status === 'DONE' ? 'Limpo' : data.cleaning.status === 'IN_PROGRESS' ? 'Em limpeza' : 'Esperando'}
                </span>
                </>
              }
            >
              <p className="tp-muted">
                {data.cleaning.checklist.filter((c) => c.isChecked).length} de {data.cleaning.checklist.length} itens do checklist marcados
              </p>
              {data.cleaning.damageReports.length > 0 && (
                <div className="wo-damages">
                  <span className="wo-damages__title">Avarias vistas na limpeza</span>
                  {data.cleaning.damageReports.map((r) => (
                    <div key={r.id} className={`wo-damage is-${r.decision.toLowerCase()}`}>
                      <div className="wo-damage__body">
                        <b>{r.description}</b>
                        <span>
                          {formatDateTime(r.createdAt)} ·{' '}
                          {r.decision === 'PENDING'
                            ? <strong>aguardando a decisão da Manutenção</strong>
                            : r.decision === 'FIX_NOW'
                              ? 'consertar agora: virou serviço desta OS'
                              : 'pode rodar: vai para a próxima preventiva'}
                        </span>
                      </div>
                      {r.decision === 'PENDING' && canRelease && isOpen && (
                        <div className="wo-damage__acts">
                          <DamageDecisionActions
                            busy={action.isPending}
                            deferLabel="Pode rodar: próxima preventiva"
                            onDefer={() => action.mutate(`cleaning/damage/${r.id}/decide?d=DEFER`)}
                            onFix={(specialtyId) => action.mutate(`cleaning/damage/${r.id}/decide?d=FIX_NOW&s=${specialtyId}`)}
                          />
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
              {data.cleaning.status !== 'DONE' && (
                <div className="tp-row tp-row--end">
                  <Link to="/limpeza" className="tp-btn tp-btn--secondary tp-btn--sm">Abrir na Limpeza</Link>
                </div>
              )}
            </CollapsibleCard>
          )}
        </div>

        {/* Coluna da direita: um cartão por assunto (Caminho, Tempo parado), com o espaço entre cartões
            do resto do sistema; os vínculos subiram para a faixa do carro (R17, 24/12/2026). */}
        <div className="wo-side-col">
          {/* A OS cancelada não tem caminho até a liberação a mostrar. */}
          {!cancelled && (
            <CollapsibleCard
              id="os.detalhe.caminho"
              className="tp-card wo-ccard wo-side-card wo-path"
              headClassName="wo-head"
              label={manual ? 'Caminho até concluir a OS' : 'Caminho até liberar o carro'}
              head={
                <div>
                  <h3>{manual ? 'Caminho até concluir a OS' : 'Caminho até liberar o carro'}</h3>
                  <span className="chart__hint">o passo atual está em destaque</span>
                </div>
              }
            >
              <div className="wo-side-card__body">
              <ol className="wo-gates">
                {path.map((g, i) => {
                  const current = i === currentIndex;
                  const last = i === path.length - 1;
                  return (
                    <li key={g.label} className={`wo-gate${g.done ? ' wo-gate--open' : ''}${current ? ' wo-gate--current' : ''}${last ? ' wo-gate--final' : ''}`}>
                      <span className="wo-gate__dot" aria-hidden>
                        {g.done ? (last ? <Unlock size={14} strokeWidth={2.5} /> : <Check size={14} strokeWidth={3} />) : last ? <Lock size={13} strokeWidth={2.5} /> : i + 1}
                      </span>
                      <div className="wo-gate__text">
                        <span className="wo-gate__label">{g.label}</span>
                        <span className="wo-gate__hint">{g.hint}</span>
                      </div>
                    </li>
                  );
                })}
              </ol>
              {!data.releasedAt && !awaiting && data.gates.blockingReasons.length > 0 && (
                <details className="tp-disclosure wo-blocking">
                  <summary>O que ainda falta, em detalhe</summary>
                  <ul>
                    {data.gates.blockingReasons.map((r) => (
                      <li key={r}>{r}</li>
                    ))}
                  </ul>
                </details>
              )}
              </div>
            </CollapsibleCard>
          )}

          {data.breakdown.length > 0 && (
            <CollapsibleCard
              id="os.detalhe.tempo"
              className="tp-card wo-ccard wo-side-card"
              headClassName="wo-head"
              label="Tempo parado por etapa"
              head={
                <div>
                  <h3>Tempo parado por etapa</h3>
                  <span className="chart__hint">como o relógio de {formatMinutes(data.downtimeMinutes)} se divide entre fila, execução, peça e limpeza</span>
                </div>
              }
            >
              <div className="wo-side-card__body">
              <div className="tp-bar">
                {data.breakdown.map((b) => (
                  <div
                    key={b.cause}
                    className={`tp-bar__seg cause-${b.cause.toLowerCase()}`}
                    style={{ width: `${b.share * 100}%` }}
                    title={`${DOWNTIME_CAUSE_LABELS[b.cause]}: ${formatMinutes(b.minutes)}`}
                  />
                ))}
              </div>
              <ul className="tp-legend">
                {data.breakdown.map((b) => (
                  <li key={b.cause}>
                    <i className={`tp-swatch cause-${b.cause.toLowerCase()}`} />
                    {DOWNTIME_CAUSE_LABELS[b.cause]} — {formatMinutes(b.minutes)} ({(b.share * 100).toFixed(0)}%)
                  </li>
                ))}
              </ul>
              </div>
            </CollapsibleCard>
          )}

          {data.awaitingSiblings.length > 0 && (
            <CollapsibleCard
              id="os.detalhe.sinalizados"
              className="tp-card wo-ccard wo-side-card"
              headClassName="wo-head"
              label="Serviços sinalizados para este carro"
              head={
                <div>
                  <h3>Serviços sinalizados para este carro</h3>
                  <span className="chart__hint">Aguardam atuação. Abra a OS para executar junto com esta.</span>
                </div>
              }
            >
              <div className="wo-side-card__body">
              {/* A mesma linha das avarias da limpeza: o que é, e o botão que leva até lá. */}
              <div className="wo-damages">
                {data.awaitingSiblings.map((s) => (
                  <div key={s.id} className="wo-damage">
                    <div className="wo-damage__body">
                      <b className="tp-ref">{s.code}</b>
                      <span>{s.reason ?? 'sem motivo registrado'}</span>
                    </div>
                    <Link to={`/os/${s.id}`} className="tp-btn tp-btn--ghost tp-btn--sm">Ver a OS</Link>
                  </div>
                ))}
              </div>
              </div>
            </CollapsibleCard>
          )}

        </div>
      </div>

      {/* A previsão nasce no início da atuação: antes dele não há o que ajustar. */}
      {!awaiting && (
        <EstimateDrawer
          open={panel.kind === 'estimate'}
          workOrder={data}
          onClose={() => setPanel({ kind: 'closed' })}
          onDone={() => { setPanel({ kind: 'closed' }); invalidate(); }}
        />
      )}
      {awaiting && (
        <>
          <StartDrawer
            open={panel.kind === 'enter'}
            workOrder={data}
            target={mergeTarget}
            onClose={() => setPanel({ kind: 'closed' })}
            onEntered={() => { setPanel({ kind: 'closed' }); invalidateEntry(); }}
            onMerged={(merged) => {
              // Os serviços foram para a OS que segura o carro: é lá que o trabalho continua.
              setPanel({ kind: 'closed' });
              invalidateEntry();
              navigate(`/os/${merged.id}`);
            }}
            onRefused={invalidate}
          />
          <CancelDrawer
            open={panel.kind === 'cancel'}
            workOrder={data}
            onClose={() => setPanel({ kind: 'closed' })}
            onDone={() => { setPanel({ kind: 'closed' }); invalidateEntry(); }}
            onRefused={invalidate}
          />
        </>
      )}
      <AddTaskDrawer
        open={panel.kind === 'add-task'}
        workOrderId={id}
        onClose={() => setPanel({ kind: 'closed' })}
        onDone={() => {
          setPanel({ kind: 'closed' });
          invalidate();
        }}
      />
      <FinishTaskDrawer
        task={panel.kind === 'finish-task' ? panel.task : null}
        alleged={data.eventFailure}
        onClose={() => setPanel({ kind: 'closed' })}
        onDone={() => {
          setPanel({ kind: 'closed' });
          invalidate();
        }}
      />
      <InspectionDrawer
        task={panel.kind === 'inspect' ? panel.task : null}
        onClose={() => setPanel({ kind: 'closed' })}
        onDone={() => {
          setPanel({ kind: 'closed' });
          invalidate();
        }}
      />
      <TechnicianDrawer
        task={panel.kind === 'technician' ? panel.task : null}
        onClose={() => setPanel({ kind: 'closed' })}
        onDone={() => {
          setPanel({ kind: 'closed' });
          invalidate();
        }}
      />
      <MaterialDrawer
        task={panel.kind === 'material' ? panel.task : null}
        onClose={() => setPanel({ kind: 'closed' })}
        onDone={() => {
          setPanel({ kind: 'closed' });
          invalidate();
        }}
      />
      <ReceiptDrawer
        target={panel.kind === 'receive' ? { task: panel.task, material: panel.material } : null}
        onClose={() => setPanel({ kind: 'closed' })}
        onDone={() => {
          setPanel({ kind: 'closed' });
          invalidate();
          void queryClient.invalidateQueries({ queryKey: ['materials'] });
        }}
      />
    </>
  );
}

// ---------------------------------------------------------------------------

/**
 * Um serviço da OS. O item do evento (S01) e toda sub-OS acrescentada seguem o
 * mesmo modelo: de onde veio, técnico, material, início e conclusão, cada um
 * resolvido no próprio cartão.
 */
function TaskCard({
  task,
  eventCode,
  kit,
  canEdit,
  signalOnly,
  busy,
  onRequestKit,
  onChanged,
  onTechnician,
  onMaterial,
  onReceive,
  onFinish,
  onInspect,
}: {
  task: TaskRow;
  eventCode: string | null;
  kit: WorkOrderDetail['correctiveKit'];
  canEdit: boolean;
  /** OS aguardando entrada na garagem: o serviço se prepara (técnico, material), mas não se inicia nem se conclui. */
  signalOnly: boolean;
  busy: boolean;
  onRequestKit: () => void;
  onChanged: () => void;
  onTechnician: () => void;
  onMaterial: () => void;
  onReceive: (material: TaskMaterial) => void;
  onFinish: () => void;
  onInspect: () => void;
}) {
  const { user } = useAuth();
  const [error, setError] = useState<string | null>(null);

  const start = useMutation({
    meta: { success: 'Serviço iniciado' },
    mutationFn: () => api.post(`/work-orders/tasks/${task.id}/start`),
    onSuccess: () => {
      setError(null);
      onChanged();
    },
    onError: (err) => setError(err instanceof ApiError ? err.message : 'Não foi possível iniciar o serviço. Tente novamente.'),
  });

  const isInspector = user?.role === 'INSPETOR' || user?.role === 'ADMIN';
  // Vale mesmo com a OS encerrada: a peça a retirar não segura o serviço.
  const canReceive = Boolean(user && SHOP_FLOOR_ROLES.includes(user.role));
  const tone =
    task.status === TaskStatus.REJECTED
      ? 'wo-task--danger'
      : task.status === TaskStatus.BLOCKED_BY_MATERIAL
        ? 'wo-task--pending'
      : task.status === TaskStatus.APPROVED || task.status === TaskStatus.DONE
        ? 'wo-task--done'
        : task.status === TaskStatus.IN_PROGRESS || task.status === TaskStatus.IN_INSPECTION
          ? 'wo-task--progress'
          : '';

  const settled = settledStatuses.includes(task.status) || task.status === TaskStatus.CANCELLED;
  const editable = canEdit && !settled;
  // O kit é da falha do evento: aparece no item do evento até ser pedido.
  const eventKit = task.isEventItem ? kit : null;
  const kitPending = eventKit ? eventKit.items.some((i) => !task.materials.some((m) => m.materialCode === i.materialCode)) : false;
  const checked = task.checklist.filter((c) => c.isChecked).length;
  const pct = task.checklist.length ? Math.round((checked / task.checklist.length) * 100) : 0;

  return (
    <article className={`wo-task ${tone}`} id={`task-${task.id}`}>
      <div className="wo-task__head">
        <div className="wo-task__ids">
          <span className="wo-task__code">{task.number}</span>
          {task.isEventItem && <span className="wo-task__kind">serviço do evento</span>}
          <span className="wo-task__spec">{task.specialtyName}</span>
          {task.reopenedCount > 0 && <span className="tp-badge tp-badge--danger">Reaberto {task.reopenedCount}×</span>}
        </div>
        <span className={`tp-badge tp-badge--status ${taskStatusTone(task.status)}`}>{TASK_STATUS_LABELS[task.status]}</span>
      </div>

      <p className="wo-task__title">{task.description}</p>

      <dl className="wo-sheet">
        {task.isEventItem && eventCode && (
          <div className="wo-sheet__row">
            <dt>Evento</dt>
            <dd><span className="wo-sheet__text">Falha registrada no evento <b className="tp-ref">{eventCode}</b></span></dd>
          </div>
        )}
        <div className="wo-sheet__row">
          <dt>Mecânico</dt>
          <dd>
            {task.technicianName ? <span className="wo-sheet__who"><HardHat size={13} aria-hidden /> {task.technicianName}</span> : <span className="tp-muted">a definir</span>}
            {editable && (
              <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm wo-sheet__btn" onClick={onTechnician}>
                {task.technicianName ? 'Trocar' : 'Definir mecânico'}
              </button>
            )}
          </dd>
        </div>
        <div className="wo-sheet__row">
          <dt>Material</dt>
          <dd>
            {task.materials.length > 0 ? (
              <ul className="wo-sheet__mats">
                {task.materials.map((m) => (
                  <li key={m.id}>
                    <span>
                      <span className="tp-mono">{m.materialCode}</span> {m.materialDescription} × {m.quantity.toLocaleString('pt-BR')} {m.unit}
                      {/* O que faltou de uma entrega parcial (só o pedido ainda em aberto traz): quanto do pedido inteiro já saiu. */}
                      {m.partial && (
                        <span className="tp-muted"> · {m.partial.deliveredQty.toLocaleString('pt-BR')} de {m.partial.totalQty.toLocaleString('pt-BR')} {m.partial.deliveredQty === 1 ? 'entregue' : 'entregues'}</span>
                      )}
                    </span>
                    <span className={`tp-badge tp-badge--status ${materialRequestTone(m)}`}>{materialRequestLabel(m)}</span>
                    {canReceive && isAwaitingWithdrawal(m) && (
                      <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" onClick={() => onReceive(m)}>
                        <Check size={13} /> Confirmar recebimento
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            ) : eventKit ? (
              <span className="tp-muted">kit da falha: {eventKit.name} · {eventKit.items.length} {eventKit.items.length === 1 ? 'item' : 'itens'}, ainda não solicitado</span>
            ) : (
              <span className="tp-muted">nenhum pedido</span>
            )}
            {editable && (MATERIAL_REQUEST_ROLES as readonly string[]).includes(user?.role ?? '') && (
              <span className="wo-sheet__acts">
                {kitPending && (
                  <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" disabled={busy} onClick={onRequestKit} title={eventKit?.items.map((i) => `${i.materialCode} ${i.materialDescription} × ${i.quantity} ${i.unit}`).join('\n')}>
                    <Package size={13} /> Solicitar kit da falha
                  </button>
                )}
                <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" onClick={onMaterial}>
                  <Plus size={13} /> Solicitar material
                </button>
              </span>
            )}
          </dd>
        </div>
        <div className="wo-sheet__row">
          <dt>Início</dt>
          <dd>
            {task.startedAt ? (
              <span>{formatDateTime(task.startedAt)}{task.assignedToName ? ` · ${task.assignedToName}` : ''}</span>
            ) : (
              <span className="tp-muted">{task.status === TaskStatus.BLOCKED_BY_MATERIAL ? 'aguardando o material' : signalOnly ? 'começa com o início da atuação' : 'não iniciado'}</span>
            )}
          </dd>
        </div>
        <div className="wo-sheet__row">
          <dt>Conclusão</dt>
          <dd className="wo-sheet__stack">
            {task.finishedAt ? <span>{formatDateTime(task.finishedAt)}</span> : <span className="tp-muted">{task.startedAt ? 'em execução' : '—'}</span>}
            {(task.confirmedFailureCode || task.confirmedCause) && (
              <span>Causa constatada: {task.confirmedFailureLabel ?? task.confirmedCause} {task.confirmedFailureCode && <code className="tp-code">{task.confirmedFailureCode}</code>}</span>
            )}
          </dd>
        </div>
      </dl>

      {task.openMaterialRequests > 0 && (
        <div className="tp-alert tp-alert--warning">
          {task.openMaterialRequests === 1 ? '1 material solicitado ainda não entregue' : `${task.openMaterialRequests} materiais solicitados ainda não entregues`}: o serviço segue quando o Almoxarifado entregar.
        </div>
      )}
      {/* Pedida com saldo: não segura o serviço, só falta quem pediu confirmar o recebimento. */}
      {task.pendingWithdrawals > 0 && (
        <div className="tp-alert tp-alert--info">
          {task.pendingWithdrawals === 1 ? '1 peça a retirar' : `${task.pendingWithdrawals} peças a retirar`}: confirme o recebimento em cada peça.
        </div>
      )}

      {task.checklist.length > 0 && (
        <div className="wo-task__check">
          <div className="wo-task__progress">
            <span className="tp-progress">
              <i className="tp-progress__bar" aria-hidden><b style={{ width: `${pct}%` }} /></i>
              <span className="tp-progress__text">{checked}/{task.checklist.length}</span>
            </span>
            <span className="tp-muted">checklist</span>
          </div>
          {task.checklist.map((item) => (
            <label key={item.id} className={`tp-check${item.isChecked ? ' tp-check--done' : ''}`}>
              <input
                type="checkbox"
                checked={item.isChecked}
                // Marcar item já é executar: antes da atuação, e na OS cancelada, o checklist só se lê.
                disabled={signalOnly || task.status === TaskStatus.CANCELLED}
                onChange={(e) =>
                  api
                    .patch(`/work-orders/checklist/${item.id}`, { isChecked: e.target.checked })
                    .then(onChanged)
                    .catch(() => setError('Não foi possível marcar o item. Tente novamente.'))
                }
              />
              {item.description}
            </label>
          ))}
        </div>
      )}

      {task.lastInspection && (
        <p className={task.lastInspection.result === InspectionResult.REJECTED ? 'tp-error' : 'tp-muted'}>
          Inspeção {task.lastInspection.result === InspectionResult.REJECTED ? 'reprovada' : 'aprovada'}
          {task.lastInspection.inspectorName && (
            <>
              {' '}por <b>{task.lastInspection.inspectorName}</b>
            </>
          )}{' '}
          em{' '}
          {formatDateTime(task.lastInspection.inspectedAt)}
          {task.lastInspection.reasonDescription && ` — ${task.lastInspection.reasonDescription}`}
        </p>
      )}

      {error && <div className="tp-alert tp-alert--danger">{error}</div>}

      <div className="wo-task__foot">
        {task.status === TaskStatus.PENDING && canEdit && !signalOnly && (
          <button type="button" className="tp-btn tp-btn--primary tp-btn--sm" disabled={start.isPending} onClick={() => start.mutate()}>
            {task.reopenedCount > 0 ? 'Reiniciar serviço' : 'Iniciar serviço'}
          </button>
        )}
        {task.status === TaskStatus.IN_PROGRESS && !signalOnly && (
          <button type="button" className="tp-btn tp-btn--primary tp-btn--sm" onClick={onFinish}>
            Concluir serviço
          </button>
        )}
        {(task.status === TaskStatus.DONE || task.status === TaskStatus.IN_INSPECTION) && isInspector && (
          <button type="button" className="tp-btn tp-btn--primary tp-btn--sm" onClick={onInspect}>
            Inspecionar
          </button>
        )}
        {(task.status === TaskStatus.DONE || task.status === TaskStatus.IN_INSPECTION) && !isInspector && (
          <span className="tp-muted" style={{ fontSize: 'var(--tp-text-xs)' }}>aguardando inspetor</span>
        )}
      </div>
    </article>
  );
}

/** Técnico e especialidade do serviço, trocáveis até a conclusão. */
function TechnicianDrawer({ task, onClose, onDone }: { task: TaskRow | null; onClose: () => void; onDone: () => void }) {
  const [specialtyId, setSpecialtyId] = useState('');
  const [technicianId, setTechnicianId] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [seen, setSeen] = useState<string | null>(null);
  // Abre com o que o serviço já tem.
  if (task && seen !== task.id) {
    setSeen(task.id);
    setSpecialtyId(task.specialtyId);
    setTechnicianId(task.technicianId ?? '');
    setError(null);
  }

  const technicians = useQuery({ queryKey: ['technicians', true], queryFn: () => api.get<TechnicianRow[]>('/technicians?onlyActive=true'), enabled: Boolean(task) });
  const specialties = useQuery({
    queryKey: ['specialties'],
    queryFn: () => api.get<{ id: string; code: string; name: string }[]>('/catalog/specialties'),
    enabled: Boolean(task),
  });

  const mutation = useMutation({
    meta: { success: 'Mecânico do serviço salvo' },
    // Só manda o técnico quando ele mudou: salvar só a especialidade não mexe nos mecânicos do serviço
    // (que podem ser vários, definidos na Garagem).
    mutationFn: () =>
      api.patch(`/work-orders/tasks/${task?.id}`, {
        specialtyId,
        ...((technicianId || null) !== (task?.technicianId ?? null) ? { technicianId: technicianId || null } : {}),
      }),
    onSuccess: () => {
      setSeen(null);
      onDone();
    },
    onError: (err) => setError(err instanceof ApiError ? err.message : 'Não foi possível salvar. Tente novamente.'),
  });
  const req = useRequired([{ id: 'tt-spec', label: 'Especialidade', ok: Boolean(specialtyId) }]);

  if (!task) return null;
  // Os da especialidade do serviço primeiro; os outros continuam disponíveis.
  const options = [...(technicians.data ?? [])]
    .sort((a, b) => Number(b.specialtyId === specialtyId) - Number(a.specialtyId === specialtyId) || a.name.localeCompare(b.name, 'pt-BR'))
    .map((t) => ({ id: t.id, label: t.name, hint: `${t.registration} · ${t.specialtyName} · N${t.level}` }));

  return (
    <Drawer
      open
      onClose={() => {
        setSeen(null);
        onClose();
      }}
      eyebrow={`Serviço ${task.number}`}
      title="Mecânico do serviço"
      description={task.description}
      footer={
        <>
          <MissingHint req={req} />
          <button type="button" className="tp-btn tp-btn--ghost" onClick={() => { setSeen(null); onClose(); }}>Cancelar</button>
          <button type="button" className="tp-btn tp-btn--primary" disabled={!req.complete || mutation.isPending} onClick={() => mutation.mutate()}>
            {mutation.isPending ? 'Salvando' : 'Salvar'}
          </button>
        </>
      }
    >
      <div className="tp-field" {...req.mark('tt-spec')}>
        <label className="tp-label" htmlFor="tt-spec">Especialidade <span className="tp-label__required">obrigatório</span></label>
        <select id="tt-spec" className="tp-select" value={specialtyId} onChange={(e) => setSpecialtyId(e.target.value)}>
          {(specialties.data ?? []).map((s) => (
            <option key={s.id} value={s.id}>{s.name}</option>
          ))}
        </select>
      </div>
      <div className="tp-field">
        <label className="tp-label" htmlFor="tt-tech">Mecânico responsável</label>
        <SearchSelect id="tt-tech" value={technicianId} onChange={setTechnicianId} placeholder="Nome ou matrícula" options={options} />
        {technicianId && (
          <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" style={{ justifySelf: 'start' }} onClick={() => setTechnicianId('')}>
            Deixar sem mecânico
          </button>
        )}
      </div>
      {error && <div className="tp-alert tp-alert--danger">{error}</div>}
    </Drawer>
  );
}

/**
 * Pede um material ao Almoxarifado em nome do serviço (RF-23). Quem decide se
 * o serviço espera é o saldo: com saldo segue e a peça fica "a retirar"; sem,
 * o serviço fica aguardando a entrega.
 */
function MaterialDrawer({ task, onClose, onDone }: { task: TaskRow | null; onClose: () => void; onDone: () => void }) {
  const [materialId, setMaterialId] = useState('');
  const [quantity, setQuantity] = useState('1');
  const [error, setError] = useState<string | null>(null);

  const materials = useQuery({ queryKey: ['materials', 'catalog'], queryFn: () => api.get<MaterialOption[]>('/materials/catalog'), enabled: Boolean(task) });

  const reset = () => {
    setMaterialId('');
    setQuantity('1');
    setError(null);
  };
  const mutation = useMutation({
    // O toast segue o que o servidor decidiu: o saldo pode ter mudado entre a escolha e o pedido.
    meta: { success: (d: unknown) => ((d as { blocksTask?: boolean } | undefined)?.blocksTask === false ? 'Material solicitado: o serviço segue, retire a peça no Almoxarifado' : 'Material solicitado: o serviço aguarda a entrega do Almoxarifado') },
    mutationFn: () => api.post<{ blocksTask?: boolean }>('/materials/requests', { workOrderTaskId: task?.id, materialId, quantity: Number(quantity.replace(',', '.')) }),
    onSuccess: () => {
      reset();
      onDone();
    },
    onError: (err) => setError(err instanceof ApiError ? err.message : 'Não foi possível solicitar o material. Tente novamente.'),
  });
  const qty = Number(quantity.replace(',', '.'));
  const req = useRequired([
    { id: 'tm-mat', label: 'Material', ok: Boolean(materialId) },
    { id: 'tm-qty', label: 'Quantidade', ok: qty > 0 },
  ]);

  if (!task) return null;
  const picked = (materials.data ?? []).find((m) => m.id === materialId) ?? null;
  // Saldo livre, a mesma conta do servidor: o saldo menos o que já foi pedido e não saiu.
  const free = picked ? (picked.availableQty ?? picked.stockQty) : 0;
  const hasStock = picked !== null && qty > 0 && free >= qty;

  return (
    <Drawer
      open
      onClose={() => {
        reset();
        onClose();
      }}
      eyebrow={`Serviço ${task.number}`}
      title="Solicitar material"
      description="Com saldo, o serviço segue e a peça fica a retirar no Almoxarifado. Sem saldo, o serviço aguarda a entrega."
      footer={
        <>
          <MissingHint req={req} />
          <button type="button" className="tp-btn tp-btn--ghost" onClick={() => { reset(); onClose(); }}>Cancelar</button>
          <button type="button" className="tp-btn tp-btn--primary" disabled={!req.complete || mutation.isPending} onClick={() => mutation.mutate()}>
            {mutation.isPending ? 'Solicitando' : 'Solicitar ao Almoxarifado'}
          </button>
        </>
      }
    >
      <div className="tp-field" {...req.mark('tm-mat')}>
        <label className="tp-label" htmlFor="tm-mat">Material <span className="tp-label__required">obrigatório</span></label>
        <SearchSelect
          id="tm-mat"
          value={materialId}
          onChange={setMaterialId}
          placeholder="Código, descrição ou referência"
          options={(materials.data ?? []).map((m) => ({ id: m.id, label: `${m.code} — ${m.description}`, hint: [m.manufacturerRef, `saldo ${m.stockQty.toLocaleString('pt-BR')} ${m.unit}`].filter(Boolean).join(' · '), keywords: m.manufacturerRef ?? undefined }))}
        />
      </div>
      <div className="tp-field" {...req.mark('tm-qty')}>
        <label className="tp-label" htmlFor="tm-qty">Quantidade{picked ? ` (${picked.unit})` : ''} <span className="tp-label__required">obrigatório</span></label>
        <input id="tm-qty" className="tp-input" inputMode="decimal" value={quantity} onChange={(e) => setQuantity(e.target.value)} />
      </div>
      {/* Antes de pedir, quem pede já sabe se o serviço segue ou espera. */}
      {picked && (
        <div className={`tp-alert ${hasStock ? 'tp-alert--info' : 'tp-alert--warning'}`}>
          {/* O alerta empilha os filhos: título numa linha, o que acontece na outra. */}
          <b>Saldo livre: {free.toLocaleString('pt-BR')} {picked.unit}</b>
          <span>{hasStock ? 'Tem saldo: o serviço segue e a peça fica a retirar no Almoxarifado.' : 'Sem saldo suficiente: o serviço fica aguardando o material.'}</span>
        </div>
      )}
      {error && <div className="tp-alert tp-alert--danger">{error}</div>}
    </Drawer>
  );
}

/**
 * Peça "a retirar": quem pediu confirma aqui que recebeu. O saldo do
 * Almoxarifado cai nessa hora.
 */
function ReceiptDrawer({
  target,
  onClose,
  onDone,
}: {
  target: { task: TaskRow; material: TaskMaterial } | null;
  onClose: () => void;
  onDone: () => void;
}) {
  const { user } = useAuth();
  const [receivedByName, setReceivedByName] = useState('');
  const [serialNumber, setSerialNumber] = useState('');
  const [error, setError] = useState<string | null>(null);
  const materialId = target?.material.id ?? null;

  // Cada peça aberta começa com o nome de quem está logado.
  useEffect(() => {
    if (!materialId) return;
    setReceivedByName(user?.name ?? '');
    setSerialNumber('');
    setError(null);
  }, [materialId, user?.name]);

  const material = target?.material ?? null;
  const mutation = useMutation({
    meta: { success: (d: unknown) => `Recebimento confirmado: ${(d as MaterialRequestRow | undefined)?.materialDescription ?? 'material'}` },
    mutationFn: () =>
      api.post<MaterialRequestRow>(`/materials/requests/${materialId}/confirm-receipt`, {
        receivedByName: receivedByName.trim(),
        serialNumber: material?.isSerialized ? serialNumber.trim() : undefined,
      }),
    onSuccess: onDone,
    onError: (err) => setError(err instanceof ApiError ? err.message : 'Não foi possível confirmar o recebimento. Tente novamente.'),
  });
  const req = useRequired([
    { id: 'rc-name', label: 'Quem recebeu', ok: receivedByName.trim().length >= 2 },
    ...(material?.isSerialized ? [{ id: 'rc-serial', label: 'Número de série', ok: serialNumber.trim().length > 0 }] : []),
  ]);

  if (!target || !material) return null;

  return (
    <Drawer
      open
      onClose={onClose}
      eyebrow={`Serviço ${target.task.number}`}
      title="Confirmar recebimento"
      description="Quem solicitou a peça confirma que recebeu. Ela sai do saldo do Almoxarifado nessa hora."
      footer={
        <>
          <MissingHint req={req} />
          <button type="button" className="tp-btn tp-btn--ghost" onClick={onClose}>Cancelar</button>
          <button type="button" className="tp-btn tp-btn--primary" disabled={!req.complete || mutation.isPending} onClick={() => mutation.mutate()}>
            {mutation.isPending ? 'Confirmando' : 'Confirmar recebimento'}
          </button>
        </>
      }
    >
      <div className="tp-alert tp-alert--info">
        <b><span className="tp-mono">{material.materialCode}</span> {material.materialDescription}</b>
        <span>Quantidade: {material.quantity.toLocaleString('pt-BR')} {material.unit}</span>
      </div>
      <div className="tp-field" {...req.mark('rc-name')}>
        <label className="tp-label" htmlFor="rc-name">Quem recebeu <span className="tp-label__required">obrigatório</span></label>
        <input id="rc-name" className="tp-input" value={receivedByName} maxLength={120} onChange={(e) => setReceivedByName(e.target.value)} />
      </div>
      {material.isSerialized && (
        <div className="tp-field" {...req.mark('rc-serial')}>
          <label className="tp-label" htmlFor="rc-serial">Número de série <span className="tp-label__required">obrigatório</span></label>
          <input id="rc-serial" className="tp-input tp-mono" value={serialNumber} maxLength={64} onChange={(e) => setSerialNumber(e.target.value)} />
          <span className="tp-help">Material controlado por número de série: informe o número da peça recebida.</span>
        </div>
      )}
      {error && <div className="tp-alert tp-alert--danger">{error}</div>}
    </Drawer>
  );
}

function AddTaskDrawer({ open, workOrderId, onClose, onDone }: { open: boolean; workOrderId: string; onClose: () => void; onDone: () => void }) {
  const [description, setDescription] = useState('');
  const [specialtyId, setSpecialtyId] = useState('');
  const [technicianId, setTechnicianId] = useState('');
  const [checklist, setChecklist] = useState('');
  const technicians = useQuery({ queryKey: ['technicians', true], queryFn: () => api.get<TechnicianRow[]>('/technicians?onlyActive=true'), enabled: open });
  const [error, setError] = useState<string | null>(null);

  const specialties = useQuery({
    queryKey: ['specialties'],
    queryFn: () => api.get<{ id: string; code: string; name: string }[]>('/catalog/specialties'),
    enabled: open,
  });

  const mutation = useMutation({
    mutationFn: () =>
      api.post(`/work-orders/${workOrderId}/tasks`, {
        specialtyId,
        technicianId: technicianId || undefined,
        description,
        checklist: checklist
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean)
          .map((d) => ({ description: d })),
      }),
    onSuccess: () => {
      setDescription('');
      setChecklist('');
      setError(null);
      onDone();
    },
    onError: (err) => setError(err instanceof ApiError ? err.message : 'Não foi possível adicionar o serviço. Tente novamente.'),
  });
  const req = useRequired([
    { id: 'at-spec', label: 'Especialidade', ok: Boolean(specialtyId) },
    { id: 'at-desc', label: 'Serviço a executar', ok: description.trim().length >= 3 },
  ]);

  return (
    <Drawer
      open={open}
      onClose={onClose}
      eyebrow="Novo serviço"
      title="Adicionar serviço"
      description="O mesmo modelo do serviço do evento: especialidade, mecânico e o que fazer. O material se solicita no cartão do serviço."
      footer={
        <>
          <MissingHint req={req} />
          <button type="button" className="tp-btn tp-btn--ghost" onClick={onClose}>Cancelar</button>
          <button
            type="button"
            className="tp-btn tp-btn--primary"
            disabled={!req.complete || mutation.isPending}
            onClick={() => mutation.mutate()}
          >
            {mutation.isPending ? 'Adicionando' : 'Adicionar serviço'}
          </button>
        </>
      }
    >
      <div className="tp-field" {...req.mark('at-spec')}>
        <label className="tp-label" htmlFor="at-spec">Especialidade <span className="tp-label__required">obrigatório</span></label>
        <select id="at-spec" className="tp-select" value={specialtyId} onChange={(e) => setSpecialtyId(e.target.value)}>
          <option value="">Selecione</option>
          {(specialties.data ?? []).map((s) => (
            <option key={s.id} value={s.id}>{s.name}</option>
          ))}
        </select>
      </div>
      <div className="tp-field">
        <label className="tp-label" htmlFor="at-tech">Mecânico responsável</label>
        <SearchSelect id="at-tech" value={technicianId} onChange={setTechnicianId} placeholder="Nome ou matrícula (opcional)"
          options={(technicians.data ?? []).filter((t) => !specialtyId || t.specialtyId === specialtyId).map((t) => ({ id: t.id, label: t.name, hint: `${t.registration} · ${t.specialtyName} · N${t.level}` }))} />
      </div>
      <div className="tp-field" {...req.mark('at-desc')}>
        <label className="tp-label" htmlFor="at-desc">Serviço a executar <span className="tp-label__required">obrigatório</span></label>
        <input id="at-desc" className="tp-input" value={description} onChange={(e) => setDescription(e.target.value)} />
      </div>
      <div className="tp-field">
        <label className="tp-label" htmlFor="at-check">Checklist <span className="tp-label__hint">um item por linha</span></label>
        <textarea id="at-check" className="tp-textarea" rows={5} value={checklist} onChange={(e) => setChecklist(e.target.value)} placeholder={'Despressurizar o sistema\nSubstituir o componente\nTeste de estanqueidade'} />
      </div>
      {error && <div className="tp-alert tp-alert--danger">{error}</div>}
    </Drawer>
  );
}

function FinishTaskDrawer({
  task,
  alleged,
  onClose,
  onDone,
}: {
  task: TaskRow | null;
  /** O código alegado no evento: o serviço da falha (S01) já abre com ele, e o Líder ajusta se preciso. */
  alleged: WorkOrderDetail['eventFailure'];
  onClose: () => void;
  onDone: () => void;
}) {
  const [causeId, setCauseId] = useState('');
  const [code, setCode] = useState<FailureCodeValue>(EMPTY_FAILURE_CODE);
  const startFrom = task?.code === 'S01' && alleged?.subsystemCode ? alleged : null;
  const [prefilled, setPrefilled] = useState<string | null>(null);
  if (task && startFrom && prefilled !== task.id) {
    setPrefilled(task.id);
    setCode({ failureModeCode: startFrom.failureModeCode ?? '', subsystemCode: startFrom.subsystemCode ?? '', position: '' });
  }
  const [foundCode, setFoundCode] = useState('');
  const [error, setError] = useState<string | null>(null);

  // Defeito constatado da tabela da Transppass para o sistema escolhido (o mesmo do painel da Garagem).
  const systemCode = subsystemByCode(code.subsystemCode)?.systemCode ?? '';
  const found = useQuery({
    queryKey: ['catalog', 'found-defects', systemCode],
    queryFn: () => api.get<FoundDefectOptions>(`/catalog/found-defects?system=${systemCode}`),
    enabled: Boolean(task) && Boolean(systemCode),
    staleTime: 5 * 60_000,
  });
  const foundList = found.data?.all ?? [];
  const hasFound = foundList.length > 0;

  const catalog = useQuery({
    queryKey: ['catalog', 'items', 'for-cause'],
    queryFn: () => api.get<Paginated<FailureCatalogItem>>('/catalog/items?perPage=100'),
    enabled: Boolean(task),
  });

  const mutation = useMutation({
    meta: { success: 'Serviço concluído — vai para a inspeção' },
    mutationFn: () =>
      api.post(`/work-orders/tasks/${task?.id}/finish`, {
        confirmedCatalogItemId: causeId || undefined,
        ...toCodeFields(code, 'confirmed'),
        ...(hasFound && foundCode ? { confirmedFoundCode: foundCode } : {}),
      }),
    onSuccess: () => {
      setCauseId('');
      setCode(EMPTY_FAILURE_CODE);
      setFoundCode('');
      setError(null);
      onDone();
    },
    onError: (err) => setError(err instanceof ApiError ? err.message : 'Não foi possível concluir o serviço. Tente novamente.'),
  });
  // A causa vale pelo código composto ou pelo atalho do catálogo.
  // Com a tabela do sistema, o defeito constatado é dela (o modo de falha fica opcional); sem ela, o código composto.
  const req = useRequired([
    { id: 'ft-search', label: 'Sistema e falha', ok: Boolean(causeId || (code.subsystemCode && (code.failureModeCode || hasFound))) },
    ...(hasFound && !causeId ? [{ id: 'ft-found', label: 'Defeito constatado', ok: Boolean(foundCode) }] : []),
  ]);

  if (!task) return null;
  const pending = task.checklist.filter((c) => !c.isChecked).length;

  return (
    <Drawer
      open
      onClose={onClose}
      eyebrow={`Serviço ${task.number} · ${task.specialtyName}`}
      title="Concluir serviço"
      description={task.description}
      footer={
        <>
          <MissingHint req={req} />
          <button type="button" className="tp-btn tp-btn--ghost" onClick={onClose}>Cancelar</button>
          <button type="button" className="tp-btn tp-btn--primary" disabled={!req.complete || pending > 0 || mutation.isPending} onClick={() => mutation.mutate()}>
            {mutation.isPending ? 'Concluindo' : 'Concluir'}
          </button>
        </>
      }
    >
      {pending > 0 && (
        <div className="tp-alert tp-alert--warning">{plural(pending, 'Falta', 'Faltam')} {pending} {plural(pending, 'item', 'itens')} do checklist. Marque todos antes de concluir.</div>
      )}
      <div className="tp-stack">
        <h3>Defeito constatado <span className="tp-label__hint">da lista</span></h3>
        <FailureCodePicker value={code} onChange={(v) => { setCode(v); if (subsystemByCode(v.subsystemCode)?.systemCode !== systemCode) setFoundCode(''); }} idPrefix="ft" missing={req.isMissing('ft-search')} label="Sistema e falha" />
        {hasFound && (
          <label className="tp-field" {...req.mark('ft-found')}>
            <span className="tp-label">
              Defeito constatado <span className="tp-label__required">obrigatório</span>
            </span>
            <select id="ft-found" className="tp-select" value={foundCode} onChange={(e) => setFoundCode(e.target.value)}>
              <option value="">Selecione</option>
              <optgroup label="Mais comuns">
                {(found.data?.top ?? []).map((f) => (
                  <option key={`top-${f.code}`} value={f.code}>{f.name}</option>
                ))}
              </optgroup>
              <optgroup label="Todos do sistema">
                {foundList.map((f) => (
                  <option key={f.code} value={f.code}>{f.name}</option>
                ))}
              </optgroup>
            </select>
          </label>
        )}
        <label className="tp-field">
          <span className="tp-label">Ou um atalho do catálogo</span>
          <select id="ft-cause" className="tp-select" value={causeId} onChange={(e) => { setCauseId(e.target.value); const item = (catalog.data?.data ?? []).find((i) => i.id === e.target.value); if (item?.failureModeCode && item.subsystemCode) setCode({ failureModeCode: item.failureModeCode, subsystemCode: item.subsystemCode, position: '' }); }}>
            <option value="">—</option>
            {(catalog.data?.data ?? []).map((item) => (
              <option key={item.id} value={item.id}>{item.code} — {item.description}</option>
            ))}
          </select>
        </label>
      </div>
      {error && <div className="tp-alert tp-alert--danger">{error}</div>}
    </Drawer>
  );
}

function InspectionDrawer({ task, onClose, onDone }: { task: TaskRow | null; onClose: () => void; onDone: () => void }) {
  const [result, setResult] = useState<InspectionResult>(InspectionResult.APPROVED);
  const [reasonCodeId, setReasonCodeId] = useState('');
  const [note, setNote] = useState('');
  const [error, setError] = useState<string | null>(null);

  const reasons = useQuery({
    queryKey: ['reason-codes', ReasonCodeList.INSPECTION_REJECTION],
    queryFn: () => api.get<ReasonCode[]>(`/catalog/reason-codes?list=${ReasonCodeList.INSPECTION_REJECTION}`),
    enabled: Boolean(task) && result === InspectionResult.REJECTED,
  });

  const mutation = useMutation({
    mutationFn: () =>
      api.post(`/work-orders/tasks/${task?.id}/inspect`, {
        result,
        reasonCodeId: reasonCodeId || undefined,
        note: note || undefined,
        measurements: [],
      }),
    onSuccess: () => {
      setResult(InspectionResult.APPROVED);
      setReasonCodeId('');
      setNote('');
      setError(null);
      onDone();
    },
    onError: (err) => setError(err instanceof ApiError ? err.message : 'Não foi possível registrar a inspeção. Tente novamente.'),
  });
  // O motivo só conta quando a inspeção reprova.
  const req = useRequired([
    { id: 'in-reason', label: 'Motivo da reprovação', ok: result !== InspectionResult.REJECTED || Boolean(reasonCodeId) },
  ]);

  if (!task) return null;

  return (
    <Drawer
      open
      onClose={onClose}
      eyebrow={`Serviço ${task.number} · ${task.specialtyName}`}
      title="Inspeção"
      description={task.description}
      footer={
        <>
          <MissingHint req={req} />
          <button type="button" className="tp-btn tp-btn--ghost" onClick={onClose}>Cancelar</button>
          <button
            type="button"
            className={`tp-btn ${result === InspectionResult.REJECTED ? 'tp-btn--danger' : 'tp-btn--primary'}`}
            disabled={!req.complete || mutation.isPending}
            onClick={() => mutation.mutate()}
          >
            {result === InspectionResult.REJECTED ? 'Reprovar e reabrir' : 'Aprovar'}
          </button>
        </>
      }
    >
      {task.confirmedCause && (
        <dl className="tp-facts">
          <div className="is-full">
            <dt>Causa constatada pelo mecânico</dt>
            <dd>{task.confirmedCause}</dd>
          </div>
        </dl>
      )}
      <div className="tp-stack">
        <h3>Resultado</h3>
        <div className="tp-segmented tp-segmented--wide" role="radiogroup" aria-label="Resultado da inspeção">
          <button type="button" role="radio" aria-checked={result === InspectionResult.APPROVED} className={`tp-segmented__item${result === InspectionResult.APPROVED ? ' is-active' : ''}`} onClick={() => setResult(InspectionResult.APPROVED)}>
            Aprovar
          </button>
          <button type="button" role="radio" aria-checked={result === InspectionResult.REJECTED} className={`tp-segmented__item${result === InspectionResult.REJECTED ? ' is-active' : ''}`} onClick={() => setResult(InspectionResult.REJECTED)}>
            Reprovar
          </button>
        </div>
        <span className="tp-help">Reprovar reabre o serviço sozinho e conta no retrabalho.</span>
      </div>
      {result === InspectionResult.REJECTED && (
        <div className="tp-field" {...req.mark('in-reason')}>
          <label className="tp-label" htmlFor="in-reason">Motivo da reprovação <span className="tp-label__required">obrigatório</span></label>
          <select id="in-reason" className="tp-select" value={reasonCodeId} onChange={(e) => setReasonCodeId(e.target.value)}>
            <option value="">Selecione</option>
            {(reasons.data ?? []).map((r) => (
              <option key={r.id} value={r.id}>{r.code} — {r.description}</option>
            ))}
          </select>
        </div>
      )}
      <div className="tp-field">
        <label className="tp-label" htmlFor="in-note">Observação</label>
        <textarea id="in-note" className="tp-textarea" rows={3} value={note} onChange={(e) => setNote(e.target.value)} />
      </div>
      {error && <div className="tp-alert tp-alert--danger">{error}</div>}
    </Drawer>
  );
}

/** RN-03 — a previsão de conclusão é obrigatória e pode ser ajustada; cada ajuste notifica os interessados (RF-09). */
function EstimateDrawer({ open, workOrder, onClose, onDone }: { open: boolean; workOrder: WorkOrderDetail; onClose: () => void; onDone: () => void }) {
  const [value, setValue] = useState(() => (workOrder.estimatedCompletionAt ? toLocalInput(new Date(workOrder.estimatedCompletionAt)) : ''));
  const [error, setError] = useState<string | null>(null);
  const mutation = useMutation({
    meta: { success: 'Previsão da OS atualizada' },
    mutationFn: () => api.patch(`/work-orders/${workOrder.id}/estimate`, { estimatedCompletionAt: new Date(value).toISOString() }),
    onSuccess: () => { setError(null); onDone(); },
    onError: (err) => setError(err instanceof ApiError ? err.message : 'Não foi possível ajustar a previsão. Tente novamente.'),
  });
  const req = useRequired([{ id: 'es-when', label: 'Nova previsão', ok: Boolean(value) }]);
  const carLabel = useCarLabel();
  return (
    <Drawer
      open={open}
      onClose={onClose}
      eyebrow={`${workOrder.code} · carro ${carLabel(workOrder.vehicleCode)}`}
      title="Ajustar previsão de conclusão"
      description="O Plantão e o CCO recebem a nova previsão na hora."
      footer={
        <>
          <MissingHint req={req} />
          <button type="button" className="tp-btn tp-btn--ghost" onClick={onClose}>Cancelar</button>
          <button type="button" className="tp-btn tp-btn--primary" disabled={!req.complete || mutation.isPending} onClick={() => mutation.mutate()}>
            {mutation.isPending ? 'Salvando' : 'Salvar previsão'}
          </button>
        </>
      }
    >
      <div className="tp-stack">
        <dl className="tp-facts">
          <div><dt>Previsão atual</dt><dd>{workOrder.estimatedCompletionAt ? formatDateTime(workOrder.estimatedCompletionAt) : '—'}</dd></div>
          {!workOrder.isManual && <div><dt>Relógio</dt><dd>{formatMinutes(workOrder.downtimeMinutes)}</dd></div>}
        </dl>
        <label className="tp-field" {...req.mark('es-when')}>
          <span className="tp-label">Nova previsão <span className="tp-label__required">obrigatório</span></span>
          <input id="es-when" className="tp-input" type="datetime-local" value={value} onChange={(e) => setValue(e.target.value)} />
        </label>
        {error && <p className="tp-error">{error}</p>}
      </div>
    </Drawer>
  );
}

/**
 * Início da atuação na OS que só sinalizava o serviço. Dois caminhos, e o
 * estado do carro diz qual vale: com outra OS já segurando o carro (a do
 * evento em andamento, por exemplo), os serviços se juntam a ela; sem nenhuma,
 * a OS entra na fila da oficina atrás de toda quebra (RN-03). Em nenhum dos
 * dois o carro passa a contar como parado por esta OS.
 */
function StartDrawer({ open, workOrder, target, onClose, onEntered, onMerged, onRefused }: { open: boolean; workOrder: WorkOrderDetail; target: { id: string; code: string; eventCode: string | null } | null; onClose: () => void; onEntered: () => void; onMerged: (merged: WorkOrderDetail) => void; onRefused: () => void }) {
  const holding = workOrder.entry?.activeWorkOrder ?? null;
  const [mode, setMode] = useState<'join' | 'new'>(target ? 'join' : 'new');
  const [when, setWhen] = useState('');
  const [error, setError] = useState<string | null>(null);
  // Cada abertura começa limpa: a previsão digitada antes pode já ter ficado no passado.
  useEffect(() => {
    if (!open) return;
    setMode(target ? 'join' : 'new');
    setWhen('');
    setError(null);
  }, [open, target]);

  const joining = mode === 'join';
  const whenDate = when ? new Date(when) : null;
  const whenError = whenDate && (Number.isNaN(whenDate.getTime()) || whenDate.getTime() <= Date.now()) ? 'A previsão precisa ser depois de agora.' : null;
  const req = useRequired(joining ? [] : [{ id: 'en-when', label: 'Previsão de conclusão', ok: Boolean(when) && !whenError }]);
  const carLabel = useCarLabel();

  const refuse = (err: unknown, fallback: string) => {
    setError(err instanceof ApiError ? err.message : fallback);
    // A recusa quase sempre é o estado do carro que mudou: a OS recarrega e mostra o motivo atual.
    onRefused();
  };
  const enter = useMutation({
    meta: { success: `${workOrder.code}: atuação iniciada, OS na fila da garagem` },
    mutationFn: () => api.post<WorkOrderDetail>(`/work-orders/${workOrder.id}/enter`, { estimatedCompletionAt: new Date(when).toISOString() }),
    onSuccess: () => { setError(null); onEntered(); },
    onError: (err) => refuse(err, 'Não foi possível iniciar a atuação. Tente novamente.'),
  });
  const merge = useMutation({
    meta: { success: target ? `Serviços levados para a ${target.code}` : 'Serviços levados para a OS em andamento' },
    mutationFn: () => api.post<WorkOrderDetail>(`/work-orders/${workOrder.id}/merge`),
    onSuccess: (merged) => { setError(null); onMerged(merged); },
    onError: (err) => refuse(err, 'Não foi possível levar os serviços para a outra OS. Tente novamente.'),
  });
  const pending = enter.isPending || merge.isPending;

  return (
    <Drawer
      open={open}
      onClose={onClose}
      eyebrow={`${workOrder.code} · carro ${carLabel(workOrder.vehicleCode)}`}
      title="Iniciar atuação"
      description="Junte esta OS ao atendimento que já está com o carro, ou ponha a OS na fila da garagem."
      footer={
        <>
          <MissingHint req={req} />
          <button type="button" className="tp-btn tp-btn--ghost" onClick={onClose}>Voltar</button>
          {joining ? (
            <button type="button" className="tp-btn tp-btn--primary" disabled={!target || pending} onClick={() => merge.mutate()}>
              {merge.isPending ? 'Levando os serviços' : target ? `Juntar à ${target.code}` : 'Juntar'}
            </button>
          ) : (
            <button type="button" className="tp-btn tp-btn--primary" disabled={Boolean(holding) || !req.complete || pending} onClick={() => enter.mutate()}>
              {enter.isPending ? 'Iniciando' : 'Iniciar atuação'}
            </button>
          )}
        </>
      }
    >
      <div className="tp-field">
        <span className="tp-label" id="st-mode">Como a oficina vai atuar</span>
        <div className="tp-segmented tp-segmented--wide" role="radiogroup" aria-labelledby="st-mode">
          <button type="button" role="radio" aria-checked={joining} className={`tp-segmented__item${joining ? ' is-active' : ''}`} disabled={!target} onClick={() => setMode('join')}>
            <Combine size={14} aria-hidden /> Juntar ao atendimento em andamento
          </button>
          <button type="button" role="radio" aria-checked={!joining} className={`tp-segmented__item${!joining ? ' is-active' : ''}`} disabled={Boolean(holding)} onClick={() => setMode('new')}>
            <LogIn size={14} aria-hidden /> Nova entrada na fila
          </button>
        </div>
        {/* A opção apagada diz por quê: o estado do carro decide, não a preferência. */}
        <span className="tp-help">
          {holding
            ? `O carro já tem a ${holding.code}${target?.eventCode ? ` (evento ${target.eventCode})` : ''} em atuação: esta OS se junta a ela.`
            : 'O carro não tem atendimento em andamento: a OS entra na fila da garagem.'}
        </span>
      </div>

      {joining ? (
        target && (
          <p>
            Os serviços desta OS passam para a {target.code}, que já está com o carro em manutenção, e seguem com a
            numeração dela. Esta OS fica encerrada como incorporada.
          </p>
        )
      ) : (
        <>
          <div className="tp-field" {...req.mark('en-when')}>
            <label className="tp-label" htmlFor="en-when">Previsão de conclusão <span className="tp-label__required">obrigatório</span></label>
            <input id="en-when" className="tp-input" type="datetime-local" value={when} min={toLocalInput(new Date())} onChange={(e) => setWhen(e.target.value)} />
            {/* Atalhos preenchem o campo; não são opção exclusiva, por isso botões e não segmentado. */}
            <div className="tp-row" role="group" aria-label="Atalhos da previsão">
              {QUICK_HOURS.map((h) => (
                <button key={h} type="button" className="tp-btn tp-btn--secondary tp-btn--sm" onClick={() => setWhen(toLocalInput(new Date(Date.now() + h * 3_600_000)))}>
                  Em {h} h
                </button>
              ))}
            </div>
            {whenError ? (
              <span className="tp-error">{whenError}</span>
            ) : (
              <span className="tp-help">O Plantão e o CCO acompanham o carro por esta previsão. Dá para ajustar depois, na OS.</span>
            )}
          </div>
        </>
      )}
      {error && <div className="tp-alert tp-alert--danger" role="alert">{error}</div>}
    </Drawer>
  );
}

/**
 * Só a OS que ainda aguarda entrada é cancelada: o carro nunca parou por ela,
 * então não há relógio, fila nem estado do carro a desfazer.
 */
function CancelDrawer({ open, workOrder, onClose, onDone, onRefused }: { open: boolean; workOrder: WorkOrderDetail; onClose: () => void; onDone: () => void; onRefused: () => void }) {
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!open) return;
    setReason('');
    setError(null);
  }, [open]);

  const text = reason.trim();
  const req = useRequired([{ id: 'ca-reason', label: 'Motivo', ok: text.length >= 3 && text.length <= 300 }]);
  const carLabel = useCarLabel();

  const mutation = useMutation({
    meta: { success: `${workOrder.code} cancelada` },
    mutationFn: () => api.post<WorkOrderDetail>(`/work-orders/${workOrder.id}/cancel`, { reason: text }),
    onSuccess: () => { setError(null); onDone(); },
    onError: (err) => {
      setError(err instanceof ApiError ? err.message : 'Não foi possível cancelar a OS. Tente novamente.');
      onRefused();
    },
  });

  return (
    <Drawer
      open={open}
      onClose={onClose}
      eyebrow={`${workOrder.code} · carro ${carLabel(workOrder.vehicleCode)}`}
      title="Cancelar OS"
      description="A OS sai da lista sem nunca ter parado o carro. Os pedidos de material dela são cancelados junto."
      footer={
        <>
          <MissingHint req={req} />
          <button type="button" className="tp-btn tp-btn--secondary" onClick={onClose}>Voltar</button>
          <button type="button" className="tp-btn tp-btn--danger" disabled={!req.complete || mutation.isPending} onClick={() => mutation.mutate()}>
            {mutation.isPending ? 'Cancelando' : 'Cancelar OS'}
          </button>
        </>
      }
    >
      <div className="tp-field" {...req.mark('ca-reason')}>
        <label className="tp-label" htmlFor="ca-reason">Motivo <span className="tp-label__required">obrigatório</span></label>
        <textarea id="ca-reason" className="tp-textarea" rows={4} maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Ex.: o serviço foi feito em outra parada" />
        <span className="tp-help">De 3 a 300 caracteres. Fica registrado na OS.</span>
      </div>
      {error && <div className="tp-alert tp-alert--danger" role="alert">{error}</div>}
    </Drawer>
  );
}

/** RF-21 / RN-07 — avaria vista na limpeza vira backlog do carro para a próxima parada. */
