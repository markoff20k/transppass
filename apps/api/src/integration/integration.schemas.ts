import { z } from 'zod';

/**
 * Contrato da integração de dados (v1). Os nomes seguem as colunas dos relatórios
 * que a Transppass já usa; o servidor aplica as regras da carta (transppass-rules).
 * Cada linha é validada sozinha: uma linha ruim é recusada e as outras entram.
 */

const text = (max: number) => z.string({ required_error: 'obrigatório', invalid_type_error: 'texto' }).trim().min(1, 'obrigatório').max(max, `até ${max} caracteres`);
const optText = (max: number) =>
  z
    .union([z.string(), z.number()], { invalid_type_error: 'texto' })
    .transform((v) => String(v).trim())
    .pipe(z.string().max(max, `até ${max} caracteres`))
    .nullish()
    .transform((v) => (v ? v : null));
const date = z.string({ required_error: 'obrigatório' }).regex(/^\d{4}-\d{2}-\d{2}$/, 'data no formato AAAA-MM-DD');
const optDate = date.nullish().transform((v) => v ?? null);
/** Data e hora de Brasília (sem fuso) ou com fuso explícito. */
const dateTime = z.string({ required_error: 'obrigatório' }).regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?([+-]\d{2}:\d{2}|Z)?$/, 'data e hora no formato AAAA-MM-DDTHH:MM:SS');
const int = (min = 0) => z.number({ required_error: 'obrigatório', invalid_type_error: 'número' }).int('número inteiro').min(min, `mínimo ${min}`);
const num = (min = 0) => z.number({ required_error: 'obrigatório', invalid_type_error: 'número' }).min(min, `mínimo ${min}`);
const optInt = (min = 0) => int(min).nullish().transform((v) => v ?? null);
const optNum = (min = 0) => num(min).nullish().transform((v) => v ?? null);
const flag = z.boolean({ invalid_type_error: 'true ou false' }).nullish().transform((v) => v ?? false);
const car = z.union([z.string(), z.number()], { required_error: 'obrigatório' }).transform((v) => String(v).trim()).pipe(z.string().min(1, 'obrigatório').max(16, 'até 16 caracteres'));

// ---- Cadastros --------------------------------------------------------------

export const vehicleRow = z.object({
  carro: car,
  placa: text(8),
  /** STATUS do cadastro: 0 frota, 7 guincho, 17 treinamento; qualquer outro tira o carro de operação. */
  status: z.union([z.string(), z.number()], { required_error: 'obrigatório' }).transform((v) => String(v).trim()),
  desligamento: optDate,
  marcaChassi: optText(40),
  modeloChassi: optText(40),
  numeroChassi: optText(32),
  renavam: optText(16),
  anoFabricacao: optInt(1950),
  anoModelo: optInt(1950),
  marcaCarroceria: optText(60),
  anoCarroceria: optInt(1950),
  lotacao: optInt(),
  dataAquisicao: optDate,
  /** Modalidade / lote de operação (E8, AR9). */
  modalidade: optText(8),
  garagem: optText(8),
  telemetria: flag,
  arCondicionado: flag,
  /** KM CHASSI: hodômetro do carro na data do envio. */
  kmChassi: optInt(),
});

export const VEHICLE_CLASSES = ['BASICO_12M', 'PADRON_13M', 'PADRON_15M', 'ARTICULADO_18M', 'ARTICULADO_23M', 'EPADRON_13M', 'EPADRON_15M', 'EARTICULADO_23M'] as const;

export const chassisModelRow = z.object({
  /** Marca + modelo do chassi, como no cadastro do carro (marcaChassi + modeloChassi). */
  codigo: text(32),
  descricao: text(80),
  fabricante: text(40),
  modelo: text(60),
  classe: z.enum(VEHICLE_CLASSES, { errorMap: () => ({ message: `uma de ${VEHICLE_CLASSES.join(', ')}` }) }),
  classeOriginal: optText(32),
  arCondicionado: flag,
  eletrico: flag,
});

export const materialRow = z.object({
  codigo: text(32),
  descricao: text(255),
  classe: optText(8),
  unidade: optText(8),
  referenciaFabricante: optText(80),
  curvaAbc: z.enum(['A', 'B', 'C'], { errorMap: () => ({ message: 'A, B ou C' }) }).nullish().transform((v) => v ?? null),
  prateleira: optText(24),
  saldo: optNum(),
  custoMedio: optNum(),
  listaPreventiva: flag,
  ativo: z.boolean({ invalid_type_error: 'true ou false' }).nullish().transform((v) => v ?? true),
});

export const employeeRow = z.object({
  matricula: z.union([z.string(), z.number()], { required_error: 'obrigatório' }).transform((v) => String(v).trim()).pipe(z.string().min(1, 'obrigatório').max(32)),
  nome: text(120),
  funcao: z.enum(['MOTORISTA', 'COBRADOR'], { errorMap: () => ({ message: 'MOTORISTA ou COBRADOR' }) }),
  categoriaCnh: optText(4),
  lote: optText(8),
  admissao: optDate,
  ativo: z.boolean({ invalid_type_error: 'true ou false' }).nullish().transform((v) => v ?? true),
});

export const codeRow = z.object({
  tipo: z.enum(['ALEGADO', 'CONSTATADO', 'FICHA'], { errorMap: () => ({ message: 'ALEGADO, CONSTATADO ou FICHA' }) }),
  codigo: text(8),
  descricao: text(80),
  grupo: optText(80),
});

// ---- Rodagem ----------------------------------------------------------------

