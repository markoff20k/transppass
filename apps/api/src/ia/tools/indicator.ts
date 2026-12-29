import { z } from 'zod';
import { formatDuration, type DashboardWidget, type FleetGroupFilter, type WidgetKind, type WidgetQuery } from '@app/shared';
import type { PrismaService } from '../../prisma/prisma.service';
import type { IaToolDef } from '../ia-tools.service';
import { carNotFound, carRefInput, carRefJsonSchema, formatCar, lookupVehicleRef } from './car-ref';
import { AFTER_LAST_DAY_NOTE, fichaCoverage, internalNote, lateFichasPhrase, lotInput, lotJsonSchema, mkbfByTechnologyFacts, techJsonSchema, techUpperInput, updatedThrough } from './common';

/**
 * indicador: um cartão do Dashboard pelo nome, no período e no recorte pedidos.
 *
 * É a porta do botão "Perguntar mais" de cada cartão: o chat recebe "Sobre o indicador X (período,
 * escopo)" e responde com o MESMO número que a pessoa vê, porque a consulta é a do cartão
 * (WidgetsService.build): valor, período de fato usado, período anterior, meta, conta e gráfico.
 * Nada é recalculado aqui.
 */

export interface IndicatorDeps {
  prisma: PrismaService;
  /** O cartão do Dashboard (WidgetsService). */
  widgets: { build(q: WidgetQuery): Promise<DashboardWidget> };
}

export const INDICATOR_TOOL_NAME = 'indicador';
export const INDICATOR_NO_DATA = 'Sem dados para este período';
/** Pontos do gráfico devolvidos; além disso, os mais recentes, com o total à vista. */
export const INDICATOR_MAX_POINTS = 62;

/** O nome que a pessoa usa (e o cartão mostra) para cada tipo de cartão. */
export const INDICATOR_KINDS = {
  mkbf: 'mkbf',
  quebras: 'breakdowns',
  km_rodados: 'km',
  disponibilidade: 'availability',
  frota_apta_na_saida: 'fleetReady',
  viagens_perdidas: 'lostTrips',
  viagens_cumpridas: 'tripsDone',
  tempo_parado: 'downtime',
  os_liberadas: 'woReleased',
  os_abertas: 'woOpened',
  socorros: 'rescues',
  resolvidos_na_rua: 'fieldResolution',
  sla_de_triagem: 'triageSla',
  retrabalho: 'rework',
  consumo_diesel: 'consumptionDiesel',
  consumo_eletrico: 'consumptionEbus',
  maiores_falhas: 'topFailures',
} as const satisfies Record<string, WidgetKind>;
export type IndicatorName = keyof typeof INDICATOR_KINDS;
export const INDICATOR_NAMES = Object.keys(INDICATOR_KINDS) as [IndicatorName, ...IndicatorName[]];

/** Como o cartão se chama na tela e o que ele mede, numa linha. */
export const INDICATOR_LABEL: Record<IndicatorName, string> = {
  mkbf: 'MKBF: km entre quebras (km rodados ÷ quebras)',
  quebras: 'Quebras: fichas A, S e T, mais o evento registrado no próprio sistema enquanto a triagem não adiar nem cancelar, só de carro da frota',
  km_rodados: 'Km rodados pela frota',
  disponibilidade: 'Disponibilidade operacional: horas disponíveis ÷ horas exigidas',
  frota_apta_na_saida: 'Frota apta na saída: carros aptos às 4h ÷ frota em operação (estimada pela operação e pelas fichas)',
  viagens_perdidas: 'Viagens perdidas por linha (toda causa)',
  viagens_cumpridas: 'Viagens cumpridas: realizadas ÷ programadas',
  tempo_parado: 'Tempo parado por OS: média da quebra à liberação (medida nas OS do sistema ou estimada pela operação e pelas fichas; o campo "conta" diz qual)',
  os_liberadas: 'OS liberadas pelo sistema (sem as OS de limpeza)',
  os_abertas: 'OS abertas NO PERÍODO: quantas foram ABERTAS em cada dia do período (as do sistema somadas às fichas do histórico). Não é quantas estão abertas agora',
  socorros: 'Socorros: despachados no sistema + fichas de socorro e chamados SOS do histórico',
  resolvidos_na_rua: 'Resolvidos na rua: só os atendimentos despachados no sistema que têm desfecho',
  sla_de_triagem: 'Prazo da triagem: mediana do registro da falha à decisão',
  retrabalho: 'Retrabalho: reprovações ÷ inspeções de serviço',
  consumo_diesel: 'Consumo diesel, em km/l (maior é melhor)',
  consumo_eletrico: 'Consumo dos elétricos, em kWh/km (menor é melhor)',
  maiores_falhas: 'Maiores falhas: a falha que mais causou quebra no período',
};

