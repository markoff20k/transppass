import { vehicleStatusHint, vehicleStatusLabel, workOrderStage, type WorkOrderStageInput } from '@app/shared';

/** OS em execução, sem encerramento técnico nem limpeza: cada teste muda só o que importa. */
const os = (over: Partial<WorkOrderStageInput> = {}): WorkOrderStageInput => ({
  status: 'IN_PROGRESS',
  techClosedAt: null,
  releasedAt: null,
  tasks: [],
  cleaningStatus: null,
  pendingDamage: 0,
  ...over,
});
const task = (status: WorkOrderStageInput['tasks'][number]['status'], reopenedCount = 0) => ({ status, reopenedCount });

describe('workOrderStage — em que pé está a OS', () => {
  it('serviços aprovados sem encerramento técnico: aguarda o encerramento (caso da OS-2026-000004)', () => {
    expect(workOrderStage(os({ tasks: [task('APPROVED'), task('APPROVED')] }))).toEqual({
      key: 'AWAITING_TECH_CLOSE',
      label: 'Aguardando encerramento técnico',
      detail: '2 de 2 serviços prontos',
      tone: 'neutral',
      owner: 'Manutenção',
      action: 'encerrar a OS',
    });
  });

  it('o roxo não é tom de etapa: fica para o prazo vencido', () => {
    const cases: WorkOrderStageInput[] = [os(), os({ tasks: [task('PENDING')] }), os({ tasks: [task('BLOCKED_BY_MATERIAL')] }), os({ tasks: [task('APPROVED')] })];
    for (const c of cases) expect(['info', 'warning', 'danger', 'success', 'neutral']).toContain(workOrderStage(c).tone);
  });

  it('sem serviço lançado; nunca "nenhum serviço aberto"', () => {
    expect(workOrderStage(os())).toMatchObject({ key: 'NO_TASKS', label: 'Sem serviço lançado', tone: 'neutral', owner: 'Manutenção', action: 'lançar o serviço' });
  });

  it('retrabalho vem antes de tudo e é vermelho', () => {
    const s = workOrderStage(os({ tasks: [task('IN_PROGRESS'), task('PENDING', 1)] }));
    expect(s).toMatchObject({ key: 'REWORK', tone: 'danger', detail: '1 serviço reprovado na inspeção' });
  });

  it('em execução diz quanto está pronto e o que está em Bacalhau', () => {
    const s = workOrderStage(os({ tasks: [task('IN_PROGRESS'), task('BLOCKED_BY_MATERIAL'), task('PENDING'), task('DONE')] }));
    expect(s).toMatchObject({ key: 'IN_PROGRESS', tone: 'info', detail: '1 de 4 serviços prontos · 1 em Bacalhau' });
  });

  it('só serviços parados por material: Bacalhau; com serviço a iniciar: espera o mecânico', () => {
    expect(workOrderStage(os({ tasks: [task('BLOCKED_BY_MATERIAL'), task('DONE')] }))).toMatchObject({ key: 'BACALHAU', tone: 'warning', owner: 'Almoxarifado', action: 'entregar a peça' });
    expect(workOrderStage(os({ tasks: [task('BLOCKED_BY_MATERIAL'), task('PENDING')] }))).toMatchObject({ key: 'TO_START', detail: '0 de 2 serviços prontos · 1 em Bacalhau', owner: 'Mecânico', action: 'iniciar o serviço' });
  });

  it('depois do encerramento: inspeção, avaria da limpeza, limpeza e liberação, nessa ordem', () => {
    const closed = { techClosedAt: new Date(), status: 'IN_INSPECTION' as const };
    expect(workOrderStage(os({ ...closed, tasks: [task('APPROVED'), task('DONE')] }))).toMatchObject({ key: 'AWAITING_INSPECTION', detail: '1 de 2 serviços aprovados', owner: 'Inspetor' });
    const approved = { ...closed, tasks: [task('APPROVED')] };
    expect(workOrderStage(os({ ...approved, cleaningStatus: 'DONE', pendingDamage: 1 }))).toMatchObject({ key: 'CLEANING_DAMAGE', tone: 'neutral', owner: 'Manutenção', action: 'decidir a avaria' });
    expect(workOrderStage(os({ ...approved, cleaningStatus: 'PENDING' }))).toMatchObject({ key: 'AWAITING_CLEANING', tone: 'neutral', owner: 'Limpeza' });
    expect(workOrderStage(os({ ...approved, cleaningStatus: 'IN_PROGRESS' }))).toMatchObject({ key: 'IN_CLEANING', tone: 'info', owner: 'Limpeza' });
    expect(workOrderStage(os({ ...approved, cleaningStatus: 'DONE' }))).toMatchObject({ key: 'READY_TO_RELEASE', tone: 'success', owner: 'Manutenção', action: 'liberar o carro' });
  });

  it('OS que aguarda atuação, liberada ou cancelada', () => {
    expect(workOrderStage(os({ status: 'AWAITING_ENTRY' }))).toMatchObject({ key: 'AWAITING_ENTRY', detail: 'o carro segue rodando' });
    expect(workOrderStage(os({ releasedAt: new Date(), status: 'RELEASED' }))).toMatchObject({ key: 'RELEASED', owner: null, action: null });
    expect(workOrderStage(os({ status: 'CANCELLED' }))).toMatchObject({ key: 'CANCELLED' });
  });
});

describe('selo do carro pronto para liberar', () => {
  it('limpeza concluída com os serviços aprovados: a OS volta a encerrada e a etapa é "Pronto para liberar"', () => {
    const stage = workOrderStage(os({ status: 'TECH_CLOSED', techClosedAt: new Date(), cleaningStatus: 'DONE', tasks: [task('APPROVED'), task('APPROVED')] }));
    expect(stage.key).toBe('READY_TO_RELEASE');
  });

  it('o carro em inspeção com a OS pronta lê "Pronto para liberar"; sem a marca, segue "Em inspeção"', () => {
    expect(vehicleStatusLabel({ status: 'IN_INSPECTION', readyToRelease: true })).toBe('Pronto para liberar');
    expect(vehicleStatusHint({ status: 'IN_INSPECTION', readyToRelease: true })).toMatch(/falta a Manutenção liberar/);
    expect(vehicleStatusLabel({ status: 'IN_INSPECTION', readyToRelease: false })).toBe('Em inspeção');
    expect(vehicleStatusLabel({ status: 'IN_INSPECTION' })).toBe('Em inspeção');
  });
});
