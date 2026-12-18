import { Controller, Get, Param, ParseUUIDPipe, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { vehicleScanQuerySchema, type VehicleScan, type VehicleScanQuery } from '@app/shared';
import { ZodValidationPipe } from '../common/zod-validation.pipe';
import { RolesGuard } from '../auth/guards/roles.guard';
import { CriticalCarsService } from './critical-cars.service';

/**
 * Raio-x do carro (aba Raio-x da ficha do carro). Fica no módulo do Dashboard porque usa as
 * mesmas contas dos cartões (custo, MKBF, disponibilidade) e a do cartão Carros críticos.
 */
@ApiTags('frota')
@ApiBearerAuth()
@Controller('vehicles')
@UseGuards(RolesGuard)
export class VehicleScanController {
  constructor(private readonly critical: CriticalCarsService) {}

  /** Raio-x do carro no período (sem período: os últimos 90 dias até o último dia com km), contra o grupo e a frota. */
  @Get(':id/scan')
  scan(@Param('id', ParseUUIDPipe) id: string, @Query(new ZodValidationPipe(vehicleScanQuerySchema)) query: VehicleScanQuery): Promise<VehicleScan> {
    return this.critical.scanOrFail(id, query.from, query.to);
  }
}
