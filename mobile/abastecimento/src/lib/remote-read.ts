import { Network } from '@capacitor/network';
import { FUEL_READ_TIMEOUT_MS, type FuelPhotoReadResult, type FuelReadKind, type FuelVehicle } from '@app/shared';
import { authed } from './api';
import { readText, type Photo } from './camera';
import { loadCurrent, loadUsers, upsertUser } from './device';
import { pickOdometer, pickPumpReading, pickVehicle } from './ocr';
import { decideOdometer, decidePump, decideVehicle, type ReadDecision, type VehicleDecision } from './read-decision';

/**
 * Segunda leitura da foto, no servidor (ia.Transppass). O celular continua lendo sozinho;
 * com sinal, a mesma foto vai para o servidor e as duas leituras são comparadas (regras em
 * read-decision.ts). Sem sinal, sem sessão, com erro ou passado o tempo, não há segunda
 * leitura e vale a do celular: o abastecimento nunca espera mais que o tempo limite.
 *
 * A foto vai só para ser lida; o servidor não a guarda (a do registro sobe pela fila).
 */

export interface ReadHint {
  /** Último km conhecido do carro (hodômetro). */
  lastKm?: number | null;
  /** Leitura esperada no visor da bomba, em litros. */
  near?: number | null;
}

/** Espera `ms` e devolve null: o teto de tempo de tudo o que é feito aqui. */
const giveUp = (ms: number) => new Promise<null>((resolve) => setTimeout(() => resolve(null), ms));

async function ask(kind: FuelReadKind, photo: Photo, hint: ReadHint, timeoutMs: number): Promise<FuelPhotoReadResult | null> {
  const status = await Network.getStatus();
  if (!status.connected) return null;
  // A sessão de quem está no celular. Sem ela (venceu e não renovou), fica só a leitura do celular.
  const id = await loadCurrent();
  const user = id ? (await loadUsers()).find((u) => u.userId === id) : undefined;
  if (!user?.tokens) return null;
  const body = {
    kind,
    photo: photo.base64,
    hint: { ...(hint.lastKm != null ? { lastKm: Math.trunc(hint.lastKm) } : {}), ...(hint.near != null ? { near: Math.round(hint.near * 100) / 100 } : {}) },
  };
  const res = await authed<FuelPhotoReadResult>('/fuel/read-photo', user.tokens, (tokens) => upsertUser({ ...user, tokens }).then(() => undefined), { body, timeoutMs });
  if (!res || typeof res !== 'object') return null;
  const value = typeof res.value === 'string' && res.value.trim() ? res.value.trim() : null;
  return { value, confidence: value != null && res.confidence === 'high' ? 'high' : 'low' };
}

/**
 * Pede a segunda leitura ao servidor. Devolve null em qualquer falha (sem sinal, sem
 * sessão, erro do servidor, tempo esgotado) e nunca lança erro.
 */
export async function readPhotoRemote(kind: FuelReadKind, photo: Photo, hint: ReadHint = {}, timeoutMs: number = FUEL_READ_TIMEOUT_MS): Promise<FuelPhotoReadResult | null> {
  try {
    return await Promise.race([ask(kind, photo, hint, timeoutMs).catch(() => null), giveUp(timeoutMs)]);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// As duas leituras juntas, uma função por foto: é o que as telas chamam.
// As duas correm ao mesmo tempo; o resultado traz o número escolhido e de onde ele veio.

/** Foto do ônibus → o carro. Mesmo formato de `pickVehicle` (`vehicle`, `read`), com a origem e a confiança. */
export async function readVehiclePhoto(photo: Photo, vehicles: FuelVehicle[]): Promise<VehicleDecision> {
  const [lines, remote] = await Promise.all([readText(photo), readPhotoRemote('vehicle', photo)]);
  return decideVehicle(pickVehicle(lines, vehicles), remote, vehicles);
}

/** Foto do painel → o km. Mesmo formato de `pickOdometer` (`km`, `plausible`), com a origem e a confiança. */
export async function readOdometerPhoto(photo: Photo, lastKm: number | null): Promise<ReadDecision<number> & { km: number | null; plausible: boolean }> {
  const [lines, remote] = await Promise.all([readText(photo), readPhotoRemote('odometer', photo, { lastKm })]);
  const d = decideOdometer(pickOdometer(lines, lastKm).km, remote, lastKm);
  const km = d.value;
  return { ...d, km, plausible: km != null && (lastKm == null || (km >= lastKm - 50 && km <= lastKm + 5_000)) };
}

/** Foto do visor da bomba (início ou fim) → os litros que ele mostra. `hint` é o mesmo de `pickPumpReading`. */
export async function readPumpPhoto(photo: Photo, hint: { expected?: number | null; min?: number | null } = {}): Promise<ReadDecision<number>> {
  const [lines, remote] = await Promise.all([readText(photo), readPhotoRemote('pump', photo, { near: hint.expected })]);
  return decidePump(pickPumpReading(lines, hint), remote);
}
