import { AVAILABILITY_RULES, AVAILABILITY_TARGET_PCT } from '@app/shared';
import { AVAILABILITY_TARGET } from '../ia/tools/diagnosis';
import { RUNNING_TARGET_PCT } from '../ia/tools/fleet-now';

describe('meta de disponibilidade: um número só, em @app/shared', () => {
  it('é 93%, e a fração da regra sai dele', () => {
    expect(AVAILABILITY_TARGET_PCT).toBe(93);
    expect(AVAILABILITY_RULES.targetRate).toBe(0.93);
  });

  it('a meta do anel "Em operação agora" da API é a do shared', () => {
    expect(RUNNING_TARGET_PCT).toBe(AVAILABILITY_TARGET_PCT);
  });

  it('a meta do diálogo de impacto da ia.Transppass é a mesma fração', () => {
    expect(AVAILABILITY_TARGET).toBe(AVAILABILITY_RULES.targetRate);
  });
});
