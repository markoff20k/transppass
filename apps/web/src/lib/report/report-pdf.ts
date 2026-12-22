import pdfMake from 'pdfmake/build/pdfmake';
import type { Content, ContentColumns, TDocumentDefinitions, TableCell } from 'pdfmake/interfaces';
import barlow400 from '@fontsource/barlow/files/barlow-latin-400-normal.woff?url';
import barlow600 from '@fontsource/barlow/files/barlow-latin-600-normal.woff?url';
import barlow700 from '@fontsource/barlow/files/barlow-latin-700-normal.woff?url';
import cond600 from '@fontsource/barlow-condensed/files/barlow-condensed-latin-600-normal.woff?url';
import cond700 from '@fontsource/barlow-condensed/files/barlow-condensed-latin-700-normal.woff?url';
import { cellText, generatedLabel, isBadge, stampedName, type ReportBadge, type ReportSpec, type ReportValue } from './report';
import { brand } from '@/brand/brand';
import { INK, MARK_PDF, TONE_FILL, markSvg, saveBlob } from './report-brand';

/** A4 deitado: tabelas de cadastro têm muitas colunas. */
const PAGE_W = 841.89;
const MARGIN_X = 36;
const CONTENT_W = PAGE_W - MARGIN_X * 2;
const BADGE_W = 76;
const BADGE_H = 15;

let fontsReady: Promise<void> | null = null;

/** As fontes do sistema (Barlow) entram no PDF: o relatório tem a mesma cara da tela. */
function loadFonts(): Promise<void> {
  fontsReady ??= (async () => {
    const files = { 'b400.woff': barlow400, 'b600.woff': barlow600, 'b700.woff': barlow700, 'c600.woff': cond600, 'c700.woff': cond700 };
    const vfs: Record<string, string> = {};
    await Promise.all(
      Object.entries(files).map(async ([name, url]) => {
        const buf = new Uint8Array(await (await fetch(url)).arrayBuffer());
        let bin = '';
        for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
        vfs[name] = btoa(bin);
      }),
    );
    pdfMake.vfs = vfs;
    pdfMake.fonts = {
      Barlow: { normal: 'b400.woff', bold: 'b600.woff', italics: 'b400.woff', bolditalics: 'b600.woff' },
      BarlowHeavy: { normal: 'b700.woff', bold: 'b700.woff', italics: 'b700.woff', bolditalics: 'b700.woff' },
      Cond: { normal: 'c600.woff', bold: 'c700.woff', italics: 'c600.woff', bolditalics: 'c700.woff' },
    };
  })().catch((err) => {
    fontsReady = null;
    throw err;
  });
  return fontsReady;
}

/** Selo de cantos de 3 pt, sólido, texto branco centrado: o .tp-badge da tela no papel. */
function badge(b: ReportBadge): Content {
  // `width` vale como coluna de `columns`; o tipo do pdfmake não junta os dois.
  return {
    width: BADGE_W,
    stack: [
      { canvas: [{ type: 'rect', x: 0, y: 0, w: BADGE_W, h: BADGE_H, r: 3, color: TONE_FILL[b.tone] }] },
      {
        columns: [{ width: BADGE_W, text: b.text, alignment: 'center', color: INK.white, bold: true, fontSize: 7.2, characterSpacing: 0.2 }],
        relativePosition: { x: 0, y: -11.6 },
      },
    ],
  } as Content;
}

function cell(v: ReportValue, kind: string | undefined, align: 'left' | 'center' | 'right' | undefined): TableCell {
  if (kind === 'badge' && v && typeof v === 'object') {
    const list = Array.isArray(v) ? v : isBadge(v) ? [v] : [];
    return { columns: list.map(badge), columnGap: 5 } as ContentColumns;
  }
  const text = cellText(v);
  return {
    text,
    alignment: align ?? 'left',
    bold: kind === 'strong',
    color: kind === 'muted' || text === '—' ? INK.graphite500 : kind === 'strong' ? INK.graphite950 : INK.graphite800,
    // Alinha a linha de texto ao meio do selo nas tabelas com selos.
    margin: [0, 2.4, 0, 0],
  };
}

/** A régua do cabeçalho e do rodapé: fio cinza com o começo em laranja. */
function rule(y: number): Content {
  return {
    canvas: [
      { type: 'line', x1: 0, y1: y, x2: CONTENT_W, y2: y, lineWidth: 0.6, lineColor: INK.graphite200 },
      { type: 'line', x1: 0, y1: y, x2: 44, y2: y, lineWidth: 1.6, lineColor: INK.brand },
    ],
  };
}

