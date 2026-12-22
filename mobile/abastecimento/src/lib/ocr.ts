import type { FuelVehicle } from '@app/shared';

/**
 * Do texto que o celular leu na foto para o número que interessa. O leitor devolve as
 * linhas com a altura de cada uma (letra grande = número pintado no carro, dígito do
 * visor); aqui ficam só as regras, sem câmera, para poderem ser testadas.
 *
 * Nada aqui é decisão final: o abastecedor confere e corrige antes de registrar.
 */

export interface OcrLine {
  text: string;
  /** Altura da linha na foto, em pixels: quanto maior, mais provável ser o número procurado. */
  height: number;
}

/** Números de uma linha. "812.450" é milhar; "148,6" e "812450.3" têm decimal. */
export function numbersIn(text: string): { value: number; digits: string; decimal: boolean }[] {
  const out: { value: number; digits: string; decimal: boolean }[] = [];
  // Letras que o leitor confunde com dígitos no meio de um número (O→0, I/l→1, S→5, B→8).
  const fixed = text.replace(/(?<=\d)[Oo](?=\d)|(?<=\d)[Il|](?=\d)/g, (c) => (c === 'O' || c === 'o' ? '0' : '1'));
  const re = /\d+(?:[.\s]\d{3})*(?:[,.]\d{1,2})?/g;
  for (const m of fixed.matchAll(re)) {
    const tok = m[0];
    const dec = /[,.](\d{1,2})$/.exec(tok);
    const intPart = (dec ? tok.slice(0, -dec[0].length) : tok).replace(/[.\s]/g, '');
    if (!intPart) continue;
    const value = Number(`${intPart}${dec ? `.${dec[1]}` : ''}`);
    if (Number.isFinite(value)) out.push({ value, digits: intPart, decimal: Boolean(dec) });
  }
  return out;
}

/** Placa do carro, antiga (EQA-7149) ou Mercosul (EQA7B49): os dígitos dela não são o número da frota. */
const PLATE = /\b[A-Z]{3}[\s.·-]?\d[A-Z0-9]\d{2}\b/gi;
/** Números que vêm pintados em todo ônibus de São Paulo e não são o carro: SP 156 e Disque Denúncia 181. */
const DECOY = /\bSP\s*156\b|(?:den[uú]ncia|disque)\D{0,12}181\b/gi;

/**
 * O carro: o prefixo do CCO pintado na frente, na traseira ou na lateral, quase sempre com um
 * espaço depois do 8 ("8 1562"). Do mais para o menos confiável:
 * 5. o prefixo inteiro (81562);
 * 4. os quatro últimos dígitos de um prefixo só (1562), quando o 8 ficou em outra linha ou foi lido como letra;
 * 2. o número da frota sozinho na linha (562);
 * 1. um número cujo final bate com o número da frota.
 * A placa, o SP 156 e o Disque Denúncia 181 ficam de fora. No empate vale a letra maior.
 */
export function pickVehicle(lines: OcrLine[], vehicles: FuelVehicle[]): { vehicle: FuelVehicle | null; read: string | null } {
  const byPrefix = new Map(vehicles.filter((v) => v.ccoPrefix).map((v) => [v.ccoPrefix!, v]));
  const byCode = new Map(vehicles.map((v) => [v.code.replace(/^0+/, ''), v]));
  // Final de quatro dígitos do prefixo; só vale quando aponta para um carro só.
  const byTail = new Map<string, FuelVehicle | null>();
  for (const v of vehicles) {
    if (!v.ccoPrefix || v.ccoPrefix.length < 5) continue;
    const tail = v.ccoPrefix.slice(-4);
    byTail.set(tail, byTail.has(tail) ? null : v);
  }
  let best: { vehicle: FuelVehicle; score: number; read: string } | null = null;
  let firstRead: string | null = null;
  for (const line of lines) {
    const clean = line.text.replace(PLATE, ' ').replace(DECOY, ' ');
    // Dígitos separados por espaço no adesivo ("8 1562", "81 759") contam como um número só.
    const joined = clean.replace(/(?<=\d)[\s.-](?=\d)/g, '');
    const alone = /^\D{0,2}\d+\D{0,2}$/.test(joined.trim());
    for (const m of joined.matchAll(/\d{3,6}/g)) {
      const d = m[0];
      firstRead ??= d;
      let v: FuelVehicle | null | undefined = byPrefix.get(d);
      let score = 5;
      if (!v && d.length === 4) {
        v = byTail.get(d);
        score = 4;
      }
      if (!v && d.length === 3) {
        v = byCode.get(d.replace(/^0+/, ''));
        score = alone ? 2 : 1;
      }
      if (!v && d.length >= 4) {
        // Leitura com um dígito a mais ou a menos na frente: o fim bate com o número do carro.
        v = byCode.get(d.slice(-3).replace(/^0+/, ''));
        score = 1;
      }
      if (!v) continue;
      const s = score * 10000 + line.height;
      if (!best || s > best.score) best = { vehicle: v, score: s, read: d };
    }
  }
  return best ? { vehicle: best.vehicle, read: best.read } : { vehicle: null, read: firstRead };
}

