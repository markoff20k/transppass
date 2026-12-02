import { CRITICALITY, criticalityLabel } from '@app/shared';
import { QueueService } from './queue.service';

/** RF-07 — a ordem automática da fila: quem chega por onde e entra à frente de quem. */
describe('Criticidade da fila', () => {
  const queue = new QueueService({} as never, {} as never, {} as never);

  it('socorro/PAM entra acima do corretivo comum, e a OS manual atrás dos dois', () => {
    const fieldService = queue.criticalityFor({ fieldService: true });
    const standard = queue.criticalityFor({});
    const manual = queue.criticalityFor({ manual: true });
    const deferred = queue.criticalityFor({ wasDeferred: true });
    expect(fieldService).toBe(CRITICALITY.FIELD_SERVICE);
    expect(standard).toBe(CRITICALITY.STANDARD);
    expect(manual).toBe(CRITICALITY.MANUAL);
    expect(fieldService).toBeGreaterThan(standard);
    expect(standard).toBeGreaterThan(manual);
    // A OS manual ainda fica à frente do que já foi deferido.
    expect(manual).toBeGreaterThan(deferred);
  });

  it('segurança e preventiva agendada seguem à frente do socorro/PAM', () => {
    expect(queue.criticalityFor({ isSafety: true, fieldService: true })).toBe(CRITICALITY.SAFETY);
    expect(queue.criticalityFor({ type: 'PREVENTIVE' as never, manual: true })).toBe(CRITICALITY.PREVENTIVE);
    expect(CRITICALITY.PREVENTIVE).toBeGreaterThan(CRITICALITY.FIELD_SERVICE);
  });

  it('a tela mostra o nome da faixa, não o número', () => {
    expect(criticalityLabel(CRITICALITY.SAFETY)).toBe('Segurança');
    expect(criticalityLabel(CRITICALITY.FIELD_SERVICE)).toBe('Socorro/PAM');
    expect(criticalityLabel(CRITICALITY.STANDARD)).toBe('Corretiva');
    expect(criticalityLabel(CRITICALITY.MANUAL)).toBe('OS manual');
    expect(criticalityLabel(CRITICALITY.DEFERRED)).toBe('Adiada');
  });

  it('a edição do evento mantém o carro do socorro/PAM acima do corretivo comum', async () => {
    const update = jest.fn();
    const tx = {
      queueEntry: {
        findUnique: jest.fn().mockResolvedValue({ id: 'q1', status: 'WAITING', position: 2, criticality: CRITICALITY.FIELD_SERVICE, isFastTrack: false }),
        update,
      },
      fieldService: { findUnique: jest.fn().mockResolvedValue({ id: 'fs1' }) },
    };
    const changed = await queue.reclassifyForEvent(tx as never, 'ev1', { isSafety: false, isFastTrack: false }, 'actor', false);
    expect(changed).toBeNull();
    expect(update).not.toHaveBeenCalled();
  });
});
