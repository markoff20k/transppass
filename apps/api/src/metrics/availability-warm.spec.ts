import { LiveService } from '../live/live.service';
import { AvailabilityService } from './availability.service';

/**
 * O retrato da operação é refeito inteiro quando chega dado novo. Estes testes travam que ele é
 * montado em segundo plano na subida e de novo pouco depois do último aviso da integração, para o
 * primeiro pedido (um cartão ou uma consulta da ia.Transppass) não pagar a carga inteira.
 */
describe('AvailabilityService: retrato montado em segundo plano', () => {
  const prismaOf = () => ({
    $queryRaw: jest.fn().mockResolvedValue([]),
    vehicle: { findMany: jest.fn().mockResolvedValue([]) },
  });
  const flush = async () => {
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
  };

  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('monta na subida e refaz uma vez só depois de uma carga em vários envios', async () => {
    const prisma = prismaOf();
    const live = new LiveService();
    const service = new AvailabilityService(prisma as never, live);
    service.onApplicationBootstrap();
    await flush();
    // Assinatura + dias de operação + fichas.
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(3);

    live.emit('work-orders');
    jest.advanceTimersByTime(10_000);
    await flush();
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(3);

    live.emit('integracao');
    jest.advanceTimersByTime(3_000);
    live.emit('integracao');
    jest.advanceTimersByTime(3_000);
    await flush();
    // O segundo aviso adiou a conferência: ainda não passou o intervalo desde o último.
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(3);
    jest.advanceTimersByTime(2_000);
    await flush();
    // Só a assinatura foi conferida (não mudou neste dublê): uma consulta a mais, uma vez só.
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(4);

    service.onModuleDestroy();
    live.emit('integracao');
    jest.advanceTimersByTime(10_000);
    await flush();
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(4);
  });

  it('sem o serviço de avisos (testes e scripts) segue funcionando', async () => {
    const prisma = prismaOf();
    const service = new AvailabilityService(prisma as never);
    service.onApplicationBootstrap();
    await flush();
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(3);
    service.onModuleDestroy();
  });
});
