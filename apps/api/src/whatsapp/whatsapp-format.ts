import { blockNameOf } from '../ia/answer-blocks';

/**
 * A resposta da ia.Transppass em texto de WhatsApp.
 *
 * A resposta do chat vem com blocos cercados por três crases (numeros, barras, serie, simulacao,
 * tabela, grafico, passo, perguntas), que a tela desenha. O WhatsApp não tem tabela nem gráfico:
 * aqui cada bloco vira linhas curtas de texto, o negrito passa a um asterisco só e a resposta é
 * cortada em mensagens que cabem no limite do WhatsApp. Função pura: não consulta nada.
 */

/** O limite do corpo de uma mensagem de texto na Cloud API é 4.096 caracteres; fica uma folga. */
export const WHATSAPP_TEXT_LIMIT = 4000;
/** Quantas linhas de uma tabela vão para o WhatsApp; o resto fica na Mesa de análise. */
export const WHATSAPP_TABLE_ROWS = 10;
/** A rota da Mesa de análise no web. */
export const MESA_ROUTE = '/mesa-de-analise';

export interface WhatsappFormatOptions {
  /** URL pública do web (sem a rota), para o link da Mesa de análise. Sem ela, a frase sai sem link. */
  webUrl?: string | null;
  /** Limite de caracteres por mensagem (padrão: WHATSAPP_TEXT_LIMIT). */
  limit?: number;
}

const FENCE = '```';

const fold = (s: string) => s.trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

/** "rótulo: valor" de uma linha de cabeçalho de bloco (titulo, legenda, meta, unidade, tipo, serie, nota, base, colunas). */
function headerOf(line: string): { key: string; value: string } | null {
  const m = /^\s*([A-Za-zÀ-ÿ]+)\s*:\s*(.*)$/.exec(line);
  if (!m || line.includes('|')) return null;
  return { key: fold(m[1] as string), value: (m[2] as string).trim() };
}

const cellsOf = (line: string) => line.split('|').map((c) => c.trim());

/** Asterisco dentro de um trecho que vai em negrito quebraria o negrito do WhatsApp. */
const plain = (s: string) => s.replace(/[*`]/g, '').replace(/\s+/g, ' ').trim();
const bold = (s: string) => (plain(s) ? `*${plain(s)}*` : '');
const isEmptyCell = (s: string) => s === '' || s === '—' || s === '-';

/** Número no padrão brasileiro ("1.234,5", "−3", "93,4%") para comparar; null quando não é número. */
export function parseBrNumber(raw: string): number | null {
  const s = raw.replace(/−/g, '-').replace(/[^\d.,-]/g, '');
  if (!/\d/.test(s)) return null;
  const n = Number(s.replace(/\./g, '').replace(',', '.'));
  return Number.isFinite(n) ? n : null;
}

/** O valor com a unidade do gráfico: "93,4%", "R$ 1.200", "3.888 km". */
function withUnit(value: string, unit: string): string {
  const v = plain(value);
  if (!unit || v.includes(unit)) return v;
  if (unit === '%') return `${v}%`;
  if (/^r\$$/i.test(unit)) return `R$ ${v}`;
  return `${v} ${unit}`;
}

// --- Texto fora dos blocos ---------------------------------------------------------

/** Markdown do chat → marcação do WhatsApp: negrito com um asterisco, sem título nem link em markdown. */
export function proseToWhatsapp(text: string): string {
  return text
    .split('\n')
    .map((line) => {
      let l = line.replace(/\s+$/, '');
      const heading = /^\s*#{1,6}\s+(.*)$/.exec(l);
      if (heading) return bold(heading[1] as string);
      l = l.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '$1: $2');
      l = l.replace(/\*\*([^*\n]+?)\*\*/g, (_m, inner: string) => `*${inner.trim()}*`);
      l = l.replace(/__([^_\n]+?)__/g, (_m, inner: string) => `*${inner.trim()}*`);
      // Sobra de marcação aberta sem par e crases soltas não vão para a pessoa.
      l = l.replace(/\*\*/g, '').replace(/`/g, '');
      l = l.replace(/^(\s*)[•*]\s+/, '$1- ');
      return l;
    })
    .join('\n');
}

// --- Blocos ----------------------------------------------------------------------

function numeros(body: string[]): string {
  return body
    .filter((l) => l.includes('|'))
    .map((l) => {
      const [label = '', value = '', change = ''] = cellsOf(l);
      if (!label && !value) return '';
      return `${plain(label)}: ${bold(value)}${change && !isEmptyCell(change) ? ` (${plain(change)})` : ''}`;
    })
    .filter(Boolean)
    .join('\n');
}

