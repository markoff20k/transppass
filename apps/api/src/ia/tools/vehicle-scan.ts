import { z } from 'zod';
import { fmtDateTimeSP, internalNote, lotInput, lotJsonSchema, techJsonSchema, techUpperInput, updatedThrough } from './common';

/** Quantos carros críticos cabem numa resposta sem cortar a lista. */
export const CRITICAL_MAX_LIST = 15;
import {
  formatReaisPerKm,
  formatReaisShort,
  mkbfTargetOfTechnology,
  VEHICLE_STATUS_LABELS,
  type CriticalCars,
  type CriticalCriterion,
  type FleetGroupFilter,
  type VehicleScan,
} from '@app/shared';
import type { IaToolDef } from '../ia-tools.service';
import { carNotFound, carRefInput, carRefJsonSchema } from './car-ref';
import {
  carLabel,
  classLabel,
  computeCriticalCars,
  computeVehicleScan,
  fmtDay,
  fmtInt,
  REINCIDENCE_WINDOW_DAYS,
  SAME_EPISODE_HOURS,
  SCAN_DEFAULT_DAYS,
  SCAN_MAX_DAYS,
  techLabel,
  type CriticalDeps,
} from '../../dashboard/critical-cars';
import type { CriticalCarsService } from '../../dashboard/critical-cars.service';

// A conta mora em dashboard/critical-cars.ts (a mesma do cartão Carros críticos e da aba Raio-x).
export {
  rankCritical,
  reincidenceByVehicle,
  REINCIDENCE_WINDOW_DAYS,
  SAME_EPISODE_HOURS,
  SCAN_DEFAULT_DAYS,
  SCAN_MAX_DAYS,
  type BreakdownRecord,
  type CriticalInput,
  type CriticalRanked,
  type ReincidenceFamily,
  type ReincidenceOfCar,
} from '../../dashboard/critical-cars';
export { CRITICAL_CRITERIA, type CriticalCriterion } from '@app/shared';

/**
 * Ferramentas de varredura de carro da ia.Transppass:
 *
 * - raio_x_carro: tudo o que o PCM precisa para decidir o que fazer com UM carro, sempre ao lado
 *   do grupo dele (mesma tecnologia e classe) e da frota, no mesmo período;
 * - carros_criticos: os carros que mais pesam (quebras, custo corretivo de peças, reincidência e
 *   horas paradas), tudo agregado no banco, sem consulta por carro.
 *
 * A conta é a de dashboard/critical-cars.ts, a mesma do cartão Carros críticos e da aba Raio-x da
 * ficha do carro (pelo CriticalCarsService, com a memória de 60 s, quando ele vem): tela e IA dão
 * o mesmo número. Aqui só se escreve a resposta no formato que a IA lê.
 */

export interface VehicleScanDeps extends CriticalDeps {
  findVehicle: (code: string) => Promise<{ id: string; code: string; plate: string | null } | null>;
  /** A conta com memória (a mesma do cartão e da ficha). Sem ele, a conta roda direto (testes). */
  criticalCars?: Pick<CriticalCarsService, 'criticalCars' | 'scan'>;
}

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const isRealDay = (s: string) => {
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
};
const day = z.string().regex(ISO_DAY, 'AAAA-MM-DD').refine(isRealDay, 'Dia inexistente');
const dayNum = (iso: string) => Math.round(Date.parse(`${iso}T00:00:00Z`) / 86_400_000);
const fmtRange = (from: string, to: string) => (from === to ? fmtDay(from) : `${fmtDay(from)} a ${fmtDay(to)}`);
const round = (v: number | null | undefined, d = 1) => (v === null || v === undefined || !Number.isFinite(v) ? null : Math.round(v * 10 ** d) / 10 ** d);
const pct = (frac: number | null | undefined) => (frac === null || frac === undefined ? null : round(frac * 100));
const ordinal = (n: number) => `${n}º`;
const NO_DATA = 'Sem dados para este período';
const CRITERION_TEXT: Record<CriticalCriterion, string> = {
  quebras: 'quebras',
  custoCorretivo: 'custo corretivo de peças',
  reincidencias: 'reincidência',
  horasParadas: 'horas paradas',
};
// --- Ferramentas ---------------------------------------------------------------

