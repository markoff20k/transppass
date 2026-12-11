/**
 * Carrega a lentidão da CET (arquivos AAAA-MM-DD.json, um por dia, com as 48
 * leituras de 30 min) na tabela traffic_readings. Idempotente: leitura que já
 * está no banco é pulada.
 *
 *   node scripts/with-env.cjs ts-node prisma/load-traffic.ts <pasta dos dias> [--dry]
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PrismaClient, Prisma } from '@prisma/client';

const REGIONS = ['centro', 'leste', 'norte', 'oeste', 'sul', 'cidadeToda', 'totalPrincipal', 'totalLocal'] as const;

async function main() {
  const dir = process.argv[2];
  const dry = process.argv.includes('--dry');
  if (!dir) throw new Error('Informe a pasta com os arquivos AAAA-MM-DD.json.');

  const rows: Prisma.TrafficReadingCreateManyInput[] = [];
  const files = readdirSync(dir).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
  for (const file of files) {
    const date = new Date(`${file.slice(0, 10)}T00:00:00Z`);
    const readings = JSON.parse(readFileSync(join(dir, file), 'utf8')) as Record<string, unknown>[];
    for (const r of readings) {
      const slot = String(r.fechamento ?? '');
      if (!/^\d{2}:\d{2}$/.test(slot)) continue;
      const values = REGIONS.map((k) => Number(r[k]));
      if (values.some((v) => !Number.isInteger(v))) continue;
      rows.push({
        date,
        slot,
        ...Object.fromEntries(REGIONS.map((k, i) => [k, values[i]])),
        periodId: Number.isInteger(r.idPeriodo) ? (r.idPeriodo as number) : null,
      } as Prisma.TrafficReadingCreateManyInput);
    }
  }
  console.log(`${files.length} dias, ${rows.length} leituras lidas.`);
  if (dry) return;

  const prisma = new PrismaClient();
  try {
    let created = 0;
    for (let i = 0; i < rows.length; i += 2000) {
      const r = await prisma.trafficReading.createMany({ data: rows.slice(i, i + 2000), skipDuplicates: true });
      created += r.count;
    }
    const total = await prisma.trafficReading.count();
    console.log(`${created} leituras novas; ${total} na tabela.`);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
