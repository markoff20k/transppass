import { Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';

/**
 * Lentidão do trânsito de São Paulo, da CET (base CET-Waze, pública e sem chave), gravada na
 * tabela `traffic_readings`: uma linha a cada 30 min, com os km de lentidão por região. Nada do
 * sistema sai daqui: o pedido leva só a data. A tabela é preenchida na subida da API (dias que
 * faltam desde o começo da série), a cada 30 min (o dia de hoje, conforme a CET publica) e às
 * 3h40 (fecha o dia anterior). A CET costuma responder erro e acertar na nova tentativa; se não
 * responder, vale o que já está gravado e o dia entra na próxima rodada.
 */
const URL =
  'https://webforms.cetsp.com.br/TransitoAgoraDetalhes/proxy.ashx?path=api/WazeDadosLentidao/IndiceLentidaoCidadeTodaPorRegiaoDeUmaDataAsync';
const DAY_MS = 86_400_000;
const TIMEOUT_MS = 90_000;
const TRIES = 4;
/** Depois de tantos dias seguidos sem resposta, a rodada para e fica para a próxima. */
const MAX_FAILS_IN_A_ROW = 5;
/** Dia com menos leituras que isso (de 48) é pedido de novo enquanto for recente. */
const FULL_DAY = 48;
const RECENT_DAYS = 3;
/** Começo da série: o primeiro dia da remessa de dados da frota. */
export const TRAFFIC_SINCE = '2024-01-01';

const REGIONS = ['centro', 'leste', 'norte', 'oeste', 'sul', 'cidadeToda', 'totalPrincipal', 'totalLocal'] as const;

/** Converte a resposta da CET de um dia em linhas da tabela. Leitura sem horário ou com valor não inteiro fica de fora. */
export function toTrafficRows(day: string, body: unknown): Prisma.TrafficReadingCreateManyInput[] {
  if (!Array.isArray(body)) return [];
  const date = asDate(day);
  const out: Prisma.TrafficReadingCreateManyInput[] = [];
  const seen = new Set<string>();
  for (const raw of body as Record<string, unknown>[]) {
    const slot = String(raw?.fechamento ?? '');
    if (!/^\d{2}:\d{2}$/.test(slot) || seen.has(slot)) continue;
    const values = REGIONS.map((k) => (raw[k] === null || raw[k] === undefined || raw[k] === '' ? NaN : Number(raw[k])));
    if (values.some((v) => !Number.isInteger(v))) continue;
    seen.add(slot);
    const [centro, leste, norte, oeste, sul, cidadeToda, totalPrincipal, totalLocal] = values as number[];
    out.push({
      date,
      slot,
      centro: centro!,
      leste: leste!,
      norte: norte!,
      oeste: oeste!,
      sul: sul!,
      cidadeToda: cidadeToda!,
      totalPrincipal: totalPrincipal!,
      totalLocal: totalLocal!,
      periodId: Number.isInteger(raw.idPeriodo) ? (raw.idPeriodo as number) : null,
    });
  }
  return out;
}

@Injectable()
export class TrafficService implements OnApplicationBootstrap {
  private readonly log = new Logger('Trânsito');
  private running: Promise<number> | null = null;

  constructor(private readonly prisma: PrismaService) {}

  private get off() {
    return process.env.TRAFFIC_DISABLED === 'true' || process.env.NODE_ENV === 'test';
  }

  /** Na subida, completa a tabela em segundo plano. */
  onApplicationBootstrap() {
    if (this.off) return;
    void this.sync().catch(() => undefined);
  }

  /** Hoje, conforme a CET publica as leituras de 30 min. */
  @Cron('5,35 * * * *', { name: 'traffic-today' })
  async today() {
    if (this.off || this.running) return;
    await this.fetchDay(localToday(), false).catch(() => undefined);
  }

  /** Fecha o dia anterior e recupera o que faltou. */
  @Cron('40 3 * * *', { name: 'traffic-days' })
  async daily() {
    if (this.off) return;
    await this.sync().catch(() => undefined);
  }

  /**
   * A leitura mais recente de hoje e o normal daquele horário: mediana do mesmo horário nos mesmos
   * tipos de dia (útil, sábado, domingo) das últimas 8 semanas. Sem leitura hoje, nada.
   */
  async latest(): Promise<TrafficNow | null> {
    if (this.off) return null;
    const today = localToday();
    const last = await this.prisma.trafficReading.findFirst({ where: { date: asDate(today) }, orderBy: { slot: 'desc' } });
    if (!last) return null;
    const kind = dayKind(today);
    const past = await this.prisma.trafficReading.findMany({
      where: { slot: last.slot, date: { gte: asDate(addDays(today, -56)), lt: asDate(today) } },
      select: { date: true, oeste: true, cidadeToda: true },
    });
    const same = past.filter((p) => dayKind(p.date.toISOString().slice(0, 10)) === kind);
    return {
      slot: last.slot,
      oeste: last.oeste,
      cidadeToda: last.cidadeToda,
      normalOeste: same.length >= 3 ? median(same.map((p) => p.oeste)) : null,
      normalCidade: same.length >= 3 ? median(same.map((p) => p.cidadeToda)) : null,
    };
  }

  /**
   * Lentidão da Zona Oeste no pico por dia (km), de `from` a `to` (AAAA-MM-DD): média das leituras
   * das 6h às 9h30 e das 16h às 19h30, como no estudo. Dia sem as duas janelas fica de fora.
   */
  async oestePeakByDay(from: string, to: string): Promise<Map<string, number>> {
    const rows = await this.prisma.$queryRaw<{ d: string; km: number }[]>`
      SELECT to_char(date, 'YYYY-MM-DD') AS d,
             (avg(oeste) FILTER (WHERE slot BETWEEN '06:00' AND '09:30') + avg(oeste) FILTER (WHERE slot BETWEEN '16:00' AND '19:30'))::float / 2 AS km
      FROM traffic_readings
      WHERE date BETWEEN ${from}::date AND ${to}::date
      GROUP BY date
      HAVING count(*) FILTER (WHERE slot BETWEEN '06:00' AND '09:30') >= 4 AND count(*) FILTER (WHERE slot BETWEEN '16:00' AND '19:30') >= 4`;
    return new Map(rows.map((r) => [r.d, Number(r.km)]));
  }

  /** Busca os dias que faltam de `TRAFFIC_SINCE` até hoje. Devolve quantas leituras gravou. Uma rodada por vez. */
  sync(): Promise<number> {
    this.running ??= this.fill().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async fill(): Promise<number> {
    const today = localToday();
    const counts = await this.prisma.trafficReading.groupBy({
      by: ['date'],
      where: { date: { gte: asDate(TRAFFIC_SINCE) } },
      _count: { _all: true },
    });
    const have = new Map(counts.map((c) => [c.date.toISOString().slice(0, 10), c._count._all]));
    const recent = addDays(today, -RECENT_DAYS);
    const missing = eachDay(TRAFFIC_SINCE, today).filter((d) => {
      const n = have.get(d) ?? 0;
      return n === 0 || (n < FULL_DAY && d >= recent);
    });
    if (!missing.length) return 0;
    let saved = 0;
    let fails = 0;
    for (const day of missing) {
      const n = await this.fetchDay(day, true).catch(() => null);
      if (n === null) {
        if (++fails >= MAX_FAILS_IN_A_ROW) {
          this.log.warn(`CET sem resposta em ${fails} dias seguidos; o resto fica para a próxima rodada`);
          break;
        }
        continue;
      }
      fails = 0;
      saved += n;
    }
    if (saved) this.log.log(`${saved} leitura(s) de trânsito gravadas ou atualizadas (${missing.length} dia(s) pedidos)`);
    return saved;
  }

  /** Pede um dia à CET (com novas tentativas) e grava as leituras que ainda não estão na tabela. */
  private async fetchDay(day: string, quiet: boolean): Promise<number> {
    let last: unknown;
    for (let t = 0; t < TRIES; t++) {
      try {
        const res = await fetch(URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ data: day }),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const body = (await res.json()) as unknown;
        if (!Array.isArray(body)) throw new Error('resposta fora do formato');
        const rows = toTrafficRows(day, body);
        if (!rows.length) return 0;
        // Dia recente ainda pode ser revisto pela CET: regrava as leituras que vieram.
        if (day >= addDays(localToday(), -RECENT_DAYS)) {
          const [, r] = await this.prisma.$transaction([
            this.prisma.trafficReading.deleteMany({ where: { date: asDate(day), slot: { in: rows.map((x) => x.slot) } } }),
            this.prisma.trafficReading.createMany({ data: rows }),
          ]);
          return r.count;
        }
        const r = await this.prisma.trafficReading.createMany({ data: rows, skipDuplicates: true });
        return r.count;
      } catch (e) {
        last = e;
        await sleep(3_000 * (t + 1));
      }
    }
    if (!quiet) this.log.warn(`sem leitura de trânsito de ${day} agora (${(last as Error)?.message ?? last}); vale o que já está gravado`);
    throw last;
  }
}

export interface TrafficNow {
  /** "HH:MM" da leitura. */
  slot: string;
  oeste: number;
  cidadeToda: number;
  normalOeste: number | null;
  normalCidade: number | null;
}

const dayKind = (iso: string) => {
  const w = new Date(`${iso}T12:00:00Z`).getUTCDay();
  return w === 0 ? 'dom' : w === 6 ? 'sab' : 'util';
};
const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const localToday = () => new Date(Date.now() - 3 * 3_600_000).toISOString().slice(0, 10);
const asDate = (iso: string) => new Date(`${iso}T00:00:00Z`);
const addDays = (iso: string, n: number) => new Date(new Date(`${iso}T12:00:00Z`).getTime() + n * DAY_MS).toISOString().slice(0, 10);
function eachDay(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}