/** barras e simulacao: "rótulo | valor | anterior | variação | tom". */
function barras(body: string[]): string {
  const out: string[] = [];
  let base = '';
  for (const l of body) {
    const h = headerOf(l);
    if (h) {
      if (h.key === 'titulo' && h.value) out.unshift(bold(h.value));
      else if (h.key === 'base' && h.value) base = `Base: ${plain(h.value)}`;
      // A legenda explica as duas cores das barras da tela: no texto, o "antes" já vai escrito na linha.
      continue;
    }
    if (!l.includes('|')) continue;
    const [label = '', value = '', before = '', change = ''] = cellsOf(l);
    if (!label && !value) continue;
    const extras: string[] = [];
    if (!isEmptyCell(before)) extras.push(/^antes\b/i.test(before) ? plain(before) : `antes ${plain(before)}`);
    if (!isEmptyCell(change)) extras.push(plain(change));
    out.push(`- ${plain(label)}: ${bold(value)}${extras.length ? ` (${extras.join(', ')})` : ''}`);
  }
  if (base) out.push(base);
  return out.join('\n');
}

/** grafico e serie: o título, o último valor, o menor e o maior com o rótulo de cada um, e a meta. */
function grafico(body: string[]): string {
  let title = '';
  let unit = '';
  let target = '';
  let series = '';
  let note = '';
  const points: { label: string; value: string; n: number }[] = [];
  for (const l of body) {
    const h = headerOf(l);
    if (h) {
      if (h.key === 'titulo') title = h.value;
      else if (h.key === 'unidade') unit = h.value;
      else if (h.key === 'meta') target = h.value;
      else if (h.key === 'serie') series = h.value;
      else if (h.key === 'nota') note = h.value;
      continue;
    }
    if (!l.includes('|')) continue;
    const [label = '', value = ''] = cellsOf(l);
    const n = parseBrNumber(value);
    // Ponto sem número não é dado (dia sem dado fica sem ponto, nunca zero).
    if (label && n !== null) points.push({ label: plain(label), value, n });
  }
  const out: string[] = [];
  const head = [plain(title), plain(series)].filter(Boolean).join(' · ');
  if (head) out.push(`*${head}*`);
  if (points.length) {
    const last = points[points.length - 1] as (typeof points)[number];
    const first = points[0] as (typeof points)[number];
    // No empate fica o ponto mais recente.
    const min = points.reduce((a, b) => (b.n <= a.n ? b : a));
    const max = points.reduce((a, b) => (b.n >= a.n ? b : a));
    if (points.length > 1) out.push(`De ${first.label} a ${last.label}`);
    out.push(`Último: ${bold(withUnit(last.value, unit))} (${last.label})`);
    if (points.length > 1) {
      out.push(`Menor: ${withUnit(min.value, unit)} (${min.label})`);
      out.push(`Maior: ${withUnit(max.value, unit)} (${max.label})`);
    }
  }
  if (target) out.push(`Meta: ${withUnit(target, unit)}`);
  if (note) out.push(plain(note));
  return out.join('\n');
}

const SHOWING = /mostrando\s+[\d.]+\s+de\s+([\d.]+)\.?/i;

/** Uma célula da tabela: o principal e, entre parênteses, a linha de apoio quando acrescenta algo. */
function tableCell(raw: string, type: string, first: boolean, rowText: string): string {
  const [mainRaw = '', ...rest] = raw.split(' ~ ');
  const main = plain(mainRaw);
  const support = plain(rest.join(' ~ '));
  const shown = isEmptyCell(main) ? '' : first ? `*${main}*` : main;
  // Na coluna de selo o que vem depois de " ~ " é o tom (a cor): não é texto para a pessoa.
  if (type === 'selo' || !support || !shown) return shown;
  // Apoio que repete o principal ou outra célula da linha é redundante.
  const redundant = fold(support) === fold(main) || fold(main).includes(fold(support)) || rowText.includes(`| ${fold(support)} |`);
  return redundant ? shown : `${shown} (${support})`;
}

function tabela(body: string[]): string {
  let title = '';
  let note = '';
  let columns: { name: string; type: string }[] = [];
  const rows: string[][] = [];
  for (const l of body) {
    const colunas = /^\s*colunas\s*:\s*(.*)$/i.exec(l);
    if (colunas) {
      columns = cellsOf(colunas[1] as string).map((c) => {
        const at = c.lastIndexOf(':');
        return at > 0 ? { name: c.slice(0, at).trim(), type: fold(c.slice(at + 1)) } : { name: c, type: '' };
      });
      continue;
    }
    const h = headerOf(l);
    if (h) {
      if (h.key === 'titulo') title = h.value;
      else if (h.key === 'nota') note = h.value;
      continue;
    }
    if (l.includes('|')) rows.push(cellsOf(l));
  }
  // A tela descarta a linha com célula a mais ou a menos; aqui também.
  const valid = columns.length ? rows.filter((r) => r.length === columns.length) : rows;
  const out: string[] = [];
  if (title) out.push(bold(title));
  if (columns.length) out.push(`_${columns.map((c) => plain(c.name)).join(' · ')}_`);
  for (const row of valid.slice(0, WHATSAPP_TABLE_ROWS)) {
    const rowText = `| ${row.map((c) => fold(c.split(' ~ ')[0] ?? '')).join(' | ')} |`;
    const cells = row.map((c, i) => tableCell(c, columns[i]?.type ?? '', i === 0, rowText)).filter(Boolean);
    if (cells.length) out.push(cells.join(' · '));
  }
  // O total verdadeiro é o da nota ("Mostrando 15 de 42."), quando a própria IA já cortou a lista.
  const declared = SHOWING.exec(note);
  const total = declared ? (parseBrNumber(declared[1] as string) ?? valid.length) : valid.length;
  const shown = Math.min(valid.length, WHATSAPP_TABLE_ROWS);
  const restOfNote = plain(note.replace(SHOWING, ''));
  if (total > shown) out.push(`Mostrando ${shown} de ${total.toLocaleString('pt-BR')}.`);
  if (restOfNote) out.push(restOfNote);
  return out.join('\n');
}