/** A ferramenta que abre o detalhe de cada cartão (dia a dia, carros, linhas, causas). */
export const INDICATOR_DETAIL: Record<IndicatorName, string> = {
  mkbf: 'mkbf_cartao (série acumulada do gráfico, mês a mês, por grupo, fichas ainda sem km)',
  quebras: 'eventos (por falha, linha, carro e dia) e serie_diaria',
  km_rodados: 'serie_diaria (km por dia)',
  disponibilidade: 'impacto_disponibilidade (carros que mais tiraram) e serie_diaria (dia a dia)',
  frota_apta_na_saida: 'serie_diaria (dia a dia, com os retidos na saída) e dia_da_operacao (os carros retidos de um dia)',
  viagens_perdidas: 'viagens (por linha e por dia) e viagens_perdidas (a conta do CCO, por defeito e por carro)',
  viagens_cumpridas: 'viagens (por linha e por dia)',
  tempo_parado: 'tempo_parado (por causa, por carro, medido ou estimado)',
  os_liberadas: 'os_lista (status liberada, com de e ate; a lista inclui as OS de limpeza, que o cartão não conta)',
  os_abertas: 'para as OS que estão abertas AGORA use os_lista (sem parâmetros); fichas_manutencao lista as fichas do histórico do período',
  socorros: 'socorros (por fonte, PAM x Socorro, desfechos, tempos, em aberto agora)',
  resolvidos_na_rua: 'socorros (desfechos e taxa de resolvidos na rua)',
  sla_de_triagem: 'indicadores_oficina (mediana e p90) e eventos com recorte aguardando_triagem (quem espera agora)',
  retrabalho: 'retrabalho (por motivo, mecânico, carro e serviço)',
  consumo_diesel: 'consumo_por_dia (por dia, por carro, fonte de cada dia)',
  consumo_eletrico: 'consumo_por_dia com energia EBUS',
  maiores_falhas: 'eventos (ranking completo por defeito e por família, os números do cartão)',
};

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const day = z.string().regex(ISO_DAY, 'AAAA-MM-DD');
const br = (iso: string) => iso.split('-').reverse().join('/');
const span = (from: string, to: string) => (from === to ? br(from) : `${br(from)} a ${br(to)}`);
const int = (n: number) => Math.round(n).toLocaleString('pt-BR');
const shift = (iso: string, days: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const nextDay = (iso: string) => shift(iso, 1);
const prevDay = (iso: string) => shift(iso, -1);
const dec = (n: number, d: number) => n.toLocaleString('pt-BR', { minimumFractionDigits: d, maximumFractionDigits: d });

/** O valor escrito como o cartão escreve. */
export function indicatorValueText(unit: DashboardWidget['unit'], v: number): string {
  switch (unit) {
    case 'km':
      return `${int(v)} km`;
    case 'count':
      return int(v);
    case 'pct':
      return `${dec(v, 1)}%`;
    case 'minutes':
      return formatDuration(v);
    case 'kml':
      return `${dec(v, 2)} km/l`;
    case 'kwhkm':
      return `${dec(v, 2)} kWh/km`;
  }
}

export const indicatorSchema = z
  .object({
    tipo: z.enum(INDICATOR_NAMES),
    de: day,
    ate: day,
    carro: carRefInput.optional(),
    lote: lotInput.optional(),
    tecnologia: techUpperInput.optional(),
  })
  .refine((x) => x.de <= x.ate, { message: 'de deve ser antes de ate', path: ['ate'] });
export type IndicatorInput = z.infer<typeof indicatorSchema>;

export async function indicatorOut(deps: IndicatorDeps, i: IndicatorInput) {
  const kind = INDICATOR_KINDS[i.tipo];
  let vehicleId: string | undefined;
  let recorte = 'frota inteira';
  if (i.carro) {
    const found = await lookupVehicleRef(deps.prisma, i.carro);
    if (found.status !== 'found') return carNotFound(found);
    vehicleId = found.vehicle.id;
    recorte = `carro ${formatCar(found.vehicle)}`;
  }
  const group: FleetGroupFilter = { ...(i.lote ? { lots: [i.lote] } : {}), ...(i.tecnologia ? { technologies: [i.tecnologia] } : {}) };
  const hasGroup = !vehicleId && Object.keys(group).length > 0;
  const w = await deps.widgets.build({ kind, from: i.de, to: i.ate, ...(vehicleId ? { vehicleId } : hasGroup ? group : {}) } as WidgetQuery);
  if (hasGroup) {
    const names = [i.lote ? `lote ${i.lote}` : null, i.tecnologia ? (i.tecnologia === 'EBUS' ? 'elétricos' : 'diesel') : null].filter(Boolean).join(', ');
    recorte = `${names}${w.scope ? ` (${w.scope.vehicles} de ${w.scope.fleet} carros da frota)` : ''}`;
  }

  // O período usado não tem nenhum dia em comum com o pedido: o cartão trocou a janela inteira.
  const moved = w.used.to < i.de;
  // Indicador medido pelo próprio sistema (não depende de remessa): ali, sem registro é zero de verdade.
  const systemMeasured = w.systemSince !== undefined;
  const usesFichas = kind === 'mkbf' || kind === 'breakdowns' || kind === 'topFailures';
  const fichas = usesFichas ? (await fichaCoverage(deps.prisma)).fichas : null;
  // Km que chegou e ficha que não: dia com km e depois da última ficha importada não é "zero quebra".
  const lateFichas = usesFichas && !moved && !!fichas && fichas < w.used.to;
  const noFichaAtAll = lateFichas && (fichas as string) < w.used.from;
  const usesOperation = kind === 'availability' || kind === 'fleetReady';
  const operationThrough = usesOperation ? await (async () => deps.prisma.vehicleLineDay.aggregate({ _max: { date: true } }))().then((r) => (r?._max?.date ? r._max.date.toISOString().slice(0, 10) : null), () => null) : null;

  const head = {
    indicador: INDICATOR_LABEL[i.tipo],
    fonte: 'O cartão do Dashboard, com a mesma consulta: o número é o que a tela mostra.',
    recorte,
    periodo: {
      pedido: span(i.de, i.ate),
      ...(moved
        ? { deslocado: true }
        : {
            usado: span(w.used.from, w.used.to),
            encurtado: w.fellBack,
            ...(w.fellBack
              ? {
                  motivo: systemMeasured
                    ? internalNote(`o último registro deste indicador no sistema é de ${br(w.used.to)}; ele é medido pelo próprio sistema, então depois desse dia não houve registro.`)
                    : w.systemThrough
                      ? internalNote(`as fichas do histórico contam até ${br(w.used.to)}, o último dia completo recebido; depois desse dia não há ficha: não trate como zero. As OS abertas no próprio sistema NÃO recuam com esse corte e contam até ${br(w.systemThrough)}; o campo "conta" diz até que dia vai cada parte. Ao usuário, sobre o histórico, só a frase de "fraseParaOUsuario".`)
                      : w.fellBackBy === 'fichas'
                      ? internalNote(`o cartão conta até ${br(w.used.to)}, o último dia com km e com fichas de quebra completas; depois desse dia não há número: não trate como zero. Não explique o corte: diga só a frase de "fraseParaOUsuario".`)
                      : internalNote(`o cartão conta até ${br(w.used.to)}, o último dia com dado deste indicador; depois desse dia não há número: não trate como zero. Não explique o corte: diga só a frase de "fraseParaOUsuario".`),
                  ...(systemMeasured ? {} : { dadosAte: br(w.used.to), fraseParaOUsuario: updatedThrough(w.used.to) }),
                }
              : {}),
          }),
    },
    ...(usesFichas && fichas ? { fichasDeQuebraAte: br(fichas) } : {}),
    ...(usesOperation && operationThrough ? { operacaoRecebidaAte: br(operationThrough) } : {}),
    ...(i.tipo === 'os_abertas' ? { atencao: 'Este cartão soma as ABERTURAS de OS no período (sistema + fichas do histórico). Para "quantas OS estão abertas agora" o número é o de os_lista sem parâmetros, nunca este.' } : {}),
    ...(w.systemSince !== undefined
      ? {
          registradoNoSistemaDesde: w.systemSince
            ? `${br(w.systemSince)}. ${internalNote('este indicador é medido pelo próprio sistema; antes desse dia não há número: não trate como zero nem como queda.')}`
            : 'ainda sem nenhum registro: este indicador é medido pelo próprio sistema e passa a ter número quando a oficina usar o fluxo',
        }
      : {}),
    detalheEm: INDICATOR_DETAIL[i.tipo],
  };
  if (w.scopeUnsupported) {
    return { ...head, semDados: 'Este indicador só existe para a frota inteira (as viagens vêm por linha, não por carro): não há número para o recorte pedido.' };
  }
  const shown = w.value === null ? null : indicatorValueText(w.unit, w.value);
  const cardShows = { periodo: span(w.used.from, w.used.to), valor: shown ?? INDICATOR_NO_DATA, ...(w.detail ? { conta: w.detail } : {}) };
  // Medido pelo sistema e o período inteiro é anterior ao primeiro registro: sem dado, não zero.
  if (systemMeasured && w.systemSince && i.ate < w.systemSince) {
    return { ...head, semDados: `${INDICATOR_NO_DATA}. Este indicador é medido pelo sistema desde ${br(w.systemSince)}.`, notaInterna: internalNote('antes do primeiro registro não há número: não trate como zero.') };
  }
  if (moved) {
    // O número da janela recuada nunca responde pelo período pedido: vai à parte, rotulado.
    if (systemMeasured && w.systemSince) {
      return {
        ...head,
        ...(w.unit === 'count' ? { valor: '0' } : { valor: null }),
        semRegistroNoPeriodo: `Nenhum registro no sistema de ${span(i.de, i.ate)}. O último registro é de ${br(w.used.to)}.`,
        notaInterna: internalNote(`este indicador é medido pelo próprio sistema: aqui a falta de registro é ${w.unit === 'count' ? 'zero de verdade' : 'período sem medição'}.`),
        oCartaoMostra: { nota: internalNote('sem registro no período pedido, o cartão do Dashboard recua para a última janela com registro, do mesmo tamanho. Esse número NÃO é do período pedido.'), ...cardShows },
      };
    }
    return {
      ...head,
      semDados: `${INDICATOR_NO_DATA}. ${updatedThrough(w.used.to)}`,
      notaInterna: AFTER_LAST_DAY_NOTE,
      oCartaoMostra: { nota: internalNote('sem dado no período pedido, o cartão do Dashboard recua para a última janela com dado, do mesmo tamanho. Esse número NÃO é do período pedido: só cite se disser de que dias ele é.'), ...cardShows },
    };
  }
  // Período inteiro depois da última ficha de quebra importada: zero quebra ali é ficha que não chegou.
  if (noFichaAtAll && (w.value === null || w.value === 0 || kind === 'mkbf')) {
    return {
      ...head,
      semDados: `${INDICATOR_NO_DATA}. Fichas de quebra atualizadas até ${br(fichas as string)}.`,
      notaInterna: internalNote(`de ${span(w.used.from, w.used.to)} há km e nenhuma ficha de quebra: não é período sem quebra, e você não afirma que a frota rodou sem quebrar.`),
      oCartaoMostra: { nota: internalNote('o cartão conta nesses dias só o que foi registrado no próprio sistema; não leia como resultado do período.'), ...cardShows },
    };
  }
  const fichasAtrasadas = lateFichas
    ? {
        fichasAtrasadas: internalNote(`as fichas de quebra vão até ${br(fichas as string)}. De ${span(nextDay(fichas as string), w.used.to)} há km e nenhuma ficha de quebra (no máximo eventos registrados no próprio sistema): não é período sem quebra. Quebras pode estar a menor e o MKBF a maior: não conclua que melhorou. A conta só nos dias com km e fichas está em mkbf_cartao. Ao usuário, só a frase de "fraseParaOUsuario".`),
        fraseParaOUsuario: lateFichasPhrase(w.used.to, fichas as string, kind === 'mkbf' ? 'mkbf' : 'quebras'),
      }
    : {};
  if (w.value === null) {
    // MKBF sem quebra: o cartão mostra os km rodados no detalhe; é resultado, não falta de dado.
    const ranClean = kind === 'mkbf' && !!w.detail && /^Sem quebra/.test(w.detail);
    return { ...head, ...fichasAtrasadas, ...(ranClean ? { valor: null, conta: w.detail, nota: lateFichas ? internalNote('nenhuma quebra registrada no período, mas parte dele está sem ficha de quebra: não afirme que rodou sem quebrar.') : 'Rodou sem quebrar no período: não há divisão a fazer.' } : { semDados: w.neverHadData ? `${INDICATOR_NO_DATA}: o indicador ainda não tem dado em data nenhuma.` : INDICATOR_NO_DATA, ...(w.detail ? { conta: w.detail } : {}) }) };
  }

  // A meta do MKBF é a da tecnologia do recorte (diesel 5.000, elétrico 10.000); recorte com as duas
  // não tem meta única: vai o resultado de cada tecnologia contra a meta dela.
  const target = kind === 'mkbf' ? (w.mkbfTarget ?? null) : (w.target ?? null);
  const byTechnology = kind === 'mkbf' ? mkbfByTechnologyFacts(w) : null;
  const delta = w.previous !== null && w.previous !== 0 ? Math.round(((w.value - w.previous) / Math.abs(w.previous)) * 1000) / 10 : null;
  const days = (r: { from: string; to: string }) => Math.round((Date.parse(`${r.to}T00:00:00Z`) - Date.parse(`${r.from}T00:00:00Z`)) / 86_400_000) + 1;
  // Os gráficos do MKBF e do tempo parado são acumulados na tela: a série crua por dia não é o que o cartão desenha.
  const cumulative = kind === 'mkbf' || kind === 'downtime';
  // Ponto depois da última ficha importada não é zero quebra: sai do gráfico.
  const points = (w.series?.points ?? []).filter((p) => p.value !== null && !(lateFichas && w.series?.bucket === 'day' && p.key > (fichas as string)));
  const operationNote =
    usesOperation && operationThrough && operationThrough < w.used.to
      ? { semOperacaoRecebida: internalNote(`a operação por carro, linha e dia vai até ${br(operationThrough)}. De ${span(nextDay(operationThrough < w.used.from ? prevDay(w.used.from) : operationThrough), w.used.to)} o número sai só das OS do sistema e repete a última situação conhecida: é projeção, não medição, e não se compara com os dias anteriores. Ao usuário: "Operação atualizada até ${br(operationThrough).slice(0, 5)}; os dias seguintes são projeção."`) }
      : {};
  const listed = points.slice(-INDICATOR_MAX_POINTS);
  return {
    ...head,
    valor: indicatorValueText(w.unit, w.value),
    ...(w.detail ? { conta: w.detail } : {}),
    ...fichasAtrasadas,
    ...operationNote,
    ...(systemMeasured && w.systemSince && i.de < w.systemSince ? { medidoSoApartirDe: `${br(w.systemSince)}. ${internalNote('o período pedido começa antes desse dia: os dias anteriores não têm número, não trate como zero.')}` } : {}),
    ...(target !== null
      ? { meta: indicatorValueText(w.unit, target), situacaoDaMeta: (w.higherIsBetter ? w.value >= target : w.value <= target) ? 'na meta ou acima' : 'abaixo da meta' }
      : {}),
    ...(byTechnology ? { semMetaUnica: byTechnology.regra, mkbfPorTecnologia: byTechnology.tecnologias } : {}),
    ...(w.hoursPerCar != null ? { horasDisponiveisPorCarroPorDia: dec(w.hoursPerCar, 1), ...(w.targetHoursPerCar != null ? { metaHorasPorCarroPorDia: dec(w.targetHoursPerCar, 1) } : {}) } : {}),
    periodoAnterior: w.previousRange
      ? {
          periodo: span(w.previousRange.from, w.previousRange.to),
          valor: w.previous === null ? INDICATOR_NO_DATA : indicatorValueText(w.unit, w.previous),
          ...(delta !== null ? { variacaoPct: delta, leitura: lateFichas ? internalNote('não comparar: o período usado tem dias sem ficha de quebra.') : delta === 0 ? 'estável' : (delta > 0) === w.higherIsBetter ? 'melhorou' : 'piorou' } : {}),
          ...(days(w.previousRange) !== days(w.used) ? { tamanhosDiferentes: `o período usado tem ${days(w.used)} ${days(w.used) === 1 ? 'dia' : 'dias'} e o anterior ${days(w.previousRange)}: totais (quebras, km, viagens, OS) não se comparam direto; compare médias por dia ou percentuais` } : {}),
        }
      : 'sem período anterior para comparar',
    ...(w.notes?.length ? { avisosDeRegistro: w.notes } : {}),
    ...(w.weatherNotes?.length ? { chuvaForteNoPico: w.weatherNotes } : {}),
    ...(w.trafficNotes?.length ? { transitoPesadoNoPico: w.trafficNotes } : {}),
    ...(w.series && !cumulative
      ? {
          grafico: {
            por: w.series.bucket === 'hour' ? 'hora' : w.series.bucket === 'day' ? 'dia' : 'mês',
            pontos: listed.length < points.length ? `mostrando os ${listed.length} mais recentes de ${points.length}` : `${points.length} de ${points.length}`,
            colunas: ['ponto', 'valor'],
            linhas: listed.map((p) => [p.key, w.unit === 'minutes' ? formatDuration(p.value as number) : Math.round((p.value as number) * 100) / 100]),
            nota: lateFichas ? internalNote(`o gráfico vai até ${br(fichas as string)}, o último dia com ficha de quebra. Ponto que não aparece é ponto sem número: não trate como zero.`) : systemMeasured ? 'Indicador medido pelo próprio sistema: ponto em zero é dia sem registro.' : internalNote('ponto que não aparece é ponto sem número: não trate como zero.'),
          },
        }
      : cumulative
        ? { grafico: `O gráfico deste cartão é acumulado no período; a série está em ${kind === 'mkbf' ? 'mkbf_cartao' : 'tempo_parado'}.` }
        : {}),
  };
}

export function buildIndicatorTools(deps: IndicatorDeps): IaToolDef[] {
  return [
    {
      name: INDICATOR_TOOL_NAME,
      description:
        'UM cartão do Dashboard pelo nome, com exatamente o número que a tela mostra: valor, a conta por trás, o período de fato usado (o cartão recua até o último dia com dado), o período anterior com a variação, a meta e a situação contra ela (no MKBF a meta é da tecnologia: 5.000 km no diesel, 10.000 km no elétrico; frota inteira ou recorte com as duas não tem meta única e vem com "mkbfPorTecnologia", o resultado de cada tecnologia contra a meta dela), desde quando o sistema mede (nos indicadores medidos pelo próprio sistema), os avisos do cartão e os pontos do gráfico. Tipos: mkbf, quebras, km_rodados, disponibilidade, frota_apta_na_saida, viagens_perdidas, viagens_cumpridas, tempo_parado, os_liberadas, os_abertas, socorros, resolvidos_na_rua, sla_de_triagem, retrabalho, consumo_diesel, consumo_eletrico, maiores_falhas. Recorte opcional: um carro, um lote ou uma tecnologia (viagens só existem para a frota inteira). QUANDO USAR: a pergunta cita um cartão ou indicador pelo nome ("Sobre o indicador X (período, escopo)", "quanto deu o cartão Y", "bateu a meta?"), ou você precisa do número oficial de um indicador num período. O QUE NÃO COBRE: o detalhe por trás do número (carros, linhas, falhas, dia a dia); o campo "detalheEm" diz qual ferramenta abre cada cartão. Também não cobre a situação de agora (frota_agora) nem os cartões das preventivas (preventivas_aderencia), do custo (custo_pecas), dos defeitos (defeitos_constatados) e dos carros críticos (carros_criticos).',
      schema: indicatorSchema,
      inputSchema: {
        type: 'object',
        properties: {
          tipo: { type: 'string', enum: [...INDICATOR_NAMES], description: 'Qual cartão' },
          de: { type: 'string', description: 'Início, AAAA-MM-DD' },
          ate: { type: 'string', description: 'Fim, AAAA-MM-DD (inclusive)' },
          carro: carRefJsonSchema,
          lote: lotJsonSchema,
          tecnologia: techJsonSchema,
        },
        required: ['tipo', 'de', 'ate'],
        additionalProperties: false,
      },
      label: (i) => {
        const name = typeof i.tipo === 'string' && i.tipo in INDICATOR_LABEL ? INDICATOR_LABEL[i.tipo as IndicatorName].split(':')[0] : 'Indicador';
        const p = typeof i.de === 'string' && typeof i.ate === 'string' && ISO_DAY.test(i.de) && ISO_DAY.test(i.ate) ? ` · ${span(i.de, i.ate).replace(/\/\d{4}/g, '')}` : '';
        return `${name}${p}${i.carro ? ` · carro ${String(i.carro)}` : i.lote ? ` · ${String(i.lote)}` : i.tecnologia ? ` · ${i.tecnologia === 'EBUS' ? 'elétricos' : 'diesel'}` : ''}`;
      },
      run: (i) => indicatorOut(deps, i as unknown as IndicatorInput),
    },
  ];
}
