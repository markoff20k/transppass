import { BadRequestException, Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { z } from 'zod';
import { FUEL_READ_TIMEOUT_MS, type FuelPhotoReadInput, type FuelPhotoReadResult, type FuelReadKind } from '@app/shared';
import { IA_PROVIDER, type IaProvider } from '../ia/ia-provider';

/**
 * Segunda leitura das fotos do abastecimento, pela ia.Transppass.
 *
 * O celular lê a foto sozinho (funciona sem sinal), mas o leitor dele erra em visor de
 * sete segmentos. Com sinal, o aplicativo manda a mesma foto para cá e compara as duas
 * leituras; a pessoa confere o número de qualquer jeito antes de registrar.
 *
 * Regras desta leitura:
 * - a foto é usada só para ler o número: não é gravada em lugar nenhum;
 * - nunca falha para o celular: sem leitura (provedor desligado, erro, tempo esgotado,
 *   resposta fora do formato) devolve valor nulo e confiança baixa;
 * - o valor devolvido passa por uma conferência de formato própria: o que o modelo disser
 *   fora dela é descartado.
 */

const NONE: FuelPhotoReadResult = { value: null, confidence: 'low' };
/** Maior foto (em caracteres de base64) que segue para a segunda leitura. */
export const FUEL_READ_MAX_BASE64 = 6_000_000;

/** O que o modelo devolve. */
const answerSchema = z.object({
  value: z.string().max(40).nullable(),
  confidence: z.enum(['high', 'low']),
});

/** O mesmo formato, como esquema JSON da saída estruturada. */
const ANSWER_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    value: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    confidence: { type: 'string', enum: ['high', 'low'] },
  },
  required: ['value', 'confidence'],
  additionalProperties: false,
};

/**
 * O raciocínio do modelo conta no mesmo teto da resposta: o JSON tem poucas dezenas de
 * tokens, e a folga evita resposta cortada (que aqui vira "sem leitura").
 */
const MAX_TOKENS = 2_000;

const SYSTEM = [
  'Você lê um número em fotos tiradas por um abastecedor de ônibus urbanos, na bomba de diesel de uma garagem em São Paulo.',
  'As fotos vêm de um celular, às vezes de noite, tortas, com reflexo ou com parte do número cortada.',
  'Cada pedido diz qual número procurar. Responda só com o JSON pedido: "value" é o número lido, como texto, e "confidence" é "high" quando todos os dígitos estão nítidos e não há outro número que possa ser confundido com ele, ou "low" em qualquer dúvida.',
  'O número vai para o registro oficial de consumo, e uma pessoa confere a sua leitura. Por isso, nunca complete um dígito que não dá para ver nem escolha um número "provável": se o número pedido não aparece ou algum dígito está ilegível, responda "value": null. Uma leitura nula ajuda mais do que um número errado.',
  'Visores de sete segmentos são comuns nestas fotos: leia segmento por segmento e cuide das confusões clássicas (1 e 7, 3 e 8, 5 e 6, 0 e 8, e o ponto ou a vírgula decimal, que é pequeno e some no reflexo).',
].join('\n');

const fmtHint = (n: number) => n.toLocaleString('pt-BR', { maximumFractionDigits: 2 });

