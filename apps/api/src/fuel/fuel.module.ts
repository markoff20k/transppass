import { Module } from '@nestjs/common';

import { FuelController, FuelSyncController } from './fuel.controller';
import { FuelPhotoStore } from './fuel-photos';
import { FuelService } from './fuel.service';

/** Aplicativo de abastecimento: chave do celular, turnos da bomba, abastecimentos e a leitura do PCM. */
@Module({
  controllers: [FuelController, FuelSyncController],
  providers: [FuelService, FuelPhotoStore],
  exports: [FuelService],
})
export class FuelModule {}
