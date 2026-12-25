import { z } from 'zod';
import { InspectionResult, TaskStatus, UserRole, type Prisma } from '@prisma/client';
import {
  AUDIT_AREAS,
  AUDIT_KIND_LABELS,
  COMPONENT_CHANGE_REASONS,
  COMPONENT_KINDS,
  COMPONENT_KIND_KEYS,
  COMPONENT_NEAR_LIFE_PCT,
  PART_REJECTION_REASONS,
  PENDING_KINDS,
  PENDING_KIND_LABELS,
  TASK_STATUS_LABELS,
  TECHNICIAN_LEVEL_LABELS,
  TRAINING_KINDS,
  WARRANTY_CLAIM_LABELS,
  pendingKindLabel,
  type AuditAreaStatus,
  type AuditKind,
  type ComponentKind,
  type ComponentRow,
  type DailyCheckRow,
  type DailyCheckSummary,
  type PendingItem,
  type PendingKind,
  type TechnicianRow,
} from '@app/shared';
import type { PrismaService } from '../../prisma/prisma.service';
import type { TechniciansService } from '../../technicians/technicians.module';
import type { DailyChecksService } from '../../daily-checks/daily-checks.module';
import type { AuditsService } from '../../audits/audits.module';
import type { ComponentsService } from '../../components/components.module';
import type { QualityService } from '../../quality/quality.module';
import type { GarageService } from '../../garage/garage.service';
import type { PendingService } from '../../pending/pending.service';
import type { MetricsService } from '../../metrics/metrics.service';
import { PENDING_CATALOG } from '../../pending/pending.catalog';
import { FLEET_UNIVERSE } from '../../dashboard/fleet-group';
import { taskTechnicianIds } from '../../common/task-technicians';
import type { IaToolDef } from '../ia-tools.service';
import { resolveVehicleRef } from './car-ref';
import { AFTER_LAST_DAY_NOTE, internalNote } from './common';

/**
 * Pessoas, qualidade e componentes, para a ia.Transppass. Oito ferramentas, só leitura, e
 * nenhuma conta paralela: o número sai do mesmo serviço que a tela usa.
 *
 *  - equipe_tecnica     → TechniciansService.list() (tela Técnicos), GarageService.mechanics()
 *                         (alocação dos mecânicos na Garagem), technician_trainings (a mesma regra
 *                         de vencido/vencendo de TechniciansService; o teste prova que fecham) e os
 *                         serviços concluídos num período (work_order_tasks, por mecânico)
 *  - checklist_diario   → DailyChecksService.summary() e list() (tela Checklist e a Daily)
 *  - auditorias         → AuditsService.summary() e list() (tela Auditorias; "devendo" da Daily)
 *  - componentes        → ComponentsService.summary() e list() (tela Componentes) e as trocas
 *                         (vehicle_components com removedAt)
 *  - laboratorio_pecas  → QualityService.summary(), listInspections() e listSuppliers()
 *                         (tela Laboratório de peças)
 *  - pendencias_abertas → PendingService.inbox() (o "Aguardando" do sininho), o catálogo de prazos
 *                         (PENDING_CATALOG) e os avisos por time (notifications)
 *  - quadro_daily       → MetricsService.daily() (tela Daily 15 min), com a janela de cada número
 *  - retrabalho         → MetricsService.internalRework() para o total (o do cartão Retrabalho) e
 *                         as inspeções da OS para abrir por motivo, mecânico, carro e medição
 *
 * Regras de toda saída: carro pelo prefixo do CCO (81759), lista cortada diz "N de M", período e
 * cobertura à vista, e "sem dado" nunca vira zero ("Sem dados para este período").
 */

type VehicleRef = { id: string; code: string; ccoPrefix: string | null; plate: string | null };

export interface PeopleQualityDeps {
  prisma: PrismaService;
  technicians: Pick<TechniciansService, 'list'>;
  garage: Pick<GarageService, 'mechanics'>;
  dailyChecks: Pick<DailyChecksService, 'list' | 'summary'>;
  audits: Pick<AuditsService, 'summary' | 'list'>;
  components: Pick<ComponentsService, 'list' | 'summary'>;
  quality: Pick<QualityService, 'summary' | 'listInspections' | 'listSuppliers'>;
  pending: Pick<PendingService, 'inbox'>;
  metrics: Pick<MetricsService, 'daily' | 'internalRework'>;
  /** Acha o carro pelo prefixo do CCO, número ou placa; sem ela, vale resolveVehicleRef. */
  findVehicle?: (ref: string) => Promise<VehicleRef | null>;
  /** Relógio injetável para os testes. */
  now?: () => Date;
}

// --- Limites (todos aparecem na saída como "N de M") ----------------------------------------

export const NO_DATA = 'Sem dados para este período';
/** Teto de caracteres da saída em JSON de cada ferramenta. */
export const MAX_OUT_CHARS = 11_000;
export const LIST_DEFAULT = 20;
export const LIST_MAX = 40;
/** Janela "a vencer" dos treinamentos: a mesma da tela Técnicos. */
export const TRAINING_SOON_DAYS = 30;
/** Maior intervalo do checklist diário numa consulta. */
export const CHECKLIST_MAX_DAYS = 31;
/** Quantas inspeções de peça a ferramenta lê (as mais recentes). */
export const LAB_SCAN = 500;
/** Janela do resumo do Laboratório de peças: a do cartão da tela. */
export const LAB_SUMMARY_DAYS = 90;
export const PRODUCTION_DEFAULT_DAYS = 7;
export const PERIOD_MAX_DAYS = 366;
export const NOTICE_DEFAULT_DAYS = 2;
export const NOTICE_MAX_DAYS = 30;
/** Usuário neutro para ler o sininho de um time (não é de ninguém: pendência pessoal não entra). */
const NO_USER = '00000000-0000-0000-0000-000000000000';

const DAY = 86_400_000;
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const day = z.string().regex(ISO_DAY, 'AAAA-MM-DD');
const TZ = 'America/Sao_Paulo';

// --- Texto ----------------------------------------------------------------------------------

const pad = (n: number) => String(n).padStart(2, '0');
/** A chave do dia no relógio do servidor, como dayBounds do checklist e a Daily. */
export const localKey = (d: Date) =>
  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const fmtKey = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;