function passo(body: string[]): string {
  const text = plain(body.join(' ').replace(/^\s*pr[oó]ximo passo\s*:\s*/i, ''));
  return text ? `*Próximo passo:* ${text}` : '';
}

/** Bloco que este canal não conhece: as linhas vão como texto simples, nunca com as crases. */
function unknown(body: string[]): string {
  return body
    .map((l) => l.replace(/\s*\|\s*/g, ' · ').trim())
    .filter(Boolean)
    .join('\n');
}

function blockToWhatsapp(name: string, body: string[]): string {
  switch (name) {
    case 'numeros':
      return numeros(body);
    case 'barras':
    case 'simulacao':
      return barras(body);
    case 'serie':
    case 'grafico':
      return grafico(body);
    case 'tabela':
      return tabela(body);
    case 'passo':
      return passo(body);
    case 'perguntas':
      // Perguntas de continuação são botões da tela: no WhatsApp a pessoa só escreve a próxima.
      return '';
    default:
      return unknown(body);
  }
}

// --- A resposta inteira --------------------------------------------------------------

/** A frase final quando a resposta tinha tabela ou gráfico: o que ficou de fora abre na Mesa de análise. */
export function mesaFooter(hasTable: boolean, hasChart: boolean, webUrl?: string | null): string {
  if (!hasTable && !hasChart) return '';
  const what = hasTable && hasChart ? 'Tabela e gráfico completos' : hasTable ? 'Tabela completa' : 'Gráfico completo';
  const base = webUrl?.trim().replace(/\/+$/, '');
  return base ? `${what} na Mesa de análise: ${base}${MESA_ROUTE}` : `${what} na Mesa de análise, no sistema.`;
}

/** A resposta num texto só de WhatsApp (sem cortar em mensagens). */
export function answerToWhatsappText(answer: string, opts: WhatsappFormatOptions = {}): string {
  const parts = answer.replace(/\r\n/g, '\n').split(FENCE);
  const out: string[] = [];
  let hasTable = false;
  let hasChart = false;
  parts.forEach((part, i) => {
    if (i % 2 === 0) {
      const prose = proseToWhatsapp(part).trim();
      if (prose) out.push(prose);
      return;
    }
    const [first = '', ...body] = part.split('\n');
    const name = blockNameOf(first);
    const text = blockToWhatsapp(name, body.filter((l) => l.trim() !== '')).trim();
    if (!text) return;
    if (name === 'tabela') hasTable = true;
    if (name === 'grafico') hasChart = true;
    out.push(text);
  });
  const footer = mesaFooter(hasTable, hasChart, opts.webUrl);
  if (footer) out.push(footer);
  return out
    .join('\n\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Corta um texto em pedaços de até `limit` caracteres: primeiro por parágrafo, depois por linha, por fim por palavra. */
export function splitForWhatsapp(text: string, limit = WHATSAPP_TEXT_LIMIT): string[] {
  const pieces = (t: string, sep: string): string[] => (sep ? t.split(sep) : (t.match(new RegExp(`[\\s\\S]{1,${limit}}`, 'g')) ?? []));
  const pack = (t: string, seps: string[]): string[] => {
    if (t.length <= limit) return [t];
    const [sep = '', ...finer] = seps;
    const out: string[] = [];
    let cur = '';
    for (const piece of pieces(t, sep)) {
      const joined = cur ? `${cur}${sep}${piece}` : piece;
      if (joined.length <= limit) {
        cur = joined;
        continue;
      }
      if (cur) out.push(cur);
      cur = '';
      if (piece.length <= limit) cur = piece;
      else {
        // O pedaço sozinho não cabe: corta por um separador mais fino; o último resto segue acumulando.
        const sub = pack(piece, finer);
        cur = sub.pop() ?? '';
        out.push(...sub);
      }
    }
    if (cur) out.push(cur);
    return out;
  };
  return pack(text.trim(), ['\n\n', '\n', ' '])
    .map((m) => m.trim())
    .filter(Boolean);
}

/** A resposta da ia.Transppass pronta para enviar: uma ou mais mensagens de texto do WhatsApp. */
export function formatAnswerForWhatsapp(answer: string, opts: WhatsappFormatOptions = {}): string[] {
  return splitForWhatsapp(answerToWhatsappText(answer, opts), opts.limit ?? WHATSAPP_TEXT_LIMIT);
}