function promptFor(kind: FuelReadKind, hint: FuelPhotoReadInput['hint']): string {
  const lastKm = hint?.lastKm ?? null;
  const near = hint?.near ?? null;
  switch (kind) {
    case 'vehicle':
      return [
        'Foto de um ônibus. Leia o NÚMERO DE FROTA pintado ou adesivado na carroceria (frente, traseira ou lateral), em algarismos grandes.',
        'Em São Paulo ele costuma ter cinco dígitos e vem com um espaço depois do primeiro: "8 1562" é o carro 81562. Em "value", devolva só os dígitos, sem espaço: "81562".',
        'Não são o número de frota, e devem ser ignorados: a placa (letras e números, como "EQA-7149" ou "EQA7B49"), o "SP 156", o "Disque Denúncia 181", o número e o nome da linha no letreiro, telefones e textos de propaganda.',
        'Se houver mais de um ônibus na foto, vale o que está em primeiro plano. Se o número de frota não aparece inteiro, responda null.',
      ].join('\n');
    case 'odometer':
      return [
        'Foto do painel de um ônibus. Leia o HODÔMETRO TOTAL: os quilômetros acumulados do veículo.',
        'Em "value", devolva o km inteiro, só os dígitos, sem ponto de milhar e sem a casa decimal: um painel com "812.450,3" vira "812450".',
        'Não são o hodômetro total: o hodômetro parcial (trip A ou B, normalmente menor e com casa decimal), a velocidade, a rotação (rpm), o relógio, a temperatura, a pressão e o nível de combustível.',
        lastKm != null
          ? `Para referência, o último km registrado deste carro foi ${fmtHint(lastKm)}; o de hoje deve ser igual ou um pouco maior. Use isso só para saber qual número do painel é o hodômetro total: devolva o que a foto mostra, mesmo que seja diferente do esperado, e marque "low" nesse caso.`
          : '',
      ]
        .filter(Boolean)
        .join('\n');
    case 'pump':
      return [
        'Foto do visor de uma bomba de diesel. Leia a quantidade de LITROS abastecidos que o visor mostra agora.',
        'O visor costuma ter três linhas: o total a pagar (em reais), os litros e o preço por litro. Vale só a linha dos litros, identificada por "LITROS", "L" ou "VOLUME". Nunca devolva o total em reais nem o preço por litro.',
        'Em "value", devolva o número como aparece, com vírgula decimal e sem ponto de milhar: "148,6", "1284,65". Mantenha as casas decimais que o visor mostra, sem arredondar. Visor zerado é leitura válida: "0,0" ou "0,00", como estiver.',
        'Se o visor mostra um número só e nada indica que é dinheiro, ele é a leitura dos litros.',
        near != null
          ? `Para referência, a leitura esperada fica perto de ${fmtHint(near)} litros. Use isso só para saber qual linha é a dos litros: devolva o que a foto mostra, e marque "low" se for bem diferente.`
          : '',
      ]
        .filter(Boolean)
        .join('\n');
    case 'meter':
      return [
        'Foto de uma bomba de diesel. Leia o ENCERRANTE: o totalizador de litros da bomba, um número grande e acumulado, que nunca zera (em mostrador mecânico de roletes ou em visor eletrônico).',
        'Não são o encerrante: os litros do abastecimento em curso (número menor, que zera a cada carro), o total em reais e o preço por litro.',
        'Em "value", devolva o número como aparece, sem ponto de milhar e, se houver casa decimal, com vírgula: "1284650" ou "1284650,3". No mostrador de roletes, o rolete de cor diferente (normalmente o último) é a casa decimal.',
        near != null ? `Para referência, o encerrante esperado fica perto de ${fmtHint(near)} litros (igual ou um pouco maior). Devolva o que a foto mostra, e marque "low" se for bem diferente.` : '',
      ]
        .filter(Boolean)
        .join('\n');
  }
}

/** Texto do modelo → valor no formato do contrato, ou null quando não é um número aceitável. */
export function normalizeReading(kind: FuelReadKind, raw: string | null): string | null {
  if (raw == null) return null;
  const text = raw.trim();
  if (!text) return null;
  if (kind === 'vehicle') {
    // "8 1562" → "81562". Qualquer letra junto (placa, texto) invalida a leitura.
    if (!/^[\d\s.-]+$/.test(text)) return null;
    const digits = text.replace(/\D/g, '');
    return digits.length >= 3 && digits.length <= 6 ? digits : null;
  }
  // A unidade que o modelo às vezes repete ("148,6 L", "812450 km") sai antes da conferência.
  const n = text.replace(/\s+/g, '').replace(/(km|litros|l)$/i, '');
  if (!/^\d[\d.,]*$/.test(n)) return null;
  if (kind === 'odometer') {
    // Casa decimal do painel (vírgula, ou ponto seguido de um dígito só) fica de fora: o km é inteiro.
    const whole = n.replace(/,\d*$/, '').replace(/\.\d$/, '').replace(/\./g, '');
    if (!/^\d{1,7}$/.test(whole)) return null;
    return String(Number(whole));
  }
  // Litros: vírgula é o decimal. Ponto com vírgula junto é milhar; ponto sozinho é o decimal
  // do visor, a não ser que separe grupos de três dígitos mais de uma vez ("1.284.650").
  let v = n;
  if (v.includes(',')) v = v.replace(/\./g, '');
  else if ((v.match(/\./g) ?? []).length > 1) v = v.replace(/\./g, '');
  else v = v.replace('.', ',');
  if (!/^\d{1,8}(,\d{1,3})?$/.test(v)) return null;
  return v;
}