/**
 * O hodômetro. Com o último km conhecido, vale o número logo acima dele (até 5.000 km
 * depois); sem ele, o número maior da foto com pelo menos 4 dígitos.
 */
export function pickOdometer(lines: OcrLine[], lastKm: number | null): { km: number | null; plausible: boolean } {
  const cands: { km: number; height: number }[] = [];
  for (const line of lines) {
    if (/l\/h|rpm|°|ºc|bar\b/i.test(line.text)) continue;
    for (const n of numbersIn(line.text)) {
      // A casa decimal do hodômetro (812450,3) fica de fora: o km é inteiro.
      const km = Math.trunc(n.value);
      if (n.digits.length >= 4 && n.digits.length <= 7) cands.push({ km, height: line.height });
    }
  }
  if (cands.length === 0) return { km: null, plausible: false };
  if (lastKm != null) {
    const near = cands
      .filter((c) => c.km >= lastKm - 50 && c.km <= lastKm + 5_000)
      .sort((a, b) => Math.abs(a.km - lastKm) - Math.abs(b.km - lastKm));
    if (near[0]) return { km: near[0].km, plausible: true };
  }
  const big = [...cands].sort((a, b) => b.height - a.height || b.km - a.km)[0]!;
  return { km: big.km, plausible: lastKm == null };
}

/** Maior leitura aceita no visor da bomba (o mesmo teto do servidor). */
export const PUMP_READING_MAX = 99_999_999.99;

/**
 * A leitura de litros no visor da bomba, antes ou depois de abastecer. O visor mostra
 * também o preço e o total em reais: a linha com "litro" (ou a de baixo dela) ganha; a
 * com "R$" ou "preço" perde. Sem ponto decimal (o visor de segmentos às vezes some com
 * ele), tenta ÷10 e ÷100.
 *
 * O visor pode zerar a cada carro (o início é 0) ou acumular (vale a diferença), então
 * zero é leitura válida. `expected` é o número que se espera ver: no início, o fim do
 * carro anterior; no fim, o início mais os litros típicos do carro. `min` é a leitura
 * do início: no fim, número menor que ela quase nunca é o certo.
 */
export function pickPumpReading(lines: OcrLine[], hint: { expected?: number | null; min?: number | null } = {}): number | null {
  const { expected, min } = hint;
  const cands: { value: number; score: number }[] = [];
  lines.forEach((line, i) => {
    const label = `${lines[i - 1]?.text ?? ''} ${line.text}`;
    const litersLabel = /litro|\bl\b|\blts?\b|volume/i.test(label);
    const moneyLabel = /r\$|pre[çc]o|total|valor|\/l/i.test(line.text);
    for (const n of numbersIn(line.text)) {
      // Número curto sem decimal é o número da bomba ou do bico, não a leitura: o visor
      // tem pelo menos três dígitos ("000" quando zerado e sem o ponto).
      if (!n.decimal && n.digits.length < 3) continue;
      const options = n.decimal ? [n.value] : [n.value, n.value / 10, n.value / 100];
      for (const v of options) {
        if (v > PUMP_READING_MAX) continue;
        let score = line.height;
        if (litersLabel) score += 400;
        if (moneyLabel) score -= 600;
        if (n.decimal || v !== n.value) score += 50;
        if (expected) score -= Math.min(300, (Math.abs(v - expected) / expected) * 300);
        if (min != null && v < min) score -= 500;
        cands.push({ value: Math.round(v * 100) / 100, score });
      }
    }
  });
  if (cands.length === 0) return null;
  return cands.sort((a, b) => b.score - a.score)[0]!.value;
}
