import { z } from 'zod';
import { whatIfRequestSchema, type WhatIfAction, type WhatIfRequest, type WhatIfResponse } from '@app/shared';
import type { IaToolDef } from '../ia-tools.service';
import { carNotFound, carRefInput, carRefJsonSchema, CAR_REF_DESCRIPTION } from './car-ref';
import { IaToolReply, internalNote, issueText } from './common';
import { afterPullOutSentence, pullOutAlternative, simulationBlock } from './what-if-block';

/**
 * simular_e_se: o simulador "e se" (WhatIfService, POST /api/simulations/what-if) pela conversa.
 * A ferramenta só traduz a pergunta (em português, carro pelo prefixo do CCO) para o pedido do
 * motor e devolve os fatos prontos: os números são todos do motor, a ia.Transppass só redige.
 * Nada é programado nem liberado.
 */

type FoundVehicle = { id: string; code: string; ccoPrefix: string | null };

export interface WhatIfToolDeps {
  whatIf: { simulate(req: WhatIfRequest): Promise<WhatIfResponse> };
  /** Acha o carro pelo prefixo do CCO; ambíguo lança IaToolReply com os candidatos. */
  findVehicle: (ref: string) => Promise<FoundVehicle | null>;
}

const SP_WHEN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;
const when = z.string().regex(SP_WHEN, 'AAAA-MM-DDTHH:mm');
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'AAAA-MM-DD');

export const WHAT_IF_KINDS = ['segurar', 'antecipar', 'adiar', 'liberar'] as const;

const actionInput = z
  .object({
    tipo: z.enum(WHAT_IF_KINDS),
    carros: z.array(carRefInput).min(1).max(20),
    parada: z.enum(['preventiva', 'nao_programada']).optional(),
    inicio: when.optional(),
    horas: z.number().min(0.5).max(720).optional(),
    dias: z.number().min(0.5).max(30).optional(),
    para: day.optional(),
    liberarEm: when.optional(),
    previsaoAtual: when.optional(),
  })
  .strict()
  .superRefine((a, ctx) => {
    if (a.tipo === 'segurar' && a.horas === undefined && a.dias === undefined) ctx.addIssue({ code: 'custom', message: 'segurar pede horas ou dias', path: ['horas'] });
    if ((a.tipo === 'antecipar' || a.tipo === 'adiar') && !a.para) ctx.addIssue({ code: 'custom', message: 'antecipar e adiar pedem a nova data em "para"', path: ['para'] });
  });

export const whatIfToolInput = z
  .object({
    acoes: z.array(actionInput).min(1).max(10),
    mes: z
      .string()
      .regex(/^\d{4}-\d{2}$/, 'AAAA-MM')
      .optional(),
  })
  .strict();
type ToolInput = z.infer<typeof whatIfToolInput>;

