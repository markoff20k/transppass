import { Injectable } from '@nestjs/common';
import type { PreventiveCarSituation } from '@app/shared';
import { PreventiveBurndownService } from '../dashboard/preventive-burndown.service';
import { brtDay } from '../dashboard/preventive-burndown';
import { SITUATION_MONTHS, fleetSituations } from './preventive-situation';

/**
 * A situação da preventiva de cada carro da frota, pela conta do cartão das preventivas e da
 * lista Preventivas na tolerância (ver preventive-situation.ts). Lê a mesma carga do cartão
 * (PreventiveBurndownService.loadCached, a da evolução de seis meses): nenhuma consulta por
 * carro, e a conta da frota é feita uma vez por carga.
 */
@Injectable()
export class PreventiveSituationService {
  /** Uma conta por carga: quando o cartão esquece a carga (aviso ao vivo ou 60 s), esta vai junto. */
  private readonly byLoad = new WeakMap<object, Map<string, Map<string, PreventiveCarSituation>>>();

  constructor(private readonly burndown: PreventiveBurndownService) {}

  /** Carro (id) → situação. Carro fora da frota ativa, sem plano por km ou sem leitura de km não entra. */
  async fleet(now = new Date()): Promise<Map<string, PreventiveCarSituation>> {
    const today = brtDay(now);
    const loaded = await this.burndown.loadCached(today.slice(0, 7), now, SITUATION_MONTHS - 1);
    const days = this.byLoad.get(loaded) ?? new Map<string, Map<string, PreventiveCarSituation>>();
    this.byLoad.set(loaded, days);
    let out = days.get(today);
    if (!out) {
      out = fleetSituations({ today, vehicles: loaded.vehicles, services: loaded.services, memo: loaded.memo });
      days.set(today, out);
    }
    return out;
  }

  /**
   * A situação de UM carro (ficha do carro, raio-x, verso do cartão): com a carga da frota já em
   * memória, sai dela; sem ela, lê só as leituras e os serviços deste carro, em vez de esperar a
   * carga da frota inteira (segundos, e esquecida a cada aviso ao vivo). A conta é a mesma função,
   * e o resultado é o mesmo da conta da frota. Nulo: carro fora da conta do cartão.
   */
  async car(vehicleId: string, now = new Date()): Promise<PreventiveCarSituation | null> {
    const today = brtDay(now);
    if (this.burndown.peekCached(today.slice(0, 7), now, SITUATION_MONTHS - 1)) return (await this.fleet(now)).get(vehicleId) ?? null;
    const loaded = await this.burndown.load(today.slice(0, 7), now, SITUATION_MONTHS - 1, vehicleId);
    return fleetSituations({ today, vehicles: loaded.vehicles, services: loaded.services }).get(vehicleId) ?? null;
  }
}
