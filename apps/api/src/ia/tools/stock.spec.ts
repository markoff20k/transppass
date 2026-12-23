/* eslint-disable @typescript-eslint/no-explicit-any -- os testes leem campos fundos da saída em JSON das ferramentas */
import { buildStockTools, holdsStoppedCar, requestStage } from './stock';

const NOW = new Date('2026-12-16T15:00:00Z');
const DAY = 86_400_000;

type Req = Record<string, unknown>;

/** Pedido em aberto como o select da ferramenta devolve. */
function req(over: Partial<Req> & { car?: string; material?: { id?: string; code?: string; description?: string; stockQty?: number } } = {}): Req {
  const { car = '81759', material, ...rest } = over;
  const vehicle = { id: `v-${car}`, code: car.slice(-3), ccoPrefix: car, status: 'IN_MAINTENANCE' };
  return {
    id: `r-${Math.random()}`,
    status: 'REQUESTED',
    quantity: 1,
    blocksTask: true,
    requestedAt: new Date(NOW.getTime() - 3 * 3_600_000),
    workOrderId: 'wo-1',
    eventId: null,
    material: { id: 'm-filtro', code: '002025', description: 'FILTRO DIESEL', unit: 'un', stockQty: 5, ...material },
    workOrder: { code: 'OS-2026-000001', status: 'IN_PROGRESS', signalledAt: null, originWorkOrderId: null, vehicle },
    event: null,
    partWaiting: null,
    ...rest,
  };
}

function almox(opts: { requests?: Req[]; kanban?: unknown[]; tools?: unknown[]; pool?: unknown[] } = {}) {
  const prisma = {
    materialRequest: { findMany: jest.fn().mockResolvedValue(opts.requests ?? []) },
    vehicle: { findMany: jest.fn().mockResolvedValue([]) },
  };
  const materials = {
    listKanban: jest.fn().mockResolvedValue(opts.kanban ?? []),
    listTools: jest.fn().mockResolvedValue(opts.tools ?? []),
    listPool: jest.fn().mockResolvedValue(opts.pool ?? []),
  };
  const [tool] = buildStockTools({ prisma: prisma as never, materials: materials as never, now: () => NOW });
  return { tool: tool!, prisma, materials };
}

