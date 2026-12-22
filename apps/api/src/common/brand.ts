import { AsyncLocalStorage } from 'node:async_hooks';
import type { NextFunction, Request, Response } from 'express';

/**
 * Marca do pedido (white-label).
 *
 * A mesma API e o mesmo banco servem a Transppass e o Grupo CSC (o front aberto em /csc).
 * O front manda o cabeçalho X-Brand em toda chamada; um middleware global guarda a marca do
 * pedido num AsyncLocalStorage, e qualquer serviço que redija texto para a pessoa (nome da IA,
 * e-mail, link de redefinição de senha) pergunta `currentBrand()` sem precisar receber o pedido.
 *
 * Fora de um pedido (rotina agendada, carga de dados, aviso gerado por outro usuário) não há
 * marca: vale a Transppass. O que é gravado e depois lido pelas duas marcas é tratado na saída
 * (o front troca o nome ao exibir; o service worker, no aviso do aparelho).
 */

export type BrandId = 'transppass' | 'csc';

export interface Brand {
  id: BrandId;
  /** Nome curto, como entra numa frase: "da Transppass", "da CSC". */
  name: string;
  /** Nome do sistema (assunto de e-mail, remetente). */
  system: string;
  /** Nome da inteligência artificial. */
  ia: string;
  /** Como a IA se apresenta nas instruções: nome e, se houver, apelido. */
  iaIntro: string;
  /** A empresa, como entra nas instruções da IA depois de "agente de PCM". */
  iaCompany: string;
  /** O mesmo, na frase de abertura da conversa. */
  iaCompanyChat: string;
  /** Prefixo do endereço do front (links enviados por e-mail). */
  basePath: '' | '/csc';
}

export const BRANDS: Record<BrandId, Brand> = {
  transppass: {
    id: 'transppass',
    name: 'Transppass',
    system: 'Transppass PCM',
    ia: 'ia.Transppass',
    iaIntro: 'ia.Transppass (apelido Tipê)',
    iaCompany: 'da Transppass (ônibus urbanos, São Paulo)',
    iaCompanyChat: 'da Transppass, empresa de ônibus urbanos de São Paulo',
    basePath: '',
  },
  csc: {
    id: 'csc',
    name: 'CSC',
    system: 'CSC PCM',
    ia: 'ia.CSC',
    iaIntro: 'ia.CSC',
    iaCompany: 'da CSC (Grupo CSC, transporte e logística; a frota deste sistema é de ônibus urbanos)',
    iaCompanyChat: 'da CSC (Grupo CSC, transporte e logística), que opera a frota de ônibus urbanos deste sistema',
    basePath: '/csc',
  },
};

export const BRAND_HEADER = 'x-brand';

const store = new AsyncLocalStorage<Brand>();

/** Valor do cabeçalho X-Brand: só `csc` troca a marca; ausente ou desconhecido é a Transppass. */
export function brandOf(header: unknown): Brand {
  const value = Array.isArray(header) ? header[0] : header;
  return typeof value === 'string' && value.trim().toLowerCase() === 'csc' ? BRANDS.csc : BRANDS.transppass;
}

/** A marca do pedido em curso; fora de um pedido, a Transppass. */
export function currentBrand(): Brand {
  return store.getStore() ?? BRANDS.transppass;
}

/** Roda `fn` com a marca dada (testes e rotinas que saibam para quem estão redigindo). */
export function runWithBrand<T>(brand: Brand, fn: () => T): T {
  return store.run(brand, fn);
}

/** Middleware global (main.ts): tudo o que o pedido dispara enxerga a marca dele. */
export function brandMiddleware(req: Request, _res: Response, next: NextFunction): void {
  store.run(brandOf(req.headers[BRAND_HEADER]), next);
}

/** Nome da IA para a marca do pedido. */
export function iaName(): string {
  return currentBrand().ia;
}

/**
 * Troca o nome da outra marca num texto já redigido (leitura guardada, resposta em cache):
 * a mesma linha do banco serve às duas marcas. Não mexe em e-mail nem em endereço.
 */
const OTHER_NAME = /(?<![@\w./-])(ia\.)?(Transppass|TRANSPPASS)(?![\w@-]|\.[a-z])/g;

export function brandText(text: string, brand: Brand = currentBrand()): string {
  if (brand.id === 'transppass' || !/transppass/i.test(text)) return text;
  return text.replace(OTHER_NAME, (_m, ia: string | undefined) => (ia ? brand.ia : brand.name));
}

/** O mesmo, por dentro de um valor JSON (só os textos; chaves e números ficam como estão). */
export function brandPayload<T>(value: T, brand: Brand = currentBrand()): T {
  if (brand.id === 'transppass') return value;
  if (typeof value === 'string') return brandText(value, brand) as T;
  if (Array.isArray(value)) return value.map((v) => brandPayload(v, brand)) as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = brandPayload(v, brand);
    return out as T;
  }
  return value;
}

/** Remetente com o nome do sistema da marca; o endereço configurado fica como está. */
export function brandSender(from: string, brand: Brand = currentBrand()): string {
  if (brand.id === 'transppass') return from;
  const address = /<([^>]+)>/.exec(from)?.[1] ?? from.trim();
  return `${brand.system} <${address}>`;
}