const periodSchema = {
  de: day.optional(),
  ate: day.optional(),
};
const periodRefine = <T extends { de?: string; ate?: string }>(x: T) => !x.de || !x.ate || x.de <= x.ate;
const spanRefine = <T extends { de?: string; ate?: string }>(x: T) => !x.de || !x.ate || dayNum(x.ate) - dayNum(x.de) + 1 <= SCAN_MAX_DAYS;

export const vehicleScanSchema = z
  .object({ carro: carRefInput, ...periodSchema })
  .refine(periodRefine, { message: 'de deve ser antes de ate', path: ['ate'] })
  .refine(spanRefine, { message: `Período de no máximo ${SCAN_MAX_DAYS} dias`, path: ['de'] });

export const criticalCarsSchema = z
  .object({
    ...periodSchema,
    lote: lotInput.optional(),
    tecnologia: techUpperInput.optional(),
    limite: z
      .number()
      .int()
      .min(1)
      .transform((n) => Math.min(Math.max(n, 5), CRITICAL_MAX_LIST))
      .default(10),
  })
  .refine(periodRefine, { message: 'de deve ser antes de ate', path: ['ate'] })
  .refine(spanRefine, { message: `Período de no máximo ${SCAN_MAX_DAYS} dias`, path: ['de'] });

const periodJson = {
  de: { type: 'string', description: 'Primeiro dia, AAAA-MM-DD. Sem ele: 90 dias antes de "ate".' },
  ate: { type: 'string', description: 'Último dia, AAAA-MM-DD. Sem ele: o último dia com km da frota.' },
} as const;

const periodSuffix = (i: Record<string, unknown>) =>
  typeof i.de === 'string' && typeof i.ate === 'string' && ISO_DAY.test(i.de) && ISO_DAY.test(i.ate) ? ` · ${fmtRange(i.de, i.ate)}` : '';