function kpiCards(spec: ReportSpec): Content | null {
  const kpis = spec.kpis ?? [];
  if (!kpis.length) return null;
  const gap = 10;
  const w = (CONTENT_W - gap * (kpis.length - 1)) / kpis.length;
  const h = 62;
  return {
    margin: [0, 18, 0, 0],
    columnGap: gap,
    columns: kpis.map((k, i) => ({
      width: w,
      stack: [
        { canvas: [{ type: 'rect', x: 0, y: 0, w, h, r: 6, color: INK.graphite50, lineColor: INK.graphite100, lineWidth: 0.6 }] },
        {
          relativePosition: { x: 12, y: -h + 10 },
          stack: [
            { text: k.label.toUpperCase(), fontSize: 6.6, bold: true, color: INK.graphite500, characterSpacing: 0.9 },
            { text: typeof k.value === 'number' ? k.value.toLocaleString('pt-BR') : k.value, font: 'Cond', bold: true, fontSize: 22, color: i === 0 ? INK.brand : INK.graphite950, margin: [0, 1, 0, 0] },
            ...(k.note ? [{ text: k.note, fontSize: 7.2, color: INK.graphite500, margin: [0, -1, 0, 0] as [number, number, number, number] }] : []),
          ],
        },
      ],
    })),
  };
}

function metaStrip(spec: ReportSpec, at: Date): Content {
  const [one, many] = spec.unit;
  const items: [string, string][] = [
    ['Gerado em', generatedLabel(at)],
    ...(spec.author ? [['Por', spec.author] as [string, string]] : []),
    ['Registros', `${spec.rows.length.toLocaleString('pt-BR')} ${spec.rows.length === 1 ? one : many}`],
    ['Filtros', spec.scope?.length ? spec.scope.join(' · ') : 'nenhum: a lista completa'],
  ];
  return {
    margin: [0, 14, 0, 0],
    table: {
      widths: items.map((_, i) => (i === items.length - 1 ? '*' : 'auto')),
      body: [
        items.map(([label, value]) => ({
          stack: [
            { text: label.toUpperCase(), fontSize: 6.4, bold: true, color: INK.graphite400, characterSpacing: 0.9 },
            { text: value, fontSize: 8.8, color: INK.graphite800, margin: [0, 2, 0, 0] },
          ],
        })),
      ],
    },
    layout: {
      hLineWidth: () => 0.6,
      hLineColor: () => INK.graphite200,
      vLineWidth: (i, node) => (i === 0 || i === node.table.widths!.length ? 0 : 0.6),
      vLineColor: () => INK.graphite200,
      paddingLeft: (i) => (i === 0 ? 0 : 14),
      paddingRight: () => 14,
      paddingTop: () => 8,
      paddingBottom: () => 8,
    },
  };
}

