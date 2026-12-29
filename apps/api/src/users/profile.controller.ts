import { Body, Controller, Get, HttpCode, Patch, Post, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import {
  accountActivityQuerySchema,
  changePasswordSchema,
  setPinSchema,
  updatePreferencesSchema,
  updateProfileSchema,
  type AccountActivity,
  type AccountActivityOwner,
  type AccountActivityQuery,
  type AccountSummary,
  type ChangePasswordInput,
  type SetPinInput,
  type PublicUser,
  type UpdatePreferencesInput,
  type UpdateProfileInput,
} from '@app/shared';
import { ZodValidationPipe } from '../common/zod-validation.pipe';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { AllowPendingPassword } from '../auth/decorators/allow-pending-password.decorator';
import { UsersService } from './users.service';

/**
 * O que a própria pessoa administra na conta dela: nome, telefone, foto,
 * senha e preferências. Sem guard de perfil — qualquer usuário autenticado;
 * e-mail, matrícula e perfil continuam sendo do administrador (RF-36).
 */
@ApiTags('perfil')
@ApiBearerAuth()
@Controller('users/me')
export class ProfileController {
  constructor(private readonly users: UsersService) {}

  @Get()
  @AllowPendingPassword()
  me(@CurrentUser('sub') userId: string): Promise<PublicUser> {
    return this.users.findPublic(userId);
  }

  @Patch()
  update(
    @CurrentUser('sub') userId: string,
    @Body(new ZodValidationPipe(updateProfileSchema)) body: UpdateProfileInput,
  ): Promise<PublicUser> {
    return this.users.updateProfile(userId, body);
  }

  /** Atalhos do cabeçalho, avisos e notificações — guardados na conta. */
  @Patch('preferences')
  updatePreferences(
    @CurrentUser('sub') userId: string,
    @Body(new ZodValidationPipe(updatePreferencesSchema)) body: UpdatePreferencesInput,
    @Req() req: Request,
  ): Promise<PublicUser> {
    return this.users.updatePreferences(userId, body, { ip: req.ip, userAgent: req.headers['user-agent'] });
  }

  @Get('summary')
  summary(@CurrentUser('sub') userId: string): Promise<AccountSummary> {
    return this.users.summary(userId);
  }

  /** As contas que dá para escolher nas atividades: só a conta de auditoria recebe a lista. */
  @Get('activity/accounts')
  activityOwners(@CurrentUser('sub') userId: string): Promise<AccountActivityOwner[]> {
    return this.users.activityOwners(userId);
  }

  /** As próprias atividades; com userId, as de outra conta (só a conta de auditoria). */
  @Get('activity')
  activity(
    @CurrentUser('sub') userId: string,
    @Query(new ZodValidationPipe(accountActivityQuerySchema)) query: AccountActivityQuery,
  ): Promise<AccountActivity[]> {
    return this.users.activity(userId, query);
  }

  /** O PIN de confirmação (Garagem, abastecimento): 4 a 6 números, com a senha atual. */
  @Post('pin')
  setPin(
    @CurrentUser('sub') userId: string,
    @Body(new ZodValidationPipe(setPinSchema)) body: SetPinInput,
  ): Promise<PublicUser> {
    return this.users.setPin(userId, body);
  }

  /** Também é a porta do primeiro acesso: com senha provisória, é a única escrita permitida. */
  @Post('password')
  @HttpCode(204)
  @AllowPendingPassword()
  async changePassword(
    @CurrentUser('sub') userId: string,
    @Body(new ZodValidationPipe(changePasswordSchema)) body: ChangePasswordInput,
  ): Promise<void> {
    await this.users.changePassword(userId, body);
  }
}
