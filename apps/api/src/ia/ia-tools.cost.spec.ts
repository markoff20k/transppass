import 'reflect-metadata';
import type { MaintenanceCost } from '@app/shared';
import { IaToolsService } from './ia-tools.service';

/** O cartão de mentira: novembro com preventiva e corretiva. */
const card = (over: Partial<MaintenanceCost> = {}): MaintenanceCost =>
  ({
    preventive: { cost: 383_177.13, perKm: 0.162 },
    onCondition: { cost: 0, perKm: 0 },
    corrective: { cost: 2_279_724.35, perKm: 0.964 },
    total: 2_662_901.48,
    preventiveShare: 0.1439,
    km: 2_365_932,
    perKmThrough: '2026-11-30',
    previous: { preventive: 550_241.91, onCondition: 0, corrective: 2_172_288.76, total: 2_722_530.67, preventiveShare: 0.2021 },
    shareDelta: -5.8,
    bucket: 'week',
    series: [],
    topCorrective: [{ key: 'MOTOR', label: 'Motor', cost: 260_000, share: 0.114 }],
    previousRange: { from: '2026-10-02', to: '2026-10-31' },
    requested: { from: '2026-11-01', to: '2026-11-30' },
    used: { from: '2026-11-01', to: '2026-11-30' },
    fellBack: false,
    dataThrough: '2026-12-09',
    ...over,
  }) as MaintenanceCost;

function build(cost = card()) {
  const prisma = { vehicle: { findFirst: jest.fn().mockResolvedValue({ id: 'v-759', code: '759', plate: 'ABC1D23' }) } };
  const none = {} as never;
  const maintenanceCost = { build: jest.fn().mockResolvedValue(cost) };
  const svc = new IaToolsService(prisma as never, none, none, none, none, none, none, none, none, none, none, none, maintenanceCost as never);
  return { svc, maintenanceCost, prisma };
}

describe('caixa de ferramentas da ia.Transppass', () => {
  it('traz a varredura do carro, o estoque e o diagnóstico, sem nome repetido', () => {
    const names = build().svc.definitions.map((d) => d.name);
    for (const n of ['raio_x_carro', 'carros_criticos', 'almoxarifado', 'consumo_pecas', 'diagnostico_falha', 'defeitos_constatados', 'impacto_disponibilidade', 'custo_manutencao']) expect(names).toContain(n);
    expect(new Set(names).size).toBe(names.length);
  });
});

describe('ferramenta custo_manutencao: o número do cartão Custo de manutenção', () => {
  it('existe e a pergunta "quanto se gastou em peças na preventiva em nov/26" tem resposta', async () => {
    const { svc, maintenanceCost } = build();
    expect(svc.definitions.map((d) => d.name)).toContain('custo_manutencao');
    const r = await svc.execute('custo_manutencao', { de: '2026-11-01', ate: '2026-11-30' });
    expect(r.ok).toBe(true);
    expect(maintenanceCost.build).toHaveBeenCalledWith({ from: '2026-11-01', to: '2026-11-30' });
    const out = JSON.parse(r.content);
    expect(out.tool).toBe('custo_manutencao');
    expect(out.preventiva.valor).toBe('R$ 383 mil');
    expect(out.corretiva.valor).toBe('R$ 2,3 mi');
    expect(r.label).toContain('Custo de manutenção (peças)');
  });

  it('um carro: procura pelo prefixo e consulta só ele', async () => {
    const { svc, maintenanceCost } = build();
    await svc.execute('custo_manutencao', { de: '2026-11-01', ate: '2026-11-30', carro: '81759' });
    expect(maintenanceCost.build).toHaveBeenCalledWith({ from: '2026-11-01', to: '2026-11-30', vehicleId: 'v-759' });
  });

  it('lote e tecnologia viram o mesmo recorte do filtro de frota', async () => {
    const { svc, maintenanceCost } = build();
    await svc.execute('custo_manutencao', { de: '2026-11-01', ate: '2026-11-30', lote: 'AR9', tecnologia: 'EBUS' });
    expect(maintenanceCost.build).toHaveBeenCalledWith({ from: '2026-11-01', to: '2026-11-30', lots: ['AR9'], technologies: ['EBUS'] });
  });

  it('período invertido é recusado sem consultar', async () => {
    const { svc, maintenanceCost } = build();
    const r = await svc.execute('custo_manutencao', { de: '2026-11-30', ate: '2026-11-01' });
    expect(r.ok).toBe(false);
    expect(maintenanceCost.build).not.toHaveBeenCalled();
  });
});
