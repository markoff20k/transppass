import { z } from 'zod';

/**
 * Simulador "e se": o que acontece com a disponibilidade e o MKBF do mês se o PCM segurar carros,
 * antecipar ou adiar uma preventiva, ou liberar um carro antes do previsto. Só leitura: nada é
 * gravado. O sistema calcula tudo; a ia.Transppass só redige a partir da resposta.
 *
 * A conta é antes × depois por diferença: o realizado até hoje vem da mesma conta do cartão de
 * Disponibilidade; o resto do mês é projetado pela taxa do mês; as ações mudam só a diferença.
 */

/** No máximo tantas ações por simulação e tantos carros por ação. */
export const WHAT_IF_MAX_ACTIONS = 10;
export const WHAT_IF_MAX_CARS = 20;
/** Parada mais longa aceita: 30 dias. */
export const WHAT_IF_MAX_HOURS = 720;

const isoDateTime = z.string().datetime({ offset: true, message: 'Data e hora no formato AAAA-MM-DDTHH:mm:ss-03:00' });
const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Data no formato AAAA-MM-DD')
  .refine((s) => !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s, 'Data inexistente');

export const whatIfStopSchema = z.enum(['PREVENTIVE', 'UNPLANNED']);
export type WhatIfStop = z.infer<typeof whatIfStopSchema>;

export const whatIfActionSchema = z.discriminatedUnion('kind', [
  /** Segurar carros por um tempo: para preventiva (sai da base) ou serviço não programado (perda). */
  z.object({
    kind: z.literal('HOLD'),
    vehicleIds: z.array(z.string().uuid()).min(1).max(WHAT_IF_MAX_CARS),
    stop: whatIfStopSchema,
    /** Início; padrão: agora. */
    start: isoDateTime.optional(),
    durationHours: z.number().min(0.5).max(WHAT_IF_MAX_HOURS),
  }),
  /** Antecipar ou adiar a preventiva programada de um carro para outro dia. */
  z.object({
    kind: z.literal('MOVE_PREVENTIVE'),
    vehicleId: z.string().uuid(),
    /** A programação; padrão: a próxima programada do carro. */
    scheduleId: z.string().uuid().optional(),
    toDate: isoDate,
    /** Duração da parada; padrão: 7 h. */
    durationHours: z.number().min(0.5).max(72).optional(),
  }),
  /** Liberar um carro parado em outra hora que a previsão. */
  z.object({
    kind: z.literal('RELEASE'),
    vehicleId: z.string().uuid(),
    at: isoDateTime,
    /** A previsão de hoje; padrão: a previsão da OS ou a faixa do Plano de hoje. */
    expectedAt: isoDateTime.optional(),
  }),
]);
export type WhatIfAction = z.infer<typeof whatIfActionSchema>;

export const whatIfRequestSchema = z.object({
  /** Mês da conta (AAAA-MM); padrão: o mês corrente. */
  month: z
    .string()
    .regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Mês no formato AAAA-MM')
    .optional(),
  actions: z.array(whatIfActionSchema).min(1).max(WHAT_IF_MAX_ACTIONS),
});
export type WhatIfRequest = z.infer<typeof whatIfRequestSchema>;

/** Antes e depois em %, com uma casa. */
export interface WhatIfPair {
  before: number | null;
  after: number | null;
}

export interface WhatIfAvailabilityMonth extends WhatIfPair {
  /** Realizado até o último dia com conta (a mesma do cartão), em %. */
  realized: number | null;
  /** Último dia do realizado (AAAA-MM-DD). */
  realizedThrough: string | null;
  /** Diferença em pontos percentuais (depois − antes). */
  delta: number | null;
  /** Meta em % (93). */
  target: number;
}

export interface WhatIfResponse {
  month: string;
  /** Até que dia há dado (AAAA-MM-DD). */
  dataThrough: string | null;
  /** "Dados atualizados até 20/12." */
  coverage: string;
  availability: {
    /** Nulo quando não há taxa do mês nem dos 28 dias: "Sem dados para este período". */
    month: WhatIfAvailabilityMonth | null;
    /** Horas disponíveis da frota no mês (com uma casa). */
    hours: { before: number | null; after: number | null; delta: number };
    /** Frota apta na saída (às 4h) nos dias em que a ação muda quem sai. */
    readyAtPullOut: { day: string; fleet: number; carsDelta: number; before: number | null; after: number | null }[];
    /** Disponibilidade de cada dia tocado pelas ações, em %. */
    days: ({ day: string } & WhatIfPair)[];
  };
  /** Nulo sem teste no histórico ou sem quebra no mês: "Sem dados para este período". */
  mkbf: {
    before: number;
    afterLow: number;
    afterHigh: number;
    /** Quebras evitadas (negativas: quebras a mais, ao adiar), com uma casa. */
    avoidedLow: number;
    avoidedHigh: number;
    /** A base da estimativa, escrita pelo sistema. */
    basis: string;
  } | null;
  cars: {
    vehicleId: string;
    /** Prefixo do CCO. */
    label: string;
    /** "modelo · tecnologia". */
    model: string | null;
    action: string;
    /** Minutos parados a mais no mês pela ação (negativo: a menos, ao liberar antes). */
    minutes: number;
    /** Horas disponíveis do carro no mês, depois − antes. */
    hoursDelta: number;
    effect: string;
    inRiskTop: boolean;
  }[];
  /** Frases do sistema: premissas, cortes, casos sem dado. */
  notes: string[];
}
