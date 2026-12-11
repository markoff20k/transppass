import { Body, Controller, Get, HttpCode, HttpStatus, Post, Req, UseGuards, UsePipes } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import {
  forgotPasswordSchema,
  loginSchema,
  refreshSchema,
  resetPasswordSchema,
  confirmLeaderSchema,
  UserRole,
  type ConfirmLeaderInput,
  type ConfirmLeaderResponse,
  type AuthResponse,
  type AuthTokens,
  type ForgotPasswordInput,
  type LoginInput,
  type ResetPasswordInput,
  type PublicUser,
  type RefreshInput,
} from '@app/shared';
import { ZodValidationPipe } from '../common/zod-validation.pipe';
import { AuthService } from './auth.service';
import { LeaderConfirmService } from './leader-confirm.service';
import { Public } from './decorators/public.decorator';
import { CurrentUser } from './decorators/current-user.decorator';
import { AllowPendingPassword } from './decorators/allow-pending-password.decorator';
import { Roles } from './decorators/roles.decorator';
import { RolesGuard } from './guards/roles.guard';

@ApiTags('auth')
@Controller('auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly leaderConfirm: LeaderConfirmService,
  ) {}

  @Public()
  @Post('login')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @UsePipes(new ZodValidationPipe(loginSchema))
  login(@Body() body: LoginInput, @Req() req: Request): Promise<AuthResponse> {
    return this.auth.login(body, sessionMeta(req));
  }

  @Public()
  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  @UsePipes(new ZodValidationPipe(refreshSchema))
  refresh(@Body() body: RefreshInput, @Req() req: Request): Promise<AuthTokens> {
    return this.auth.refresh(body.refreshToken, sessionMeta(req));
  }

  @Public()
  @Post('logout')
  @HttpCode(HttpStatus.NO_CONTENT)
  @UsePipes(new ZodValidationPipe(refreshSchema))
  logout(@Req() req: Request, @Body() body: RefreshInput): Promise<void> {
    return this.auth.logout(body.refreshToken, sessionMeta(req));
  }

  @Public()
  @Post('forgot-password')
  @HttpCode(HttpStatus.ACCEPTED)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @UsePipes(new ZodValidationPipe(forgotPasswordSchema))
  forgotPassword(@Body() body: ForgotPasswordInput): Promise<void> {
    return this.auth.forgotPassword(body.email);
  }

  @Public()
  @Post('reset-password')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @UsePipes(new ZodValidationPipe(resetPasswordSchema))
  resetPassword(@Body() body: ResetPasswordInput): Promise<void> {
    return this.auth.resetPassword(body.token, body.newPassword);
  }

  /**
   * Confirmação de uma ação da Garagem com a senha do Líder. Devolve um token curto, que vai
   * no corpo da ação; quem está com a sessão aberta no aparelho pode ser outra pessoa.
   * Só os perfis que abrem a Garagem pedem a confirmação.
   */
  @ApiBearerAuth()
  @UseGuards(RolesGuard)
  @Roles(UserRole.ADMIN, UserRole.PCM, UserRole.MANUTENCAO, UserRole.PLANTAO)
  @Post('confirm')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  confirm(
    @Body(new ZodValidationPipe(confirmLeaderSchema)) body: ConfirmLeaderInput,
    @CurrentUser('sub') sessionUserId: string,
    @Req() req: Request,
  ): Promise<ConfirmLeaderResponse> {
    return this.leaderConfirm.confirm(body, sessionUserId, sessionMeta(req));
  }

  @ApiBearerAuth()
  @Get('me')
  @AllowPendingPassword()
  me(@CurrentUser('sub') userId: string): Promise<PublicUser> {
    return this.auth.me(userId);
  }
}

function sessionMeta(req: Request) {
  return { userAgent: req.headers['user-agent'], ip: req.ip };
}