export function buildVehicleScanTools(deps: VehicleScanDeps): IaToolDef[] {
  const scanOf = (id: string, de?: string, ate?: string) => (deps.criticalCars ? deps.criticalCars.scan(id, de, ate) : computeVehicleScan(deps, id, de, ate));
  const criticalOf = (q: { from?: string; to?: string; limit: number; group: FleetGroupFilter | null }) =>
    deps.criticalCars ? deps.criticalCars.criticalCars({ from: q.from, to: q.to, limit: q.limit, ...(q.group ?? {}) }) : computeCriticalCars(deps, q);

  // --- raio_x_carro ---------------------------------------------------------------

  async function scan(i: Record<string, unknown>) {
    const code = String(i.carro);
    const found = await deps.findVehicle(code);
    if (!found) return carNotFound(code);
    const s = await scanOf(found.id, i.de as string | undefined, i.ate as string | undefined);
    if (!s) return carNotFound(code);
    return scanOut(s);
  }

  // --- carros_criticos ------------------------------------------------------------

  async function critical(i: Record<string, unknown>) {
    const limit = Number(i.limite ?? 10);
    const lot = typeof i.lote === 'string' ? i.lote : null;
    const tech = i.tecnologia === 'DIESEL' || i.tecnologia === 'EBUS' ? i.tecnologia : null;
    const group: FleetGroupFilter | null = lot || tech ? { ...(lot ? { lots: [lot] } : {}), ...(tech ? { technologies: [tech] } : {}) } : null;
    const d = await criticalOf({ from: i.de as string | undefined, to: i.ate as string | undefined, limit, group });
    return criticalOut(d, lot, tech);
  }

  return [
    {
      name: 'raio_x_carro',
      description:
        'Raio-x completo de UM carro (prefixo do CCO, número ou placa) para o PCM decidir o que fazer: situação agora (estado, OS que segura o carro e a etapa, OS avulsa que aguarda atuação, pedidos de material em aberto, Bacalhau), quebras e MKBF do carro contra o grupo (mesma tecnologia e classe) e a frota, reincidência NO PERÍODO (o mesmo sistema quebrando de novo em até 30 dias, pelo defeito constatado nas fichas; não é a lista Falhas reincidentes da Garagem, que é falhas_reincidentes), custo de peças preventiva × pneus (pneu, recapagem) × corretiva e R$/km contra o grupo e a frota, disponibilidade e horas paradas, a situação da preventiva pela conta do cartão (em dia, na tolerância, vencida ou janela pulada) e componentes perto do fim da vida. Traz "alertas": fatos objetivos para você propor ações (corretiva, encaixar preventiva, cobrar peça, investigar causa raiz). QUANDO USAR: "faça um raio-x / full scan do carro X", "o que fazer com o carro X", "por que o carro X quebra tanto", "o carro X está caro?". Sem período, os últimos 90 dias até o último dia com km.',
      schema: vehicleScanSchema,
      inputSchema: {
        type: 'object',
        properties: { carro: carRefJsonSchema, ...periodJson },
        required: ['carro'],
        additionalProperties: false,
      },
      label: (i) => `Raio-x do carro ${String(i.carro ?? '')}${periodSuffix(i)}`,
      run: (i) => scan(i),
    },
    {
      name: 'carros_criticos',
      description:
        'Carros críticos (o cartão do Dashboard): ranking dos carros que mais pesaram NUM PERÍODO, pelo que já aconteceu, cruzando quebras (retornos não programados), custo corretivo de peças, reincidência (o mesmo sistema quebrando de novo em até 30 dias) e horas paradas por manutenção não programada. Cada carro vem com os números, a posição em cada critério (1 = o pior), a situação agora e um motivo curto; "referencia" traz a média por carro do recorte para comparar. QUANDO USAR: "quais carros estão dando mais problema/custo", "onde atacar primeiro", "piores carros do mês", "carros críticos". Pode recortar por lote (E8, AR9) ou tecnologia (DIESEL, EBUS). Para aprofundar um carro da lista, chame raio_x_carro. NÃO é a lista Carros em risco (chance de quebrar nos próximos dias: carros_em_risco) nem a de Falhas reincidentes (falhas_reincidentes). Sem período, os últimos 90 dias até o último dia com km.',
      schema: criticalCarsSchema,
      inputSchema: {
        type: 'object',
        properties: {
          ...periodJson,
          lote: lotJsonSchema,
          tecnologia: techJsonSchema,
          limite: { type: 'integer', minimum: 5, maximum: CRITICAL_MAX_LIST, description: `Quantos carros (5 a ${CRITICAL_MAX_LIST}, padrão 10; acima disso vem o máximo, com o total)` },
        },
        additionalProperties: false,
      },
      label: (i) =>
        `Carros críticos${periodSuffix(i)}${i.lote ? ` · ${String(i.lote)}` : ''}${i.tecnologia ? ` · ${i.tecnologia === 'EBUS' ? 'elétricos' : 'diesel'}` : ''}`,
      run: (i) => critical(i),
    },
  ];
}