export const kmRow = z.object({
  carro: car,
  data: date,
  kmRodado: num(),
  /** Hodômetro no fim do dia, quando o sistema tem; sem ele o servidor soma o km rodado à leitura anterior. */
  hodometro: optInt(),
});

export const lineDayRow = z.object({
  carro: car,
  data: date,
  linha: optText(16),
  tabela: optText(16),
  /** Registro do motorista; 00.000 = substituição (carta, 7.1.5). */
  motorista: optText(8),
  kmEmLinha: num(),
  kmOcioso: num(),
  viagens: int(),
});

export const consumptionRow = z.object({
  carro: car,
  data: date,
  /** Litros de diesel ou kWh de recarga do dia (pela tecnologia do carro). */
  quantidade: num(),
  tecnologia: optText(40),
});

// ---- Manutenção -------------------------------------------------------------

const serviceItem = z.object({
  componente: optText(8),
  descricao: text(80),
  kmServico: optInt(),
  /** KM LIM > 0 marca a OS como preventiva (carta, item 6). */
  kmLimite: optInt(),
  mecanico: optText(16),
  observacao: optText(120),
});

const partItem = z.object({
  material: optText(16),
  descricao: text(120),
  classe: optText(8),
  nomeClasse: optText(60),
  quantidade: num(),
  custoUnitario: num(),
  custoTotal: num(),
  mecanico: optText(16),
  kmChassi: optInt(),
  data: optDate,
});

export const workOrderRow = z.object({
  os: z.union([z.string(), z.number()], { required_error: 'obrigatório' }).transform((v) => String(v).trim()).pipe(z.string().min(1, 'obrigatório').max(16, 'até 16 caracteres')),
  ficha: optText(16),
  carro: car,
  abertura: dateTime,
  /** Tipo da ficha (G, R, A, S, T, V, O, P, D…); vazio = OS de oficina sem ficha. A, S e T contam como quebra. */
  tipoFicha: optText(2),
  codigoAlegado: optText(8),
  ocorrencia: optText(80),
  defeitoAlegado: optText(120),
  codigoConstatado: optText(8),
  defeitoConstatado: optText(80),
  providencias: optText(255),
  providenciasSocorro: optText(255),
  motoristaMatricula: optText(32),
  motoristaNome: optText(60),
  linha: optText(16),
  mecanico: optText(16),
  custo: optNum(),
  modalidade: optText(8),
  servicos: z.array(serviceItem).max(500).nullish().transform((v) => v ?? []),
  pecas: z.array(partItem).max(500).nullish().transform((v) => v ?? []),
});

// ---- Operação ---------------------------------------------------------------

export const tripRow = z.object({
  data: date,
  linha: text(16),
  sentido: text(8),
  programadasReserva: int(),
  programadasOperacao: int(),
  programadas: int(),
  monitoradas: int(),
  /** Perdidas = programadas na operação − monitoradas (carta, item 7). Sem o campo, o servidor calcula. */
  perdidas: optInt(),
});

export const occurrenceRow = z
  .object({
    id: z.union([z.string(), z.number()], { required_error: 'obrigatório' }).transform((v) => String(v).trim()).pipe(z.string().min(1, 'obrigatório').max(20, 'até 20 caracteres')),
    /** Carro (3 dígitos) ou prefixo do CCO (81xxx / 80xxx): um dos dois. */
    carro: optText(16),
    prefixo: optText(16),
    dataHora: dateTime,
    grupo: z.enum(['FRO', 'SOS', 'RAM', 'PAM', 'TRO', 'SUB'], { errorMap: () => ({ message: 'FRO, SOS, RAM, PAM, TRO ou SUB' }) }),
    defeito: optText(60),
    motorista: optText(16),
    linha: optText(16),
    local: optText(255),
    sentido: optText(16),
    viagensPerdidas: optInt(),
    texto: optText(480),
  })
  .refine((o) => o.carro || o.prefixo, { message: 'informe carro ou prefixo', path: ['carro'] });

/** Corpo de cada rota: seções opcionais, cada uma uma lista. */
export const MAX_ROWS = 20_000;
export const MAX_ORDERS = 5_000;
const list = (max: number) => z.array(z.unknown(), { invalid_type_error: 'lista' }).max(max, `no máximo ${max} linhas por envio`).optional();

export const cadastrosBody = z
  .object({ veiculos: list(MAX_ROWS), modelosChassi: list(MAX_ROWS), materiais: list(MAX_ROWS), colaboradores: list(MAX_ROWS), codigos: list(MAX_ROWS) })
  .strict('seção desconhecida');
export const rodagemBody = z.object({ km: list(MAX_ROWS), linhas: list(MAX_ROWS), consumo: list(MAX_ROWS) }).strict('seção desconhecida');
export const manutencaoBody = z.object({ ordens: list(MAX_ORDERS) }).strict('seção desconhecida');
export const operacaoBody = z.object({ viagens: list(MAX_ROWS), ocorrencias: list(MAX_ROWS) }).strict('seção desconhecida');

export type VehicleRow = z.infer<typeof vehicleRow>;
export type ChassisModelRow = z.infer<typeof chassisModelRow>;
export type MaterialRow = z.infer<typeof materialRow>;
export type EmployeeRow = z.infer<typeof employeeRow>;
export type CodeRow = z.infer<typeof codeRow>;
export type KmRow = z.infer<typeof kmRow>;
export type LineDayRow = z.infer<typeof lineDayRow>;
export type ConsumptionRow = z.infer<typeof consumptionRow>;
export type WorkOrderRow = z.infer<typeof workOrderRow>;
export type TripRow = z.infer<typeof tripRow>;
export type OccurrenceRow = z.infer<typeof occurrenceRow>;