const toNumber = (value: string) => Number(value.replace(',', '.'));

/** A leitura contraria o que se esperava (km menor que o último, ou muito à frente; litros longe do esperado)? */
function contradictsHint(kind: FuelReadKind, value: string, hint: FuelPhotoReadInput['hint']): boolean {
  if (kind === 'odometer' && hint?.lastKm != null) {
    const km = toNumber(value);
    return km < hint.lastKm - 50 || km > hint.lastKm + 5_000;
  }
  if (kind === 'meter' && hint?.near != null) {
    const v = toNumber(value);
    return v < hint.near - 1 || v > hint.near + 50_000;
  }
  return false;
}

/** O JSON da resposta, mesmo que o modelo o embrulhe em texto ou em bloco de código. */
function parseAnswer(text: string): z.infer<typeof answerSchema> | null {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const parsed = answerSchema.safeParse(JSON.parse(text.slice(start, end + 1)));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

@Injectable()
export class FuelPhotoReader {
  private readonly log = new Logger('abastecimento.leitura');

  constructor(@Optional() @Inject(IA_PROVIDER) private readonly provider: IaProvider | null) {}

  async read(input: FuelPhotoReadInput, timeoutMs: number = FUEL_READ_TIMEOUT_MS): Promise<FuelPhotoReadResult> {
    // Só JPEG, como no envio do registro (o celular comprime a foto antes de mandar).
    const head = Buffer.from(input.photo.slice(0, 8), 'base64');
    if (head.length < 2 || head[0] !== 0xff || head[1] !== 0xd8) throw new BadRequestException('A foto precisa ser JPEG');

    // Foto acima de ~4,5 MB não vai para a segunda leitura (limite de imagem do leitor): vale a do celular.
    if (input.photo.length > FUEL_READ_MAX_BASE64) return NONE;

    const provider = this.provider;
    if (!provider?.readImage) return NONE;

    const started = Date.now();
    const ctrl = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    try {
      // O relógio é daqui, não só do provedor: passou do tempo, responde "sem leitura" e cancela a chamada.
      const timeout = new Promise<null>((resolve) => {
        timer = setTimeout(() => {
          ctrl.abort();
          resolve(null);
        }, timeoutMs);
      });
      const call = provider.readImage({
        system: SYSTEM,
        prompt: promptFor(input.kind, input.hint),
        imageBase64: input.photo,
        schema: ANSWER_JSON_SCHEMA,
        maxTokens: MAX_TOKENS,
        timeoutMs,
        signal: ctrl.signal,
      });
      // A chamada cancelada rejeita depois que já respondemos: sem isto, vira rejeição solta.
      call.catch(() => undefined);
      const res = await Promise.race([call, timeout]);
      const ms = Date.now() - started;
      if (!res) {
        this.log.warn(`${input.kind}: tempo esgotado (${ms} ms)`);
        return NONE;
      }
      const answer = res.truncated ? null : parseAnswer(res.text);
      const value = answer ? normalizeReading(input.kind, answer.value) : null;
      const tokens = `${res.usage.input} + ${res.usage.output} tokens`;
      if (!answer) {
        this.log.warn(`${input.kind}: resposta fora do formato (${ms} ms, ${tokens})`);
        return NONE;
      }
      if (value == null) {
        this.log.log(`${input.kind}: sem leitura (${ms} ms, ${tokens})`);
        return NONE;
      }
      const confidence = answer.confidence === 'high' && !contradictsHint(input.kind, value, input.hint) ? 'high' : 'low';
      this.log.log(`${input.kind}: lido com confiança ${confidence === 'high' ? 'alta' : 'baixa'} (${ms} ms, ${tokens})`);
      return { value, confidence };
    } catch (err) {
      // O detalhe (fornecedor, erro de rede, chave) fica no log; o celular só sabe que não houve leitura.
      this.log.warn(`${input.kind}: leitura falhou (${Date.now() - started} ms): ${(err as Error)?.message ?? err}`);
      return NONE;
    } finally {
      clearTimeout(timer);
    }
  }
}