const periodOf = (p: { used: { from: string; to: string }; isDefault: boolean; fellBack: boolean; dataThrough: string | null; breakdownsThrough?: string }) => ({
  de: p.used.from,
  ate: p.used.to,
  ...(p.isDefault ? { padrao: `últimos ${SCAN_DEFAULT_DAYS} dias até o último dia com km` } : {}),
  ...(p.fellBack && p.dataThrough ? { encurtado: `km da frota atualizado até ${fmtDay(p.dataThrough)}` } : {}),
  ...(p.breakdownsThrough
    ? {
        quebrasEMkbfAte: fmtDay(p.breakdownsThrough),
        fraseParaOUsuario: updatedThrough(p.breakdownsThrough),
        notaInterna: internalNote('as quebras e o MKBF contam até "quebrasEMkbfAte" (o km do MKBF também); depois desse dia não há número de quebra: não trate como zero. Não explique o corte ao usuário.'),
      }
    : p.fellBack && p.dataThrough
      ? { fraseParaOUsuario: updatedThrough(p.dataThrough) }
      : {}),
});

/**
 * A preventiva do raio-x para a IA. A janela pode ser a VENCIDA ou a que está na tolerância (o km
 * já passou do gatilho): aí não é "próximo gatilho", e o que falta é até o limite da tolerância.
 */
function preventiveOut(p: NonNullable<VehicleScan['preventive']>) {
  const sit = p.situation;
  const nota = 'Para o histórico das janelas e dos serviços use preventiva_carro.';
  if (sit && sit.state === 'overdue') {
    return {
      situacao: 'Vencida',
      janela: { pacote: p.name, gatilhoKm: p.windowKm, limiteDaToleranciaKm: sit.limitKm, kmAlemDoLimite: sit.kmToLimit === null ? null : -sit.kmToLimit },
      ...(sit.skipped ? { janelaPulada: { pacote: sit.skipped.packageName, gatilhoKm: sit.skipped.triggerKm } } : {}),
      ...(sit.kmEstimated ? { kmUsado: `${sit.kmNow} km, estimado para hoje pela média do carro (a última leitura é anterior)` } : {}),
      nota: `Passou do limite de cima da tolerância sem serviço. ${nota}`,
    };
  }
  if (p.kmToWindow < 0) {
    return {
      situacao: sit?.band ? 'Na tolerância, ainda sem serviço' : 'Parada programada com o km já passado',
      janela: { pacote: p.name, gatilhoKm: p.windowKm, kmDepoisDoGatilho: -p.kmToWindow, ...(sit?.limitKm != null ? { limiteDaToleranciaKm: sit.limitKm, faltamKmAteOLimite: sit.kmToLimit } : {}) },
      ...(sit?.skipped ? { janelaPulada: { pacote: sit.skipped.packageName, gatilhoKm: sit.skipped.triggerKm } } : {}),
      nota: `O carro já passou do gatilho desta janela. ${nota}`,
    };
  }
  return {
    proximoGatilho: { pacote: p.name, gatilhoKm: p.windowKm, faltamKm: p.kmToWindow, diasEstimados: p.daysToWindow },
    ...(sit?.skipped ? { janelaPulada: { pacote: sit.skipped.packageName, gatilhoKm: sit.skipped.triggerKm } } : {}),
    nota: `Próximo gatilho do plano à frente do km atual. ${nota}`,
  };
}

