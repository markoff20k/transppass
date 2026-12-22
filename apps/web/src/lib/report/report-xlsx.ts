import ExcelJS from 'exceljs';
import { cellText, generatedLabel, isBadge, stampedName, type ReportSpec, type ReportValue } from './report';
import { brand } from '@/brand/brand';
import { INK, TONE_FILL, logoPng, saveBlob } from './report-brand';

/** ExcelJS quer ARGB sem "#". */
const argb = (hex: string) => `FF${hex.replace('#', '').toUpperCase()}`;
const fill = (hex: string): ExcelJS.Fill => ({ type: 'pattern', pattern: 'solid', fgColor: { argb: argb(hex) } });
const FONT = 'Calibri';

/**
 * A planilha: logo, título, quem gerou e os filtros no topo; os números do topo em
 * cartões; a tabela com cabeçalho grafite, linhas alternadas e filtro do Excel ligado.
 * Os selos viram células coloridas como na tela. Pronta para imprimir: A4 deitado,
 * cabe na largura, cabeçalho da tabela repetido em cada página.
 */
export async function buildXlsx(spec: ReportSpec, at: Date): Promise<void> {
  const wb = new ExcelJS.Workbook();
  wb.creator = spec.author ?? brand.system;
  wb.company = brand.company;
  wb.title = `${spec.title} · ${brand.company}`;
  wb.created = at;

  const ws = wb.addWorksheet(spec.title.slice(0, 31), {
    views: [{ showGridLines: false }],
    pageSetup: { paperSize: 9, orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0, horizontalCentered: true, margins: { left: 0.4, right: 0.4, top: 0.5, bottom: 0.55, header: 0.25, footer: 0.25 } },
    headerFooter: {
      oddFooter: `&L&8&K8C8F8B${brand.system} · ${spec.title} · gerado em ${generatedLabel(at)}&R&8&K8C8F8BPágina &P de &N`,
    },
  });

  // Coluna A é margem estreita; a tabela começa em B.
  const first = 2;
  const last = first + spec.columns.length - 1;
  ws.getColumn(1).width = 2.5;
  spec.columns.forEach((c, i) => {
    ws.getColumn(first + i).width = c.xlsxWidth ?? Math.max(12, c.label.length + 4);
  });
  const span = (row: number) => {
    ws.mergeCells(row, first, row, last);
    return ws.getCell(row, first);
  };

  // Cabeçalho da marca: o logo à esquerda, o grupo e o título à direita.
  const logo = await logoPng();
  const logoId = wb.addImage({ base64: logo.dataUrl, extension: 'png' });
  ws.getRow(1).height = 10;
  ws.getRow(2).height = 26;
  ws.getRow(3).height = 14;
  ws.addImage(logoId, { tl: { col: first - 1, row: 1 }, ext: { width: logo.width * 0.92, height: logo.height * 0.92 }, editAs: 'absolute' });
  const tag = ws.getCell(2, last);
  tag.value = {
    richText: [
      { text: `${spec.section.toUpperCase()}  ·  `, font: { name: FONT, size: 8, bold: true, color: { argb: argb(INK.graphite400) } } },
      { text: 'RELATÓRIO', font: { name: FONT, size: 8, bold: true, color: { argb: argb(INK.brand) } } },
    ],
  };
  tag.alignment = { horizontal: 'right', vertical: 'bottom' };

  // Régua: faixa laranja curta e fio cinza, como no PDF.
  ws.getRow(4).height = 3;
  for (let c = first; c <= last; c++) ws.getCell(4, c).fill = fill(c === first ? INK.brand : INK.graphite200);
  ws.getRow(5).height = 12;

  // Título, descrição e o que está no relatório.
  let r = 6;
  ws.getRow(r).height = 34;
  const title = span(r);
  title.value = spec.title;
  title.font = { name: FONT, size: 24, bold: true, color: { argb: argb(INK.graphite950) } };
  title.alignment = { vertical: 'middle' };
  r++;
  if (spec.description) {
    const d = span(r);
    d.value = spec.description;
    d.font = { name: FONT, size: 10.5, color: { argb: argb(INK.graphite500) } };
    r++;
  }
  const [one, many] = spec.unit;
  const meta = [
    ['Gerado em', generatedLabel(at)],
    ...(spec.author ? [['Por', spec.author]] : []),
    ['Registros', `${spec.rows.length.toLocaleString('pt-BR')} ${spec.rows.length === 1 ? one : many}`],
    ['Filtros', spec.scope?.length ? spec.scope.join(' · ') : 'nenhum: a lista completa'],
  ];
  r++;
  ws.getRow(r).height = 18;
  const m = span(r);
  m.value = {
    richText: meta.flatMap(([label, value], i) => [
      { text: `${i ? '     ' : ''}${label!.toUpperCase()}  `, font: { name: FONT, size: 8, bold: true, color: { argb: argb(INK.graphite400) } } },
      { text: value!, font: { name: FONT, size: 10, color: { argb: argb(INK.graphite800) } } },
    ]),
  };
  m.alignment = { vertical: 'middle' };
  m.border = { top: { style: 'thin', color: { argb: argb(INK.graphite200) } }, bottom: { style: 'thin', color: { argb: argb(INK.graphite200) } } };
  r += 2;

  // Cartões dos números do topo: rótulo, valor e nota, cada um em um bloco de colunas.
  const kpis = spec.kpis ?? [];
  if (kpis.length) {
    // Cada cartão pega colunas até chegar à sua parte da largura total: ficam do mesmo tamanho.
    const widths = spec.columns.map((c) => ws.getColumn(first + spec.columns.indexOf(c)).width ?? 12);
    const total = widths.reduce((a, w) => a + w, 0);
    const ranges: [number, number][] = [];
    let at = 0;
    let acc = 0;
    kpis.forEach((_, i) => {
      const start = at;
      const left = kpis.length - i - 1;
      do acc += widths[at++]!;
      while (at < widths.length - left && acc + widths[at]! / 2 <= (total * (i + 1)) / kpis.length);
      ranges.push([first + start, i === kpis.length - 1 ? last : first + at - 1]);
    });
    kpis.forEach((k, i) => {
      const [c0, c1] = ranges[i]!;
      if (c0 > last) return;
      const rows: [number, ExcelJS.CellValue, Partial<ExcelJS.Font>][] = [
        [r, k.label.toUpperCase(), { size: 8, bold: true, color: { argb: argb(INK.graphite500) } }],
        [r + 1, typeof k.value === 'number' ? k.value : k.value, { size: 20, bold: true, color: { argb: argb(i === 0 ? INK.brand : INK.graphite950) } }],
        [r + 2, k.note ?? '', { size: 9, color: { argb: argb(INK.graphite500) } }],
      ];
      for (const [row, value, font] of rows) {
        if (c1 > c0) ws.mergeCells(row, c0, row, c1);
        const cell = ws.getCell(row, c0);
        cell.value = value;
        cell.font = { name: FONT, ...font };
        cell.alignment = { horizontal: 'left', vertical: 'middle', indent: 1, wrapText: false };
        for (let c = c0; c <= c1; c++) ws.getCell(row, c).fill = fill(INK.graphite50);
      }
      // Respiro branco entre os cartões.
      if (i < kpis.length - 1 && c1 < last) for (let row = r; row <= r + 2; row++) ws.getCell(row, c1).border = { right: { style: 'thick', color: { argb: argb(INK.white) } } };
    });
    ws.getRow(r).height = 20;
    ws.getRow(r + 1).height = 30;
    ws.getRow(r + 2).height = 18;
    r += 4;
  }

  // A tabela.
  const headRow = r;
  const head = ws.getRow(headRow);
  head.height = 24;
  spec.columns.forEach((c, i) => {
    const cell = head.getCell(first + i);
    cell.value = c.label.toUpperCase();
    cell.font = { name: FONT, size: 9, bold: true, color: { argb: argb(INK.white) } };
    cell.fill = fill(INK.graphite800);
    cell.alignment = { horizontal: c.kind === 'badge' ? 'center' : (c.align ?? 'left'), vertical: 'middle', indent: c.kind === 'badge' || c.align === 'right' ? 0 : 1 };
  });

  const line = { style: 'thin' as const, color: { argb: argb(INK.graphite100) } };
  spec.rows.forEach((row, n) => {
    const x = ws.getRow(headRow + 1 + n);
    x.height = 21;
    const zebra = n % 2 === 1;
    spec.columns.forEach((c, i) => {
      const cell = x.getCell(first + i);
      const v: ReportValue = row[c.key];
      cell.border = { bottom: line };
      cell.alignment = { horizontal: c.align ?? 'left', vertical: 'middle', indent: c.align === 'right' ? 0 : 1 };
      if (zebra) cell.fill = fill(INK.graphite50);
      if (c.kind === 'badge') {
        const list = Array.isArray(v) ? v : isBadge(v) ? [v] : [];
        cell.value = list.map((b) => b.text).join(' · ') || '—';
        // Um selo pinta a célula; mais de um fica em texto com a cor do primeiro.
        if (list.length === 1) {
          // Recorte na cor do fundo da linha: a célula pintada vira um selo solto, não uma faixa.
          const cut = { style: 'thick' as const, color: { argb: argb(zebra ? INK.graphite50 : INK.white) } };
          cell.fill = fill(TONE_FILL[list[0]!.tone]);
          cell.font = { name: FONT, size: 9.5, bold: true, color: { argb: argb(INK.white) } };
          cell.border = { top: cut, bottom: cut, left: cut, right: cut };
        } else {
          cell.font = { name: FONT, size: 10, bold: true, color: { argb: argb(list[0] ? TONE_FILL[list[0].tone] : INK.graphite500) } };
        }
        cell.alignment = { horizontal: 'center', vertical: 'middle' };
        return;
      }
      cell.value = typeof v === 'number' ? v : cellText(v);
      const empty = cell.value === '—';
      cell.font = {
        name: FONT,
        size: 10,
        bold: c.kind === 'strong',
        color: { argb: argb(c.kind === 'muted' || empty ? INK.graphite500 : c.kind === 'strong' ? INK.graphite950 : INK.graphite800) },
      };
    });
  });

  const end = headRow + spec.rows.length;
  if (spec.rows.length) ws.autoFilter = { from: { row: headRow, column: first }, to: { row: end, column: last } };
  ws.pageSetup.printTitlesRow = `${headRow}:${headRow}`;
  ws.pageSetup.printArea = `A1:${ws.getColumn(last).letter}${end + 2}`;

  const foot = ws.getCell(end + 2, first);
  ws.mergeCells(end + 2, first, end + 2, last);
  foot.value = `Fim do relatório  ·  ${spec.rows.length.toLocaleString('pt-BR')} ${spec.rows.length === 1 ? one : many}  ·  ${brand.system}`;
  foot.font = { name: FONT, size: 8.5, color: { argb: argb(INK.graphite400) } };
  foot.alignment = { horizontal: 'center' };

  const buf = await wb.xlsx.writeBuffer();
  saveBlob(new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), stampedName(spec.fileName, at, 'xlsx'));
}
