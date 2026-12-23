import { forgetThrough, lastKmDay } from './km-through';

/**
 * O último dia com km da frota é perguntado várias vezes no mesmo pedido (no raio-x do carro: o
 * período, o corte do MKBF e o custo do carro, do grupo e da frota), e cada pergunta varre as
 * leituras de km. Estes testes travam a leitura única por alguns segundos, só para a frota inteira.
 */
describe('lastKmDay: uma leitura só para a frota inteira no mesmo pedido', () => {
  const prismaOf = (readAt: Date | null = new Date(2026, 11, 19, 10, 0)) => ({
    odometerReading: { findFirst: jest.fn().mockResolvedValue(readAt ? { readAt } : null) },
  });

  afterEach(() => jest.useRealTimers());

  it('a mesma pergunta em sequência e ao mesmo tempo lê o banco uma vez', async () => {
    const prisma = prismaOf();
    const [a, b] = await Promise.all([lastKmDay(prisma as never, '2026-12-24'), lastKmDay(prisma as never, '2026-12-24')]);
    const c = await lastKmDay(prisma as never, '2026-12-24');
    expect([a, b, c]).toEqual(['2026-12-19', '2026-12-19', '2026-12-19']);
    expect(prisma.odometerReading.findFirst).toHaveBeenCalledTimes(1);
  });

  it('outro dia limite, outro banco ou um recorte de carros leem de novo', async () => {
    const prisma = prismaOf();
    await lastKmDay(prisma as never, '2026-12-24');
    await lastKmDay(prisma as never, '2026-12-20');
    expect(prisma.odometerReading.findFirst).toHaveBeenCalledTimes(2);
    await lastKmDay(prisma as never, '2026-12-24', 'v1');
    await lastKmDay(prisma as never, '2026-12-24', 'v1');
    expect(prisma.odometerReading.findFirst).toHaveBeenCalledTimes(4);
    const other = prismaOf(null);
    expect(await lastKmDay(other as never, '2026-12-24')).toBeNull();
    expect(other.odometerReading.findFirst).toHaveBeenCalledTimes(1);
  });

  it('depois de alguns segundos lê de novo, e falha de banco não fica guardada', async () => {
    jest.useFakeTimers();
    const prisma = prismaOf();
    await lastKmDay(prisma as never, '2026-12-24');
    jest.advanceTimersByTime(16_000);
    await lastKmDay(prisma as never, '2026-12-24');
    expect(prisma.odometerReading.findFirst).toHaveBeenCalledTimes(2);

    const broken = { odometerReading: { findFirst: jest.fn().mockRejectedValueOnce(new Error('banco fora')).mockResolvedValue({ readAt: new Date(2026, 11, 19, 10, 0) }) } };
    await expect(lastKmDay(broken as never, '2026-12-24')).rejects.toThrow('banco fora');
    expect(await lastKmDay(broken as never, '2026-12-24')).toBe('2026-12-19');
  });

  it('chegou dado novo (aviso ao vivo): esquece o que guardou e lê de novo na hora', async () => {
    const prisma = prismaOf();
    await lastKmDay(prisma as never, '2026-12-24');
    forgetThrough(prisma);
    await lastKmDay(prisma as never, '2026-12-24');
    expect(prisma.odometerReading.findFirst).toHaveBeenCalledTimes(2);
  });
});
