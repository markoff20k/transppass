import { Module } from '@nestjs/common';

import { IaModule } from '../ia/ia.module';
import { FuelController, FuelSyncController } from './fuel.controller';
import { FuelPhotoReader } from './fuel-photo-reader.service';
import { FuelPhotoStore } from './fuel-photos';
import { FuelService } from './fuel.service';

/** Aplicativo de abastecimento: chave do celular, turnos da bomba, abastecimentos e a leitura do PCM. */
@Module({
  // IaModule: a segunda leitura das fotos usa o mesmo provedor da ia.Transppass.
  imports: [IaModule],
  controllers: [FuelController, FuelSyncController],
  providers: [FuelService, FuelPhotoStore, FuelPhotoReader],
  exports: [FuelService],
})
export class FuelModule {}
