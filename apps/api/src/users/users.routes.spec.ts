import 'reflect-metadata';
import { Module, type CanActivate, type ExecutionContext, type INestApplication } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AuthService } from '../auth/auth.service';
import { RolesGuard } from '../auth/guards/roles.guard';
import { UsersModule } from './users.module';
import { UsersService } from './users.service';

const ME = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';

/** Guarda de mentira: põe a pessoa logada na requisição, com o perfil que o teste pedir. */
class FakeAuth implements CanActivate {
  static role = 'ADMIN';
  canActivate(ctx: ExecutionContext): boolean {
    ctx.switchToHttp().getRequest().user = { sub: ME, role: FakeAuth.role };
    return true;
  }
}

/**
 * A ordem dos controladores decide quem atende PATCH /users/me. Com o de administração na
 * frente, o "me" caía em PATCH /users/:id e voltava "Validation failed (uuid is expected)":
 * ninguém conseguia trocar o próprio nome em Meu perfil (visto em produção em 22/12/2026).
 */
describe('rotas de /users: Meu perfil não cai na rota de administração', () => {
  let app: INestApplication;
  const users = {
    updateProfile: jest.fn().mockResolvedValue({ id: ME, name: 'Marcelo Araujo' }),
    update: jest.fn().mockResolvedValue({ id: OTHER, name: 'Outra pessoa' }),
  };

  beforeAll(async () => {
    // Os controladores vêm do próprio UsersModule, na ordem em que ele os registra: é ela que está em teste.
    const controllers = Reflect.getMetadata('controllers', UsersModule) as never[];
    @Module({
      controllers,
      providers: [
        { provide: APP_GUARD, useClass: FakeAuth },
        { provide: UsersService, useValue: users },
        { provide: AuthService, useValue: {} },
      ],
    })
    class TestModule {}
    const moduleRef = await Test.createTestingModule({ imports: [TestModule] })
      .overrideGuard(RolesGuard)
      .useValue({ canActivate: (ctx: ExecutionContext) => ctx.switchToHttp().getRequest().user.role === 'ADMIN' })
      .compile();
    app = moduleRef.createNestApplication();
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    FakeAuth.role = 'ADMIN';
  });

  it('PATCH /users/me troca o nome da própria pessoa', async () => {
    const res = await request(app.getHttpServer()).patch('/users/me').send({ name: 'Marcelo Araujo' });
    expect(res.status).toBe(200);
    expect(users.updateProfile).toHaveBeenCalledWith(ME, expect.objectContaining({ name: 'Marcelo Araujo' }));
    expect(users.update).not.toHaveBeenCalled();
  });

  it('PATCH /users/me funciona para quem não é administrador', async () => {
    FakeAuth.role = 'PCM';
    const res = await request(app.getHttpServer()).patch('/users/me').send({ name: 'Marcelo Araujo' });
    expect(res.status).toBe(200);
    expect(users.updateProfile).toHaveBeenCalled();
  });

  it('PATCH /users/:id continua sendo a edição feita pelo administrador', async () => {
    const res = await request(app.getHttpServer()).patch(`/users/${OTHER}`).send({ name: 'Outra pessoa' });
    expect(res.status).toBe(200);
    expect(users.update).toHaveBeenCalledWith(OTHER, expect.anything(), ME);
    expect(users.updateProfile).not.toHaveBeenCalled();
  });

  it('PATCH /users/:id com id inválido continua recusado', async () => {
    const res = await request(app.getHttpServer()).patch('/users/abc').send({ name: 'Outra pessoa' });
    expect(res.status).toBe(400);
  });
});