export async function buildPdf(spec: ReportSpec, at: Date): Promise<void> {
  await loadFonts();
  // Coluna de selo tem a largura do selo; o resto da linha se divide pelos pesos. A soma
  // (com 8 pt de respiro de cada lado da célula) fecha na largura da página.
  const PAD = 16;
  const fixed = spec.columns.filter((c) => c.kind === 'badge').length * (BADGE_W + PAD);
  const flexWeight = spec.columns.filter((c) => c.kind !== 'badge').reduce((s, c) => s + (c.weight ?? 1), 0);
  const widths = spec.columns.map((c) => (c.kind === 'badge' ? BADGE_W : ((CONTENT_W - fixed) * (c.weight ?? 1)) / flexWeight - PAD));
  const [one, many] = spec.unit;

  const head: TableCell[] = spec.columns.map((c) => ({
    text: c.label.toUpperCase(),
    alignment: c.align ?? 'left',
    color: INK.white,
    bold: true,
    fontSize: 6.8,
    characterSpacing: 0.9,
    margin: [0, 1.5, 0, 1.5],
  }));
  const body: TableCell[][] = spec.rows.map((r) => spec.columns.map((c) => cell(r[c.key], c.kind, c.align)));

  const doc: TDocumentDefinitions = {
    pageSize: 'A4',
    pageOrientation: 'landscape',
    pageMargins: [MARGIN_X, 74, MARGIN_X, 50],
    info: { title: `${spec.title} · ${brand.company}`, author: spec.author ?? brand.system, subject: `${spec.section} · ${spec.title}`, creator: brand.system, producer: brand.system },
    defaultStyle: { font: 'Barlow', fontSize: 8.6, color: INK.graphite800, lineHeight: 1.12 },
    header: () => ({
      margin: [MARGIN_X, 22, MARGIN_X, 0],
      stack: [
        {
          columns: [
            { svg: markSvg(), ...MARK_PDF },
            {
              width: 'auto',
              margin: [7, 1.5, 0, 0],
              stack: [
                { text: brand.wordmark, font: 'Cond', bold: true, fontSize: 13.5, color: INK.graphite900, characterSpacing: 1.3, lineHeight: 0.95 },
                { text: brand.tagline, fontSize: 6.6, color: INK.graphite500, characterSpacing: 0.25 },
              ],
            },
            {
              width: '*',
              alignment: 'right',
              margin: [0, 7, 0, 0],
              text: [
                { text: `${spec.section.toUpperCase()}  ·  `, color: INK.graphite400, bold: true, fontSize: 6.8, characterSpacing: 1 },
                { text: spec.title.toUpperCase(), color: INK.graphite800, bold: true, fontSize: 6.8, characterSpacing: 1 },
              ],
            },
          ],
        },
        { ...(rule(0) as object), margin: [0, 9, 0, 0] } as Content,
      ],
    }),
    footer: (page, count) => ({
      margin: [MARGIN_X, 14, MARGIN_X, 0],
      stack: [
        rule(0),
        {
          margin: [0, 7, 0, 0],
          columns: [
            { text: [{ text: brand.system, bold: true, color: INK.graphite600 }, { text: `  ·  ${spec.title} · gerado em ${generatedLabel(at)}`, color: INK.graphite400 }], fontSize: 7 },
            { text: [{ text: 'Página ', color: INK.graphite400 }, { text: String(page), bold: true, color: INK.graphite800 }, { text: ` de ${count}`, color: INK.graphite400 }], fontSize: 7, alignment: 'right', width: 'auto' },
          ],
        },
      ],
    }),
    content: [
      { text: `${spec.section.toUpperCase()}  ·  RELATÓRIO`, color: INK.brand, bold: true, fontSize: 7.4, characterSpacing: 1.6, margin: [0, 4, 0, 0] },
      { text: spec.title, font: 'Cond', bold: true, fontSize: 30, color: INK.graphite950, margin: [0, 2, 0, 0], lineHeight: 1 },
      ...(spec.description ? [{ text: spec.description, fontSize: 9.6, color: INK.graphite500, margin: [0, 3, 0, 0] } as Content] : []),
      metaStrip(spec, at),
      ...([kpiCards(spec)].filter(Boolean) as Content[]),
      {
        margin: [0, 22, 0, 8],
        columns: [
          { text: spec.tableTitle ?? spec.title, font: 'Cond', bold: true, fontSize: 13, color: INK.graphite900 },
          { text: `${spec.rows.length.toLocaleString('pt-BR')} ${spec.rows.length === 1 ? one : many}`, alignment: 'right', fontSize: 8, color: INK.graphite500, margin: [0, 4, 0, 0] },
        ],
      },
      spec.rows.length
        ? {
            table: { headerRows: 1, dontBreakRows: true, widths, body: [head, ...body] },
            layout: {
              hLineWidth: (i, node) => (i <= 1 || i === node.table.body.length ? 0 : 0.5),
              hLineColor: () => INK.graphite100,
              vLineWidth: () => 0,
              paddingLeft: () => 8,
              paddingRight: () => 8,
              paddingTop: (i) => (i === 0 ? 7 : 6),
              paddingBottom: (i) => (i === 0 ? 7 : 6),
              fillColor: (row) => (row === 0 ? INK.graphite800 : row % 2 === 0 ? INK.graphite50 : null),
            },
          }
        : { text: 'Nenhum registro com esses filtros.', color: INK.graphite500, italics: true, margin: [0, 6, 0, 0] },
      { text: `Fim do relatório  ·  ${spec.rows.length.toLocaleString('pt-BR')} ${spec.rows.length === 1 ? one : many}`, alignment: 'center', fontSize: 7, color: INK.graphite400, characterSpacing: 0.6, margin: [0, 16, 0, 0] },
    ],
  };

  const blob = await new Promise<Blob>((resolve) => pdfMake.createPdf(doc).getBlob(resolve));
  saveBlob(blob, stampedName(spec.fileName, at, 'pdf'));
}
