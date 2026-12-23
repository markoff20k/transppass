import type { VehicleTechnology } from '../fleet/vehicle.schemas.js';

/**
 * Regra da disponibilidade operacional, definida pela Transppass (dezembro de 2026).
 *
 * O carro deve estar disponível 24 h por dia, todos os dias, menos o que a operação já espera:
 *  - abastecimento e manobra: 30 min por dia no diesel, 2 h 30 no elétrico (recarga);
 *  - limpeza: 10 min por dia, em média;
 *  - serviço programado (preventiva): o tempo REAL apurado de parada em preventiva do carro no dia.
 * O que sobra é a base (horas exigidas) do carro no dia. Disponibilidade = horas disponíveis ÷ base.
 *
 * A preventiva apurada pela OS sai da base inteira, sem teto: 10 h apuradas descontam 10 h; 3 h, 3 h. É
 * preventiva a hora real da OS do tipo preventiva (também a encaixada numa corretiva) e, no dado
 * estimado pela operação, o dia parado que tem ficha PV, mesmo com outras fichas nele, limitado à
 * duração típica de 7 h (estimatedPreventiveDayMin): o resto desse dia parado é perda, os outros
 * dias parados do trecho seguem perda e ficha PV em dia rodado não desconta. A média de 7 h por
 * carro no mês (420 min ÷ dias do mês por dia) é
 * só a reserva do dia em que não há como apurar: dia sem dado de operação recebido em que o carro
 * também não teve OS preventiva no sistema (ex.: os dias depois da última remessa).
 *
 * A meta é 93% das horas exigidas, a mesma para diesel e elétrico (definida pelo cliente em
 * 16/12/2026; antes eram 20 h/dia no diesel e 18 h/dia no elétrico). Em horas, é 93% da base de
 * referência da tecnologia (24 h − abastecimento − limpeza − a média de 7 h/mês).
 *
 * Todos os números da regra moram aqui; API e tela leem daqui.
 */

/**
 * A meta em % (93), o número único do sistema: a Disponibilidade operacional, o anel "Em operação
 * agora" e a "Frota apta na saída" usam a mesma. API e tela leem daqui, ninguém repete o número.
 */
export const AVAILABILITY_TARGET_PCT = 93;

export const AVAILABILITY_RULES = {
  /** O dia inteiro, de 0h a 24h. */
  dayMinutes: 1440,
  /** Abastecimento (ou recarga) e manobra, por dia. */
  fuelingMinutes: { DIESEL: 30, EBUS: 150 } satisfies Record<VehicleTechnology, number>,
  /** Limpeza, por dia, em média. */
  cleaningMinutes: 10,
  /**
   * Média de serviço programado (preventiva) por carro e por mês. Não é teto nem desconto fixo:
   * entra só como reserva no dia sem apuração possível e na base de referência da meta em %.
   */
  plannedMinutesPerMonth: 7 * 60,
  /**
   * Duração típica de uma preventiva. No dado estimado pela operação não há a hora exata: o dia
   * parado com ficha PV desconta da base no máximo isto (nunca mais que a base do dia), e o resto
   * daquele dia parado é perda. A OS preventiva do sistema (e a encaixada) segue com a hora real.
   */
  estimatedPreventiveDayMin: 7 * 60,
  /** Meta: parte das horas exigidas em que o carro deve estar disponível (diesel e elétrico). */
  targetRate: AVAILABILITY_TARGET_PCT / 100,
} as const;

/** Tecnologia desconhecida conta como diesel. */
const techOf = (tech: VehicleTechnology | null | undefined): VehicleTechnology => (tech === 'EBUS' ? 'EBUS' : 'DIESEL');

/** Dias do mês de um dia ISO (AAAA-MM-DD). */
export function daysInMonthOf(isoDay: string): number {
  const [y, m] = isoDay.split('-').map(Number) as [number, number];
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/** O dia do carro antes da preventiva: 24 h menos abastecimento e manobra da tecnologia e limpeza. */
export function availabilityDayMinutes(tech: VehicleTechnology | null | undefined): number {
  const r = AVAILABILITY_RULES;
  return r.dayMinutes - r.fuelingMinutes[techOf(tech)] - r.cleaningMinutes;
}

/** A reserva de preventiva de um dia sem apuração: a média de 7 h do mês rateada (420 ÷ dias do mês). */
export function availabilityPlannedReserveMinutes(daysInMonth: number): number {
  return AVAILABILITY_RULES.plannedMinutesPerMonth / daysInMonth;
}

/**
 * Base (minutos exigidos) de um carro num dia inteiro com `plannedMinutes` de preventiva (a
 * apurada, ou a reserva no dia sem apuração). Nunca negativa: o dia inteiro em preventiva não exige nada.
 */
export function availabilityCarBaseMinutes(tech: VehicleTechnology | null | undefined, plannedMinutes: number): number {
  return Math.max(0, availabilityDayMinutes(tech) - plannedMinutes);
}

/**
 * Base de referência de um carro num dia inteiro: 24 h menos abastecimento e manobra, limpeza e a
 * média de 7 h/mês rateada. É sobre ela que a meta em horas vira %, e é a régua da quebra com o
 * carro rodando; a base de cada dia usa a preventiva apurada (availabilityCarBaseMinutes).
 */
export function availabilityBaseMinutes(tech: VehicleTechnology | null | undefined, daysInMonth: number): number {
  return availabilityDayMinutes(tech) - availabilityPlannedReserveMinutes(daysInMonth);
}

/** Minutos disponíveis que se espera de um carro num dia inteiro: a meta sobre a base de referência. */
export function availabilityTargetMinutes(tech: VehicleTechnology | null | undefined, daysInMonth: number): number {
  return availabilityTargetRate(tech, daysInMonth) * availabilityBaseMinutes(tech, daysInMonth);
}

/**
 * A meta em fração das horas exigidas: 93%, igual nas duas tecnologias. Não depende da preventiva
 * apurada. Os parâmetros ficam para a meta poder voltar a variar por tecnologia ou mês.
 */
export function availabilityTargetRate(_tech: VehicleTechnology | null | undefined, _daysInMonth: number): number {
  return AVAILABILITY_RULES.targetRate;
}

/**
 * A meta de um conjunto de carros: a média das metas de cada tecnologia, ponderada pela quantidade
 * de carros (ou de carros-dia) de cada uma. Nula sem carro.
 */
export function availabilityGroupTarget(counts: Partial<Record<VehicleTechnology, number>>, daysInMonth: number): number | null {
  let sum = 0;
  let cars = 0;
  for (const tech of ['DIESEL', 'EBUS'] as const) {
    const n = counts[tech] ?? 0;
    sum += n * availabilityTargetRate(tech, daysInMonth);
    cars += n;
  }
  return cars > 0 ? sum / cars : null;
}