/** "2026-12-26T14:30" no horário de São Paulo → instante ISO com o fuso. */
const spIso = (s: string) => `${s}:00-03:00`;
const fmtNum = (n: number) => String(Math.round(n * 10) / 10).replace('.', ',');
const listOf = (items: string[]) => (items.length <= 1 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} e ${items[items.length - 1]}`);
const ddmm = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;

/** "Simulação: segurar 81759, 81760 e 80015 por 7 h". */
export function whatIfLabel(i: Record<string, unknown>): string {
  const acoes = Array.isArray(i.acoes) ? (i.acoes as Record<string, unknown>[]) : [];
  const parts = acoes.slice(0, 3).map((a) => {
    const cars = listOf((Array.isArray(a.carros) ? a.carros : []).map(String));
    const tipo = String(a.tipo ?? 'simular');
    if (tipo === 'segurar') return `segurar ${cars}${typeof a.horas === 'number' ? ` por ${fmtNum(a.horas)} h` : typeof a.dias === 'number' ? ` por ${fmtNum(a.dias)} ${a.dias === 1 ? 'dia' : 'dias'}` : ''}`;
    if (tipo === 'liberar') return `liberar ${cars}`;
    return `${tipo} a preventiva de ${cars}${typeof a.para === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(a.para) ? ` para ${ddmm(a.para)}` : ''}`;
  });
  return `Simulação: ${parts.join('; ') || 'e se'}${acoes.length > 3 ? ` e mais ${acoes.length - 3} ${acoes.length - 3 === 1 ? 'ação' : 'ações'}` : ''}`;
}

/** A pergunta da conversa vira o pedido do motor; cada carro pelo prefixo do CCO. */
export async function toWhatIfRequest(input: ToolInput, findVehicle: WhatIfToolDeps['findVehicle']): Promise<WhatIfRequest> {
  const cache = new Map<string, string>();
  const idOf = async (ref: string) => {
    const hit = cache.get(ref);
    if (hit) return hit;
    const v = await findVehicle(ref);
    if (!v) throw new IaToolReply(carNotFound(ref));
    cache.set(ref, v.id);
    return v.id;
  };
  const actions: WhatIfAction[] = [];
  for (const a of input.acoes) {
    const ids = [];
    for (const ref of a.carros) ids.push(await idOf(ref));
    if (a.tipo === 'segurar') {
      actions.push({
        kind: 'HOLD',
        vehicleIds: [...new Set(ids)],
        stop: a.parada === 'nao_programada' ? 'UNPLANNED' : 'PREVENTIVE',
        ...(a.inicio ? { start: spIso(a.inicio) } : {}),
        durationHours: a.horas ?? (a.dias ?? 0) * 24,
      });
    } else if (a.tipo === 'liberar') {
      for (const id of new Set(ids)) {
        actions.push({ kind: 'RELEASE', vehicleId: id, at: a.liberarEm ? spIso(a.liberarEm) : new Date().toISOString(), ...(a.previsaoAtual ? { expectedAt: spIso(a.previsaoAtual) } : {}) });
      }
    } else {
      for (const id of new Set(ids)) actions.push({ kind: 'MOVE_PREVENTIVE', vehicleId: id, toDate: a.para as string, ...(a.horas ? { durationHours: Math.min(a.horas, 72) } : {}) });
    }
  }
  const parsed = whatIfRequestSchema.safeParse({ ...(input.mes ? { month: input.mes } : {}), actions });
  if (!parsed.success) throw new IaToolReply({ erro: `Simulação inválida: ${parsed.error.issues.map(issueText).join('; ')}` });
  return parsed.data;
}

/** Os fatos prontos, em português, para a ia.Transppass redigir. */
export interface WhatIfOutContext {
  /** O pedido feito ao motor: dá o título do bloco. */
  request: WhatIfRequest;
  /** A mesma ação em outra hora (comparação com a saída das 4h). */
  alternative?: { request: WhatIfRequest; response: WhatIfResponse; afterPullOut: boolean } | null;
}

export function whatIfOut(r: WhatIfResponse, ctx?: WhatIfOutContext): Record<string, unknown> {
  const SEM_DADOS = 'Sem dados para este período';
  const m = r.availability.month;
  const alt = ctx?.alternative ?? null;
  const altStart = alt?.request.actions.find((a) => a.kind === 'HOLD' && a.start);
  const sentence = alt?.afterPullOut && altStart?.kind === 'HOLD' && altStart.start ? afterPullOutSentence(r, alt.response, altStart.start) : null;
  const comparison = sentence && alt && altStart?.kind === 'HOLD' && altStart.start
    ? {
        inicio: `${ddmm(altStart.start.slice(0, 10))} às ${Number(altStart.start.slice(11, 13))}h`,
        frase: sentence,
        horasDisponiveisDepois: alt.response.availability.hours.after,
        mkbfDepoisDe: alt.response.mkbf?.afterLow ?? null,
        mkbfDepoisAte: alt.response.mkbf?.afterHigh ?? null,
        frotaAptaNaSaida: alt.response.availability.readyAtPullOut.map((d) => ({ dia: ddmm(d.day), frota: d.fleet, carrosAMais: d.carsDelta })),
      }
    : null;
  return {
    mes: r.month,
    cobertura: r.coverage,
    disponibilidadeDoMes: m
      ? {
          realizado: m.realized,
          realizadoAte: m.realizedThrough ? ddmm(m.realizedThrough) : null,
          antes: m.before,
          depois: m.after,
          diferencaEmPontos: m.delta,
          meta: m.target,
          unidade: '%',
        }
      : SEM_DADOS,
    horasDisponiveisDaFrotaNoMes: { antes: r.availability.hours.before, depois: r.availability.hours.after, diferenca: r.availability.hours.delta },
    frotaAptaNaSaida: r.availability.readyAtPullOut.map((d) => ({ dia: ddmm(d.day), frota: d.fleet, carrosAMais: d.carsDelta, antes: d.before, depois: d.after })),
    dias: r.availability.days.map((d) => ({ dia: ddmm(d.day), antes: d.before, depois: d.after })),
    mkbfDoMes: r.mkbf
      ? {
          antes: r.mkbf.before,
          depoisDe: r.mkbf.afterLow,
          depoisAte: r.mkbf.afterHigh,
          quebrasEvitadasDe: r.mkbf.avoidedLow,
          quebrasEvitadasAte: r.mkbf.avoidedHigh,
          base: r.mkbf.basis,
        }
      : SEM_DADOS,
    carros: r.cars.map((c) => ({ carro: c.label, modelo: c.model, acao: c.action, horasNoMes: c.hoursDelta, efeito: c.effect, ...(c.inRiskTop ? { entreOsCarrosEmRisco: true } : {}) })),
    notas: r.notes,
    ...(comparison ? { comparacaoDepoisDaSaida: comparison } : {}),
    ...(ctx ? { blocoSimulacao: simulationBlock(ctx.request, r, alt?.response ?? null) } : {}),
    regra: internalNote(
      'todos os números vêm da simulação: cite-os como estão, sem refazer conta. O MKBF depois é estimativa: diga sempre a faixa ("de X a Y") e a base, nunca um número só; quebra evitada é "pode evitar de A a B quebras", nunca promessa. Na preventiva a disponibilidade quase não muda porque a hora sai da base: cite também as horas disponíveis e a frota apta na saída. É simulação: nada foi programado nem liberado; a ação se faz na Preventiva ou na Garagem. Copie blocoSimulacao inteiro, como veio, logo depois da primeira frase; quando vier comparacaoDepoisDaSaida, escreva a frase dela depois do bloco (com a hora em negrito) e use o horário dela no próximo passo.',
    ),
  };
}

export function buildWhatIfTools(deps: WhatIfToolDeps): IaToolDef[] {
  return [
    {
      name: 'simular_e_se',
      description:
        'Simulação "e se": o que acontece com a disponibilidade e o MKBF do mês se o PCM segurar carros (para preventiva ou serviço não programado), antecipar ou adiar a preventiva de um carro, ou liberar um carro em outra hora que a previsão. Devolve a disponibilidade do mês antes × depois (com o realizado até hoje e a meta de 93%), as horas disponíveis da frota, a frota apta na saída nos dias tocados, a disponibilidade de cada dia tocado, a faixa do MKBF do mês com as quebras que pode evitar (ou a mais, ao adiar) e a base da estimativa, o efeito por carro e as premissas. Devolve também o bloco simulacao pronto para copiar (blocoSimulacao) e, quando a parada começa até a saída das 4h e tira carros dela, a mesma parada começando às 9h, depois da saída (comparacaoDepoisDaSaida). QUANDO USAR: "e se eu segurar estes 3 carros para preventiva hoje?", "se eu adiantar a preventiva do 81759 para amanhã?", "e se liberar o 80015 hoje às 15h em vez de amanhã?", "quanto cai a disponibilidade se eu parar 5 carros 2 dias?". O QUE NÃO COBRE: não programa nem libera nada (a ação se faz na Preventiva ou na Garagem); não mexe no passado (o realizado é o do cartão de Disponibilidade); não simula quebras na rua de outros carros; meses passados (indicador, serie_diaria).',
      schema: whatIfToolInput,
      inputSchema: {
        type: 'object',
        properties: {
          acoes: {
            type: 'array',
            minItems: 1,
            maxItems: 10,
            description: 'As ações a simular juntas (até 10).',
            items: {
              type: 'object',
              properties: {
                tipo: { type: 'string', enum: [...WHAT_IF_KINDS], description: 'segurar = parar os carros por um tempo; antecipar/adiar = mudar a data da próxima preventiva programada; liberar = liberar um carro parado em outra hora que a previsão' },
                carros: { type: 'array', items: carRefJsonSchema, minItems: 1, maxItems: 20, description: `${CAR_REF_DESCRIPTION}. Até 20 por ação.` },
                parada: { type: 'string', enum: ['preventiva', 'nao_programada'], description: 'Só em segurar: preventiva (padrão) ou serviço não programado' },
                inicio: { type: 'string', description: 'Só em segurar: início no horário de São Paulo, AAAA-MM-DDTHH:mm (padrão: agora)' },
                horas: { type: 'number', description: 'Duração em horas (segurar; em antecipar/adiar, a duração da parada, padrão 7 h)' },
                dias: { type: 'number', description: 'Só em segurar: duração em dias, no lugar de horas (até 30)' },
                para: { type: 'string', description: 'Só em antecipar/adiar: a nova data da preventiva, AAAA-MM-DD' },
                liberarEm: { type: 'string', description: 'Só em liberar: quando liberar, AAAA-MM-DDTHH:mm no horário de São Paulo (padrão: agora)' },
                previsaoAtual: { type: 'string', description: 'Só em liberar: a previsão de hoje, AAAA-MM-DDTHH:mm (padrão: a previsão da OS ou a faixa do Plano de hoje)' },
              },
              required: ['tipo', 'carros'],
              additionalProperties: false,
            },
          },
          mes: { type: 'string', description: 'Mês da conta, AAAA-MM (padrão: o mês corrente)' },
        },
        required: ['acoes'],
        additionalProperties: false,
      },
      label: whatIfLabel,
      run: async (i) => {
        const request = await toWhatIfRequest(i as ToolInput, deps.findVehicle);
        const other = pullOutAlternative(request);
        // A comparação com a saída das 4h é a mesma conta em outra hora; se ela falhar, a resposta principal segue.
        const [response, altResponse] = await Promise.all([deps.whatIf.simulate(request), other ? deps.whatIf.simulate(other.request).catch(() => null) : Promise.resolve(null)]);
        return whatIfOut(response, { request, alternative: other && altResponse ? { request: other.request, response: altResponse, afterPullOut: other.afterPullOut } : null });
      },
    },
  ];
}
