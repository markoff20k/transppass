import { FUEL_PIN_MAX_TRIES, type FuelSetup } from '@app/shared';
import { authed, type Tokens } from './api';
import { hmac, openSecret, type SealedKey } from './pin-crypto';
import { readJson, writeJson } from './storage';

/** Uma pessoa que já entrou neste celular: a chave dela, cifrada com o PIN, e a sessão. */
export interface DeviceUser {
  userId: string;
  name: string;
  email: string;
  keyId: string;
  sealed: SealedKey;
  /** PINs errados seguidos; no limite, a pessoa sai do celular e entra de novo com a senha. */
  tries: number;
  tokens: Tokens | null;
}

export interface ShiftRecord {
  clientId: string;
  vehicleId: string;
  vehicleLabel: string;
  /** Número da frota (sem o prefixo do CCO), para o lote sair em negrito. */
  vehicleCode?: string;
  liters: number;
  odometerKm: number | null;
  at: string;
  by: string;
}

/** O turno aberto neste celular. */
export interface LocalShift {
  clientId: string;
  pump: string;
  openedAt: string;
  openMeter: number;
  openedBy: string;
  records: ShiftRecord[];
}

export interface CachedSetup {
  data: FuelSetup;
  at: string;
}

export const loadUsers = () => readJson<DeviceUser[]>('users', []);
export const saveUsers = (u: DeviceUser[]) => writeJson('users', u);
export const loadCurrent = () => readJson<string | null>('current', null);
export const saveCurrent = (id: string | null) => writeJson('current', id);
export const loadShift = () => readJson<LocalShift | null>('shift', null);
export const saveShift = (s: LocalShift | null) => writeJson('shift', s);
export const loadSetup = () => readJson<CachedSetup | null>('setup', null);
export const saveSetup = (s: CachedSetup | null) => writeJson('setup', s);

export async function upsertUser(user: DeviceUser): Promise<DeviceUser[]> {
  const users = (await loadUsers()).filter((u) => u.userId !== user.userId);
  users.push(user);
  users.sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
  await saveUsers(users);
  return users;
}

export async function removeUser(userId: string): Promise<DeviceUser[]> {
  const users = (await loadUsers()).filter((u) => u.userId !== userId);
  await saveUsers(users);
  if ((await loadCurrent()) === userId) await saveCurrent(null);
  return users;
}

export type SignResult = { ok: true; signature: string } | { ok: false; left: number; removed: boolean };

/** Confere o PIN no celular e assina o texto. Erro conta tentativa; no limite, a pessoa sai do aparelho. */
export async function signWithPin(user: DeviceUser, pin: string, text: string): Promise<SignResult> {
  const secret = await openSecret(user.sealed, pin);
  if (!secret) {
    const tries = user.tries + 1;
    if (tries >= FUEL_PIN_MAX_TRIES) {
      await removeUser(user.userId);
      return { ok: false, left: 0, removed: true };
    }
    await upsertUser({ ...user, tries });
    return { ok: false, left: FUEL_PIN_MAX_TRIES - tries, removed: false };
  }
  if (user.tries) await upsertUser({ ...user, tries: 0 });
  return { ok: true, signature: await hmac(secret, text) };
}

/** Baixa carros e bombas de novo, com a sessão de quem está no celular (silencioso sem sinal). */
export async function refreshSetup(user: DeviceUser | null): Promise<CachedSetup | null> {
  if (!user?.tokens) return null;
  const data = await authed<FuelSetup>('/fuel/setup', user.tokens, async (tokens) => {
    await upsertUser({ ...user, tokens });
    user.tokens = tokens;
  });
  const cached = { data, at: new Date().toISOString() };
  await saveSetup(cached);
  return cached;
}
