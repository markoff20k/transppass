import type { TableFilters } from '@/lib/table-filters';

/**
 * Relatório exportado de uma tabela: o mesmo conteúdo vira PDF (pdfmake) e Excel
 * (exceljs), com o logo e a paleta da Transppass. As duas bibliotecas são pesadas,
 * então só carregam no clique (import dinâmico); a tela não fica mais lenta.
 *
 * A tela monta o `ReportSpec` com o que está na tabela agora: filtros e ordem
 * aplicados, todas as páginas (o paginador não corta o relatório).
 */

export type ReportTone = 'success' | 'warning' | 'danger' | 'pending' | 'info' | 'brand' | 'neutral';

/** Selo (como o .tp-badge da tela): texto curto com o tom do estado. */
export interface ReportBadge {
  text: string;
  tone: ReportTone;
}

export type ReportValue = string | number | null | undefined | ReportBadge | ReportBadge[];

export interface ReportColumn<K extends string = string> {
  key: K;
  label: string;
  /** Peso relativo da largura no PDF (padrão 1). */
  weight?: number;
  /** Largura no Excel, em caracteres. */
  xlsxWidth?: number;
  align?: 'left' | 'center' | 'right';
  /** strong: primeira coluna em negrito; muted: cinza; badge: selos. */
  kind?: 'text' | 'strong' | 'muted' | 'badge';
}

export interface ReportKpi {
  label: string;
  value: string | number;
  note?: string;
}

export interface ReportSpec<K extends string = string> {
  /** Grupo do menu ("Cadastros"): sobrescrito em laranja acima do título. */
  section: string;
  title: string;
  description?: string;
  /** Quem gerou: entra no cabeçalho e nas propriedades do arquivo. */
  author?: string;
  /** Filtros e escolhas aplicados, já em texto ("perfil: Administrador"). */
  scope?: string[];
  kpis?: ReportKpi[];
  /** Título da tabela, quando não é o do relatório ("Contas"). */
  tableTitle?: string;
  columns: ReportColumn<K>[];
  rows: Record<K, ReportValue>[];
  /** Nome da unidade contada ("conta", "contas") para o rodapé da tabela. */
  unit: [singular: string, plural: string];
  /** Base do nome do arquivo, sem extensão nem data. */
  fileName: string;
}

export type ReportFormat = 'pdf' | 'xlsx';

/**
 * Baixa a parte pesada no clique. Quando o sistema é atualizado com a tela
 * aberta, a parte que esta tela conhece não existe mais no servidor (o nome do
 * arquivo muda a cada versão): só recarregando a página. O aviso diz isso, no
 * lugar do erro cru do navegador.
 */
async function loadPart<T>(load: () => Promise<T>): Promise<T> {
  try {
    return await load();
  } catch {
    throw new Error(
      navigator.onLine
        ? 'O sistema foi atualizado com esta tela aberta. Atualize a página (F5) e gere o arquivo de novo.'
        : 'Sem conexão com o servidor. Confira a rede e tente novamente.',
    );
  }
}

export async function exportReport(format: ReportFormat, spec: ReportSpec): Promise<void> {
  const generatedAt = new Date();
  if (format === 'pdf') {
    const { buildPdf } = await loadPart(() => import('./report-pdf'));
    await buildPdf(spec, generatedAt);
  } else {
    const { buildXlsx } = await loadPart(() => import('./report-xlsx'));
    await buildXlsx(spec, generatedAt);
  }
}

/** Os filtros ligados da tabela em texto, na ordem das colunas. */
export function describeFilters<T>(filters: TableFilters<T>): string[] {
  const out: string[] = [];
  for (const col of filters.cols) {
    const v = filters.values[col.key];
    if (!v || col.kind === 'none') continue;
    out.push(col.kind === 'select' ? `${col.label}: ${v}` : `${col.label} contém "${v}"`);
  }
  return out;
}

export const isBadge = (v: ReportValue): v is ReportBadge => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Texto plano de uma célula (selos separados por " · "). */
export function cellText(v: ReportValue): string {
  if (v === null || v === undefined || v === '') return '—';
  if (Array.isArray(v)) return v.map((b) => b.text).join(' · ');
  if (isBadge(v)) return v.text;
  return typeof v === 'number' ? v.toLocaleString('pt-BR') : v;
}

/** "usuarios-2026-11-30-1458" — ordena por data na pasta de downloads. */
export function stampedName(base: string, at: Date, ext: string): string {
  const p = new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(at)
    .reduce<Record<string, string>>((acc, x) => ({ ...acc, [x.type]: x.value }), {});
  return `${base}-${p.year}-${p.month}-${p.day}-${p.hour}${p.minute}.${ext}`;
}

/** "30/11/2026 às 14:58" no horário de Brasília. */
export function generatedLabel(at: Date): string {
  const d = at.toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });
  const t = at.toLocaleTimeString('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit' });
  return `${d} às ${t}`;
}
