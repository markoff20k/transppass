import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Info } from 'lucide-react';
import {
  WORK_ORDER_TYPE_LABELS,
  WorkOrderType,
  type Paginated,
  type Vehicle,
  type WorkOrderDetail,
  type WorkOrderOpeningCheck,
} from '@app/shared';
import { api, ApiError } from '@/lib/api-client';
import { useRequired } from '@/lib/required';
import { Drawer } from '@/components/ui/drawer';
import { MissingHint } from '@/components/ui/missing-hint';
import { SearchSelect, type SearchOption } from '@/components/ui/search-select';
import { VehiclePicker, type PickerVehicle } from '@/components/ui/vehicle-picker';
import { useOfficeStatus } from '@/components/garage/use-office-status';

const TYPES = [WorkOrderType.CORRECTIVE, WorkOrderType.PREVENTIVE] as const;
/** Os limites do serviço digitado, os mesmos da API. */
const SERVICE_MIN = 3;
const SERVICE_MAX = 500;

/**
 * "Nova OS": a OS aberta à mão, sem evento e sem parada programada. Ela só
 * sinaliza um serviço: o carro continua rodando e nunca conta como parado por
 * ela, nem depois da atuação (pode estar no estacionamento). Quem decide a hora
 * de executar é a oficina, em "Iniciar atuação", na própria OS. Por isso o
 * carro já ter outra OS não impede nada.
 *
 * Com `vehicle`, o carro vem escolhido e travado (página do carro).
 */