describe('almoxarifado', () => {
  it('nada em falta: alerta neutro, zeros no resumo', async () => {
    const { tool } = almox({
      kanban: [],
      tools: [{ code: 'T1', description: 'Chave', requiredQty: 1, availableQty: 1, calibrationDueAt: null, isCalibrationExpired: false, loanedToName: null }],
      requests: [req({ blocksTask: false })], // a retirar, com saldo
    });
    expect(tool.schema.safeParse({}).success).toBe(true);
    const out = (await tool.run({})) as Record<string, any>;
    expect(out.alertas).toHaveLength(1);
    expect(out.alertas[0]).toMatch(/^Nenhum risco/);
    expect(out.resumo.bacalhau).toBe(0);
    expect(out.resumo.carrosNaOficinaTravadosPorPeca).toBe(0);
    expect(out.pedidos.porSituacao).toEqual({ 'a retirar (serviço já segue)': 1 });
  });

  it('item zerado com pedidos esperando gera alerta com os carros pelo prefixo', async () => {
    const zero = { id: 'm-oleo', code: 'OLEO-15W40', description: 'Óleo motor 15W40', stockQty: 0 };
    const { tool } = almox({
      requests: [req({ car: '80133', material: zero }), req({ car: '80407', material: zero }), req({ car: '81206', material: zero })],
      kanban: [{ id: 'm-oleo', code: 'OLEO-15W40', description: 'Óleo motor 15W40', unit: 'l', stockQty: 0, reorderPoint: 50, reorderQty: 100, location: null, abcClass: 'A', isPreventive: true, supplierName: 'Shell', supplierSlaDays: 7, pendingRequests: 3 }],
    });
    const out = (await tool.run({ foco: 'reposicao' })) as Record<string, any>;
    expect(out.alertas[0]).toBe('Óleo motor 15W40 (OLEO-15W40) zerado e 3 carros esperando (80133, 80407, 81206), todos na oficina com o serviço travado');
    expect(out.alertas.some((a: string) => a.includes('curva A zerado'))).toBe(true);
    expect(out.reposicao.itens[0]).toMatchObject({ codigo: 'OLEO-15W40', saldo: '0 l', fornecedor: 'Shell', slaGarantiaDias: 7, pedidosEsperando: 3 });
    // O prazo cadastrado é o da garantia, não o de entrega: a nota diz isso e não chama de prazo do fornecedor.
    expect(out.reposicao.nota).toContain('reclamação de GARANTIA');
    expect(JSON.stringify(out)).not.toContain('prazoFornecedorDias');
    expect(out.pedidos).toBeUndefined();
  });

  it('pedido preso a falha sem OS não conta carro parado; OS aberta à mão também não', async () => {
    const triagem = req({ car: '80500', workOrderId: null, workOrder: null, eventId: 'ev-1', event: { code: 'EV-9', vehicle: { id: 'v', code: '500', ccoPrefix: '80500', status: 'IN_LINE' } }, material: { stockQty: 0 } });
    const manual = req({ car: '80600', workOrder: { code: 'OS-M', status: 'IN_PROGRESS', signalledAt: new Date(), originWorkOrderId: null, vehicle: { id: 'v6', code: '600', ccoPrefix: '80600', status: 'AVAILABLE' } } });
    expect(holdsStoppedCar(triagem as never)).toBe(false);
    expect(requestStage(triagem as never)).toBe('aguarda_os');
    expect(holdsStoppedCar(manual as never)).toBe(false);
    const { tool } = almox({ requests: [triagem, manual] });
    const out = (await tool.run({})) as Record<string, any>;
    expect(out.resumo.carrosNaOficinaTravadosPorPeca).toBe(0);
    expect(out.resumo.bacalhau).toBe(0);
    expect(out.pedidos.maisAntigos.find((r: any) => r.carro === '80500')).toMatchObject({ os: null, falha: 'EV-9', situacao: 'preso à falha, sem OS (carro na rua)' });
    expect(out.pedidos.maisAntigos.every((r: any) => !r.travaCarroNaOficina)).toBe(true);
    // O alerta do item zerado existe, mas sem dizer que há carro na oficina.
    expect(out.alertas[0]).toBe('FILTRO DIESEL (002025) zerado e 1 carro esperando (80500)');
  });

  it('peça com prazo vencido segurando carro em bacalhau', async () => {
    const r = req({
      car: '80002',
      status: 'WAITING_PART',
      workOrder: { code: 'OS-2', status: 'WAITING_PART', signalledAt: null, originWorkOrderId: null, vehicle: { id: 'v2', code: '002', ccoPrefix: '80002', status: 'AWAITING_PART' } },
      partWaiting: { expectedAt: new Date(NOW.getTime() - 2 * DAY), resolvedAt: null, reasonCode: { description: 'Sem saldo em estoque' } },
      material: { stockQty: 3 },
    });
    const { tool } = almox({ requests: [r] });
    const out = (await tool.run({ foco: 'pedidos' })) as Record<string, any>;
    expect(out.alertas).toContain('1 peça com prazo vencido travando carro na oficina (80002)');
    expect(out.alertas).toContain('1 carro em Bacalhau (parado aguardando peça, a etapa Bacalhau do fluxo da garagem): 80002');
    expect(out.pedidos.comPrazoVencido[0]).toMatchObject({ carro: '80002', prazoVencidoHa: '2 dias', motivo: 'Sem saldo em estoque' });
  });
});

// --- consumo_pecas -----------------------------------------------------------

function consumo(opts: { empty?: boolean; stock?: number } = {}) {
  const last = { appliedAt: new Date('2026-12-09T15:00:00Z') };
  const groupBy = jest.fn().mockImplementation((args: { by: string[]; orderBy?: { _sum: Record<string, string> } }) => {
    const by = args.by.join(',');
    if (by === 'materialCode,description') return Promise.resolve([{ materialCode: '006302', description: 'PASTILHA FREIO', _sum: { totalCost: 6000, quantity: 60 } }]);
    if (by === 'className') return Promise.resolve([{ className: 'FREIO', _count: { _all: 20 } }]);
    if (by === 'vehicleId') return Promise.resolve([{ vehicleId: 'v1', _count: { _all: 10 } }]);
    // Frota por material, para a cobertura: 60 pastilhas em 30 dias = 2 por dia.
    return Promise.resolve([
      { materialCode: '006302', _sum: { quantity: 60, totalCost: 6000 }, _count: { _all: 20 } },
      { materialCode: '000001', _sum: { quantity: 1, totalCost: 10 }, _count: { _all: 1 } },
    ]);
  });
  const aggregate = jest
    .fn()
    .mockResolvedValueOnce({ _sum: { totalCost: opts.empty ? null : 6000, quantity: opts.empty ? null : 60 }, _count: { _all: opts.empty ? 0 : 20 } })
    .mockResolvedValueOnce({ _sum: { totalCost: 4000 }, _count: { _all: 10 } });
  const prisma = {
    maintenanceRecordMaterial: { findFirst: jest.fn().mockResolvedValue(last), aggregate, groupBy },
    vehicle: { findMany: jest.fn().mockResolvedValue([{ id: 'v1', code: '759', ccoPrefix: '81759' }]), findFirst: jest.fn() },
    material: { findMany: jest.fn().mockResolvedValue([{ code: '006302', description: 'PASTILHA FREIO', unit: 'un', stockQty: opts.stock ?? 10, reorderPoint: 20, abcClass: 'A', supplier: { name: 'Fras-le', claimSlaDays: 15 } }]) },
  };
  const findVehicle = jest.fn().mockResolvedValue({ id: 'v1', code: '759', ccoPrefix: '81759' });
  const tools = buildStockTools({ prisma: prisma as never, materials: {} as never, findVehicle });
  return { tool: tools.find((t) => t.name === 'consumo_pecas')!, prisma, findVehicle };
}

