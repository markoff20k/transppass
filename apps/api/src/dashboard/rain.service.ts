import { Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '../prisma/prisma.service';

/**
 * Chuva por hora na garagem do Jaguaré (Open-Meteo, gratuito e sem chave), gravada por dia na
 * tabela `rain_days`. Só a coordenada sai do sistema. O histórico vem do arquivo de reanálise
 * (atraso de ~5 dias) e os últimos 92 dias da previsão, que traz o passado recente. Dia que
 * veio do arquivo é `final` e não muda mais; dia recente é buscado de novo a cada 3 h até o
 * arquivo fechar. A tabela é preenchida na subida da API, todo dia às 3h20 e quando um cartão
 * pede um dia que ainda falta. Se a fonte não responder, vale o que já está gravado.
 */
const LAT = -23.54;
const LON = -46.75;
const TZ = 'America/Sao_Paulo';
const DAY_MS = 86_400_000;
const RECENT_TTL_MS = 3 * 3_600_000;
const FAIL_BACKOFF_MS = 10 * 60_000;
const TIMEOUT_MS = 20_000;
const NOW_TTL_MS = 10 * 60_000;
/** Começo da série: o primeiro dia da remessa de dados da frota. */
export const RAIN_SINCE = '2024-01-01';

interface HourlyResponse {
  hourly?: { time?: string[]; precipitation?: (number | null)[] };
}

/** A leitura de agora: chuva da última hora fechada e do dia até ela. */
export interface RainNow {
  /** Hora local da leitura, "HH:00". */
  hour: string;
  lastHourMm: number;
  todayMm: number;
}

/** A hora fechada mais recente e o acumulado do dia até ela, da resposta horária de hoje. */
export function rainNowOf(r: HourlyResponse, nowLocal: string): RainNow | null {
  const time = r.hourly?.time ?? [];
  const mm = r.hourly?.precipitation ?? [];
  const today = nowLocal.slice(0, 10);
  let last: { t: string; v: number } | null = null;
  let total = 0;
  time.forEach((t, i) => {
    const v = mm[i];
    if (t.slice(0, 10) !== today || t.slice(0, 13) > nowLocal.slice(0, 13) || v === null || v === undefined || !Number.isFinite(v)) return;
    total += v;
    if (!last || t > last.t) last = { t, v };
  });
  if (!last) return null;
  const l = last as { t: string; v: number };
  return { hour: `${l.t.slice(11, 13)}:00`, lastHourMm: round1(l.v), todayMm: round1(total) };
}

export interface RainDayRow {
  /** 'AAAA-MM-DD' */
  date: string;
  totalMm: number;
  peakMm: number;
  morningPeakMm: number;
  eveningPeakMm: number;
  hourlyMm: number[];
  final: boolean;
}

const round1 = (n: number) => Math.round(n * 10) / 10;
const isMorningPeak = (h: number) => h >= 6 && h < 10;
const isEveningPeak = (h: number) => h >= 16 && h < 20;

/** Junta as horas da resposta em dias. Dia com menos de 20 horas lidas fica de fora (ainda não fechou). */
export function toRainDays(r: HourlyResponse, final: boolean): RainDayRow[] {
  const time = r.hourly?.time ?? [];
  const mm = r.hourly?.precipitation ?? [];
  const acc = new Map<string, { hours: number[]; read: number }>();
  time.forEach((t, i) => {
    const day = t.slice(0, 10);
    const cur = acc.get(day) ?? { hours: Array.from({ length: 24 }, () => 0), read: 0 };
    const v = mm[i];
    if (v !== null && v !== undefined && Number.isFinite(v)) {
      cur.read += 1;
      cur.hours[Number(t.slice(11, 13))] = v;
    }
    acc.set(day, cur);
  });
  const out: RainDayRow[] = [];
  for (const [date, { hours, read }] of acc) {
    if (read < 20) continue;
    const sum = (pick: (h: number) => boolean) => round1(hours.reduce((s, v, h) => (pick(h) ? s + v : s), 0));
    const morning = sum(isMorningPeak);
    const evening = sum(isEveningPeak);
    out.push({
      date,
      totalMm: sum(() => true),
      peakMm: round1(morning + evening),
      morningPeakMm: morning,
      eveningPeakMm: evening,
      hourlyMm: hours.map(round1),
      final,
    });
  }
  return out;
}

@Injectable()
export class RainService implements OnApplicationBootstrap {
  private readonly log = new Logger('Chuva');
  private failedAt = 0;
  private syncing: Promise<number> | null = null;
  private nowCache: { at: number; value: RainNow | null } | null = null;

  constructor(private readonly prisma: PrismaService) {}

  private get off() {
    return process.env.RAIN_DISABLED === 'true' || process.env.NODE_ENV === 'test';
  }

  /** Na subida, completa a tabela em segundo plano (a primeira vez carrega desde o começo da série). */
  onApplicationBootstrap() {
    if (this.off) return;
    void this.sync().catch(() => undefined);
  }

  @Cron('20 3 * * *', { name: 'rain-days' })
  async daily() {
    if (this.off) return;
    await this.sync().catch(() => undefined);
  }

  /** Completa a tabela de `RAIN_SINCE` até ontem. Devolve quantos dias gravou. Uma carga por vez. */
  sync(): Promise<number> {
    this.syncing ??= this.fill(RAIN_SINCE, addDays(localToday(), -1), true).finally(() => {
      this.syncing = null;
    });
    return this.syncing;
  }

  /** Chuva da última hora e do dia, para o letreiro. Busca a cada 10 min no máximo; sem resposta, nada. */
  async now(): Promise<RainNow | null> {
    if (this.off) return null;
    if (this.nowCache && Date.now() - this.nowCache.at < NOW_TTL_MS) return this.nowCache.value;
    try {
      const r = await this.get('https://api.open-meteo.com/v1/forecast', { past_days: '0', forecast_days: '1' });
      const nowLocal = new Date(Date.now() - 3 * 3_600_000).toISOString().slice(0, 16);
      this.nowCache = { at: Date.now(), value: rainNowOf(r, nowLocal) };
    } catch {
      this.nowCache = { at: Date.now(), value: this.nowCache?.value ?? null };
    }
    return this.nowCache.value;
  }

  /** Chuva no pico (6h–10h e 16h–20h) por dia, em mm, de `from` a `to` (AAAA-MM-DD). Dia sem leitura fica de fora. */
  async peakByDay(from: string, to: string): Promise<Map<string, number>> {
    const rows = await this.days(from, to);
    return new Map(rows.map((r) => [r.date, r.peakMm]));
  }

  /** Os dias gravados no período, buscando antes na fonte o que ainda falta. Hoje fica de fora: está pela metade. */
  async days(from: string, to: string): Promise<RainDayRow[]> {
    if (this.off) return [];
    const yesterday = addDays(localToday(), -1);
    const end = to < yesterday ? to : yesterday;
    if (end < from) return [];
    await this.fill(from, end, false).catch(() => 0);
    return this.read(from, end);
  }

  private async read(from: string, to: string): Promise<(RainDayRow & { fetchedAt: Date })[]> {
    const rows = await this.prisma.rainDay.findMany({
      where: { date: { gte: asDate(from), lte: asDate(to) } },
      orderBy: { date: 'asc' },
    });
    return rows.map((r) => ({
      date: r.date.toISOString().slice(0, 10),
      totalMm: r.totalMm,
      peakMm: r.peakMm,
      morningPeakMm: r.morningPeakMm,
      eveningPeakMm: r.eveningPeakMm,
      hourlyMm: r.hourlyMm,
      final: r.final,
      fetchedAt: r.fetchedAt,
    }));
  }

  /** Busca na fonte e grava os dias que faltam (ou os recentes ainda não finais e já velhos). */
  private async fill(from: string, to: string, loud: boolean): Promise<number> {
    if (to < from) return 0;
    const have = new Map((await this.read(from, to)).map((r) => [r.date, r]));
    const now = Date.now();
    const missing = eachDay(from, to).filter((d) => {
      const hit = have.get(d);
      return !hit || (!hit.final && now - hit.fetchedAt.getTime() > RECENT_TTL_MS);
    });
    if (!missing.length) return 0;
    if (now - this.failedAt < FAIL_BACKOFF_MS) return 0;
    try {
      const today = localToday();
      const first = missing[0]!;
      const last = missing[missing.length - 1]!;
      const archiveEnd = addDays(today, -6);
      const recentStart = addDays(today, -91);
      const fetched = new Map<string, RainDayRow>();
      // A previsão primeiro, o arquivo depois: quando os dois trazem o mesmo dia, vale o arquivo.
      if (last >= recentStart) {
        for (const d of toRainDays(await this.get('https://api.open-meteo.com/v1/forecast', { past_days: '92', forecast_days: '1' }), false)) fetched.set(d.date, d);
      }
      if (first <= archiveEnd) {
        const end = last < archiveEnd ? last : archiveEnd;
        for (const d of toRainDays(await this.get('https://archive-api.open-meteo.com/v1/archive', { start_date: first, end_date: end }), true)) fetched.set(d.date, d);
      }
      const wanted = new Set(missing);
      const rows = [...fetched.values()].filter((d) => wanted.has(d.date) && !(have.get(d.date)?.final && !d.final)).sort((x, y) => x.date.localeCompare(y.date));
      for (const d of rows) {
        const data = { totalMm: d.totalMm, peakMm: d.peakMm, morningPeakMm: d.morningPeakMm, eveningPeakMm: d.eveningPeakMm, hourlyMm: d.hourlyMm, final: d.final, fetchedAt: new Date() };
        await this.prisma.rainDay.upsert({ where: { date: asDate(d.date) }, create: { date: asDate(d.date), ...data }, update: data });
      }
      if (loud && rows.length) this.log.log(`${rows.length} dia(s) de chuva gravados (${rows[0]!.date} a ${rows[rows.length - 1]!.date})`);
      return rows.length;
    } catch (e) {
      this.failedAt = Date.now();
      this.log.warn(`sem leitura de chuva agora (${(e as Error).message.split('\n')[0]}); vale o que já está gravado`);
      throw e;
    }
  }

  private async get(base: string, extra: Record<string, string>): Promise<HourlyResponse> {
    const qs = new URLSearchParams({ latitude: String(LAT), longitude: String(LON), hourly: 'precipitation', timezone: TZ, ...extra });
    const res = await fetch(`${base}?${qs}`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return (await res.json()) as HourlyResponse;
  }
}

const localToday = () => new Date(Date.now() - 3 * 3_600_000).toISOString().slice(0, 10);
const asDate = (iso: string) => new Date(`${iso}T00:00:00Z`);
const addDays = (iso: string, n: number) => new Date(new Date(`${iso}T12:00:00Z`).getTime() + n * DAY_MS).toISOString().slice(0, 10);
function eachDay(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}