export function NewWorkOrderDrawer({
  open,
  vehicle,
  onClose,
}: {
  open: boolean;
  vehicle?: PickerVehicle;
  onClose: () => void;
}) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const office = useOfficeStatus();
  const [type, setType] = useState<WorkOrderType>(WorkOrderType.CORRECTIVE);
  const [vehicleId, setVehicleId] = useState(vehicle?.id ?? '');
  const [taskId, setTaskId] = useState('');
  const [description, setDescription] = useState('');
  const [error, setError] = useState<string | null>(null);

  // Cada abertura começa limpa: o que ficou de uma OS anterior não vaza para a próxima.
  const fixedId = vehicle?.id ?? '';
  useEffect(() => {
    if (!open) return;
    setType(WorkOrderType.CORRECTIVE);
    setVehicleId(fixedId);
    setTaskId('');
    setDescription('');
    setError(null);
  }, [open, fixedId]);

  // Painel fechado no meio do envio: a OS abre do mesmo jeito, mas a tela não sai de onde o usuário foi.
  const openRef = useRef(open);
  useEffect(() => {
    openRef.current = open;
  }, [open]);

  const vehicles = useQuery({
    queryKey: ['vehicles', 'select'],
    queryFn: () => api.get<Paginated<Vehicle>>('/vehicles?perPage=500'),
    enabled: open && !vehicle,
  });

  // O que o carro já tem e as tarefas do plano dele: a tela avisa antes de o formulário ser enviado.
  const check = useQuery({
    queryKey: ['work-orders', 'opening', vehicleId],
    queryFn: () => api.get<WorkOrderOpeningCheck>(`/work-orders/opening/${vehicleId}`),
    enabled: open && Boolean(vehicleId),
    staleTime: 0,
    gcTime: 0,
  });
  const state = check.data && check.data.vehicleId === vehicleId ? check.data : null;
  const preventive = type === WorkOrderType.PREVENTIVE;
  const blocker = state?.blocker ?? null;
  const checking = Boolean(vehicleId) && check.isPending && !check.isError;
  const openWorkOrders = state?.openWorkOrders ?? [];

  // As tarefas cadastradas no plano do carro (Planos) são a sugestão; o que for digitado fora delas vale como está.
  const tasks = state?.tasks;
  const taskOptions = useMemo<SearchOption[]>(
    () =>
      (tasks ?? []).map((t) => ({
        id: t.id,
        label: t.equipmentCondition ? `${t.description} (${t.equipmentCondition})` : t.description,
        hint: [t.section, t.specialtyName].filter(Boolean).join(' · ') || undefined,
        keywords: t.code,
      })),
    [tasks],
  );
  const task = tasks?.find((t) => t.id === taskId) ?? null;
  // Trocou o carro e o plano dele não tem a tarefa escolhida: a escolha cai, em vez de seguir escondida.
  useEffect(() => {
    if (tasks && taskId && !tasks.some((t) => t.id === taskId)) setTaskId('');
  }, [tasks, taskId]);

  const typed = task ? '' : description.trim();
  const typedError =
    typed && typed.length < SERVICE_MIN
      ? `Descreva o serviço com pelo menos ${SERVICE_MIN} letras.`
      : typed.length > SERVICE_MAX
        ? `O serviço cabe em até ${SERVICE_MAX} letras: aqui tem ${typed.length}.`
        : null;

  const req = useRequired([
    { id: 'no-vehicle', label: 'Carro', ok: Boolean(vehicleId) },
    { id: 'no-task', label: 'Serviço a executar (Tarefa)', ok: Boolean(task) || (Boolean(typed) && !typedError) },
  ]);

  const mutation = useMutation({
    // O erro aparece dentro do painel, junto do formulário: o toast repetiria a mesma frase.
    meta: {
      success: (d) => `${(d as WorkOrderDetail).code} aberta: aguardando a atuação da oficina`,
      silentError: true,
    },
    mutationFn: () =>
      api.post<WorkOrderDetail>('/work-orders', {
        vehicleId,
        type,
        ...(task ? { maintenanceTaskId: task.id } : { description: typed }),
      }),
    onSuccess: (created) => {
      setError(null);
      void queryClient.invalidateQueries({ queryKey: ['work-orders'] });
      void queryClient.invalidateQueries({ queryKey: ['work-order'] });
      void queryClient.invalidateQueries({ queryKey: ['vehicle', 'overview'] });
      void queryClient.invalidateQueries({ queryKey: ['fleet-panel'] });
      void queryClient.invalidateQueries({ queryKey: ['dashboard'] });
      if (!openRef.current) return;
      onClose();
      navigate(`/os/${created.id}`);
    },
    onError: (err) => {
      setError(err instanceof ApiError ? err.message : 'Não foi possível abrir a OS. Tente de novo.');
      // A recusa quase sempre é o estado do carro que mudou: a consulta mostra o motivo atual.
      void check.refetch();
    },
  });

  const pickerVehicles: PickerVehicle[] = vehicle ? [vehicle] : vehicles.data?.data ?? [];

  return (
    <Drawer
      open={open}
      onClose={onClose}
      eyebrow="Nova OS"
      title="Abrir ordem de serviço"
      description="Para sinalizar um serviço sem evento nem parada programada. A OS aberta à mão não conta o carro como parado: ele segue disponível, e a oficina inicia a atuação quando for executar."
      footer={
        <>
          <MissingHint req={req} />
          <button type="button" className="tp-btn tp-btn--ghost" onClick={onClose}>
            Cancelar
          </button>
          <button
            type="button"
            className="tp-btn tp-btn--primary"
            disabled={!req.complete || checking || Boolean(blocker) || mutation.isPending}
            onClick={() => mutation.mutate()}
          >
            {mutation.isPending ? 'Abrindo…' : 'Abrir OS'}
          </button>
        </>
      }
    >
      <div className="tp-field">
        <span className="tp-label" id="no-type-label">Tipo de OS</span>
        <div className="tp-segmented tp-segmented--wide" role="radiogroup" aria-labelledby="no-type-label">
          {TYPES.map((t) => (
            <button
              key={t}
              type="button"
              role="radio"
              aria-checked={type === t}
              className={`tp-segmented__item${type === t ? ' is-active' : ''}`}
              onClick={() => {
                setType(t);
                setError(null);
              }}
            >
              {WORK_ORDER_TYPE_LABELS[t]}
            </button>
          ))}
        </div>
        {preventive ? (
          <p className="tp-note tp-note--warning">
            <AlertTriangle size={14} aria-hidden />
            <span>
              Preventiva avulsa, fora do plano: não leva o kit do pacote nem conta na aderência. A do plano entra pela
              tela <Link to="/preventiva" onClick={onClose}>Preventiva</Link>.
            </span>
          </p>
        ) : (
          <p className="tp-note">
            <Info size={14} aria-hidden />
            <span>
              Sem evento, esta OS não conta como falha no MKBF. Quebra em operação se registra
              em <Link to="/eventos" onClick={onClose}>Eventos</Link>.
            </span>
          </p>
        )}
      </div>

      <div className="tp-field" {...req.mark('no-vehicle')}>
        <label className="tp-label" htmlFor="no-vehicle">
          Carro <span className="tp-label__required">obrigatório</span>
        </label>
        <VehiclePicker
          id="no-vehicle"
          value={vehicleId}
          onChange={(id) => {
            setVehicleId(id);
            setError(null);
          }}
          vehicles={pickerVehicles}
          disabled={Boolean(vehicle)}
        />
        {checking && <span className="tp-help">Conferindo o carro…</span>}
        {check.isError && (
          <>
            <span className="tp-error">Não foi possível conferir o carro nem carregar as tarefas do cadastro.</span>
            <div className="tp-row">
              <button type="button" className="tp-btn tp-btn--secondary tp-btn--sm" onClick={() => void check.refetch()}>
                Tentar de novo
              </button>
            </div>
          </>
        )}
        {/* O carro já ter OS não trava a abertura: é só para ninguém sinalizar o mesmo serviço duas vezes. */}
        {!blocker && openWorkOrders.length > 0 && (
          <div className="tp-note tp-note--warning">
            <AlertTriangle size={14} aria-hidden />
            <div>
              <span>
                {openWorkOrders.length === 1
                  ? 'Este carro já tem uma OS em aberto. Dá para abrir esta mesmo assim.'
                  : `Este carro já tem ${openWorkOrders.length} OS em aberto. Dá para abrir esta mesmo assim.`}
              </span>
              <ul className="tp-note__list">
                {openWorkOrders.map((w) => (
                  <li key={w.id}>
                    <Link to={`/os/${w.id}`} className="tp-ref" onClick={onClose}>{w.code}</Link>
                    {' · '}
                    {office(w.id, w.status).label}
                    {w.reason ? ` · ${w.reason}` : ''}
                  </li>
                ))}
              </ul>
            </div>
          </div>
        )}
        {!blocker && preventive && state?.scheduledPreventive && (
          <p className="tp-note tp-note--warning">
            <AlertTriangle size={14} aria-hidden />
            <span>
              {state.scheduledPreventive}. <Link to="/preventiva" onClick={onClose}>Ir para Preventiva</Link>
            </span>
          </p>
        )}
      </div>
      {blocker && (
        <div className="tp-alert tp-alert--danger" role="alert">
          <strong>Este carro não pode receber OS.</strong>
          <span>{blocker}.</span>
        </div>
      )}

      <div className="tp-field" {...req.mark('no-task')}>
        <label className="tp-label" htmlFor="no-task">
          Serviço a executar (Tarefa) <span className="tp-label__required">obrigatório</span>
        </label>
        <SearchSelect
          id="no-task"
          options={taskOptions}
          value={task ? taskId : ''}
          onChange={(id) => {
            setTaskId(id);
            // Escolheu do cadastro: o texto digitado antes deixa de valer.
            if (id) setDescription('');
            setError(null);
          }}
          custom={task ? '' : description}
          onCustom={(text) => {
            setDescription(text);
            setError(null);
          }}
          customHint="fora do cadastro"
          disabled={!vehicleId}
          max={100}
          placeholder={
            !vehicleId
              ? 'Escolha o carro primeiro'
              : checking
                ? 'Carregando as tarefas…'
                : 'Buscar tarefa do cadastro ou digitar o serviço'
          }
          emptyText={
            taskOptions.length === 0
              ? 'Este carro não tem tarefa no cadastro: digite o serviço'
              : 'Nenhuma tarefa do cadastro com esse texto'
          }
        />
        {typedError ? (
          <span className="tp-error">{typedError}</span>
        ) : task ? (
          <span className="tp-help">
            <strong>{task.description}</strong>
            {task.equipmentCondition ? ` (${task.equipmentCondition})` : ''}
            {task.specialtyName ? ` · ${task.specialtyName}` : ''}. Vira o primeiro serviço da OS (S01).
          </span>
        ) : typed ? (
          <span className="tp-help">
            Fora do cadastro: entra na OS como foi digitado, como primeiro serviço (S01). A especialidade se ajusta na
            própria OS.
          </span>
        ) : (
          <span className="tp-help">
            Escolha uma tarefa do cadastro do carro ou digite o serviço. Vira o primeiro serviço da OS (S01).
          </span>
        )}
      </div>

      {error && (
        <div className="tp-alert tp-alert--danger" role="alert">
          <strong>A OS não foi aberta.</strong>
          <span>{error}</span>
        </div>
      )}
    </Drawer>
  );
}
