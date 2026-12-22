import { brand } from '@/brand/brand';
import { CSC_CHEVRON_AT, CSC_CHEVRON_DOWN, CSC_CHEVRON_UP, CSC_TEAL, CSC_TEAL_LIGHT, CSC_VIEWBOX } from '@/brand/csc-symbol';
import { MARK_PATH, ORANGE } from '@/components/brand/transppass-logo';
import type { ReportTone } from './report';

/** Paleta do relatório: a do design kit em hex (PDF e Excel não leem variáveis CSS). */
export const INK = {
  brand: brand.color,
  graphite950: '#161716',
  graphite900: '#232423',
  graphite800: '#333433',
  graphite600: '#575957',
  graphite500: '#6c6f6b',
  graphite400: '#8c8f8b',
  graphite200: '#d6d8d5',
  graphite100: '#ebecea',
  graphite75: '#f1f2f1',
  graphite50: '#f6f7f6',
  white: '#ffffff',
};

/** Selo sólido com texto branco, como o .tp-badge da tela. */
export const TONE_FILL: Record<ReportTone, string> = {
  success: '#1c9e60',
  warning: '#c4710b',
  danger: '#cf2727',
  // Roxo de "pede ação" (atrasada, vencida): o --color-pending-solid do kit.
  pending: '#4c1d95',
  info: '#2563eb', // azul de "Em execução" (blue-600), o mesmo da tela
  brand: brand.colorSolid,
  neutral: '#8c8f8b',
};

/** Largura e altura do símbolo no cabeçalho do PDF (as setas do Grupo CSC são mais largas que altas). */
export const MARK_PDF = brand.id === 'csc' ? { width: 31, height: 25 } : { width: 19, height: 25 };
/** Proporção largura ÷ altura do símbolo. */
const MARK_RATIO = brand.id === 'csc' ? 50 / 40 : 130 / 172;

/** O símbolo da marca em SVG, com o grafite escolhido (escuro no papel). */
export function markSvg(graphite = INK.graphite800): string {
  if (brand.id === 'csc') {
    const arrows = CSC_CHEVRON_AT.map((at) => `<g transform="${at}"><path d="${CSC_CHEVRON_DOWN}" stroke="${CSC_TEAL_LIGHT}"/><path d="${CSC_CHEVRON_UP}" stroke="${CSC_TEAL}"/></g>`).join('');
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${CSC_VIEWBOX}" fill="none" stroke-width="9" stroke-linecap="round">${arrows}</svg>`;
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="70 48 130 172"><circle cx="118" cy="72" r="18.5" fill="${ORANGE}"/><path fill="${graphite}" d="${MARK_PATH}"/></svg>`;
}

/**
 * O logo inteiro (símbolo, nome e assinatura da marca) em PNG, para o
 * Excel, que não aceita vetor. Desenhado em 4× com as fontes que a tela já carregou.
 */
export async function logoPng(): Promise<{ dataUrl: string; width: number; height: number }> {
  const scale = 4;
  const w = 190;
  const h = 44;
  const canvas = document.createElement('canvas');
  canvas.width = w * scale;
  canvas.height = h * scale;
  const ctx = canvas.getContext('2d')!;
  ctx.scale(scale, scale);

  const img = new Image();
  img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(markSvg())}`;
  await img.decode();
  const markH = brand.id === 'csc' ? 30 : 40;
  const markW = brand.id === 'csc' ? markH * MARK_RATIO : (markH * 130) / 172;
  ctx.drawImage(img, 0, (h - markH) / 2, markW, markH);

  await document.fonts.load('700 20px "Barlow Condensed"').catch(() => undefined);
  await document.fonts.load('500 9px "Barlow"').catch(() => undefined);
  ctx.fillStyle = INK.graphite900;
  ctx.font = '700 21px "Barlow Condensed", "Arial Narrow", sans-serif';
  ctx.textBaseline = 'alphabetic';
  // Espaçamento entre letras do wordmark, como no cabeçalho do sistema.
  if ('letterSpacing' in ctx) (ctx as CanvasRenderingContext2D & { letterSpacing: string }).letterSpacing = '1.2px';
  ctx.fillText(brand.wordmark, markW + 9, 24);
  ctx.fillStyle = INK.graphite500;
  ctx.font = '500 9.5px "Barlow", Arial, sans-serif';
  if ('letterSpacing' in ctx) (ctx as CanvasRenderingContext2D & { letterSpacing: string }).letterSpacing = '0.3px';
  ctx.fillText(brand.tagline, markW + 9.5, 36);

  return { dataUrl: canvas.toDataURL('image/png'), width: w, height: h };
}

/** Dispara o download no navegador. */
export function saveBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
