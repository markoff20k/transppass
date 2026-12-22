import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  StreamableFile,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { UserRole } from '@prisma/client';
import {
  FUEL_PHOTO_KINDS,
  fuelDeviceKeyRequestSchema,
  fuelPhotoReadSchema,
  fuelRecordSchema,
  fuelRecordsQuerySchema,
  fuelShiftCloseSchema,
  fuelShiftOpenSchema,
  fuelShiftsQuerySchema,
  type FuelDeviceKey,
  type FuelDeviceKeyRequest,
  type FuelPhotoReadInput,
  type FuelPhotoReadResult,
  type FuelRecordInput,
  type FuelRecordList,
  type FuelRecordsQuery,
  type FuelSetup,
  type FuelShiftCloseInput,
  type FuelShiftCloseResult,
  type FuelShiftDetail,
  type FuelShiftList,
  type FuelShiftOpenInput,
  type FuelShiftsQuery,
  type FuelSyncResult,
} from '@app/shared';
import { ZodValidationPipe } from '../common/zod-validation.pipe';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Public } from '../auth/decorators/public.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { RolesGuard } from '../auth/guards/roles.guard';
import { FuelPhotoReader } from './fuel-photo-reader.service';
import { FuelService } from './fuel.service';

const READERS = [UserRole.ADMIN, UserRole.PCM, UserRole.GESTAO, UserRole.MANUTENCAO];
const PHOTO_KINDS = new Set<string>([...FUEL_PHOTO_KINDS, 'open', 'close']);

/** O aplicativo da bomba (com login) e a leitura do PCM. */
@ApiTags('abastecimento')
@ApiBearerAuth()
@Controller('fuel')
@UseGuards(RolesGuard)
export class FuelController {
  constructor(
    private readonly fuel: FuelService,
    private readonly reader: FuelPhotoReader,
  ) {}

  /** Carros (e, para os aplicativos antigos, bombas e encerrantes): o celular guarda para trabalhar sem sinal. */
  @Get('setup')
  @Roles(UserRole.ABASTECEDOR, UserRole.ADMIN)
  setup(): Promise<FuelSetup> {
    return this.fuel.setup();
  }

  /** Confere o PIN e entrega a chave que assina os registros deste celular. */
  @Post('device-keys')
  @Roles(UserRole.ABASTECEDOR, UserRole.ADMIN)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  deviceKey(
    @CurrentUser('sub') userId: string,
    @Body(new ZodValidationPipe(fuelDeviceKeyRequestSchema)) body: FuelDeviceKeyRequest,
  ): Promise<FuelDeviceKey> {
    return this.fuel.issueDeviceKey(userId, body);
  }

  /**
   * Segunda leitura de uma foto (carro, hodômetro, visor, encerrante). Nunca falha para o
   * celular além da validação: sem leitura, devolve valor nulo e vale o que o celular leu.
   * A foto não é gravada. Limite: 4 fotos por carro, com folga para "tirar de novo".
   */
  @Post('read-photo')
  @HttpCode(200)
  @Roles(UserRole.ABASTECEDOR, UserRole.ADMIN)
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  readPhoto(@Body(new ZodValidationPipe(fuelPhotoReadSchema)) body: FuelPhotoReadInput): Promise<FuelPhotoReadResult> {
    return this.reader.read(body);
  }

  /** Abastecimentos do aplicativo no período, com ou sem turno (Consumo › Abastecimentos do aplicativo). */
  @Get('records')
  @Roles(...READERS)
  records(@Query(new ZodValidationPipe(fuelRecordsQuerySchema)) query: FuelRecordsQuery): Promise<FuelRecordList> {
    return this.fuel.records(query);
  }

  /** Turnos dos aplicativos 1.0.0 e 1.1.0: ficam para o histórico. */
  @Get('shifts')
  @Roles(...READERS)
  shifts(@Query(new ZodValidationPipe(fuelShiftsQuerySchema)) query: FuelShiftsQuery): Promise<FuelShiftList> {
    return this.fuel.shifts(query);
  }

  @Get('shifts/:id')
  @Roles(...READERS)
  shift(@Param('id', ParseUUIDPipe) id: string): Promise<FuelShiftDetail> {
    return this.fuel.shift(id);
  }

  @Get('photos/:kind/:id')
  @Roles(...READERS)
  @Header('Content-Type', 'image/jpeg')
  @Header('Cache-Control', 'private, max-age=86400')
  async photo(@Param('kind') kind: string, @Param('id', ParseUUIDPipe) id: string): Promise<StreamableFile> {
    if (!PHOTO_KINDS.has(kind)) throw new NotFoundException('Foto não encontrada');
    return new StreamableFile(await this.fuel.photo(kind as 'bus', id));
  }
}

/**
 * Envios da fila do celular. Sem login: quem registrou é provado pela assinatura feita
 * com a chave que o PIN libera no aparelho — assim a fila sobe mesmo depois que a sessão
 * de quem registrou expirou, ou com outra pessoa no celular.
 */
@ApiTags('abastecimento')
@Controller('fuel/sync')
@Public()
@Throttle({ default: { limit: 240, ttl: 60_000 } })
export class FuelSyncController {
  constructor(private readonly fuel: FuelService) {}

  @Post('shifts')
  @HttpCode(200)
  open(@Body(new ZodValidationPipe(fuelShiftOpenSchema)) body: FuelShiftOpenInput): Promise<FuelSyncResult> {
    return this.fuel.openShift(body);
  }

  @Post('shifts/close')
  @HttpCode(200)
  close(@Body(new ZodValidationPipe(fuelShiftCloseSchema)) body: FuelShiftCloseInput): Promise<FuelShiftCloseResult> {
    return this.fuel.closeShift(body);
  }

  @Post('records')
  @HttpCode(200)
  record(@Body(new ZodValidationPipe(fuelRecordSchema)) body: FuelRecordInput): Promise<FuelSyncResult> {
    return this.fuel.record(body);
  }
}
