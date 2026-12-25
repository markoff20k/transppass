import 'reflect-metadata';
import { Module, type CanActivate, type ExecutionContext, type INestApplication } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { WhatIfController } from './what-if.controller';
import { WhatIfService } from './what-if.service';

/** Guarda de mentira: põe a pessoa logada na requisição, com o perfil que o teste pedir. */
class FakeAuth implements CanActivate {
  static role = 'PCM';
  canActivate(ctx: ExecutionContext): boolean {
    ctx.switchToHttp().getRequest().user = { sub: 'u1', role: FakeAuth.role };
    return true;
  }
}

describe('POST /simulations/what-if', () => {
  let app: INestApplication;
  const whatIf = { simulate: jest.fn().mockResolvedValue({ month: '2026-12', notes: [] }) };
  const body = { actions: [{ kind: 'HOLD', vehicleIds: ['11111111-1111-4111-8111-111111111111'], stop: 'PREVENTIVE', durationHours: 7 }] };

  beforeAll(async () => {
    @Module({ controllers: [WhatIfController], providers: [{ provide: APP_GUARD, useClass: FakeAuth }, { provide: WhatIfService, useValue: whatIf }] })
    class TestModule {}
    const moduleRef = await Test.createTestingModule({ imports: [TestModule] }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    FakeAuth.role = 'PCM';
  });

  it.each(['ADMIN', 'PCM', 'MANUTENCAO', 'PLANTAO', 'GESTAO'])('%s simula', async (role) => {
    FakeAuth.role = role;
    const res = await request(app.getHttpServer()).post('/simulations/what-if').send(body);
    expect(res.status).toBe(200);
    expect(whatIf.simulate).toHaveBeenCalledWith(expect.objectContaining({ actions: [expect.objectContaining({ kind: 'HOLD', durationHours: 7 })] }));
  });

  it.each(['CCO', 'MECANICO'])('%s não pode (403)', async (role) => {
    FakeAuth.role = role;
    const res = await request(app.getHttpServer()).post('/simulations/what-if').send(body);
    expect(res.status).toBe(403);
    expect(whatIf.simulate).not.toHaveBeenCalled();
  });

  it('corpo inválido: 400 em português', async () => {
    const res = await request(app.getHttpServer()).post('/simulations/what-if').send({ actions: [{ kind: 'HOLD', vehicleIds: [], stop: 'PREVENTIVE', durationHours: 7 }] });
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/^Confira os campos e tente novamente: actions\.0\.vehicleIds: abaixo do mínimo/);
    expect(whatIf.simulate).not.toHaveBeenCalled();
  });
});