describe('consumo_pecas', () => {
  it('cobertura em dias = saldo ÷ consumo diário, e compara com o período anterior', async () => {
    const { tool } = consumo({ stock: 10 });
    const input = tool.schema.parse({ de: '2026-11-01', ate: '2026-11-30' });
    const out = (await tool.run(input)) as Record<string, any>;
    expect(out.total).toEqual({ pecasAplicadas: 20, quantidade: 60 });
    expect(out.periodoAnterior).toMatchObject({ periodo: '02/10/2026 a 31/10/2026', pecasAplicadas: 10, variacao: '+100%' });
    expect(out.carrosComMaisPecas.itens[0]).toEqual({ carro: '81759', pecasAplicadas: 10 });
    expect(out.carrosComMaisPecas.mostrando).toMatch(/não é a lista inteira/);
    expect(out.riscoDeFaltar.mostrando).toMatch(/de \d+/);
    expect(out.maisConsumidosPorQuantidade.itens[0]).toEqual({ codigo: '006302', material: 'PASTILHA FREIO', qtd: 60 });
    // Uma base só para reais: esta consulta não devolve valor nenhum em dinheiro e aponta custo_pecas.
    expect(JSON.stringify(out)).not.toMatch(/R\$/);
    expect(out.base).toContain('custo_pecas');
    expect(out.riscoDeFaltar.total).toBe(1); // o item de uma ficha só fica de fora
    expect(out.riscoDeFaltar.itens[0]).toMatchObject({ codigo: '006302', consumoPorDia: 2, coberturaDias: 5, nivel: 'crítico', paraCobrir30Dias: 50, fornecedor: 'Fras-le' });
    expect(out.riscoDeFaltar.nota).toContain('O prazo padrão de entrega do fornecedor não é cadastrado');
    expect(out.aviso).toBeUndefined();
  });

  it('saldo que cobre mais de 30 dias não entra no risco', async () => {
    const { tool } = consumo({ stock: 100 });
    const out = (await tool.run({ de: '2026-11-01', ate: '2026-11-30' })) as Record<string, any>;
    expect(out.riscoDeFaltar.total).toBe(0);
  });

  it('período sem dado: "Sem dados para este período" e até quando há fichas', async () => {
    const { tool } = consumo({ empty: true });
    const out = (await tool.run({ de: '2027-01-01', ate: '2027-01-31' })) as Record<string, any>;
    expect(out).toEqual({ periodo: '01/01/2027 a 31/01/2027', semDados: 'Sem dados para este período', dadosAte: '09/12/2026' });
  });

  it('carro pelo prefixo e filtros de grupo e material', async () => {
    const { tool, prisma, findVehicle } = consumo();
    const out = (await tool.run({ de: '2026-11-01', ate: '2026-11-30', carro: '81759', grupo: 'freio', material: 'pastilha' })) as Record<string, any>;
    expect(findVehicle).toHaveBeenCalledWith('81759');
    expect(out.carro).toBe('81759');
    expect(out.carrosComMaisPecas).toBeUndefined();
    const where = prisma.maintenanceRecordMaterial.aggregate.mock.calls[0][0].where;
    expect(where).toMatchObject({ vehicleId: 'v1', className: { contains: 'freio', mode: 'insensitive' } });
    expect(where.OR).toEqual([{ materialCode: 'pastilha' }, { description: { contains: 'pastilha', mode: 'insensitive' } }]);
    expect(tool.label({ de: '2026-11-01', ate: '2026-11-30', carro: '81759', grupo: 'freio' })).toBe('Consumo de peças (freio) do carro 81759 de 01/11 a 30/11');
  });

  it('valida a entrada', () => {
    const { tool } = consumo();
    expect(tool.schema.safeParse({ de: '2026-11-01' }).success).toBe(false);
    expect(tool.inputSchema).toMatchObject({ required: ['de', 'ate'], additionalProperties: false });
  });
});