/** O raio-x no formato que a IA lê: números escritos como a tela mostra e os alertas em texto. */
export function scanOut(s: VehicleScan) {
  const v = s.vehicle;
  const n = s.now;
  const wo = n.openWorkOrder;
  const situacao = {
    estado: VEHICLE_STATUS_LABELS[n.status] ?? n.status,
    parado: n.stopped,
    bacalhau: n.bacalhau,
    osAberta: wo ? { codigo: wo.code, desde: fmtDateTimeSP(wo.openedAt), etapa: wo.stage, detalhe: wo.detail, comQuem: wo.owner, proximoPasso: wo.action, bacalhau: wo.bacalhau } : null,
    osAguardandoAtuacao: n.awaitingEntry.map((w) => ({ codigo: w.code, desde: fmtDateTimeSP(w.openedAt), motivo: w.reason })),
    notaOsAguardando: n.awaitingEntry.length ? 'OS avulsa em Aguarda atuação: o carro segue disponível e não conta como parado.' : undefined,
    pedidosMaterialEmAberto: n.requests.map((r) => ({
      material: `${r.material} (${r.materialCode})`,
      quantidade: r.quantity,
      situacao: r.status,
      seguraServico: r.blocksTask,
      os: r.workOrderCode,
      pedidoEm: r.requestedAt,
      saldoAlmoxarifado: r.stock,
      ...(r.expectedAt ? { previsaoChegada: r.expectedAt } : {}),
    })),
    kmAtual: n.km,
    diasSemLeituraKm: n.daysSinceLastReading,
  };
  const m = s.mkbf;
  // A meta de MKBF é a da tecnologia do carro (diesel 5.000 km, elétrico 10.000 km).
  const mkbfTarget = mkbfTargetOfTechnology(s.vehicle.technology);
  const quebras = {
    carro: { quebras: m.car.breakdowns, km: m.car.km, mkbfKm: m.car.mkbf, ...(mkbfTarget !== null ? { metaKm: mkbfTarget, ...(m.car.mkbf !== null ? { atingiuAMeta: m.car.mkbf >= mkbfTarget } : {}) } : {}) },
    grupo: { carrosQueRodaram: s.group.running, quebrasPorCarro: m.group.breakdownsPerCar, mkbfKm: m.group.mkbf },
    frota: { carrosQueRodaram: s.fleet.running, quebrasPorCarro: m.fleet.breakdownsPerCar, mkbfKm: m.fleet.mkbf },
    porTipoDeFicha: s.breakdowns.byKind,
    ultimas: s.breakdowns.list.slice(0, 10).map((b) => ({ dia: b.day, ficha: b.kind, defeito: b.defect, ...(b.lostTrips ? { viagensPerdidas: b.lostTrips } : {}) })),
    ...(m.car.km === 0 && m.car.breakdowns === 0 ? { aviso: NO_DATA } : {}),
    regra: 'Quebra = retorno não programado (fichas A recolhida anormal, S socorro, T troca); MKBF = km ÷ quebras. "metaKm" é a meta da tecnologia do carro; a frota inteira não tem meta única de MKBF.',
  };
  const r = s.reincidence;
  const reincidencia = {
    voltas: r.returns,
    episodiosDeQuebraComDefeito: r.episodes,
    fichasSemDefeitoConstatado: r.unclassified,
    sistemas: r.systems.slice(0, 6).map((f) => ({ sistema: f.label, voltas: f.returns, dias: f.days.map(fmtDay), defeitosRepetidos: f.repeatedItems.slice(0, 3) })),
    taxaCarroPct: pct(r.rate),
    taxaGrupoPct: pct(r.groupRate),
    regra: `Volta = quebra do mesmo sistema (defeito constatado na ficha) até ${REINCIDENCE_WINDOW_DAYS} dias depois da anterior; fichas a menos de ${SAME_EPISODE_HOURS} h são o mesmo episódio.`,
  };
  const c = s.cost;
  const perKm = (x: number | null) => (x === null ? null : formatReaisPerKm(x));
  const custo = {
    periodo: { de: c.used.from, ate: c.used.to, ...(c.fellBack ? { encurtado: true, pecasAte: c.dataThrough } : {}) },
    carro: {
      preventiva: formatReaisShort(c.car.preventive),
      pneus: formatReaisShort(c.car.onCondition),
      corretiva: formatReaisShort(c.car.corrective),
      total: formatReaisShort(c.car.total),
      corretivaPorKm: perKm(c.car.correctivePerKm),
      preventivaPorKm: perKm(c.car.preventivePerKm),
      km: c.car.km,
    },
    grupo: { corretiva: formatReaisShort(c.group.corrective), corretivaPorKm: perKm(c.group.correctivePerKm), corretivaPorCarro: c.group.correctivePerCar === null ? null : formatReaisShort(c.group.correctivePerCar) },
    frota: { corretiva: formatReaisShort(c.fleet.corrective), corretivaPorKm: perKm(c.fleet.correctivePerKm), corretivaPorCarro: c.fleet.correctivePerCar === null ? null : formatReaisShort(c.fleet.correctivePerCar) },
    ondeACorretivaMaisGasta: c.topCorrective.map((t) => ({ grupoDePeca: t.label, valor: formatReaisShort(t.cost) })),
    ...(c.car.total === 0 ? { aviso: NO_DATA } : {}),
    nota: 'Só peças, nos três lados do cartão Custo de manutenção: Pneus (pneu e recapagem trocados pelo estado, fora de ficha de quebra), Preventiva (as outras peças de ficha com item de KM LIM > 0) e Corretiva (todas as outras). O custo de mão de obra em reais não é calculado. O detalhe e a evolução estão em custo_pecas com o carro.',
  };
  const a = s.availability;
  const disponibilidade = !a
    ? { carro: null, aviso: NO_DATA }
    : a.days > 0
      ? {
          diasComDado: a.days,
          carro: { disponibilidadePct: pct(a.car.operational), metaPct: pct(a.car.target), horasDisponiveisPorDia: round(a.car.hoursPerDay), horasParadas: a.car.downHours, diasRetidoNaSaida: a.car.retainedDays },
          grupo: { disponibilidadePct: pct(a.group.operational), horasParadasPorCarro: a.group.downHoursPerCar },
          frota: { disponibilidadePct: pct(a.fleet.operational), horasParadasPorCarro: a.fleet.downHoursPerCar },
          regra: 'Horas disponíveis ÷ horas exigidas (24 h menos abastecimento/manobra, limpeza e preventiva programada); só manutenção não programada conta como perda.',
        }
      : { carro: { disponibilidadePct: pct(a.car.operational), metaPct: null, horasParadas: null }, grupo: { disponibilidadePct: pct(a.group.operational) } };
  const p = s.preventive;
  return {
    encontrado: true,
    carro: carLabel(v),
    cadastro: {
      tecnologia: techLabel(v.technology),
      classe: classLabel(v.vehicleClass),
      modelo: [v.manufacturer, v.model].filter(Boolean).join(' ') || null,
      lote: v.lot,
      ...(v.isActive ? {} : { inativo: true }),
    },
    periodo: periodOf(s),
    grupoDeComparacao: { nome: s.group.name, carros: s.group.cars },
    ...(s.noData ? { aviso: `${NO_DATA}: o carro não rodou nem teve quebra ou peça no período` } : {}),
    situacaoAgora: situacao,
    quebras,
    reincidencia,
    custoPecas: custo,
    disponibilidade,
    // A janela em questão pela conta do cartão das preventivas; o detalhe (janelas, serviços) vem de
    // preventiva_carro, que o serviço das ferramentas põe no lugar deste bloco.
    preventiva: p ? preventiveOut(p) : null,
    componentesEmAtencao: s.components.map((x) => ({ componente: x.label, vidaUsadaPct: x.lifePct, kmRestantes: x.remainingKm, situacao: x.status === 'OVER' ? 'Vida esperada vencida' : 'Acima de 85% da vida' })),
    alertas: s.alerts.map((x) => x.text),
  };
}

