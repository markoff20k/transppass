import type { FuelPhotoReadResult, FuelVehicle } from '@app/shared';
import { pickVehicle } from './ocr';

/**
 * Duas leituras da mesma foto: a do celular (sempre, mesmo sem sinal) e a do servidor
 * (quando há sinal e ela chega a tempo). Aqui ficam só as regras que escolhem entre as
 * duas, sem rede e sem câmera, para poderem ser testadas.
 *
 * Nada aqui é decisão final: o número escolhido aparece para o abastecedor conferir.
 * A confiança serve só para a tela saber o quanto insistir no "confira".
 */

/** De onde veio o número: as duas leituras iguais, só o celular, só o servidor, ou nenhuma. */
export type ReadSource = 'both' | 'device' | 'server' | 'none';

export interface ReadDecision<T> {
  value: T | null;
  source: ReadSource;
  /** Alta só quando as duas leituras concordam, ou quando o servidor leu sozinho e com clareza. */
  confidence: 'high' | 'low';
  /** A pessoa sempre confere o número antes de registrar. */
  check: true;
  /** As duas leram e os números são diferentes: a tela pode pedir atenção redobrada. */
  conflict: boolean;
}

const decision = <T>(value: T | null, source: ReadSource, confidence: 'high' | 'low', conflict = false): ReadDecision<T> => ({
  value,
  source,
  confidence,
  check: true,
  conflict,
});

/** "148,6" / "1.284,65" / "812450" do servidor → número; null quando não é número. */
export function remoteNumber(value: string | null | undefined): number | null {
  if (value == null) return null;
  const text = value.trim();
  if (!/^\d[\d.]*(,\d+)?$/.test(text)) return null;
  const n = Number(text.replace(/\./g, '').replace(',', '.'));
  return Number.isFinite(n) ? n : null;
}

const cents = (n: number) => Math.round(n * 100);

/**
 * Visor da bomba. As duas iguais (até o centésimo) → confiança alta. Só uma
 * leu → vale essa. Diferentes → vale a do servidor: o leitor do celular erra em dígito de
 * sete segmentos e perde o ponto decimal.
 */
export function decidePump(local: number | null, remote: FuelPhotoReadResult | null): ReadDecision<number> {
  const server = remoteNumber(remote?.value);
  if (local == null && server == null) return decision<number>(null, 'none', 'low');
  if (server == null) return decision(local, 'device', 'low');
  if (local == null) return decision(server, 'server', remote!.confidence);
  if (cents(local) === cents(server)) return decision(server, 'both', 'high');
  return decision(server, 'server', 'low', true);
}

/** O km faz sentido depois do último conhecido? (O mesmo critério da leitura do celular.) */
const kmPlausible = (km: number, lastKm: number | null) => lastKm == null || (km >= lastKm - 50 && km <= lastKm + 5_000);

/**
 * Hodômetro. Iguais → alta. Diferentes → vale a que faz sentido depois do último km do
 * carro; se as duas fazem (ou nenhuma faz), vale a do servidor.
 */
export function decideOdometer(local: number | null, remote: FuelPhotoReadResult | null, lastKm: number | null): ReadDecision<number> {
  const raw = remoteNumber(remote?.value);
  const server = raw == null ? null : Math.trunc(raw);
  if (local == null && server == null) return decision<number>(null, 'none', 'low');
  if (server == null) return decision(local, 'device', 'low');
  if (local == null) return decision(server, 'server', kmPlausible(server, lastKm) ? remote!.confidence : 'low');
  if (local === server) return decision(server, 'both', kmPlausible(server, lastKm) ? 'high' : 'low');
  const deviceWins = lastKm != null && kmPlausible(local, lastKm) && !kmPlausible(server, lastKm);
  return deviceWins ? decision(local, 'device', 'low', true) : decision(server, 'server', 'low', true);
}

export interface VehicleDecision extends ReadDecision<FuelVehicle> {
  /** O carro escolhido (igual a `value`): o mesmo nome que `pickVehicle` devolve. */
  vehicle: FuelVehicle | null;
  /** Os dígitos lidos na foto (da leitura que valeu), como ficam guardados no registro. */
  read: string | null;
}

/** O prefixo inteiro do carro foi lido (81562), e não um pedaço dele. */
const exact = (v: FuelVehicle | null, read: string | null) => Boolean(v && read && (v.ccoPrefix === read || (!v.ccoPrefix && v.code === read)));

/**
 * O carro. As duas leituras passam pela lista de carros (o número do servidor entra na
 * mesma regra do celular). O mesmo carro nas duas → alta. Só uma achou → vale essa.
 * Carros diferentes → vale a do celular quando ela bate com a lista pelo prefixo inteiro;
 * senão, a do servidor quando é ela que bate inteiro; no empate, a do celular (que viu a
 * foto com a altura das letras). Carro fora da lista nunca é escolhido.
 */
export function decideVehicle(local: { vehicle: FuelVehicle | null; read: string | null }, remote: FuelPhotoReadResult | null, vehicles: FuelVehicle[]): VehicleDecision {
  const digits = remote?.value?.replace(/\D/g, '') || null;
  const server = digits ? pickVehicle([{ text: digits, height: 1 }], vehicles).vehicle : null;
  const out = (d: ReadDecision<FuelVehicle>, read: string | null): VehicleDecision => ({ ...d, vehicle: d.value, read });
  if (!local.vehicle && !server) return out(decision<FuelVehicle>(null, 'none', 'low'), local.read ?? digits);
  if (!server) return out(decision(local.vehicle, 'device', 'low'), local.read);
  if (!local.vehicle) return out(decision(server, 'server', exact(server, digits) ? remote!.confidence : 'low'), digits);
  if (local.vehicle.id === server.id) return out(decision(server, 'both', 'high'), exact(local.vehicle, local.read) ? local.read : digits);
  if (!exact(local.vehicle, local.read) && exact(server, digits)) return out(decision(server, 'server', 'low', true), digits);
  return out(decision(local.vehicle, 'device', 'low', true), local.read);
}
