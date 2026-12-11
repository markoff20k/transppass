import { officeStageOf, officeStatusOf, type OfficeStatusInput } from '@app/shared';

/** Ficha em execução, sem peça, sem encerramento nem limpeza: cada teste muda só o que importa. */
const ficha = (over: Partial<OfficeStatusInput> = {}): OfficeStatusInput => ({
  status: 'IN_PROGRESS',
  techClosedAt: null,
  releasedAt: null,
  tasks: [],
  cleaningStatus: null,
  pendingDamage: 0,
  openPartRequests: 0,
  ...over,
});
const task = (status: OfficeStatusInput['tasks'][number]['status'], reopenedCount = 0) => ({ status, reopenedCount });
const closed = '2026-12-11T10:00:00.000Z';

describe('officeStatusOf: o status da ficha na Garagem', () => {
  it('PENDENTE: ficha aberta que ninguém começou (na fila, sem serviço ou com serviço a iniciar)', () => {
    expect(officeStatusOf(ficha({ status: 'OPEN' }))).toBe('PENDENTE');
    expect(officeStatusOf(ficha({ status: 'OPEN', tasks: [task('PENDING')] }))).toBe('PENDENTE');
    expect(officeStatusOf(ficha({ tasks: [task('PENDING'), task('DONE')] }))).toBe('PENDENTE');
  });

  it('SERVIÇO: mecânico trabalhando', () => {
    const wo = ficha({ tasks: [task('IN_PROGRESS'), task('PENDING')] });
    expect(officeStatusOf(wo)).toBe('SERVICO');
    expect(officeStageOf(wo)).toEqual({ key: 'IN_PROGRESS', label: null });
  });

  it('SERVIÇO segue pelas etapas até liberar, com o nome da etapa', () => {
    const cases: [Partial<OfficeStatusInput>, string][] = [
      [{ tasks: [task('PENDING', 1)] }, 'retrabalho'],
      [{ tasks: [task('DONE')] }, 'encerrar'],
      [{ status: 'TECH_CLOSED', techClosedAt: closed, tasks: [task('DONE')], cleaningStatus: 'PENDING' }, 'inspeção'],
      [{ status: 'TECH_CLOSED', techClosedAt: closed, tasks: [task('APPROVED')], cleaningStatus: 'PENDING', pendingDamage: 1 }, 'avaria'],
      [{ status: 'TECH_CLOSED', techClosedAt: closed, tasks: [task('APPROVED')], cleaningStatus: 'PENDING' }, 'limpeza'],
      [{ status: 'IN_CLEANING', techClosedAt: closed, tasks: [task('APPROVED')], cleaningStatus: 'IN_PROGRESS' }, 'limpeza'],
      [{ status: 'TECH_CLOSED', techClosedAt: closed, tasks: [task('APPROVED')], cleaningStatus: 'DONE' }, 'liberar'],
    ];
    for (const [over, label] of cases) {
      expect(officeStatusOf(ficha(over))).toBe('SERVICO');
      expect(officeStageOf(ficha(over)).label).toBe(label);
    }
  });

  it('AGUARDANDO (A): peça pedida e a ficha não está travada', () => {
    expect(officeStatusOf(ficha({ tasks: [task('IN_PROGRESS')], openPartRequests: 1 }))).toBe('AGUARDANDO');
    expect(officeStatusOf(ficha({ status: 'OPEN', tasks: [task('PENDING')], openPartRequests: 2 }))).toBe('AGUARDANDO');
    // Um serviço esperando peça e outro andando: o carro não está parado por peça.
    expect(officeStatusOf(ficha({ tasks: [task('BLOCKED_BY_MATERIAL'), task('IN_PROGRESS')], openPartRequests: 1 }))).toBe('AGUARDANDO');
  });

  it('BACALHAU (B): carro parado por falta de peça, mesmo com o pedido em aberto', () => {
    expect(officeStatusOf(ficha({ status: 'WAITING_PART', tasks: [task('BLOCKED_BY_MATERIAL')] }))).toBe('BACALHAU');
    expect(officeStatusOf(ficha({ status: 'WAITING_PART', tasks: [task('PENDING')] }))).toBe('BACALHAU');
    expect(officeStatusOf(ficha({ tasks: [task('BLOCKED_BY_MATERIAL')], openPartRequests: 1 }))).toBe('BACALHAU');
    expect(officeStatusOf(ficha({ tasks: [task('BLOCKED_BY_MATERIAL'), task('DONE')], openPartRequests: 1 }))).toBe('BACALHAU');
  });

  it('peça "a retirar" ainda em aberto depois do encerramento técnico não tira a ficha da etapa', () => {
    const wo = ficha({ status: 'TECH_CLOSED', techClosedAt: closed, tasks: [task('APPROVED')], cleaningStatus: 'PENDING', openPartRequests: 1 });
    expect(officeStatusOf(wo)).toBe('SERVICO');
    expect(officeStageOf(wo).label).toBe('limpeza');
  });

  it('OPERAÇÃO (O): carro na rua com a ficha aberta, com ou sem peça pedida', () => {
    expect(officeStatusOf(ficha({ status: 'AWAITING_ENTRY', tasks: [task('PENDING')] }))).toBe('OPERACAO');
    expect(officeStatusOf(ficha({ status: 'AWAITING_ENTRY', tasks: [task('BLOCKED_BY_MATERIAL')], openPartRequests: 1 }))).toBe('OPERACAO');
  });

  it('ENCERRADA (L): carro liberado', () => {
    expect(officeStatusOf(ficha({ status: 'RELEASED', releasedAt: closed, tasks: [task('APPROVED')] }))).toBe('ENCERRADA');
    expect(officeStageOf(ficha({ status: 'RELEASED', releasedAt: closed })).label).toBeNull();
  });

  it('ficha de limpeza: sem serviço de oficina, é SERVIÇO na etapa da limpeza', () => {
    const wo = ficha({ status: 'TECH_CLOSED', type: 'CLEANING', cleaningStatus: 'PENDING' });
    expect(officeStatusOf(wo)).toBe('SERVICO');
    expect(officeStageOf(wo).label).toBe('limpeza');
  });

  it('serviço cancelado não conta', () => {
    expect(officeStatusOf(ficha({ status: 'OPEN', tasks: [task('CANCELLED')] }))).toBe('PENDENTE');
  });
});
