/**
 * Regras de leitura dos dados da Transppass (carta "Lista dos Arquivos", 28/10/2026),
 * as mesmas que tools/dados-reais aplica às planilhas. A integração recebe o dado
 * bruto do sistema de gestão e aplica estas regras aqui, para o resultado ser igual
 * ao da carga por planilha.
 */

/** STATUS do cadastro (1.1.7/1.1.8): só estes entram; o resto, ou com desligamento, sai de operação. */
export const APPLICATION_BY_STATUS: Record<string, 'FROTA' | 'GUINCHO' | 'TREINAMENTO'> = { '0': 'FROTA', '7': 'GUINCHO', '17': 'TREINAMENTO' };

/** Prefixo de operação (1.1.4): lote E8 = 81 + carro, AR9 = 80 + carro; carros de apoio (4 dígitos) não têm. */
export const ccoPrefixOf = (code: string, lot: string | null): string | null => (/^\d{3}$/.test(code) ? `${lot === 'E8' ? '81' : '80'}${code}` : null);

/** Carro com três dígitos, como o cadastro grava ("15" → "015"). */
export const padCar = (code: string): string => (/^\d{1,2}$/.test(code.trim()) ? code.trim().padStart(3, '0') : code.trim());

/** Fichas que contam como quebra para o MKBF (3.1.5) e o grupo do CCO que registra a mesma quebra. */
export const BREAKDOWN_FICHA_GROUP: Record<string, string> = { S: 'SOS', A: 'RAM', T: 'TRO' };

/** Grupos do CCO: rótulo e se é retorno não programado. */
export const CCO_GROUPS: Record<string, { label: string; unscheduledReturn: boolean }> = {
  FRO: { label: 'Falha com retorno operacional', unscheduledReturn: false },
  SOS: { label: 'Aguardando socorro', unscheduledReturn: true },
  RAM: { label: 'Recolhida anormal (manutenção)', unscheduledReturn: true },
  PAM: { label: 'Ponto de atendimento da manutenção', unscheduledReturn: false },
  TRO: { label: 'Troca de carro', unscheduledReturn: true },
  SUB: { label: 'Substituição de carro', unscheduledReturn: false },
};

type Vmrs = [mode: string, subsystem: string, catalogCode: string | null];

/** Defeito do CCO → modo de falha × subsistema VMRS (+ item do catálogo). null = não é manutenção (colisão, vandalismo…). */
export const CCO_DEFECT_VMRS: Record<string, Vmrs | null> = {
  'Mecânica': ['IN', '011-000', null], 'Elétrica': ['IN', '030-000', null], 'Sistema de portas': ['AF', '174-010', 'CAR-POR-01'],
  'Ar Condicionado': ['NR', '031-000', 'AC-CLI-01'], 'Motor Sem Força': ['PF', '011-000', null], 'Nível de Bateria': ['NC', '030-001', null],
  'Superaquecimento': ['SA', '011-003', 'MEC-MOT-01'], 'Funilaria': ['QB', '174-000', null], 'Suspensão': ['AR', '022-000', null],
  'Bilhetagem/ Validador': ['IN', '174-016', null], 'Bilhetagem/ Catraca': ['IN', '174-016', null], 'Sem Partida': ['SP', '030-000', null],
  'Sistema de Freio': ['SF', '021-000', null], 'Compressor': ['IN', '021-004', null], 'Avaria': ['QB', '174-000', null], 'TD 80': ['FE', '034-004', null],
  'Rodagem': ['IN', '025-001', null], 'Câmbio': ['NE', '019-000', null], 'Vazamento de água': ['VZ', '011-003', null], 'Correia do Motor': ['FU', '011-005', null],
  'Desligando em movimento': ['DM', '011-000', null], 'Rodas Travadas': ['TR', '021-000', null], 'Vazamento de óleo': ['VZ', '011-000', null],
  'Anjo da Guarda': ['IN', '030-005', null], 'Coordenada Travada': ['FE', '034-004', null], 'GPS / Wi-Fi': ['IN', '034-004', null],
  'Elevador': ['IN', '174-001', null], 'Sem Transmissão': ['NE', '019-000', null], 'Escotilha': ['AF', '174-006', null], 'Rampa': ['AF', '174-001', null],
  'Itinerários': ['AP', '030-007', null], 'Tacógrafo': ['IN', '032-001', null], 'Alinh. Porta': ['TD', '174-010', null], 'Alçapão': ['AF', '174-006', null],
  'Colisão sem vítimas': null, 'Colisão com vítimas': null, 'Vandalismo': null, 'Falta de frota': null, 'Lacrado / Suspenso': null, 'Atraso falta de frota': null,
};
export const DEFAULT_VMRS: Vmrs = ['IN', '011-000', null];

/** Grupo do defeito constatado (2 primeiros dígitos) → modo × subsistema VMRS. De-para aproximado, a refinar com o cliente. */
export const FOUND_GROUP_VMRS: Record<string, [string, string]> = {
  '11': ['IN', '011-000'], '12': ['IN', '022-000'], '13': ['IN', '025-000'], '14': ['IN', '021-000'], '15': ['IN', '019-000'],
  '16': ['IN', '011-001'], '17': ['IN', '021-004'], '21': ['IN', '030-000'], '22': ['IN', '034-004'], '25': ['IN', '031-000'],
  '30': ['QB', '174-000'], '31': ['IN', '174-000'], '41': ['IN', '025-001'], '42': ['IN', '011-002'], '90': ['IN', '174-000'],
};

/** Classes de carro que a categoria da CNH permite (D/AD até ePadron 15M; E/AE todas). */
const UP_TO_15M = ['BASICO_12M', 'PADRON_13M', 'EPADRON_13M', 'EPADRON_15M'];
const ALL_CLASSES = [...UP_TO_15M, 'ARTICULADO_18M', 'ARTICULADO_23M', 'EARTICULADO_23M'];
export const classesForCnh = (cnh: string | null): string[] => (cnh && /^A?E$/.test(cnh) ? ALL_CLASSES : cnh && /^A?D$/.test(cnh) ? UP_TO_15M : []);
export const ELECTRIC_CLASSES = new Set(['EPADRON_13M', 'EPADRON_15M', 'EARTICULADO_23M']);

/** Unidade do material pela descrição e classe, quando o almoxarifado não informa. */
export function materialUnit(description: string, classCode: string | null): string {
  const d = description.toUpperCase();
  if (/^(FILTRO|BOMBA|SENSOR|VALVULA|RESERV|TAMPA|BUJAO|JUNTA|MANG)/.test(d)) return 'un';
  if (classCode?.startsWith('0302') || /OLEO|ADITIVO|LIQUIDO|FLUIDO|DILUENTE|DESENGRAX/.test(d)) return 'L';
  if (/GRAXA|MASSA|COLA|TINTA|PRIMER/.test(d)) return 'kg';
  if (/\bM\b|METRO|MANG |CABO |FITA/.test(d) && !/MANG FILTRO/.test(d)) return 'm';
  return 'un';
}