/** O ranking no formato que a IA lê, com o resumo da concentração (a mesma fatia do cartão). */
export function criticalOut(d: CriticalCars, lot: string | null = null, tech: string | null = null) {
  const periodo = periodOf(d);
  if (!d.cars) return { periodo, aviso: 'Nenhum carro da frota neste recorte' };
  if (!d.ranking.length) return { periodo, aviso: NO_DATA };
  const criteria = d.criteria;
  const hasDown = criteria.includes('horasParadas');
  const out = d.ranking.map((r) => {
    const value: Record<CriticalCriterion, string> = {
      quebras: `${r.breakdowns}`,
      custoCorretivo: formatReaisShort(r.correctiveCost),
      reincidencias: `${r.returns} ${r.returns === 1 ? 'volta' : 'voltas'}${r.systems[0] ? `, ${r.systems[0].label.toLowerCase()}` : ''}`,
      horasParadas: `${fmtInt(r.downHours ?? 0)} h`,
    };
    const ordered = criteria.filter((x) => (r.positions[x] ?? Infinity) <= d.cut).sort((a, b) => (r.positions[a] as number) - (r.positions[b] as number));
    const reasons = ordered.map((x) => `${ordinal(r.positions[x] as number)} em ${CRITERION_TEXT[x]} (${value[x]})`);
    return {
      posicao: r.rank,
      carro: carLabel(r),
      grupo: [techLabel(r.technology), classLabel(r.vehicleClass)].filter(Boolean).join(' · '),
      situacaoAgora: VEHICLE_STATUS_LABELS[r.status] ?? r.status,
      quebras: r.breakdowns,
      km: r.km,
      mkbfKm: r.mkbf,
      custoCorretivo: formatReaisShort(r.correctiveCost),
      custoCorretivoPorKm: r.correctivePerKm === null ? null : formatReaisPerKm(r.correctivePerKm),
      voltasMesmoSistema: r.returns,
      ...(r.systems.length ? { sistemasQueVoltam: r.systems.map((f) => `${f.label} (${f.returns})`) } : {}),
      ...(hasDown ? { horasParadas: r.downHours ?? 0, diasRetidoNaSaida: r.retainedDays ?? 0 } : {}),
      posicoes: Object.fromEntries(criteria.map((x) => [x, r.positions[x] ?? null])),
      nota: r.score,
      motivoPrincipal: CRITERION_TEXT[r.main],
      motivo: reasons.length ? reasons.join('; ') : 'Soma de critérios moderados',
    };
  });
  const share = (x: number | null) => (x === null ? null : `${fmtInt(x * 100)}%`);
  return {
    periodo,
    recorte: { lote: lot, tecnologia: tech ? techLabel(tech) : null, carros: d.cars, carrosQueRodaram: d.running },
    referencia: {
      quebrasPorCarro: round(d.perCar.breakdowns, 2),
      mkbfKm: d.perCar.mkbf,
      custoCorretivoPorCarro: d.perCar.correctiveCost === null ? null : formatReaisShort(d.perCar.correctiveCost),
      custoCorretivoPorKm: d.km > 0 ? formatReaisPerKm(d.totals.correctiveCost / d.km) : null,
      voltasMesmoSistemaPorCarro: round(d.perCar.returns, 2),
      ...(hasDown ? { horasParadasPorCarro: round(d.perCar.downHours, 1) } : {}),
    },
    concentracao: {
      carros: d.top.count,
      fatiaDoCustoCorretivo: share(d.shares.correctiveCost),
      fatiaDasQuebras: share(d.shares.breakdowns),
      fatiaDasVoltasDoMesmoSistema: share(d.shares.returns),
      ...(hasDown ? { fatiaDasHorasParadas: share(d.shares.downHours) } : {}),
      nota: `Quanto os ${d.top.count} carros da lista somam do total do recorte em cada critério (a mesma conta do cartão Carros críticos).`,
    },
    criterios: criteria.map((x) => CRITERION_TEXT[x]),
    ...(hasDown ? {} : { aviso: 'Horas paradas indisponíveis nesta consulta: o ranking usa quebras, custo corretivo e reincidência.' }),
    regra:
      'Nota = soma, em cada critério, do valor do carro ÷ o maior valor do recorte (o pior vale 1). Posição 1 = o pior no critério. Quebra = retorno não programado (fichas A/S/T); custo = só peças do lado Corretiva (pneu e recapagem trocados pelo estado ficam no lado Pneus, fora daqui); volta = quebra do mesmo sistema em até 30 dias; horas paradas = só manutenção não programada (OS avulsa não conta).',
    carros: out,
  };
}