export function fmtDate(d: Date | string | null | undefined): string | null {
  if (!d) return null;
  return new Date(d).toLocaleDateString('pt-BR', {
    timeZone: TZ,
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  });
}
export function fmtDateTime(d: Date | string | null | undefined): string | null {
  if (!d) return null;
  const x = new Date(d);
  return `${fmtDate(x)} ${x.toLocaleTimeString('pt-BR', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false })}`;
}
/** "40 min", "5 h", "3 dias". */
export function spanText(ms: number): string {
  const min = Math.max(0, Math.round(ms / 60_000));
  if (min < 60) return `${min} min`;
  const h = Math.round(min / 60);
  if (h < 48) return `${h} h`;
  return `${Math.floor(h / 24)} dias`;
}
const norm = (s: string | null | undefined) =>
  String(s ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
const km = (v: number) => `${Math.round(v).toLocaleString('pt-BR')} km`;
const pct = (v: number | null | undefined, digits = 1) =>
  v === null || v === undefined ? null : `${(v * 100).toFixed(digits).replace('.', ',')}%`;
const addDays = (iso: string, n: number) => {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const daysBetween = (from: string, to: string) =>
  Math.round((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / DAY);
const dayStart = (iso: string) => new Date(`${iso}T00:00:00`);
const dayEnd = (iso: string) => new Date(`${iso}T23:59:59.999`);

/** A lista com o corte à vista: "mostrando 20 de 86" ou "todos (12)". */
export function cut<T>(all: readonly T[], limit: number): { mostrando: string; lista: T[] } {
  const lista = all.slice(0, Math.max(1, limit));
  return {
    mostrando:
      lista.length === all.length
        ? `todos (${all.length})`
        : `mostrando ${lista.length} de ${all.length}`,
    lista,
  };
}
const limitOf = (v: unknown, def = LIST_DEFAULT) =>
  Math.min(LIST_MAX, Math.max(1, Number(v) || def));

type Cuttable = { mostrando: string; lista: unknown[] };
const isCuttable = (v: unknown): v is Cuttable =>
  !!v &&
  typeof v === 'object' &&
  typeof (v as Cuttable).mostrando === 'string' &&
  Array.isArray((v as Cuttable).lista);
/** Toda lista com "mostrando" dentro da saída, em qualquer profundidade. */
function listsIn(node: unknown, found: Cuttable[] = []): Cuttable[] {
  if (!node || typeof node !== 'object') return found;
  if (isCuttable(node)) found.push(node);
  for (const v of Array.isArray(node) ? node : Object.values(node)) listsIn(v, found);
  return found;
}
function totalOf(l: Cuttable): number {
  const m = /de (\d+)|todos \((\d+)\)/.exec(l.mostrando);
  return m ? Number(m[1] ?? m[2]) : l.lista.length;
}
/**
 * Garante o teto de caracteres sem cortar calado: encurta as listas da saída (a maior primeiro)
 * e reescreve o "mostrando N de M" de cada uma, até caber.
 */
export function fit<T>(out: T, budget = MAX_OUT_CHARS): T {
  const live = listsIn(out);
  const totals = new Map(live.map((l) => [l, totalOf(l)]));
  for (let guard = 0; guard < 60 && JSON.stringify(out).length > budget; guard += 1) {
    const big = live
      .filter((l) => l.lista.length > 1)
      .sort((a, b) => JSON.stringify(b.lista).length - JSON.stringify(a.lista).length)[0];
    if (!big) break;
    big.lista.length = Math.max(1, Math.floor(big.lista.length / 2));
    big.mostrando = `mostrando ${big.lista.length} de ${totals.get(big)} (lista encurtada para caber na resposta)`;
  }
  return out;
}

// --- Carro ----------------------------------------------------------------------------------

const carNotFound = (ref: string) => ({
  encontrado: false as const,
  erro: `Carro "${ref}" não encontrado no cadastro (ou a referência serve a mais de um carro). Informe o prefixo do CCO (ex.: 81759), o número do carro (759) ou a placa.`,
});

async function findCar(deps: PeopleQualityDeps, ref: unknown): Promise<VehicleRef | null> {
  const text = String(ref ?? '').trim();
  if (!text) return null;
  return deps.findVehicle ? deps.findVehicle(text) : resolveVehicleRef(deps.prisma, text);
}

/** Número interno → prefixo do CCO, para os serviços que devolvem só o número (759 → 81759). */
async function prefixMap(
  deps: PeopleQualityDeps,
  codes: (string | null | undefined)[],
): Promise<(code: string | null | undefined) => string | null> {
  const unique = [...new Set(codes.filter((c): c is string => !!c))];
  const rows = unique.length
    ? await deps.prisma.vehicle.findMany({
        where: { code: { in: unique } },
        select: { code: true, ccoPrefix: true },
      })
    : [];
  const map = new Map(rows.map((v) => [v.code, v.ccoPrefix ?? v.code]));
  return (code) => (code ? (map.get(code) ?? code) : null);
}

/** "Carro 015: S04 sem técnico" → "Carro 80015: S04 sem técnico" (os títulos gravados usam o número interno). */
export function withPrefix(
  text: string | null,
  code: string | null,
  prefix: string | null,
): string | null {
  if (!text || !code || !prefix || code === prefix) return text;
  const safe = code.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return text.replace(new RegExp(`\\b([Cc]arro )${safe}\\b`, 'g'), `$1${prefix}`);
}

/**
 * Pendência e aviso antigos foram gravados com "previsão estourada"; a tela hoje diz "vencida".
 * Só troca quando fala de prazo ou previsão: "mangueira estourada" é quebra de verdade e fica.
 */
export function plainDeadline(text: string): string {
  return text.replace(/((?:prazo|previs[aã]o)[^.;:]{0,40}?\s)estourad([oa]s?)/gi, '$1vencid$2');
}

const nowOf = (deps: PeopleQualityDeps) => (deps.now ? deps.now() : new Date());

// ===========================================================================================
// equipe_tecnica
// ===========================================================================================

export const TEAM_FOCUS = ['quadro', 'alocacao', 'treinamentos', 'producao', 'tudo'] as const;
type TeamFocus = (typeof TEAM_FOCUS)[number];

export const teamSchema = z.object({
  foco: z.enum(TEAM_FOCUS).optional(),
  tecnico: z.string().trim().min(2).max(80).optional(),
  especialidade: z.string().trim().min(2).max(40).optional(),
  carro: z.string().trim().min(1).max(24).optional(),
  de: day.optional(),
  ate: day.optional(),
  limite: z.number().int().min(1).max(LIST_MAX).optional(),
});
type TeamInput = z.infer<typeof teamSchema>;

export const OPEN_TASK_RULE =
  'Serviço aberto = em execução, pendente ou aguardando material, em OS que já entrou na garagem; serviço com vários mecânicos conta para cada um (a mesma conta dos serviços abertos da tela Mecânicos).';

/** Vencido e a vencer pela regra da tela Técnicos: vencido = validade antes de agora; a vencer = dentro da janela. */
export function trainingState(
  validUntil: Date | null,
  now: Date,
  soonDays = TRAINING_SOON_DAYS,
): 'vencido' | 'a_vencer' | 'valido' | 'sem_validade' {
  if (!validUntil) return 'sem_validade';
  if (validUntil.getTime() < now.getTime()) return 'vencido';
  if (validUntil.getTime() < now.getTime() + soonDays * DAY) return 'a_vencer';
  return 'valido';
}

const techLine = (t: TechnicianRow) => ({
  tecnico: t.name,
  matricula: t.registration,
  especialidade: t.specialtyName,
  nivel: TECHNICIAN_LEVEL_LABELS[t.level] ?? `Nível ${t.level}`,
});

function boardOut(rows: TechnicianRow[], limit: number) {
  const bySpecialty = new Map<
    string,
    {
      especialidade: string;
      total: number;
      nivel1: number;
      nivel2: number;
      nivel3: number;
      inspetores: number;
    }
  >();
  for (const t of rows) {
    const cur = bySpecialty.get(t.specialtyCode) ?? {
      especialidade: t.specialtyName,
      total: 0,
      nivel1: 0,
      nivel2: 0,
      nivel3: 0,
      inspetores: 0,
    };
    cur.total += 1;
    if (t.level === 1) cur.nivel1 += 1;
    else if (t.level === 2) cur.nivel2 += 1;
    else cur.nivel3 += 1;
    if (t.isInspector) cur.inspetores += 1;
    bySpecialty.set(t.specialtyCode, cur);
  }
  const loaded = rows
    .filter((t) => t.openTasks > 0)
    .sort((a, b) => b.openTasks - a.openTasks || a.name.localeCompare(b.name, 'pt-BR'));
  const electric = rows.filter((t) => t.technologies.includes('EBUS'));
  const carga = cut(
    loaded.map((t) => ({ ...techLine(t), servicosAbertos: t.openTasks })),
    limit,
  );
  return {
    out: {
      tecnicosAtivos: rows.length,
      niveis: {
        'Nível 1 (iniciante)': rows.filter((t) => t.level === 1).length,
        'Nível 2 (pleno)': rows.filter((t) => t.level === 2).length,
        'Nível 3 (sênior)': rows.filter((t) => t.level === 3).length,
      },
      inspetores: rows.filter((t) => t.isInspector).length,
      porEspecialidade: [...bySpecialty.values()].sort((a, b) => b.total - a.total),
      atuamEmEletrico: electric.length,
      eletricoSemAltaTensaoValida: {
        total: rows.filter((t) => t.missingHighVoltage).length,
        tecnicos: rows
          .filter((t) => t.missingHighVoltage)
          .map((t) => `${t.name} (${t.registration})`),
        regra:
          'Mecânico que atua em elétrico sem treinamento de Alta tensão dentro da validade (o aviso "sem alta tensão" da tela Mecânicos).',
      },
      comTreinamentoARenovar: {
        tecnicos: rows.filter((t) => t.trainingsExpiring > 0).length,
        regra: `Mecânicos com treinamento vencido ou vencendo em ${TRAINING_SOON_DAYS} dias (o "com treinamento a renovar" da tela Mecânicos).`,
      },
      cargaDeServico: {
        servicosAbertosNoTotal: rows.reduce((s, t) => s + t.openTasks, 0),
        tecnicosComServicoAberto: loaded.length,
        tecnicosSemServicoAberto: rows.length - loaded.length,
        ...carga,
        regra: OPEN_TASK_RULE,
      },
    },
  };
}

async function trainingsOut(
  deps: PeopleQualityDeps,
  rows: TechnicianRow[],
  now: Date,
  limit: number,
) {
  const byId = new Map(rows.map((t) => [t.id, t]));
  const list = rows.length
    ? await deps.prisma.technicianTraining.findMany({
        where: { technicianId: { in: rows.map((t) => t.id) } },
        orderBy: [{ validUntil: 'asc' }, { completedAt: 'desc' }],
        select: {
          technicianId: true,
          kind: true,
          title: true,
          completedAt: true,
          validUntil: true,
          hours: true,
        },
      })
    : [];
  const line = (r: (typeof list)[number]) => {
    const t = byId.get(r.technicianId);
    return {
      tecnico: t?.name ?? null,
      matricula: t?.registration ?? null,
      tipo: TRAINING_KINDS[r.kind as keyof typeof TRAINING_KINDS] ?? r.kind,
      treinamento: r.title,
      feitoEm: fmtDate(r.completedAt),
      validade: fmtDate(r.validUntil),
    };
  };
  const state = (r: (typeof list)[number]) => trainingState(r.validUntil, now);
  const expired = cut(
    list
      .filter((r) => state(r) === 'vencido')
      .map((r) => ({ ...line(r), vencidoHa: spanText(now.getTime() - r.validUntil!.getTime()) })),
    limit,
  );
  const soon = cut(
    list
      .filter((r) => state(r) === 'a_vencer')
      .map((r) => ({ ...line(r), venceEm: spanText(r.validUntil!.getTime() - now.getTime()) })),
    limit,
  );
  const kinds = Object.keys(TRAINING_KINDS) as (keyof typeof TRAINING_KINDS)[];
  const out = {
    ...(list.length
      ? {}
      : {
          semDados: `Nenhum treinamento registrado para ${rows.length === 1 ? 'este mecânico' : 'estes mecânicos'} na matriz de treinamentos (tela Mecânicos).`,
        }),
    registros: list.length,
    vencidos: { total: totalOf(expired), ...expired },
    aVencer: { janela: `próximos ${TRAINING_SOON_DAYS} dias`, total: totalOf(soon), ...soon },
    semDataDeValidade: list.filter((r) => state(r) === 'sem_validade').length,
    porTipo: kinds
      .map((k) => {
        const ofKind = list.filter((r) => r.kind === k);
        return {
          tipo: TRAINING_KINDS[k],
          registros: ofKind.length,
          tecnicosComTreinamentoValido: new Set(
            ofKind.filter((r) => state(r) !== 'vencido').map((r) => r.technicianId),
          ).size,
          vencidos: ofKind.filter((r) => state(r) === 'vencido').length,
        };
      })
      .filter((k) => k.registros > 0),
    altaTensao: {
      tecnicosQueAtuamEmEletrico: rows.filter((t) => t.technologies.includes('EBUS')).length,
      semAltaTensaoValida: rows
        .filter((t) => t.missingHighVoltage)
        .map((t) => `${t.name} (${t.registration})`),
    },
    regra: `Vencido = validade antes de hoje; a vencer = validade nos próximos ${TRAINING_SOON_DAYS} dias; treinamento sem data de validade não vence. A tela Mecânicos soma os dois no selo "vencendo".`,
  };
  return { out };
}

async function allocationOut(
  deps: PeopleQualityDeps,
  names: Set<string> | null,
  car: VehicleRef | null,
  limit: number,
) {
  const m = await deps.garage.mechanics();
  const rows = names ? m.rows.filter((r) => names.has(r.technicianId)) : m.rows;
  const prefix = await prefixMap(
    deps,
    rows.flatMap((r) => r.tasks.map((t) => t.vehicleCode)),
  );
  const taskLine = (t: (typeof rows)[number]['tasks'][number]) => ({
    carro: prefix(t.vehicleCode),
    os: t.workOrderCode,
    servico: `${t.code} · ${t.description}`.slice(0, 140),
    situacaoDoServico: TASK_STATUS_LABELS[t.status] ?? t.status,
    inicio: fmtDateTime(t.startedAt),
    ...(t.finishedAt ? { fim: fmtDateTime(t.finishedAt) } : {}),
  });
  if (car) {
    const onCar = rows.flatMap((r) =>
      r.tasks
        .filter((t) => t.vehicleCode === car.code)
        .map((t) => ({ mecanico: r.name, especialidade: r.specialtyName, ...taskLine(t) })),
    );
    const list = cut(onCar, limit);
    return {
      out: {
        carro: car.ccoPrefix ?? car.code,
        ...(onCar.length
          ? {}
          : {
              aviso:
                'Nenhum mecânico com serviço designado neste carro agora (nem concluído hoje). O carro pode não estar na garagem ou os serviços estão sem mecânico.',
            }),
        mecanicosNoCarro: [...new Set(onCar.map((x) => x.mecanico))],
        servicos: list,
      },
    };
  }
  const busy = cut(
    rows
      .filter((r) => r.status === 'EM_SERVICO')
      .map((r) => ({
        mecanico: r.name,
        especialidade: r.specialtyName,
        ...(r.current
          ? {
              carro: prefix(r.current.vehicleCode),
              os: r.current.workOrderCode,
              servico: `${r.current.code} · ${r.current.description}`.slice(0, 140),
            }
          : {}),
        desde: fmtDateTime(r.since),
        outrosEmExecucao: r.alsoRunning,
        hoje: { concluidos: r.today.done, emExecucao: r.today.running, aFazer: r.today.todo },
      })),
    limit,
  );
  const free = cut(
    rows
      .filter((r) => r.status === 'LIVRE')
      .map((r) => ({
        mecanico: r.name,
        especialidade: r.specialtyName,
        ...(r.since ? { livreDesde: fmtDateTime(r.since) } : {}),
        hoje: { concluidos: r.today.done, aFazer: r.today.todo },
      })),
    limit,
  );
  return {
    out: {
      retratoDe: fmtDateTime(m.generatedAt),
      ...(names
        ? { mecanicosNoRecorte: rows.length }
        : {
            mecanicosAtivos: m.counters.total,
            emServico: m.counters.busy,
            livres: m.counters.free,
            servicosEmExecucaoNaGaragem: m.counters.runningTasks,
            servicosSemMecanico: m.counters.unassigned,
          }),
      mecanicosEmServico: busy,
      mecanicosLivres: free,
      regra:
        'Em serviço = tem serviço em execução agora; livre = nenhum em execução (pode ter serviço a fazer já designado). É a alocação dos mecânicos da Garagem.',
    },
  };
}

const finishedSelect = {
  code: true,
  description: true,
  technicianId: true,
  technicianIds: true,
  startedAt: true,
  finishedAt: true,
  reopenedCount: true,
  workOrder: { select: { code: true, vehicle: { select: { code: true, ccoPrefix: true } } } },
} satisfies Prisma.WorkOrderTaskSelect;
type FinishedTask = Prisma.WorkOrderTaskGetPayload<{ select: typeof finishedSelect }>;

/** Serviços concluídos por mecânico (função pura; o serviço com vários mecânicos conta para cada um). */
export function productionByTechnician(
  tasks: readonly FinishedTask[],
  nameOf: (id: string) => string | null,
) {
  const by = new Map<
    string,
    {
      mecanico: string;
      servicosConcluidos: number;
      horasDeServico: number;
      servicosReabertos: number;
      cars: Set<string>;
    }
  >();
  let unassigned = 0;
  for (const t of tasks) {
    const ids = taskTechnicianIds(t);
    if (!ids.length) unassigned += 1;
    const hours =
      t.startedAt && t.finishedAt
        ? Math.max(0, t.finishedAt.getTime() - t.startedAt.getTime()) / 3_600_000
        : 0;
    for (const id of ids) {
      const cur = by.get(id) ?? {
        mecanico: nameOf(id) ?? 'Mecânico fora do cadastro',
        servicosConcluidos: 0,
        horasDeServico: 0,
        servicosReabertos: 0,
        cars: new Set<string>(),
      };
      cur.servicosConcluidos += 1;
      cur.horasDeServico += hours;
      if (t.reopenedCount > 0) cur.servicosReabertos += 1;
      cur.cars.add(t.workOrder.vehicle.ccoPrefix ?? t.workOrder.vehicle.code);
      by.set(id, cur);
    }
  }
  const rows = [...by.entries()]
    .map(([id, r]) => ({
      id,
      mecanico: r.mecanico,
      servicosConcluidos: r.servicosConcluidos,
      horasDeServico: Math.round(r.horasDeServico * 10) / 10,
      servicosReabertos: r.servicosReabertos,
      carros: r.cars.size,
    }))
    .sort(
      (a, b) =>
        b.servicosConcluidos - a.servicosConcluidos ||
        a.mecanico.localeCompare(b.mecanico, 'pt-BR'),
    );
  return { rows, unassigned };
}

async function productionOut(
  deps: PeopleQualityDeps,
  i: TeamInput,
  ids: Set<string> | null,
  car: VehicleRef | null,
  now: Date,
  limit: number,
) {
  const today = localKey(now);
  const ate = i.ate ?? today;
  let de = i.de ?? addDays(ate, -(PRODUCTION_DEFAULT_DAYS - 1));
  if (de > ate) de = ate;
  const trimmed = daysBetween(de, ate) + 1 > PERIOD_MAX_DAYS;
  if (trimmed) de = addDays(ate, -(PERIOD_MAX_DAYS - 1));
  const [tasks, span] = await Promise.all([
    deps.prisma.workOrderTask.findMany({
      where: {
        finishedAt: { gte: dayStart(de), lte: dayEnd(ate) },
        status: { not: TaskStatus.CANCELLED },
        ...(car ? { workOrder: { vehicleId: car.id } } : {}),
      },
      orderBy: { finishedAt: 'desc' },
      select: finishedSelect,
    }),
    deps.prisma.workOrderTask.aggregate({
      where: { finishedAt: { not: null } },
      _min: { finishedAt: true },
      _max: { finishedAt: true },
    }),
  ]);
  const scoped = ids ? tasks.filter((t) => taskTechnicianIds(t).some((id) => ids.has(id))) : tasks;
  const techIds = [...new Set(scoped.flatMap((t) => taskTechnicianIds(t)))];
  const techs = techIds.length
    ? await deps.prisma.technician.findMany({
        where: { id: { in: techIds } },
        select: { id: true, name: true },
      })
    : [];
  const nameById = new Map(techs.map((t) => [t.id, t.name]));
  const prod = productionByTechnician(scoped, (id) => nameById.get(id) ?? null);
  const perTech = cut(
    prod.rows.filter((r) => !ids || ids.has(r.id)).map(({ id: _id, ...r }) => r),
    limit,
  );
  const services = cut(
    scoped.map((t) => ({
      carro: t.workOrder.vehicle.ccoPrefix ?? t.workOrder.vehicle.code,
      os: t.workOrder.code,
      servico: `${t.code} · ${t.description}`.slice(0, 120),
      mecanicos:
        taskTechnicianIds(t)
          .map((id) => nameById.get(id))
          .filter(Boolean)
          .join(', ') || 'sem mecânico registrado',
      inicio: fmtDateTime(t.startedAt),
      fim: fmtDateTime(t.finishedAt),
      duracao:
        t.startedAt && t.finishedAt
          ? spanText(t.finishedAt.getTime() - t.startedAt.getTime())
          : null,
      ...(t.reopenedCount ? { reaberto: `${t.reopenedCount}x` } : {}),
    })),
    car || ids ? limit : Math.min(limit, 10),
  );
  const out = {
    periodo: `${fmtKey(de)} a ${fmtKey(ate)}`,
    ...(trimmed ? { aviso: `Período encurtado para os últimos ${PERIOD_MAX_DAYS} dias.` } : {}),
    ...(car ? { carro: car.ccoPrefix ?? car.code } : {}),
    cobertura: span._min.finishedAt
      ? `Serviços concluídos registrados no sistema de ${fmtDate(span._min.finishedAt)} a ${fmtDate(span._max.finishedAt)}.`
      : 'Nenhum serviço concluído registrado no sistema ainda.',
    ...(scoped.length ? {} : { semDados: NO_DATA }),
    servicosConcluidos: scoped.length,
    ...(scoped.length
      ? {
          concluidosSemMecanicoRegistrado: prod.unassigned,
          porMecanico: perTech,
          ultimosServicos: services,
        }
      : {}),
    regra:
      'Conta o serviço da OS que terminou no período, de qualquer OS; serviço com vários mecânicos conta para cada um. "horasDeServico" é o relógio do serviço (fim menos início), não hora-homem apontada. O custo de mão de obra em reais não é calculado. Só entram serviços lançados no sistema: as fichas do sistema anterior ficam em fichas_manutencao.',
  };
  return { out };
}

async function technicalTeam(deps: PeopleQualityDeps, i: TeamInput) {
  const now = nowOf(deps);
  const limit = limitOf(i.limite);
  const foco: TeamFocus = i.foco ?? 'tudo';
  let car: VehicleRef | null = null;
  if (i.carro) {
    car = await findCar(deps, i.carro);
    if (!car) return carNotFound(i.carro);
  }
  const all = await deps.technicians.list(true);
  if (!all.length) return { semDados: 'Nenhum mecânico ativo no cadastro (tela Mecânicos).' };
  let rows = all;
  if (i.especialidade) {
    const q = norm(i.especialidade);
    rows = rows.filter((t) => norm(t.specialtyName).includes(q) || norm(t.specialtyCode) === q);
  }
  if (i.tecnico) {
    const q = norm(i.tecnico);
    const exact = rows.filter((t) => norm(t.registration) === q || norm(t.name) === q);
    rows = exact.length ? exact : rows.filter((t) => norm(t.name).includes(q));
  }
  const recorte = [
    i.especialidade ? `especialidade "${i.especialidade}"` : null,
    i.tecnico ? `mecânico "${i.tecnico}"` : null,
  ]
    .filter(Boolean)
    .join(', ');
  if (!rows.length) {
    return {
      encontrado: false,
      erro: `Nenhum mecânico ativo com ${recorte}.`,
      especialidadesNoCadastro: [...new Set(all.map((t) => t.specialtyName))],
      tecnicosAtivos: all.length,
    };
  }
  const filtered = rows.length !== all.length;
  const ids = filtered ? new Set(rows.map((t) => t.id)) : null;
  const out: Record<string, unknown> = {
    fonte: 'Cadastro de mecânicos e alocação da Garagem, agora.',
    recorte: recorte || 'todos os mecânicos ativos',
    ...(filtered ? { tecnicosNoRecorte: rows.length, tecnicosAtivosNoTotal: all.length } : {}),
  };
  // A pergunta "quem está no carro X" é sempre de alocação (ou de produção, com período).
  const wantsAllocation =
    foco === 'alocacao' || foco === 'tudo' || (car !== null && foco !== 'producao');
  if ((foco === 'quadro' || foco === 'tudo') && !car) {
    const b = boardOut(rows, limit);
    out.quadro = b.out;
  }
  if (wantsAllocation) {
    const a = await allocationOut(deps, ids, car, limit);
    out.alocacaoAgora = a.out;
  }
  if ((foco === 'treinamentos' || foco === 'tudo') && !car) {
    const t = await trainingsOut(deps, rows, now, limit);
    out.treinamentos = t.out;
  }
  if (foco === 'producao') {
    const p = await productionOut(deps, i, ids, car, now, limit);
    out.producao = p.out;
  }
  if (rows.length === 1 && !car) {
    const t = rows[0]!;
    out.ficha = {
      ...techLine(t),
      tecnologias: t.technologies.map((x) => (x === 'EBUS' ? 'elétrico' : 'diesel')),
      inspetor: t.isInspector,
      servicosAbertos: t.openTasks,
      treinamentosRegistrados: t.trainings,
      treinamentosVencidosOuVencendo: t.trainingsExpiring,
      semAltaTensaoValida: t.missingHighVoltage,
    };
  }
  return fit(out);
}

// ===========================================================================================
// checklist_diario
// ===========================================================================================

export const checklistSchema = z.object({
  data: day.optional(),
  de: day.optional(),
  ate: day.optional(),
  carro: z.string().trim().min(1).max(24).optional(),
  limite: z.number().int().min(1).max(LIST_MAX).optional(),
});
type ChecklistInput = z.infer<typeof checklistSchema>;

/** O período de fato usado: um dia, ou o intervalo, nunca no futuro e no máximo CHECKLIST_MAX_DAYS. */
export function checklistPeriod(
  i: { data?: string; de?: string; ate?: string },
  today: string,
): { de: string; ate: string; notes: string[] } {
  const notes: string[] = [];
  let de = i.data ?? i.de ?? i.ate ?? today;
  let ate = i.data ?? i.ate ?? i.de ?? today;
  if (de > ate) [de, ate] = [ate, de];
  if (ate > today) {
    ate = today;
    notes.push(`O período foi limitado a hoje (${fmtKey(today)}): não há checklist de dia futuro.`);
    if (de > ate) de = ate;
  }
  if (daysBetween(de, ate) + 1 > CHECKLIST_MAX_DAYS) {
    de = addDays(ate, -(CHECKLIST_MAX_DAYS - 1));
    notes.push(
      `Período encurtado para os últimos ${CHECKLIST_MAX_DAYS} dias (${fmtKey(de)} a ${fmtKey(ate)}); peça outro intervalo para ver antes disso.`,
    );
  }
  return { de, ate, notes };
}

/** Itens que mais reprovam, do mais frequente ao menos. */
export function topNokItems(rows: readonly Pick<DailyCheckRow, 'nokItems'>[]) {
  const by = new Map<string, { item: string; reprovacoes: number }>();
  for (const r of rows) {
    for (const it of r.nokItems) {
      const cur = by.get(it.key) ?? { item: it.label, reprovacoes: 0 };
      cur.reprovacoes += 1;
      by.set(it.key, cur);
    }
  }
  return [...by.values()].sort(
    (a, b) => b.reprovacoes - a.reprovacoes || a.item.localeCompare(b.item, 'pt-BR'),
  );
}

async function dailyChecklist(deps: PeopleQualityDeps, i: ChecklistInput) {
  const now = nowOf(deps);
  const today = localKey(now);
  const limit = limitOf(i.limite);
  let car: VehicleRef | null = null;
  if (i.carro) {
    car = await findCar(deps, i.carro);
    if (!car) return carNotFound(i.carro);
  }
  const span = await deps.prisma.dailyCheck.aggregate({
    _min: { checkedAt: true },
    _max: { checkedAt: true },
    _count: { _all: true },
  });
  const cobertura = span._count._all
    ? `Há ${span._count._all} ${span._count._all === 1 ? 'checklist registrado' : 'checklists registrados'} no sistema, de ${fmtDate(span._min.checkedAt)} a ${fmtDate(span._max.checkedAt)} (último em ${fmtDateTime(span._max.checkedAt)}).`
    : 'Nenhum checklist diário registrado no sistema ainda.';
  const fonte =
    'Tela Checklist diário.';

  // Carro sem data: os últimos checklists dele, de qualquer dia.
  if (car && !i.data && !i.de && !i.ate) {
    const [total, rows] = await Promise.all([
      deps.prisma.dailyCheck.count({ where: { vehicleId: car.id } }),
      deps.prisma.dailyCheck.findMany({
        where: { vehicleId: car.id },
        orderBy: { checkedAt: 'desc' },
        take: limit,
        select: {
          checkedAt: true,
          result: true,
          odometerKm: true,
          note: true,
          checkedById: true,
          operator: { select: { name: true } },
          event: { select: { code: true } },
          items: { where: { ok: false }, select: { label: true, note: true } },
        },
      }),
    ]);
    const users = rows.length
      ? await deps.prisma.user.findMany({
          where: { id: { in: [...new Set(rows.map((r) => r.checkedById))] } },
          select: { id: true, name: true },
        })
      : [];
    const nameById = new Map(users.map((u) => [u.id, u.name]));
    const list = {
      mostrando:
        rows.length === total ? `todos (${total})` : `mostrando ${rows.length} de ${total}`,
      lista: rows.map((r) => ({
        quando: fmtDateTime(r.checkedAt),
        resultado: r.result === 'NOK' ? 'Reprovado' : 'Aprovado',
        conferente: nameById.get(r.checkedById) ?? null,
        ...(r.operator ? { motorista: r.operator.name } : {}),
        ...(r.odometerKm !== null ? { km: r.odometerKm } : {}),
        ...(r.items.length
          ? {
              itensReprovados: r.items.map((it) =>
                it.note ? `${it.label} (${it.note})` : it.label,
              ),
            }
          : {}),
        ...(r.event ? { eventoAberto: r.event.code } : {}),
        ...(r.note ? { observacao: r.note } : {}),
      })),
    };
    return fit({
      fonte,
      carro: car.ccoPrefix ?? car.code,
      periodo: 'todos os checklists do carro, do mais recente ao mais antigo',
      cobertura,
      ...(total ? {} : { semDados: 'Nenhum checklist diário registrado para este carro.' }),
      checklistsDoCarro: total,
      reprovados: total
        ? await deps.prisma.dailyCheck.count({ where: { vehicleId: car.id, result: 'NOK' } })
        : 0,
      checklists: list,
    });
  }

  const p = checklistPeriod(i, today);
  const days: string[] = [];
  for (let d = p.de; d <= p.ate; d = addDays(d, 1)) days.push(d);
  const perDay = await Promise.all(
    days.map(async (d) => {
      const [summary, rows] = await Promise.all([
        car ? Promise.resolve(null) : deps.dailyChecks.summary(d),
        deps.dailyChecks.list({ date: d, ...(car ? { vehicleId: car.id } : {}) }),
      ]);
      return { day: d, summary: summary as DailyCheckSummary | null, rows };
    }),
  );
  const rows = perDay.flatMap((d) => d.rows);
  const prefix = await prefixMap(
    deps,
    rows.map((r) => r.vehicleCode),
  );
  const rowOut = (r: DailyCheckRow) => ({
    carro: prefix(r.vehicleCode),
    quando: fmtDateTime(r.checkedAt),
    resultado: r.result === 'NOK' ? 'Reprovado' : 'Aprovado',
    conferente: r.checkedByName,
    ...(r.operatorName ? { motorista: r.operatorName } : {}),
    ...(r.nokItems.length
      ? {
          itensReprovados: r.nokItems.map((it) =>
            it.note ? `${it.label} (${it.note})` : it.label,
          ),
        }
      : {}),
    ...(r.eventCode ? { eventoAberto: r.eventCode } : {}),
    ...(r.note ? { observacao: r.note } : {}),
  });
  const periodo = p.de === p.ate ? fmtKey(p.de) : `${fmtKey(p.de)} a ${fmtKey(p.ate)}`;
  const base = { fonte, periodo, ...(p.notes.length ? { avisos: p.notes } : {}), cobertura };
  const noData = {
    semDados: `${NO_DATA}: nenhum checklist diário registrado em ${periodo}.`,
    notaInterna: internalNote('período sem registro não quer dizer que os carros saíram sem conferência: não afirme isso.'),
  };

  if (car) {
    const list = cut(rows.map(rowOut), limit);
    return fit({
      ...base,
      carro: car.ccoPrefix ?? car.code,
      ...(rows.length ? {} : noData),
      checklistsNoPeriodo: rows.length,
      reprovados: rows.filter((r) => r.result === 'NOK').length,
      checklists: list,
    });
  }

  const nokRows = rows.filter((r) => r.result === 'NOK');
  const failed = cut(nokRows.map(rowOut), limit);
  const items = cut(topNokItems(rows), 10);
  const byChecker = new Map<
    string,
    { conferente: string; checklists: number; reprovados: number }
  >();
  for (const r of rows) {
    const name = r.checkedByName ?? 'Sem nome';
    const cur = byChecker.get(name) ?? { conferente: name, checklists: 0, reprovados: 0 };
    cur.checklists += 1;
    if (r.result === 'NOK') cur.reprovados += 1;
    byChecker.set(name, cur);
  }
  const checkers = cut(
    [...byChecker.values()].sort((a, b) => b.checklists - a.checklists),
    10,
  );
  const universe =
    'O resumo conta só a frota (carro ativo, sem guincho e sem carro de treinamento), um carro por dia mesmo com mais de um checklist.';

  if (days.length === 1) {
    const s = perDay[0]!.summary!;
    if (!rows.length) return { ...base, ...noData, frota: s.fleet, regra: universe };
    const checkedIds = new Set(rows.map((r) => r.vehicleId));
    const fleet = await deps.prisma.vehicle.findMany({
      where: { isActive: true, ...FLEET_UNIVERSE },
      select: { id: true, code: true, ccoPrefix: true },
      orderBy: { code: 'asc' },
    });
    const missing = cut(
      fleet.filter((v) => !checkedIds.has(v.id)).map((v) => v.ccoPrefix ?? v.code),
      LIST_MAX,
    );
    return fit({
      ...base,
      resumo: {
        frota: s.fleet,
        conferidos: s.checked,
        aprovados: s.ok,
        reprovados: s.nok,
        semChecklist: s.pending,
        cobertura: s.fleet ? pct(s.checked / s.fleet, 0) : null,
      },
      carrosReprovados: failed,
      itensMaisReprovados: items,
      porConferente: checkers,
      carrosSemChecklist: missing,
      regra: `${universe} "Sem checklist" = carro da frota sem nenhum checklist registrado no dia (não prova que saiu sem conferência). Item reprovado abre o evento corretivo na hora.`,
    });
  }

  const withData = perDay.filter((d) => d.rows.length > 0);
  if (!rows.length) return { ...base, ...noData, diasNoPeriodo: days.length, regra: universe };
  const byCar = new Map<
    string,
    { carro: string | null; reprovacoes: number; itens: Set<string> }
  >();
  for (const r of nokRows) {
    const cur = byCar.get(r.vehicleId) ?? {
      carro: prefix(r.vehicleCode),
      reprovacoes: 0,
      itens: new Set<string>(),
    };
    cur.reprovacoes += 1;
    for (const it of r.nokItems) cur.itens.add(it.label);
    byCar.set(r.vehicleId, cur);
  }
  const cars = cut(
    [...byCar.values()]
      .sort((a, b) => b.reprovacoes - a.reprovacoes)
      .map((c) => ({
        carro: c.carro,
        reprovacoes: c.reprovacoes,
        itens: [...c.itens].slice(0, 6),
      })),
    limit,
  );
  const dayList = cut(
    withData.map((d) => ({
      dia: fmtKey(d.day),
      frota: d.summary!.fleet,
      conferidos: d.summary!.checked,
      reprovados: d.summary!.nok,
      semChecklist: d.summary!.pending,
    })),
    CHECKLIST_MAX_DAYS,
  );
  return fit({
    ...base,
    diasNoPeriodo: days.length,
    diasComChecklist: withData.length,
    diasSemNenhumRegistro: days.length - withData.length,
    checklistsNoPeriodo: rows.length,
    checklistsReprovados: nokRows.length,
    porDia: dayList,
    itensMaisReprovados: items,
    carrosReprovados: cars,
    porConferente: checkers,
    regra: `${universe} "porDia" lista só os dias com checklist. ${internalNote('dia sem nenhum registro não é prova de carro sem conferência: não afirme isso.')}`,
  });
}

// ===========================================================================================
// auditorias
// ===========================================================================================

export const AUDIT_TYPES = ['5s', 'conformidade'] as const;
const AUDIT_KIND_OF: Record<(typeof AUDIT_TYPES)[number], AuditKind> = {
  '5s': 'FIVE_S',
  conformidade: 'COMPLIANCE',
};
/** Quantas auditorias AuditsService.list() devolve (o teto da tela). */
export const AUDIT_LIST_TAKE = 60;

export const auditsSchema = z.object({
  tipo: z.enum(AUDIT_TYPES).optional(),
  area: z.string().trim().min(2).max(40).optional(),
  limite: z.number().int().min(1).max(LIST_MAX).optional(),
});
type AuditsInput = z.infer<typeof auditsSchema>;

function areaOut(s: AuditAreaStatus, now: Date) {
  if (!s.lastAt)
    return { area: s.area, situacao: 'Devendo: nunca auditada', nota: null as number | null };
  const due = s.nextDueAt ? new Date(s.nextDueAt) : null;
  return {
    area: s.area,
    nota: s.lastScore,
    ...(s.previousScore !== null
      ? { notaAnterior: s.previousScore, variacao: (s.lastScore ?? 0) - s.previousScore }
      : {}),
    ultimaAuditoria: fmtDate(s.lastAt),
    proxima: fmtDate(s.nextDueAt),
    situacao: s.isOverdue
      ? `Devendo: a próxima data venceu há ${spanText(now.getTime() - (due?.getTime() ?? now.getTime()))}`
      : 'Em dia',
  };
}

async function processAudits(deps: PeopleQualityDeps, i: AuditsInput) {
  const now = nowOf(deps);
  const limit = limitOf(i.limite, 10);
  const kind = i.tipo ? AUDIT_KIND_OF[i.tipo] : undefined;
  let area: string | null = null;
  if (i.area) {
    const q = norm(i.area);
    area =
      AUDIT_AREAS.find((a) => norm(a) === q) ??
      AUDIT_AREAS.find((a) => norm(a).includes(q)) ??
      null;
    if (!area)
      return {
        encontrado: false,
        erro: `Área "${i.area}" não existe nas auditorias.`,
        areasAuditadas: [...AUDIT_AREAS],
      };
  }
  const [summary, list, total] = await Promise.all([
    deps.audits.summary(now),
    deps.audits.list(kind, AUDIT_LIST_TAKE),
    deps.prisma.processAudit.count({ where: kind ? { kind } : undefined }),
  ]);
  const pick = (xs: AuditAreaStatus[]) => (area ? xs.filter((x) => x.area === area) : xs);
  const fiveS = pick(summary.fiveS);
  const compliance = pick(summary.compliance);
  const history = list.filter((a) => !area || a.area === area);
  const lastByKey = new Map<string, (typeof list)[number]>();
  for (const a of history)
    if (!lastByKey.has(`${a.kind}:${a.area}`)) lastByKey.set(`${a.kind}:${a.area}`, a);
  const last = cut(
    [...lastByKey.values()].map((a) => ({
      tipo: AUDIT_KIND_LABELS[a.kind],
      area: a.area,
      data: fmtDate(a.auditedAt),
      nota: a.score,
      auditor: a.auditorName,
      planoDeAcao: a.actions ?? 'Nenhuma ação registrada nesta auditoria.',
      criteriosAbaixoDoMaximo: a.items
        .filter((it) => it.score < it.max)
        .sort((x, y) => x.score / x.max - y.score / y.max)
        .slice(0, 6)
        .map((it) => `${it.label}: ${it.score} de ${it.max}${it.note ? ` (${it.note})` : ''}`),
    })),
    limit,
  );
  const evolution = area
    ? cut(
        history.map((a) => ({
          tipo: AUDIT_KIND_LABELS[a.kind],
          data: fmtDate(a.auditedAt),
          nota: a.score,
          auditor: a.auditorName,
        })),
        limit,
      )
    : null;
  const block = (label: string, xs: AuditAreaStatus[], avg: number | null) => ({
    tipo: label,
    ...(area ? {} : { notaMedia: avg ?? 'Sem auditoria registrada' }),
    areasDevendo: xs.filter((x) => x.isOverdue).length,
    areas: xs.map((x) => areaOut(x, now)),
  });
  const out = {
    fonte:
      'Tela Auditorias (5S mensal e conformidade de POPs trimestral).',
    retratoDe: fmtDateTime(now),
    recorte: [i.tipo ? AUDIT_KIND_LABELS[kind!] : 'os dois tipos', area ?? 'todas as áreas'].join(
      ', ',
    ),
    ...(total
      ? {}
      : {
          semDados:
            'Nenhuma auditoria registrada no sistema ainda: todas as áreas constam como devendo.',
        }),
    auditoriasRegistradas: total,
    ...(area || i.tipo ? {} : { auditoriasDevendoNoTotal: summary.overdue }),
    ...(kind === 'COMPLIANCE'
      ? {}
      : { cincoS: block(AUDIT_KIND_LABELS.FIVE_S, fiveS, summary.averageFiveS) }),
    ...(kind === 'FIVE_S'
      ? {}
      : {
          conformidade: block(AUDIT_KIND_LABELS.COMPLIANCE, compliance, summary.averageCompliance),
        }),
    ultimaAuditoriaDeCadaArea: last,
    ...(evolution ? { historicoDaArea: evolution } : {}),
    ...(total > list.length
      ? { aviso: `O histórico lido cobre as ${list.length} auditorias mais recentes de ${total}.` }
      : {}),
    regra:
      'Nota de 0 a 100, soma dos critérios. Devendo = área sem auditoria nenhuma ou com a próxima data vencida (5S a cada 30 dias, conformidade a cada 90). A nota média considera só as áreas já auditadas.',
  };
  return fit(out);
}

// ===========================================================================================
// componentes
// ===========================================================================================

export const COMPONENT_SITUATIONS = ['vencida', 'perto_do_fim', 'atencao', 'todas'] as const;
type ComponentSituation = (typeof COMPONENT_SITUATIONS)[number];
const KIND_SLUGS = COMPONENT_KIND_KEYS.map((k) => k.toLowerCase()) as [string, ...string[]];

export const componentsSchema = z.object({
  carro: z.string().trim().min(1).max(24).optional(),
  tipo: z.enum(KIND_SLUGS).optional(),
  situacao: z.enum(COMPONENT_SITUATIONS).optional(),
  vencem_em_dias: z.number().int().min(1).max(365).optional(),
  trocas: z.boolean().optional(),
  limite: z.number().int().min(1).max(LIST_MAX).optional(),
});
type ComponentsInput = z.infer<typeof componentsSchema>;

export const COMPONENT_STATUS_LABEL: Record<ComponentRow['status'], string> = {
  OVER: 'Vida esperada vencida',
  NEAR: `Perto do fim (${COMPONENT_NEAR_LIFE_PCT}% da vida ou mais)`,
  OK: 'Dentro da vida esperada',
};

/** O filtro de situação sobre a lista da tela (função pura). */
export function filterComponents(
  rows: readonly ComponentRow[],
  f: { kind?: ComponentKind; situacao: ComponentSituation; withinDays?: number },
): ComponentRow[] {
  return rows.filter((c) => {
    if (f.kind && c.kind !== f.kind) return false;
    if (f.situacao === 'vencida' && c.status !== 'OVER') return false;
    if (f.situacao === 'perto_do_fim' && c.status !== 'NEAR') return false;
    if (f.situacao === 'atencao' && c.status === 'OK') return false;
    if (
      f.withinDays !== undefined &&
      !(c.status !== 'OVER' && c.daysToLife !== null && c.daysToLife <= f.withinDays)
    )
      return false;
    return true;
  });
}

async function componentsLife(deps: PeopleQualityDeps, i: ComponentsInput) {
  const limit = limitOf(i.limite);
  let car: VehicleRef | null = null;
  if (i.carro) {
    car = await findCar(deps, i.carro);
    if (!car) return carNotFound(i.carro);
  }
  const kind = i.tipo ? (i.tipo.toUpperCase() as ComponentKind) : undefined;
  // Sem filtro de situação: a frota abre pelo que pede atenção; um carro abre com tudo.
  const situacao: ComponentSituation =
    i.situacao ?? (i.vencem_em_dias !== undefined || car ? 'todas' : 'atencao');
  const [summary, rows] = await Promise.all([
    deps.components.summary(),
    deps.components.list(car?.id),
  ]);
  const prefix = await prefixMap(
    deps,
    rows.map((r) => r.vehicleCode),
  );
  const fonte = 'Tela Componentes (componentes rastreados com vida por km).';
  const note =
    `Vida esperada vencida = km rodado desde a instalação maior ou igual à vida esperada; perto do fim = ${COMPONENT_NEAR_LIFE_PCT}% da vida ou mais. ` +
    'As vidas esperadas são ASSUMIDAS por tipo até a Manutenção fixar por modelo. "diasEstimados" usa a média diária de km do carro. Só entram componentes de carro ativo.';
  const filtered = filterComponents(rows, { kind, situacao, withinDays: i.vencem_em_dias });
  const list = cut(
    filtered.map((c) => ({
      carro: prefix(c.vehicleCode),
      componente: c.kindLabel,
      situacao: COMPONENT_STATUS_LABEL[c.status],
      vidaUsada: `${c.lifePct}%`,
      kmRodado: km(c.usedKm),
      vidaEsperada: km(c.expectedLifeKm),
      ...(c.remainingKm >= 0
        ? { kmRestante: km(c.remainingKm) }
        : { kmAlemDaVida: km(-c.remainingKm) }),
      ...(c.daysToLife !== null && c.remainingKm >= 0 ? { diasEstimados: c.daysToLife } : {}),
      instaladoEm: fmtDate(c.installedAt),
      motivoDaInstalacao: COMPONENT_CHANGE_REASONS[c.installReason] ?? c.installReason,
      ...(c.serialNumber ? { serie: c.serialNumber } : {}),
      ...(c.previousLifeKm !== null ? { vidaRealDoAnterior: km(c.previousLifeKm) } : {}),
    })),
    limit,
  );
  const recorte = [
    car ? `carro ${car.ccoPrefix ?? car.code}` : 'frota',
    kind ? COMPONENT_KINDS[kind].label : 'todos os tipos',
    {
      vencida: 'só vida esperada vencida',
      perto_do_fim: 'só perto do fim',
      atencao: 'vencidos e perto do fim',
      todas: 'todas as situações',
    }[situacao],
    ...(i.vencem_em_dias !== undefined
      ? [`fim da vida estimado em até ${i.vencem_em_dias} dias`]
      : []),
  ].join(', ');

  let changes: (Cuttable & Record<string, unknown>) | null = null;
  if (i.trocas) {
    const removed = await deps.prisma.vehicleComponent.findMany({
      where: {
        removedAt: { not: null },
        ...(car ? { vehicleId: car.id } : {}),
        ...(kind ? { kind } : {}),
      },
      orderBy: { removedAt: 'desc' },
      select: {
        kind: true,
        serialNumber: true,
        installedAtKm: true,
        removedAtKm: true,
        removedAt: true,
        removalReason: true,
        expectedLifeKm: true,
        vehicle: { select: { code: true, ccoPrefix: true } },
      },
    });
    const life = (r: (typeof removed)[number]) =>
      r.removedAtKm === null ? null : Math.max(0, r.removedAtKm - r.installedAtKm);
    const c = cut(
      removed.map((r) => {
        const real = life(r);
        return {
          carro: r.vehicle.ccoPrefix ?? r.vehicle.code,
          componente: COMPONENT_KINDS[r.kind as ComponentKind]?.label ?? r.kind,
          retiradoEm: fmtDate(r.removedAt),
          motivo:
            COMPONENT_CHANGE_REASONS[r.removalReason as keyof typeof COMPONENT_CHANGE_REASONS] ??
            r.removalReason ??
            'Sem motivo registrado',
          vidaReal: real === null ? 'Sem km na retirada' : km(real),
          vidaEsperada: km(r.expectedLifeKm),
          ...(real !== null
            ? {
                vidaRealSobreAEsperada: `${Math.round((real / Math.max(1, r.expectedLifeKm)) * 100)}%`,
              }
            : {}),
          ...(r.serialNumber ? { serie: r.serialNumber } : {}),
        };
      }),
      limit,
    );
    changes = {
      ...(removed.length
        ? {}
        : { semDados: 'Nenhuma troca de componente registrada neste recorte.' }),
      total: removed.length,
      porFalha: removed.filter((r) => r.removalReason === 'FALHA').length,
      porFalhaAntesDaVidaEsperada: removed.filter(
        (r) => r.removalReason === 'FALHA' && life(r) !== null && life(r)! < r.expectedLifeKm,
      ).length,
      emGarantia: removed.filter((r) => r.removalReason === 'GARANTIA').length,
      ...c,
    };
  }

  if (!summary.tracked && !changes?.total) {
    return {
      fonte,
      recorte,
      semDados:
        'Nenhum componente rastreado no cadastro: a tela Vida de componentes está vazia. Não é possível dizer que não há componente vencido, só que não há registro.',
      regra: note,
    };
  }
  const out = {
    fonte,
    recorte,
    retratoDe: fmtDateTime(nowOf(deps)),
    frota: {
      rastreados: summary.tracked,
      vidaEsperadaVencida: summary.over,
      pertoDoFim: summary.near,
    },
    porTipo: summary.byKind
      .filter((k) => !kind || k.kind === kind)
      .map((k) => ({
        componente: k.label,
        vidaEsperada: km(k.expectedLifeKm),
        ativos: k.active,
        vidaEsperadaVencida: k.over,
        pertoDoFim: k.near,
        trocas: k.removals,
        trocasPorFalha: k.failures,
        vidaMediaNaRetirada:
          k.avgLifeAtRemovalKm === null ? 'Sem troca com km registrado' : km(k.avgLifeAtRemovalKm),
      })),
    ...(car ? { componentesDoCarro: rows.length } : {}),
    componentes: {
      ...(filtered.length ? {} : { nenhum: 'Nenhum componente neste recorte.' }),
      ...list,
    },
    ...(changes ? { trocas: changes } : {}),
    regra: note,
  };
  return fit(out);
}

// ===========================================================================================
// laboratorio_pecas
// ===========================================================================================

export const LAB_RESULTS = ['reprovada', 'aprovada'] as const;
export const LAB_CLAIMS = ['aberta', 'aceita', 'negada', 'sem_reclamacao'] as const;
const CLAIM_OF: Record<(typeof LAB_CLAIMS)[number], keyof typeof WARRANTY_CLAIM_LABELS> = {
  aberta: 'OPENED',
  aceita: 'ACCEPTED',
  negada: 'DENIED',
  sem_reclamacao: 'NONE',
};

export const labSchema = z.object({
  fornecedor: z.string().trim().min(2).max(80).optional(),
  material: z.string().trim().min(2).max(80).optional(),
  carro: z.string().trim().min(1).max(24).optional(),
  resultado: z.enum(LAB_RESULTS).optional(),
  garantia: z.enum(LAB_CLAIMS).optional(),
  de: day.optional(),
  ate: day.optional(),
  limite: z.number().int().min(1).max(LIST_MAX).optional(),
});
type LabInput = z.infer<typeof labSchema>;

async function partsLab(deps: PeopleQualityDeps, i: LabInput) {
  const now = nowOf(deps);
  const limit = limitOf(i.limite, 15);
  let car: VehicleRef | null = null;
  if (i.carro) {
    car = await findCar(deps, i.carro);
    if (!car) return carNotFound(i.carro);
  }
  const [summary, scanned, suppliers, span] = await Promise.all([
    deps.quality.summary(),
    deps.quality.listInspections(LAB_SCAN),
    deps.quality.listSuppliers(),
    deps.prisma.partInspection.aggregate({
      _min: { inspectedAt: true },
      _max: { inspectedAt: true },
      _count: { _all: true },
    }),
  ]);
  const total = span._count._all;
  const fonte = 'Tela Qualidade de peças (inspeção técnica de peças e fornecedores).';
  if (!total)
    return {
      fonte,
      semDados:
        'Nenhuma inspeção de peça registrada na tela Qualidade de peças ainda. Não é possível dizer que não houve reprovação, só que não há registro.',
    };

  const fq = i.fornecedor ? norm(i.fornecedor) : null;
  const mq = i.material ? norm(i.material) : null;
  const from = i.de ? dayStart(i.de) : null;
  const to = i.ate ? dayEnd(i.ate) : null;
  const filtered = scanned.filter((r) => {
    if (fq && !norm(r.supplierName).includes(fq)) return false;
    if (mq && !(norm(r.materialCode) === mq || norm(r.materialDescription).includes(mq)))
      return false;
    if (car && r.vehicleCode !== car.code) return false;
    if (i.resultado && (r.result === 'REJECTED') !== (i.resultado === 'reprovada')) return false;
    if (i.garantia && r.claimStatus !== CLAIM_OF[i.garantia]) return false;
    const at = new Date(r.inspectedAt);
    if (from && at < from) return false;
    if (to && at > to) return false;
    return true;
  });
  const prefix = await prefixMap(
    deps,
    filtered.map((r) => r.vehicleCode),
  );
  const list = cut(
    filtered.map((r) => ({
      data: fmtDate(r.inspectedAt),
      peca: `${r.materialCode} · ${r.materialDescription}`.slice(0, 90),
      fornecedor: r.supplierName ?? 'Sem fornecedor',
      ...(r.vehicleCode ? { carro: prefix(r.vehicleCode) } : {}),
      ...(r.workOrderCode ? { os: r.workOrderCode } : {}),
      resultado: r.result === 'REJECTED' ? 'Reprovada' : 'Aprovada',
      motivo: PART_REJECTION_REASONS[r.reason] ?? r.reason,
      ...(r.kmInService !== null ? { kmEmServico: km(r.kmInService) } : {}),
      naGarantia: r.underWarranty,
      reclamacao: WARRANTY_CLAIM_LABELS[r.claimStatus] ?? r.claimStatus,
      ...(r.serialNumber ? { serie: r.serialNumber } : {}),
      ...(r.note ? { observacao: r.note.slice(0, 160) } : {}),
    })),
    limit,
  );
  const hasFilter = Boolean(fq || mq || car || i.resultado || i.garantia || from || to);
  const rejected = filtered.filter((r) => r.result === 'REJECTED');
  const reasons = new Map<string, number>();
  for (const r of rejected) reasons.set(r.reason, (reasons.get(r.reason) ?? 0) + 1);
  const supplierRows = suppliers.filter((s) =>
    fq ? norm(s.name).includes(fq) : s.rejections90d > 0 || s.claimsOpen > 0,
  );
  const supplierList = cut(
    supplierRows
      .sort(
        (a, b) =>
          b.rejections90d - a.rejections90d ||
          b.claimsOpen - a.claimsOpen ||
          a.name.localeCompare(b.name, 'pt-BR'),
      )
      .map((s) => ({
        fornecedor: s.name,
        ...(s.isActive ? {} : { inativo: true }),
        pecasNoCadastro: s.materials,
        reprovadas90dias: s.rejections90d,
        reclamacoesAbertas90dias: s.claimsOpen,
        prazoDeRespostaDaGarantia:
          s.claimSlaDays === null ? 'Não cadastrado' : `${s.claimSlaDays} dias`,
      })),
    10,
  );
  const out = {
    fonte,
    cobertura: `Há ${total} ${total === 1 ? 'inspeção de peça registrada' : 'inspeções de peça registradas'}, de ${fmtDate(span._min.inspectedAt)} a ${fmtDate(span._max.inspectedAt)}.`,
    ...(total > scanned.length
      ? {
          aviso: `A busca leu as ${scanned.length} inspeções mais recentes de ${total}; as mais antigas ficam fora da lista.`,
        }
      : {}),
    resumo90dias: {
      janela: `últimos ${LAB_SUMMARY_DAYS} dias até ${fmtDateTime(now)} (o cartão da tela)`,
      ...(summary.inspected90d
        ? {}
        : {
            semDados: `${NO_DATA}: nenhuma inspeção nos últimos ${LAB_SUMMARY_DAYS} dias. Última inspeção em ${fmtDate(span._max.inspectedAt)}.`,
          }),
      inspecionadas: summary.inspected90d,
      reprovadas: summary.rejected90d,
      reclamacoesDeGarantiaAbertas: summary.warrantyOpen,
      porFornecedor: summary.bySupplier.slice(0, 10).map((s) => ({
        fornecedor: s.supplierName,
        inspecionadas: s.inspected,
        reprovadas: s.rejected,
        reclamacoesAbertas: s.claimsOpen,
      })),
      ...(summary.bySupplier.length > 10
        ? { fornecedoresMostrados: `10 de ${summary.bySupplier.length}` }
        : {}),
      reprovacoesPorMotivo: summary.byReason.map((r) => ({
        motivo: PART_REJECTION_REASONS[r.reason] ?? r.reason,
        reprovacoes: r.count,
      })),
    },
    fornecedores: {
      criterio: fq
        ? `nome contém "${i.fornecedor}"`
        : 'fornecedores com reprovação ou reclamação aberta nos últimos 90 dias',
      ...list0(supplierList),
    },
    inspecoes: {
      recorte: hasFilter
        ? [
            i.fornecedor ? `fornecedor "${i.fornecedor}"` : null,
            i.material ? `peça "${i.material}"` : null,
            car ? `carro ${car.ccoPrefix ?? car.code}` : null,
            i.resultado ? `resultado ${i.resultado}` : null,
            i.garantia
              ? `garantia: ${WARRANTY_CLAIM_LABELS[CLAIM_OF[i.garantia]].toLowerCase().replace(/^garantia /, '')}`
              : null,
            from || to
              ? `de ${i.de ? fmtKey(i.de) : 'o início'} a ${i.ate ? fmtKey(i.ate) : 'hoje'}`
              : null,
          ]
            .filter(Boolean)
            .join(', ')
        : 'todas as inspeções lidas, da mais recente à mais antiga',
      ...(filtered.length
        ? {}
        : { semDados: hasFilter ? 'Nenhuma inspeção neste recorte.' : NO_DATA }),
      total: filtered.length,
      reprovadas: rejected.length,
      naGarantia: filtered.filter((r) => r.underWarranty).length,
      reclamacoesAbertas: filtered.filter((r) => r.claimStatus === 'OPENED').length,
      reprovacoesPorMotivo: [...reasons.entries()]
        .sort((a, b) => b[1] - a[1])
        .map(([reason, count]) => ({
          motivo: PART_REJECTION_REASONS[reason as keyof typeof PART_REJECTION_REASONS] ?? reason,
          reprovacoes: count,
        })),
      ...list,
    },
    regra:
      'O resumo de 90 dias é o da tela. "prazoDeRespostaDaGarantia" é o prazo combinado para o fornecedor responder a reclamação de garantia, não é prazo de entrega de peça. Reclamação aberta só existe em peça reprovada.',
  };
  return fit(out);
}
/** Lista de fornecedores com o aviso de "nenhum" no lugar da lista vazia. */
const list0 = (l: Cuttable) =>
  l.lista.length ? l : { nenhum: 'Nenhum fornecedor neste critério.', ...l };

// ===========================================================================================
// pendencias_abertas
// ===========================================================================================

/** Times do sininho (Administrador vê todos; Abastecedor não tem pendência). */
export const PENDING_TEAMS = [
  'PCM',
  'CCO',
  'PLANTAO',
  'SOCORRO',
  'MANUTENCAO',
  'MECANICO',
  'INSPETOR',
  'ESTOQUE',
  'LIMPEZA',
  'GESTAO',
] as const;
type PendingTeam = (typeof PENDING_TEAMS)[number];
/** O nome do time como o sininho escreve (pending.service.ts). */
export const TEAM_LABEL: Record<PendingTeam, string> = {
  PCM: 'PCM',
  CCO: 'CCO',
  PLANTAO: 'Plantão',
  SOCORRO: 'Socorro',
  MANUTENCAO: 'Manutenção',
  MECANICO: 'Mecânicos',
  INSPETOR: 'Inspeção',
  ESTOQUE: 'Almoxarifado',
  LIMPEZA: 'Limpeza',
  GESTAO: 'Gestão',
};
const teamLabel = (role: string) => TEAM_LABEL[role as PendingTeam] ?? role;

export const pendingSchema = z.object({
  time: z.enum(PENDING_TEAMS).optional(),
  tipo: z.enum(PENDING_KINDS).optional(),
  carro: z.string().trim().min(1).max(24).optional(),
  so_atrasadas: z.boolean().optional(),
  prazos: z.boolean().optional(),
  avisos: z.boolean().optional(),
  avisos_dias: z.number().int().min(1).max(NOTICE_MAX_DAYS).optional(),
  limite: z.number().int().min(1).max(LIST_MAX).optional(),
});
type PendingInput = z.infer<typeof pendingSchema>;

const minutesText = (min: number) =>
  min % (24 * 60) === 0 && min >= 24 * 60
    ? `${min / (24 * 60)} ${min === 24 * 60 ? 'dia' : 'dias'}`
    : min % 60 === 0
      ? `${min / 60} h`
      : `${min} min`;

/** A linha do catálogo de prazos de um tipo (a única tabela de prazos do sininho). */
export function catalogLine(kind: PendingKind) {
  const rule = PENDING_CATALOG[kind];
  return {
    tipo: PENDING_KIND_LABELS[kind],
    timeResponsavel: rule.teams.map(teamLabel).join(' e '),
    prazoParaResolver:
      kind === 'replacement' || kind === 'kit'
        ? `${minutesText(rule.slaMin)} (ou a janela da própria demanda)`
        : minutesText(rule.slaMin),
    ...(rule.warnMin > 0 ? { viraAtencaoApos: minutesText(rule.warnMin) } : {}),
    escalaPara: rule.escalateTo.map(teamLabel).join(' e '),
  };
}

async function openPendings(deps: PeopleQualityDeps, i: PendingInput) {
  const now = nowOf(deps);
  const limit = limitOf(i.limite);
  let car: VehicleRef | null = null;
  if (i.carro) {
    car = await findCar(deps, i.carro);
    if (!car) return carNotFound(i.carro);
  }
  // Administrador vê todas; o time vê as dele e as que escalaram para ele (a regra do sininho).
  const [everything, ofTeam] = await Promise.all([
    deps.pending.inbox(NO_USER, UserRole.ADMIN),
    i.time ? deps.pending.inbox(NO_USER, i.time as UserRole) : Promise.resolve(null),
  ]);
  const base = ofTeam ? ofTeam.items : everything.items;
  // Pendência atribuída a uma pessoa do time (ex.: "Serviço atribuído a você") só aparece no sininho dela.
  const seen = new Set(base.map((p) => p.id));
  const personal = i.time
    ? everything.items.filter((p) => !seen.has(p.id) && p.teams.includes(i.time as never))
    : [];
  const scope = (xs: PendingItem[]) =>
    xs.filter(
      (p) =>
        (!i.tipo || p.kind === i.tipo) &&
        (!car || p.vehicleCode === car.code) &&
        (!i.so_atrasadas || p.overdue),
    );
  const items = scope([...base, ...personal]);
  const personalIds = new Set(personal.map((p) => p.id));
  const prefix = await prefixMap(
    deps,
    items.map((p) => p.vehicleCode),
  );
  const list = cut(
    items.map((p) => {
      const car2 = prefix(p.vehicleCode);
      return {
        pendencia: plainDeadline(withPrefix(p.title, p.vehicleCode, car2) ?? p.title),
        ...(p.detail
          ? {
              detalhe: plainDeadline(withPrefix(p.detail, p.vehicleCode, car2) ?? p.detail).slice(
                0,
                160,
              ),
            }
          : {}),
        tipo: pendingKindLabel(p),
        ...(car2 ? { carro: car2 } : {}),
        time: p.teams.map(teamLabel).join(' e '),
        esperandoHa: spanText(now.getTime() - new Date(p.since).getTime()),
        prazo: fmtDateTime(p.dueAt),
        ...(p.overdue
          ? { prazoVencidoHa: spanText(now.getTime() - new Date(p.dueAt).getTime()) }
          : {}),
        ...(p.escalatedAt ? { escaladaEm: fmtDateTime(p.escalatedAt) } : {}),
        ...(personalIds.has(p.id) ? { pessoal: true } : {}),
      };
    }),
    limit,
  );
  const byKind = new Map<PendingKind, { abertas: number; comPrazoVencido: number }>();
  const byTeam = new Map<string, { abertas: number; comPrazoVencido: number }>();
  for (const p of items) {
    const k = byKind.get(p.kind) ?? { abertas: 0, comPrazoVencido: 0 };
    k.abertas += 1;
    if (p.overdue) k.comPrazoVencido += 1;
    byKind.set(p.kind, k);
    const owner = p.teams[0] ?? 'PCM';
    const t = byTeam.get(owner) ?? { abertas: 0, comPrazoVencido: 0 };
    t.abertas += 1;
    if (p.overdue) t.comPrazoVencido += 1;
    byTeam.set(owner, t);
  }
  const kinds: PendingKind[] = i.prazos
    ? [...PENDING_KINDS].filter((k) => !i.tipo || k === i.tipo)
    : i.tipo
      ? [i.tipo]
      : [];
  const recorte = [
    i.time ? `time ${teamLabel(i.time)}` : 'todos os times',
    i.tipo ? `tipo "${PENDING_KIND_LABELS[i.tipo]}"` : null,
    car ? `carro ${car.ccoPrefix ?? car.code}` : null,
    i.so_atrasadas ? 'só com o prazo vencido' : null,
  ]
    .filter(Boolean)
    .join(', ');
  const out: Record<string, unknown> = {
    fonte:
      'O "Aguardando" do sininho: pendências abertas agora, pelo estado real (fecham sozinhas quando o estado muda).',
    retratoDe: fmtDateTime(everything.generatedAt),
    recorte,
    rotulosDoSininho:
      'Os tipos são os rótulos do sininho e não fecham com os indicadores. "Preventiva vencida" e "Preventiva no limite do km" são avisos do sininho (parada programada que passou da data; carro a ±500 km ou 7 dias do limite): o número de preventivas Vencidas é só o da lista Preventivas na tolerância (preventivas_na_tolerancia). "Carro na fila da garagem" inclui o carro da fila travado por peça, que no fluxo conta no Bacalhau: a fila e o Bacalhau do fluxo são os de frota_agora.',
    ...(items.length
      ? {}
      : {
          nenhuma: `Nenhuma pendência aberta agora neste recorte (${everything.items.length} abertas no sistema, somando todos os times).`,
        }),
    abertas: items.length,
    comPrazoVencido: items.filter((p) => p.overdue).length,
    escaladas: items.filter((p) => p.escalatedAt).length,
    ...(i.time
      ? {
          doTime: scope(base.filter((p) => p.teams.includes(i.time as never))).length,
          escaladasDeOutrosTimesParaEste: scope(
            base.filter((p) => !p.teams.includes(i.time as never)),
          ).length,
          pessoaisDeAlguemDoTime: scope(personal).length,
        }
      : {
          porTime: [...byTeam.entries()]
            .sort((a, b) => b[1].abertas - a[1].abertas)
            .map(([team, v]) => ({ time: teamLabel(team), ...v })),
        }),
    porTipo: [...byKind.entries()]
      .sort((a, b) => b[1].abertas - a[1].abertas)
      .map(([k, v]) => ({
        tipo: PENDING_KIND_LABELS[k],
        ...v,
        prazoParaResolver: catalogLine(k).prazoParaResolver,
      })),
    pendencias: { ordem: 'prazo vencido primeiro, depois a gravidade e a mais antiga', ...list },
    ...(kinds.length ? { prazosDoCatalogo: kinds.map(catalogLine) } : {}),
    regra:
      'Prazo = o do catálogo do sininho, contado do começo da espera; passou do prazo, a pendência fica com o prazo vencido e escala para o time indicado. "porTime" atribui cada pendência ao primeiro time responsável. A IA não sabe de qual time é quem pergunta: informe o time.',
  };
  if (i.avisos) {
    const days = i.avisos_dias ?? NOTICE_DEFAULT_DAYS;
    const since = new Date(now.getTime() - days * DAY);
    const where: Prisma.NotificationWhereInput = {
      createdAt: { gte: since },
      role: i.time ? (i.time as UserRole) : { not: null },
    };
    const [count, notes] = await Promise.all([
      deps.prisma.notification.count({ where }),
      deps.prisma.notification.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: limit,
        select: { role: true, title: true, body: true, severity: true, createdAt: true },
      }),
    ]);
    const notices = {
      mostrando:
        notes.length === count ? `todos (${count})` : `mostrando ${notes.length} de ${count}`,
      lista: notes.map((n) => ({
        quando: fmtDateTime(n.createdAt),
        time: n.role ? teamLabel(n.role) : null,
        aviso: plainDeadline(n.title),
        texto: plainDeadline(n.body).slice(0, 140),
        ...(n.severity === 'critical' ? { critico: true } : {}),
      })),
    };
    out.avisosEnviados = {
      janela: `${days === 1 ? 'último dia' : `últimos ${days} dias`}, desde ${fmtDateTime(since)}`,
      recorte: i.time ? `avisos para o time ${teamLabel(i.time)}` : 'avisos para todos os times',
      ...(count ? {} : { semDados: `${NO_DATA}: nenhum aviso para time nesta janela.` }),
      total: count,
      ...notices,
      nota: 'Só os avisos enviados a um time. Aviso enviado a uma pessoa não entra, e o texto dos avisos cita o carro pelo número interno (759 = 81759 no lote E8, 15 = 80015 no AR9).',
    };
  }
  return fit(out);
}

// ===========================================================================================
// quadro_daily
// ===========================================================================================

export const dailyBoardSchema = z.object({});

async function dailyBoard(deps: PeopleQualityDeps) {
  const now = nowOf(deps);
  const [d, lastBreak] = await Promise.all([
    deps.metrics.daily(now),
    deps.prisma.failureEvent.aggregate({
      where: { isUnscheduledReturn: true },
      _max: { reportedAt: true },
    }),
  ]);
  // Quebra chega por remessa: zero numa janela depois da última quebra registrada é falta de dado.
  const lastBreakAt = lastBreak._max.reportedAt;
  const startYesterday = new Date(dayStart(localKey(now)).getTime() - DAY);
  const noBreakData = (windowStart: Date) =>
    !lastBreakAt || lastBreakAt.getTime() < windowStart.getTime()
      ? `${NO_DATA}.${lastBreakAt ? ` Quebras atualizadas até ${(fmtDate(lastBreakAt) as string).slice(0, 5)}.` : ''} ${AFTER_LAST_DAY_NOTE}`
      : null;
  // As viagens perdidas apuradas pelo CCO vêm nas ocorrências. A Daily já devolve nulo na janela que
  // fica inteira depois da última ocorrência recebida (`through`): aqui o nulo vira a frase, nunca zero.
  const tripsThrough = d.lostTrips.through;
  const tripValue = (value: number | null) =>
    value ?? `${NO_DATA}.${tripsThrough ? ` Ocorrências do CCO atualizadas até ${fmtKey(tripsThrough).slice(0, 5)}.` : ''} ${AFTER_LAST_DAY_NOTE}`;
  const noDataYesterday = noBreakData(startYesterday);
  const noData7 = noBreakData(new Date(now.getTime() - 7 * DAY));
  const prefix = await prefixMap(
    deps,
    d.repeatVehicles30d.map((v) => v.vehicleCode),
  );
  const yesterday = fmtKey(localKey(new Date(dayStart(localKey(now)).getTime() - DAY / 2)));
  const w30 = `últimos 30 dias corridos (${fmtDateTime(new Date(now.getTime() - 30 * DAY))} até ${fmtDateTime(now)})`;
  // O MKBF da Daily é o "MKBF últimos 30 dias" do Dashboard: hoje e os 29 dias anteriores, até o último dia com km e fichas de quebra.
  const mkbfFrom = fmtKey(localKey(new Date(dayStart(localKey(now)).getTime() - 29 * DAY + DAY / 2)));
  const mkbfCut = d.mkbf.through ? fmtKey(d.mkbf.through.day) : null;
  const w7 = `últimos 7 dias corridos (desde ${fmtDateTime(new Date(now.getTime() - 7 * DAY))})`;
  const variation =
    d.mkbf.last30 !== null && d.mkbf.previous30
      ? `${d.mkbf.last30 >= d.mkbf.previous30 ? '+' : '−'}${Math.abs(Math.round(((d.mkbf.last30 - d.mkbf.previous30) / d.mkbf.previous30) * 100))}%`
      : null;
  const checklist = d.dailyChecks.checked
    ? {
        frota: d.dailyChecks.fleet,
        carrosComChecklistHoje: d.dailyChecks.checked,
        reprovados: d.dailyChecks.nok,
      }
    : {
        frota: d.dailyChecks.fleet,
        semDados: `Nenhum checklist diário registrado hoje (${fmtKey(localKey(now))}); use checklist_diario para ver até quando há registro.`,
      };
  return {
    fonte:
      'Quadro das janelas móveis (30 dias, 7 dias, ontem e agora). Cada número abaixo traz a SUA janela: não é o mês corrente. Não cite nome de tela para este quadro.',
    retratoDe: fmtDateTime(now),
    mkbf: {
      janela: `últimos 30 dias (de ${mkbfFrom} até hoje), contra os 30 dias anteriores`,
      ...(mkbfCut
        ? { contaAte: `${mkbfCut}. ${internalNote(`é o último dia com km e ${d.mkbf.through?.by === 'fichas' ? 'fichas de quebra' : 'km'}. O km e as quebras abaixo contam até esse dia; os dias seguintes não têm número e não são zero quebra. Ao usuário, só "Dados atualizados até" e esse dia.`)}` }
        : {}),
      ...(d.mkbf.last30 === null
        ? { semDados: `${NO_DATA}: ${d.mkbf.through?.beforePeriod ? 'nenhum dia dos últimos 30 tem km e fichas de quebra' : 'sem km ou sem quebra nos últimos 30 dias'}.` }
        : { mkbfKm: Math.round(d.mkbf.last30) }),
      mkbf30DiasAnteriores: d.mkbf.previous30 === null ? NO_DATA : Math.round(d.mkbf.previous30),
      ...(variation ? { variacao: variation } : {}),
      kmRodado: Math.round(d.mkbf.kmLast30),
      quebras: d.mkbf.returnsLast30,
      nota: 'Não é o MKBF do mês do cartão do Dashboard: é o mesmo número de "MKBF últimos 30 dias" da seção Agora.',
    },
    disponibilidade: {
      agora: pct(d.availability.now),
      agoraEh: 'carros da frota em situação de operar agora ÷ frota ativa',
      media7Dias: d.availability.last7 === null ? NO_DATA : pct(d.availability.last7),
      meta: pct(d.availability.target, 0),
    },
    retrabalho: {
      janela: w30,
      ...(d.rework.inspectionsLast30
        ? { taxa: pct(d.rework.rateLast30) }
        : { semDados: `${NO_DATA}: nenhuma inspeção de serviço nos últimos 30 dias.` }),
      inspecoes: d.rework.inspectionsLast30,
      reprovacoes: d.rework.rejectionsLast30,
    },
    viagensPerdidas: {
      ontem: tripValue(d.lostTrips.yesterday),
      ultimos7Dias: tripValue(d.lostTrips.last7),
      ultimos30Dias: tripValue(d.lostTrips.last30),
      ...(tripsThrough && d.lostTrips.last7 !== null
        ? { ocorrenciasDoCcoAte: `${fmtKey(tripsThrough)}. ${internalNote('os números contam só até esse dia. Ao usuário, só "Dados atualizados até" e esse dia.')}` }
        : {}),
      ...(d.lostTrips.estimated
        ? { estimativa: 'A base não tem viagem perdida apurada pelo CCO: os três números são uma estimativa pelas janelas de reposição vencidas. Diga "estimativa" ao citar.' }
        : {}),
      fonteDoNumero: d.lostTrips.note,
    },
    quebras: {
      ultimaQuebraRegistrada: fmtDateTime(lastBreakAt) ?? 'Nenhuma quebra registrada',
      ontem: noDataYesterday ?? d.events.yesterday,
      ultimos7Dias: noData7 ?? d.events.last7,
      ...(noData7 || d.events.fichasThrough ? {} : { mediaPorDia7Dias: d.events.avgPerDay7 }),
      ...(d.events.fichasThrough
        ? { fichasDeQuebraAte: `${fmtKey(d.events.fichasThrough)}. ${internalNote('depois desse dia só entram as quebras registradas no próprio sistema: zero ou número baixo ali não é dia sem quebra. Ao usuário, só "Fichas de quebra atualizadas até" e esse dia.')}` }
        : {}),
      ontemEh: yesterday,
      janela7: w7,
    },
    os: {
      abertas: d.workOrders.open,
      comPrevisaoVencida: d.workOrders.overdue,
      abertasOntem: d.workOrders.openedYesterday,
      liberadasOntem: d.workOrders.releasedYesterday,
      carrosNaFilaDaGaragem: d.workOrders.inQueue,
      carrosAguardandoPeca: d.workOrders.waitingPart,
      regra:
        'OS aberta conta a partir da entrada na garagem; a que aguarda atuação, a de limpeza e a OS ligada (preventiva encaixada) ficam fora.',
      filaEPecaSaoDoFluxo:
        'carrosNaFilaDaGaragem e carrosAguardandoPeca são CARROS, lidos do fluxo da garagem: os mesmos números de Fila da garagem e Bacalhau de frota_agora, do Dashboard e da Garagem. O carro da fila travado por peça conta em Bacalhau. Não são contagem de OS: para "quantas OS abertas agora", o número é o de os_lista.',
    },
    checklistDiarioHoje: checklist,
    falhasMaisFrequentes7Dias: d.topFailures7d.map((f) => ({
      falha: f.description,
      quebras: f.count,
    })),
    carrosComDuasOuMaisQuebrasEm30Dias: {
      nota: 'Carros reincidentes: os 8 carros com mais quebras em 30 dias, dos quais só os com 2 ou mais aparecem. NÃO é a lista "Falhas reincidentes" da Garagem (a mesma falha de novo no mesmo carro): para essa use falhas_reincidentes.',
      total: d.repeatVehicles30d.length,
      lista: d.repeatVehicles30d.map((v) => ({
        carro: prefix(v.vehicleCode),
        quebras: v.count,
        ultima: fmtDate(v.lastAt),
      })),
    },
    rotinaDeHoje: {
      carrosSemKmLancadoHaMaisDe2Dias: d.staleOdometer,
      materiaisNoPontoDePedido: d.kanbanBelow,
      componentesAlemDaVidaEsperada: d.componentsOverLife,
      auditoriasDevendo: d.auditsOverdue,
    },
    fichasDeManutencao30Dias: d.maintenanceRecords
      ? {
          janela: w30,
          fichas: d.maintenanceRecords.last30,
          custoDePecas: 'Use custo_pecas com o mesmo período: é a base única de valores em reais (o cartão Custo de manutenção).',
          defeitosMaisConstatados: d.maintenanceRecords.topFound.map((f) => ({
            defeito: f.label,
            fichas: f.count,
          })),
        }
      : {
          semDados: `${NO_DATA}: nenhuma ficha de manutenção aberta nos últimos 30 dias (veja cobertura_dos_dados para saber até que dia há ficha).`,
        },
    viagens30Dias: d.trips
      ? {
          janela: w30,
          programadas: d.trips.planned30,
          monitoradas: d.trips.monitored30,
          perdidas: d.trips.lost30,
        }
      : { semDados: `${NO_DATA}: nenhuma viagem nos últimos 30 dias.` },
    aviso:
      internalNote('as janelas móveis andam com o relógio: se o km, as fichas ou as viagens estiverem atualizados só até dias atrás, o quadro mostra menos do que aconteceu. Confira com cobertura_dos_dados antes de comparar com o Dashboard; ao usuário, só a data.'),
  };
}

// ===========================================================================================
// retrabalho
// ===========================================================================================

export const reworkSchema = z.object({
  de: day,
  ate: day,
  carro: z.string().trim().min(1).max(24).optional(),
  limite: z.number().int().min(1).max(LIST_MAX).optional(),
});
type ReworkInput = z.infer<typeof reworkSchema>;

const inspectionSelect = {
  inspectedAt: true,
  inspectorId: true,
  result: true,
  note: true,
  reasonCode: { select: { code: true, description: true } },
  measurements: {
    select: {
      description: true,
      value: true,
      unit: true,
      minValue: true,
      maxValue: true,
      isWithinSpec: true,
    },
  },
  task: {
    select: {
      id: true,
      code: true,
      description: true,
      technicianId: true,
      technicianIds: true,
      reopenedCount: true,
      specialty: { select: { name: true } },
      workOrder: {
        select: { code: true, vehicle: { select: { id: true, code: true, ccoPrefix: true } } },
      },
    },
  },
} satisfies Prisma.InspectionSelect;
type InspectionRow = Prisma.InspectionGetPayload<{ select: typeof inspectionSelect }>;

/** Conta e reparte as inspeções (função pura): a taxa é reprovações ÷ inspeções, como MetricsService.internalRework. */
export function reworkBreakdown(
  rows: readonly InspectionRow[],
  nameOf: (id: string) => string | null,
) {
  const rejected = rows.filter((r) => r.result === InspectionResult.REJECTED);
  const count = <K>(keys: (r: InspectionRow) => K[], source: readonly InspectionRow[]) => {
    const m = new Map<K, number>();
    for (const r of source) for (const k of keys(r)) m.set(k, (m.get(k) ?? 0) + 1);
    return m;
  };
  const techKeys = (r: InspectionRow) => {
    const ids = taskTechnicianIds(r.task);
    return ids.length ? ids : ['—'];
  };
  const inspectedByTech = count(techKeys, rows);
  const rejectedByTech = count(techKeys, rejected);
  const byCar = new Map<string, { carro: string; reprovacoes: number; servicos: Set<string> }>();
  for (const r of rejected) {
    const v = r.task.workOrder.vehicle;
    const cur = byCar.get(v.id) ?? {
      carro: v.ccoPrefix ?? v.code,
      reprovacoes: 0,
      servicos: new Set<string>(),
    };
    cur.reprovacoes += 1;
    cur.servicos.add(r.task.id);
    byCar.set(v.id, cur);
  }
  return {
    inspections: rows.length,
    rejections: rejected.length,
    rate: rows.length ? rejected.length / rows.length : null,
    byReason: [
      ...count((r) => [r.reasonCode?.description ?? 'Sem motivo registrado'], rejected).entries(),
    ]
      .sort((a, b) => b[1] - a[1])
      .map(([motivo, reprovacoes]) => ({ motivo, reprovacoes })),
    bySpecialty: [...count((r) => [r.task.specialty.name], rejected).entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([especialidade, reprovacoes]) => ({ especialidade, reprovacoes })),
    byTechnician: [...rejectedByTech.entries()]
      .map(([id, reprovacoes]) => ({
        mecanico:
          id === '—' ? 'Sem mecânico registrado' : (nameOf(id) ?? 'Mecânico fora do cadastro'),
        reprovacoes,
        servicosInspecionados: inspectedByTech.get(id) ?? 0,
      }))
      .sort(
        (a, b) => b.reprovacoes - a.reprovacoes || a.mecanico.localeCompare(b.mecanico, 'pt-BR'),
      ),
    byCar: [...byCar.values()]
      .sort((a, b) => b.reprovacoes - a.reprovacoes)
      .map((c) => ({
        carro: c.carro,
        reprovacoes: c.reprovacoes,
        servicosReprovados: c.servicos.size,
      })),
  };
}

async function reworkDetail(deps: PeopleQualityDeps, i: ReworkInput) {
  const limit = limitOf(i.limite, 10);
  let car: VehicleRef | null = null;
  if (i.carro) {
    car = await findCar(deps, i.carro);
    if (!car) return carNotFound(i.carro);
  }
  let de = i.de <= i.ate ? i.de : i.ate;
  const ate = i.de <= i.ate ? i.ate : i.de;
  const trimmed = daysBetween(de, ate) + 1 > PERIOD_MAX_DAYS;
  if (trimmed) de = addDays(ate, -(PERIOD_MAX_DAYS - 1));
  const from = dayStart(de);
  const to = dayEnd(ate);
  const [total, rows, span] = await Promise.all([
    deps.metrics.internalRework(from, to, car?.id),
    deps.prisma.inspection.findMany({
      where: {
        inspectedAt: { gte: from, lte: to },
        ...(car ? { task: { workOrder: { vehicleId: car.id } } } : {}),
      },
      orderBy: { inspectedAt: 'desc' },
      select: inspectionSelect,
    }),
    deps.prisma.inspection.aggregate({
      _min: { inspectedAt: true },
      _max: { inspectedAt: true },
      _count: { _all: true },
    }),
  ]);
  const techIds = [...new Set(rows.flatMap((r) => taskTechnicianIds(r.task)))];
  const inspectorIds = [...new Set(rows.map((r) => r.inspectorId))];
  const [techs, users] = await Promise.all([
    techIds.length
      ? deps.prisma.technician.findMany({
          where: { id: { in: techIds } },
          select: { id: true, name: true },
        })
      : [],
    inspectorIds.length
      ? deps.prisma.user.findMany({
          where: { id: { in: inspectorIds } },
          select: { id: true, name: true },
        })
      : [],
  ]);
  const techName = new Map(techs.map((t) => [t.id, t.name]));
  const userName = new Map(users.map((u) => [u.id, u.name]));
  const b = reworkBreakdown(rows, (id) => techName.get(id) ?? null);
  const num = (v: Prisma.Decimal | null) => (v === null ? null : Number(v));
  const rejections = cut(
    rows
      .filter((r) => r.result === InspectionResult.REJECTED)
      .map((r) => {
        const off = r.measurements.filter((m) => !m.isWithinSpec);
        return {
          quando: fmtDateTime(r.inspectedAt),
          carro: r.task.workOrder.vehicle.ccoPrefix ?? r.task.workOrder.vehicle.code,
          os: r.task.workOrder.code,
          servico: `${r.task.code} · ${r.task.description}`.slice(0, 120),
          mecanicos:
            taskTechnicianIds(r.task)
              .map((id) => techName.get(id))
              .filter(Boolean)
              .join(', ') || 'sem mecânico registrado',
          inspetor: userName.get(r.inspectorId) ?? null,
          motivo: r.reasonCode?.description ?? 'Sem motivo registrado',
          ...(r.note ? { observacao: r.note.slice(0, 160) } : {}),
          ...(off.length
            ? {
                medicoesForaDaFaixa: off
                  .slice(0, 4)
                  .map(
                    (m) =>
                      `${m.description}: ${num(m.value)} ${m.unit} (faixa ${num(m.minValue) ?? '—'} a ${num(m.maxValue) ?? '—'})`,
                  ),
              }
            : {}),
          vezesQueOServicoFoiReaberto: r.task.reopenedCount,
        };
      }),
    limit,
  );
  const perTech = cut(b.byTechnician, 10);
  const perCar = cut(b.byCar, 10);
  const out = {
    fonte:
      'Inspeções de serviço da OS. O total é o do indicador Retrabalho (Indicadores da oficina).',
    periodo: `${fmtKey(de)} a ${fmtKey(ate)}`,
    ...(trimmed ? { aviso: `Período encurtado para os últimos ${PERIOD_MAX_DAYS} dias.` } : {}),
    ...(car ? { carro: car.ccoPrefix ?? car.code } : {}),
    cobertura: span._count._all
      ? `Há ${span._count._all} ${span._count._all === 1 ? 'inspeção de serviço registrada' : 'inspeções de serviço registradas'}, de ${fmtDate(span._min.inspectedAt)} a ${fmtDate(span._max.inspectedAt)}.`
      : 'Nenhuma inspeção de serviço registrada no sistema ainda.',
    ...(total.inspections
      ? {}
      : {
          semDados: `${NO_DATA}: nenhuma inspeção de serviço no período.`,
          notaInterna: internalNote('sem inspeção não há taxa de retrabalho: não trate como taxa zero.'),
        }),
    inspecoes: total.inspections,
    reprovacoes: total.rejections,
    taxaDeRetrabalho: total.rate === null ? null : pct(total.rate),
    ...(total.inspections
      ? {
          reprovacoesPorMotivo: b.byReason,
          reprovacoesPorEspecialidade: b.bySpecialty,
          porMecanico: perTech,
          porCarro: perCar,
          ultimasReprovacoes: rejections,
        }
      : {}),
    regra:
      'Taxa de retrabalho = inspeções reprovadas ÷ inspeções feitas no período. Serviço com vários mecânicos conta a reprovação para cada um. Reprovação com motivo reabre o serviço. Só entram inspeções lançadas no sistema.',
  };
  return fit(out);
}

// ===========================================================================================
// Definições
// ===========================================================================================

export const TEAM_TOOL_NAME = 'equipe_tecnica';
export const CHECKLIST_TOOL_NAME = 'checklist_diario';
export const AUDITS_TOOL_NAME = 'auditorias';
export const COMPONENTS_TOOL_NAME = 'componentes';
export const LAB_TOOL_NAME = 'laboratorio_pecas';
export const PENDING_TOOL_NAME = 'pendencias_abertas';
export const DAILY_BOARD_TOOL_NAME = 'quadro_daily';
export const REWORK_TOOL_NAME = 'retrabalho';

const CAR_FIELD = {
  type: 'string',
  description:
    'Carro pelo prefixo do CCO que a tela mostra (ex.: 81759), pelo número do carro (759) ou pela placa',
} as const;
const LIMIT_FIELD = {
  type: 'integer',
  minimum: 1,
  maximum: LIST_MAX,
  description: `Quantas linhas por lista (padrão ${LIST_DEFAULT}, máximo ${LIST_MAX}); a saída diz "mostrando N de M"`,
} as const;
const DAY_FIELD = (what: string) =>
  ({ type: 'string', description: `${what}, AAAA-MM-DD` }) as const;
const rangeLabel = (i: Record<string, unknown>) => {
  const de = String(i.de ?? i.data ?? '');
  const ate = String(i.ate ?? i.data ?? '');
  const d = (s: string) => `${s.slice(8, 10)}/${s.slice(5, 7)}`;
  if (!ISO_DAY.test(de) && !ISO_DAY.test(ate)) return '';
  if (!ISO_DAY.test(de) || !ISO_DAY.test(ate) || de === ate)
    return ` de ${d(ISO_DAY.test(de) ? de : ate)}`;
  return ` de ${d(de)} a ${d(ate)}`;
};
const carLabel = (i: Record<string, unknown>) => (i.carro ? ` do carro ${String(i.carro)}` : '');

export function buildPeopleQualityTools(deps: PeopleQualityDeps): IaToolDef[] {
  return [
    {
      name: TEAM_TOOL_NAME,
      description:
        'A equipe de mecânicos da manutenção (tela Cadastros › Mecânicos e alocação dos mecânicos da Garagem). Traz: quadro (mecânicos ativos por especialidade e nível 1/2/3, inspetores, quem atua em elétrico), carga de serviço (serviços abertos por mecânico), alocação AGORA (quem está em serviço, em qual carro, OS e serviço, desde quando; quem está livre; serviços sem mecânico), treinamentos (vencidos, a vencer em 30 dias, por tipo, e mecânicos de elétrico SEM alta tensão válida) e, com foco "producao" e um período, os serviços concluídos por mecânico com horas de relógio e reaberturas. QUANDO USAR: "tem mecânico de elétrico sem alta tensão?", "quais treinamentos vencem?", "quem está com mais serviço?", "quais mecânicos estão livres?", "quem está trabalhando no 81759?" (informe carro), "quantos eletricistas sênior temos?" (informe especialidade), "quem trabalhou no 81759 esta semana e quanto tempo levou?" (foco producao + carro + período). O sistema guarda mecânico, início e fim de cada serviço; só o custo de mão de obra em reais não é calculado.',
      schema: teamSchema,
      inputSchema: {
        type: 'object',
        properties: {
          foco: {
            type: 'string',
            enum: [...TEAM_FOCUS],
            description:
              'quadro (níveis e carga), alocacao (quem faz o quê agora), treinamentos, producao (serviços concluídos no período) ou tudo (padrão: quadro + alocação + treinamentos)',
          },
          tecnico: { type: 'string', description: 'Nome (ou parte) ou matrícula de um mecânico' },
          especialidade: {
            type: 'string',
            description: 'Especialidade (ex.: Elétrica, Mecânica); parte do nome serve',
          },
          carro: CAR_FIELD,
          de: DAY_FIELD(
            `Início do período da produção (padrão: últimos ${PRODUCTION_DEFAULT_DAYS} dias)`,
          ),
          ate: DAY_FIELD('Fim do período da produção (inclusive)'),
          limite: LIMIT_FIELD,
        },
        additionalProperties: false,
      },
      label: (i) =>
        i.foco === 'treinamentos'
          ? 'Treinamentos da equipe'
          : i.foco === 'producao'
            ? `Serviços concluídos por mecânico${carLabel(i)}${rangeLabel(i)}`
            : i.carro
              ? `Mecânicos no carro ${String(i.carro)}`
              : i.foco === 'alocacao'
                ? 'Alocação dos mecânicos agora'
                : i.tecnico
                  ? `Mecânico ${String(i.tecnico)}`
                  : 'Equipe de mecânicos',
      run: (i) => technicalTeam(deps, i as TeamInput),
    },
    {
      name: CHECKLIST_TOOL_NAME,
      description:
        'Checklist diário de conservação (tela Checklist). Num dia: frota, carros conferidos, aprovados, reprovados e sem checklist, os carros reprovados com os itens reprovados, o conferente e o evento corretivo aberto, os itens que mais reprovam, checklists por conferente e a lista dos carros sem checklist. Num intervalo (até 31 dias): dia a dia, itens que mais reprovam, carros reprovados e conferentes. Com carro: os checklists daquele carro (sem data, os últimos de qualquer dia). Sem data, vale hoje. QUANDO USAR: "quantos carros sem checklist hoje?", "quais itens mais reprovam este mês?", "o 81759 reprovou em quê ontem?", "qual conferente mais reprova?". A saída diz até que dia há checklist registrado; dia sem registro vem como "Sem dados para este período", não como zero.',
      schema: checklistSchema,
      inputSchema: {
        type: 'object',
        properties: {
          data: DAY_FIELD('Um dia só'),
          de: DAY_FIELD('Início do intervalo'),
          ate: DAY_FIELD('Fim do intervalo (inclusive)'),
          carro: CAR_FIELD,
          limite: LIMIT_FIELD,
        },
        additionalProperties: false,
      },
      label: (i) => `Checklist diário${carLabel(i)}${rangeLabel(i) || (i.carro ? '' : ' de hoje')}`,
      run: (i) => dailyChecklist(deps, i as ChecklistInput),
    },
    {
      name: AUDITS_TOOL_NAME,
      description:
        'Auditorias 5S (mensal) e de conformidade de POPs (trimestral), por área (tela Auditorias). Traz por área a nota atual (0 a 100), a anterior e a variação, a data da última, a próxima data e se está devendo (nunca auditada ou com a próxima data vencida); a nota média de cada tipo; o total devendo; e, da última auditoria de cada área, o plano de ação e os critérios com nota abaixo do máximo. Com área, traz também o histórico de notas dela. QUANDO USAR: "qual a nota do 5S do almoxarifado?", "como evoluiu?", "quais áreas estão com auditoria devendo?", "quais ações ficaram da última auditoria de conformidade?".',
      schema: auditsSchema,
      inputSchema: {
        type: 'object',
        properties: {
          tipo: {
            type: 'string',
            enum: [...AUDIT_TYPES],
            description: '5s ou conformidade; sem ele, os dois',
          },
          area: {
            type: 'string',
            description: `Área auditada: ${AUDIT_AREAS.join(', ')} (parte do nome serve)`,
          },
          limite: LIMIT_FIELD,
        },
        additionalProperties: false,
      },
      label: (i) =>
        `Auditorias${i.tipo ? ` ${i.tipo === '5s' ? '5S' : 'de conformidade'}` : ''}${i.area ? ` · ${String(i.area)}` : ''}`,
      run: (i) => processAudits(deps, i as AuditsInput),
    },
    {
      name: COMPONENTS_TOOL_NAME,
      description: `Componentes rastreados com vida útil por km, na visão da frota (tela Vida de componentes): compressor de ar, turbina, bicos injetores, cubos de roda, motor de partida, alternador e baterias de tração. Traz o total rastreado, quantos estão com a vida esperada vencida e quantos perto do fim (${COMPONENT_NEAR_LIFE_PCT}% da vida ou mais), o resumo por tipo (ativos, vencidos, perto do fim, trocas, trocas por falha, vida média real na retirada) e a lista carro a carro com % da vida usada, km restante, dias estimados, motivo da instalação e a vida real do componente anterior. Filtros: carro, tipo, situação e "vencem_em_dias". Com trocas=true, o histórico de trocas com o motivo (falha, preventiva, garantia), a vida real de cada uma e quantas falharam antes da vida esperada. QUANDO USAR: "quantos componentes com a vida vencida e em quais carros?", "qual a vida média real das turbinas?", "quantos alternadores trocados por falha?", "quais baterias de tração vencem nos próximos 30 dias?". Para um carro só dentro do raio-x, raio_x_carro mostra apenas os mais gastos; aqui vêm todos.`,
      schema: componentsSchema,
      inputSchema: {
        type: 'object',
        properties: {
          carro: CAR_FIELD,
          tipo: { type: 'string', enum: [...KIND_SLUGS], description: 'Tipo de componente' },
          situacao: {
            type: 'string',
            enum: [...COMPONENT_SITUATIONS],
            description:
              'vencida (vida esperada vencida), perto_do_fim, atencao (as duas; padrão na frota) ou todas (padrão com carro)',
          },
          vencem_em_dias: {
            type: 'integer',
            minimum: 1,
            maximum: 365,
            description:
              'Só os que chegam ao fim da vida esperada em até N dias, pela média diária de km do carro',
          },
          trocas: {
            type: 'boolean',
            description: 'true para trazer o histórico de trocas com motivo e vida real',
          },
          limite: LIMIT_FIELD,
        },
        additionalProperties: false,
      },
      label: (i) =>
        `Componentes${i.tipo ? ` (${COMPONENT_KINDS[String(i.tipo).toUpperCase() as ComponentKind]?.label ?? String(i.tipo)})` : ''}${carLabel(i)}${i.trocas ? ' e trocas' : ''}`,
      run: (i) => componentsLife(deps, i as ComponentsInput),
    },
    {
      name: LAB_TOOL_NAME,
      description:
        'Laboratório de peças e qualidade de fornecedores (tela Qualidade de peças). Traz o resumo dos últimos 90 dias (peças inspecionadas, reprovadas, reclamações de garantia abertas, por fornecedor e por motivo: defeito de fabricação, fora da especificação, dano de transporte, falha prematura em uso, desgaste normal), os fornecedores com reprovação ou reclamação aberta (com o prazo de resposta da garantia) e a lista de inspeções com peça, fornecedor, carro, OS, resultado, motivo, km em serviço, se estava na garantia e a situação da reclamação. Filtros: fornecedor, material (código ou parte do nome), carro, resultado, garantia e período. QUANDO USAR: "qual fornecedor teve mais peça reprovada?", "quantas garantias abertas?", "a peça X tem histórico de falha prematura?", "o alternador que falhou no 81759 estava na garantia?". Antes de propor causa de falha repetida ligada a uma peça, confira aqui se ela já foi reprovada.',
      schema: labSchema,
      inputSchema: {
        type: 'object',
        properties: {
          fornecedor: { type: 'string', description: 'Nome do fornecedor (parte serve)' },
          material: {
            type: 'string',
            description: 'Código da peça ou parte da descrição (ex.: ALTERNADOR)',
          },
          carro: CAR_FIELD,
          resultado: {
            type: 'string',
            enum: [...LAB_RESULTS],
            description: 'Só reprovadas ou só aprovadas',
          },
          garantia: {
            type: 'string',
            enum: [...LAB_CLAIMS],
            description: 'Situação da reclamação de garantia',
          },
          de: DAY_FIELD('Início do período das inspeções'),
          ate: DAY_FIELD('Fim do período (inclusive)'),
          limite: LIMIT_FIELD,
        },
        additionalProperties: false,
      },
      label: (i) =>
        `Qualidade de peças${i.fornecedor ? ` · ${String(i.fornecedor)}` : ''}${i.material ? ` · ${String(i.material)}` : ''}${carLabel(i)}`,
      run: (i) => partsLab(deps, i as LabInput),
    },
    {
      name: PENDING_TOOL_NAME,
      description:
        'As pendências abertas AGORA no sininho ("Aguardando"), por time: o que cada time tem esperando, de qual carro, há quanto tempo, o prazo, quais estão com o prazo vencido e quais escalaram. Traz o total, por time, por tipo (com o prazo do catálogo de cada tipo) e a lista. Filtros: time (PCM, CCO, PLANTAO, SOCORRO, MANUTENCAO, MECANICO, INSPETOR, ESTOQUE = Almoxarifado, LIMPEZA, GESTAO), tipo, carro e so_atrasadas. Com prazos=true, o catálogo de prazos de todos os tipos (quem responde, prazo para resolver, para quem escala). Com avisos=true, os avisos enviados aos times nos últimos dias. QUANDO USAR: "o que está esperando a Manutenção agora?", "quais pendências estão com o prazo vencido e de quais carros?", "qual o prazo para a triagem responder?", "que avisos saíram ontem para o Almoxarifado?". Para estatística de tempo de resposta num período use tempo_de_resposta; para as pendências de serviço de um carro para a próxima parada use pendencias_do_carro. Você não sabe o time de quem pergunta: se a pessoa disser "meu time" sem dizer qual, pergunte.',
      schema: pendingSchema,
      inputSchema: {
        type: 'object',
        properties: {
          time: {
            type: 'string',
            enum: [...PENDING_TEAMS],
            description: 'Time dono das pendências; sem ele, todos',
          },
          tipo: {
            type: 'string',
            enum: [...PENDING_KINDS],
            description: `Tipo de pendência: ${PENDING_KINDS.map((k) => `${k} (${PENDING_KIND_LABELS[k]})`).join('; ')}`,
          },
          carro: CAR_FIELD,
          so_atrasadas: { type: 'boolean', description: 'true para só as que passaram do prazo' },
          prazos: {
            type: 'boolean',
            description: 'true para trazer o catálogo de prazos por tipo',
          },
          avisos: {
            type: 'boolean',
            description: 'true para trazer também os avisos enviados aos times',
          },
          avisos_dias: {
            type: 'integer',
            minimum: 1,
            maximum: NOTICE_MAX_DAYS,
            description: `Janela dos avisos em dias (padrão ${NOTICE_DEFAULT_DAYS})`,
          },
          limite: LIMIT_FIELD,
        },
        additionalProperties: false,
      },
      label: (i) =>
        `Pendências abertas${i.time ? ` · ${teamLabel(String(i.time))}` : ''}${carLabel(i)}${i.so_atrasadas ? ' com o prazo vencido' : ''}`,
      run: (i) => openPendings(deps, i as PendingInput),
    },
    {
      name: DAILY_BOARD_TOOL_NAME,
      description:
        'O quadro das janelas móveis, com a janela de cada número escrita: MKBF dos últimos 30 dias corridos contra os 30 anteriores, disponibilidade agora e média de 7 dias contra a meta, retrabalho de 30 dias, viagens perdidas (ontem, 7 e 30 dias), quebras de ontem e dos 7 dias, OS abertas, com a previsão vencida, abertas e liberadas ontem, na Fila da garagem e em Bacalhau, checklist diário de hoje, as falhas mais frequentes da semana, os carros com 2 ou mais quebras em 30 dias, e a rotina do dia (carros sem km lançado há mais de 2 dias, materiais no ponto de pedido, componentes além da vida esperada, auditorias devendo). QUANDO USAR: "o que atacar hoje", "como estão os últimos 30 dias", "quantas quebras ontem e na semana", e SEMPRE que a pergunta pedir essas janelas móveis: elas não são o mês corrente, então não responda com mkbf_cartao nem quadro_mes. Não cite nome de tela para este quadro.',
      schema: dailyBoardSchema,
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      label: () => 'Quadro dos últimos 30 dias',
      run: () => dailyBoard(deps),
    },
    {
      name: REWORK_TOOL_NAME,
      description:
        'Retrabalho interno aberto em detalhe, num período: inspeções de serviço feitas, reprovadas e a taxa (o mesmo total do indicador Retrabalho), reprovações por motivo, por especialidade, por mecânico (com quantos serviços dele foram inspecionados) e por carro, e as últimas reprovações com carro, OS, serviço, mecânicos, inspetor, motivo, observação, as medições fora da faixa e quantas vezes o serviço foi reaberto. QUANDO USAR: "quais serviços foram reprovados na inspeção este mês e por quê?", "qual mecânico tem mais retrabalho?", "quais carros voltaram da inspeção mais de uma vez?". O cartão Retrabalho (indicador) traz só a taxa; aqui vem o detalhe.',
      schema: reworkSchema,
      inputSchema: {
        type: 'object',
        properties: {
          de: DAY_FIELD('Início'),
          ate: DAY_FIELD('Fim (inclusive)'),
          carro: CAR_FIELD,
          limite: LIMIT_FIELD,
        },
        required: ['de', 'ate'],
        additionalProperties: false,
      },
      label: (i) => `Retrabalho${carLabel(i)}${rangeLabel(i)}`,
      run: (i) => reworkDetail(deps, i as ReworkInput),
    },
  ];
}
