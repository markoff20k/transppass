import { FOUND_GROUPS_BY_SYSTEM, type FoundDefectOptions } from '@app/shared';
import type { PrismaService } from '../prisma/prisma.service';

/**
 * Defeito constatado pela tabela da Transppass (transppass_codes, CONSTATADO): a lista que o Líder
 * vê ao concluir um serviço, na Garagem (caixinha L) e na OS. Os mais vistos nas fichas do sistema
 * legado primeiro.
 */

/** Palavras que a tabela da Transppass traz sem acento (ou com erro de digitação). */
const FOUND_WORDS: Record<string, string> = {
  nao: 'não', gas: 'gás', fixacoes: 'fixações', direcao: 'direção', injecao: 'injeção', oleo: 'óleo', valvula: 'válvula', valvulas: 'válvulas',
  eletrica: 'elétrica', eletrico: 'elétrico', eletricos: 'elétricos', tubulacoes: 'tubulações', condesadores: 'condensadores',
  polen: 'pólen', polem: 'pólen', magnetica: 'magnética', fusiveis: 'fusíveis', pressao: 'pressão', suspensao: 'suspensão',
  transmissao: 'transmissão', combustivel: 'combustível', admissa: 'admissão', admissao: 'admissão', retencao: 'retenção',
  rapida: 'rápida', lubrificacao: 'lubrificação', manutencao: 'manutenção', servico: 'serviço', servicos: 'serviços',
  embreagem: 'embreagem', cambio: 'câmbio', diferencial: 'diferencial', mecanica: 'mecânica', hidraulico: 'hidráulico',
  hidraulica: 'hidráulica', pneumatico: 'pneumático', pneumatica: 'pneumática', radiador: 'radiador', agua: 'água',
  borracharia: 'borracharia', camara: 'câmara', camaras: 'câmaras', bateria: 'bateria', baterias: 'baterias',
  catraca: 'catraca', tacografo: 'tacógrafo', velocimetro: 'velocímetro', painel: 'painel', iluminacao: 'iluminação',
  ignicao: 'ignição', partida: 'partida', regulagem: 'regulagem', funilaria: 'funilaria', vidracaria: 'vidraçaria',
};

/** "CORREIA DO AR CONDICIONADO" → "Correia do ar condicionado" (a tabela vem toda em maiúsculas e sem acento). */
export function foundLabel(description: string): string {
  const lower = description
    .trim()
    .toLowerCase()
    .replace(/[a-zç]+/g, (w) => FOUND_WORDS[w] ?? w)
    .replace(/\ba\/c\b/g, 'A/C');
  return lower.charAt(0).toUpperCase() + lower.slice(1);
}

const MAX_TOP = 6;
const TTL_MS = 5 * 60_000;
const cache = new Map<string, { at: number; value: FoundDefectOptions }>();

/** Só para os testes: cada um parte sem a lista guardada do anterior. */
export const clearFoundDefectsCache = () => cache.clear();

/**
 * Os defeitos constatados de um sistema: os mais vistos nas fichas (até 6, sem o código geral do
 * grupo "xx00" nem o "serviço reprogramado" "xx98") e o grupo inteiro (o que "Outro" abre).
 */
export async function loadFoundDefects(prisma: PrismaService, systemCode: string): Promise<FoundDefectOptions> {
  const cached = cache.get(systemCode);
  if (cached && Date.now() - cached.at < TTL_MS) return cached.value;
  const prefixes = [...(FOUND_GROUPS_BY_SYSTEM[systemCode] ?? [])];
  if (!prefixes.length) return { top: [], all: [] };
  const [codes, counts] = await Promise.all([
    prisma.transppassCode.findMany({
      where: { kind: 'CONSTATADO', OR: prefixes.map((p) => ({ code: { startsWith: p } })) },
      select: { code: true, description: true },
      orderBy: { code: 'asc' },
    }),
    prisma.$queryRaw<{ code: string; n: number }[]>`
      SELECT "foundCode" AS code, count(*)::int AS n FROM maintenance_records
      WHERE left("foundCode", 2) = ANY(${prefixes}) GROUP BY 1`,
  ]);
  const freq = new Map(counts.map((c) => [c.code, c.n]));
  const usable = codes.filter((c) => !c.code.endsWith('98'));
  const option = (c: { code: string; description: string }) => ({ code: c.code, name: foundLabel(c.description) });
  const specific = usable.filter((c) => !c.code.endsWith('00'));
  const top = [...specific]
    .sort((a, b) => (freq.get(b.code) ?? 0) - (freq.get(a.code) ?? 0) || a.code.localeCompare(b.code))
    .slice(0, MAX_TOP)
    .map(option);
  const value = { top, all: [...specific.map(option), ...usable.filter((c) => c.code.endsWith('00')).map(option)] };
  cache.set(systemCode, { at: Date.now(), value });
  return value;
}
