import { BadRequestException, Body, Controller, HttpCode, HttpStatus, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { UserRole, whatIfRequestSchema, type WhatIfResponse } from '@app/shared';
import { Roles } from '../auth/decorators/roles.decorator';
import { RolesGuard } from '../auth/guards/roles.guard';
import { issueText } from '../ia/tools/common';
import { WhatIfService } from './what-if.service';

/**
 * Simulador "e se": POST só porque a pergunta é uma lista de ações. Só leitura: nada é gravado.
 * Os mesmos perfis que leem o apoio à oficina (Plano do dia, Carros em risco).
 */
@ApiTags('simulations')
@ApiBearerAuth()
@Controller('simulations')
@UseGuards(RolesGuard)
@Roles(UserRole.ADMIN, UserRole.PCM, UserRole.MANUTENCAO, UserRole.PLANTAO, UserRole.GESTAO)
export class WhatIfController {
  constructor(private readonly whatIf: WhatIfService) {}

  @Post('what-if')
  @HttpCode(HttpStatus.OK)
  simulate(@Body() body: unknown): Promise<WhatIfResponse> {
    const parsed = whatIfRequestSchema.safeParse(body ?? {});
    if (!parsed.success) throw new BadRequestException(`Confira os campos e tente novamente: ${parsed.error.issues.map(issueText).join('; ')}`);
    return this.whatIf.simulate(parsed.data);
  }
}
