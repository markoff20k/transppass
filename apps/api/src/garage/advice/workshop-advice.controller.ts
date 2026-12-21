import { Controller, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { UserRole, type BreakdownRisk, type DayPlan, type RepeatFailures, type VehicleRepeats } from '@app/shared';
import { Roles } from '../../auth/decorators/roles.decorator';
import { RolesGuard } from '../../auth/guards/roles.guard';
import { WorkshopAdviceService } from './workshop-advice.service';

/**
 * Apoio à decisão da oficina: Plano do dia (topo da Garagem), Serviço que não resolveu (Garagem,
 * painel de liberação e OS) e Carros em risco (Plano do dia e Dashboard). Só leitura, menos o
 * "Refazer o plano".
 */
@ApiTags('garage')
@ApiBearerAuth()
@Controller('garage/advice')
@UseGuards(RolesGuard)
@Roles(UserRole.ADMIN, UserRole.PCM, UserRole.MANUTENCAO, UserRole.PLANTAO, UserRole.GESTAO)
export class WorkshopAdviceController {
  constructor(private readonly advice: WorkshopAdviceService) {}

  /** O plano do dia: montado na primeira leitura do dia e o mesmo até alguém refazer. */
  @Get('plan')
  plan(): Promise<DayPlan> {
    return this.advice.plan();
  }

  @Post('plan/rebuild')
  @HttpCode(HttpStatus.OK)
  @Roles(UserRole.ADMIN, UserRole.PCM, UserRole.MANUTENCAO, UserRole.PLANTAO)
  rebuild(): Promise<DayPlan> {
    return this.advice.rebuild();
  }

  @Get('repeats')
  repeats(): Promise<RepeatFailures> {
    return this.advice.repeats();
  }

  @Get('repeats/:vehicleId')
  vehicleRepeats(@Param('vehicleId', ParseUUIDPipe) vehicleId: string): Promise<VehicleRepeats> {
    return this.advice.vehicleRepeats(vehicleId);
  }

  @Get('risk')
  risk(): Promise<BreakdownRisk> {
    return this.advice.risk();
  }
}
