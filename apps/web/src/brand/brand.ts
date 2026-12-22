/**
 * Marca do sistema (white-label).
 *
 * Uma aplicação, um build, um deploy. A marca é escolhida pelo endereço, em
 * tempo de execução: o que abre em `/csc/...` é o Grupo CSC; o resto é a
 * Transppass. As duas leem a mesma API (`/api`, sem prefixo) e o mesmo banco.
 *
 * O que muda entre as marcas mora só aqui (nomes, assinatura, arquivos de
 * ícone) e em `packages/design-kit/src/css/brand-csc.css` (cores). A regra do
 * endereço é a mesma do script de `index.html`, que marca o <html> com
 * `data-brand` antes do primeiro paint.
 */

export type BrandId = 'transppass' | 'csc';

export interface Brand {
  id: BrandId;
  /** Prefixo do endereço: basename do roteador e de todo link aberto fora dele. */
  basename: '' | '/csc';
  /** Nome curto, como entra numa frase: "da Transppass", "da CSC". */
  name: string;
  /** Nome da empresa por extenso (rodapé, metadados de relatório). */
  company: string;
  /** Nome no logotipo, em caixa alta. */
  wordmark: string;
  /** Assinatura sob o logotipo. */
  tagline: string;
  /** Nome do sistema (título da aba, relatórios, avisos). */
  system: string;
  /** Nome da inteligência artificial, sempre inteiro e na cor da marca. */
  ia: string;
  /** Rodapé das telas fora do shell (login, senha). */
  footer: string;
  /** Exemplo de e-mail no campo do login. */
  emailExample: string;
  /** Título da aba do navegador. */
  title: string;
  favicon: string;
  manifest: string;
  /** Ícone e selo do aviso no aparelho (Web Push). */
  icon: string;
  badge: string;
  /** Cor da barra do navegador (o cabeçalho do sistema é grafite nas duas marcas). */
  themeColor: string;
  /** Cor da marca em hex, para o que não lê variável CSS (PDF, Excel, canvas). */
  color: string;
  /** Tom cheio da marca para selo de relatório com texto branco. */
  colorSolid: string;
}

export const BRANDS: Record<BrandId, Brand> = {
  transppass: {
    id: 'transppass',
    basename: '',
    name: 'Transppass',
    company: 'Transppass',
    wordmark: 'TRANSPPASS',
    tagline: 'Transporte de Passageiros',
    system: 'Transppass PCM',
    ia: 'ia.Transppass',
    footer: 'Transppass · Transporte de Passageiros · São Paulo',
    emailExample: 'nome@transppass.com.br',
    title: 'Transppass PCM',
    favicon: '/favicon.svg',
    manifest: '/manifest.webmanifest',
    icon: '/icon-192.png',
    badge: '/icon-badge.png',
    themeColor: '#444544',
    color: '#f87509',
    colorSolid: '#dc6206',
  },
  csc: {
    id: 'csc',
    basename: '/csc',
    name: 'CSC',
    company: 'Grupo CSC',
    wordmark: 'GRUPO CSC',
    tagline: 'Transporte e logística',
    system: 'CSC PCM',
    ia: 'ia.CSC',
    footer: 'Grupo CSC · Transporte e logística',
    emailExample: 'nome@grupocsc.com.br',
    title: 'CSC PCM',
    favicon: '/favicon-csc.svg',
    manifest: '/manifest-csc.webmanifest',
    icon: '/icon-csc-192.png',
    badge: '/icon-csc-badge.png',
    themeColor: '#444544',
    color: '#01a497',
    colorSolid: '#017066',
  },
};

/**
 * `/csc` ou `/csc/...`, em qualquer caixa. O roteador só casa o basename em minúsculas: o script
 * de `index.html` já reescreveu `/CSC/...` para `/csc/...` antes de este módulo carregar.
 */
export function brandIdOf(pathname: string): BrandId {
  return /^\/csc(\/|$)/i.test(pathname) ? 'csc' : 'transppass';
}

/** A marca desta aba: decidida uma vez, na carga da página. */
export const brand: Brand = BRANDS[brandIdOf(typeof window === 'undefined' ? '' : window.location.pathname)];

/** Só para o que sai do roteador (nova aba, service worker): `/os/1/ficha` vira `/csc/os/1/ficha`. */
export function brandHref(path: string): string {
  return `${brand.basename}${path}`;
}

/** Cabeçalho que diz à API de qual marca veio o pedido. */
export const BRAND_HEADER = 'X-Brand';

/**
 * Texto redigido no servidor (resposta da IA, aviso do sininho, mensagem de erro) já vem com o
 * nome da marca do pedido. Esta troca cobre o que foi gravado antes ou por rotina sem pedido
 * (aviso agendado, leitura guardada): a mesma linha do banco serve às duas marcas.
 * Não mexe em e-mail nem em endereço (`@transppass`, `transppass.com.br`).
 */
const OTHER_NAME = /(?<![@\w./-])(ia\.)?(Transppass|TRANSPPASS)(?![\w@-]|\.[a-z])/g;

export function brandText(text: string): string {
  if (brand.id === 'transppass' || !/transppass/i.test(text)) return text;
  return text.replace(OTHER_NAME, (_m, ia: string | undefined, word: string) => {
    if (ia) return brand.ia;
    return word === 'TRANSPPASS' ? brand.wordmark : brand.name;
  });
}

/**
 * Nome de garagem como foi cadastrado na carga ("Garagem 009 (Transppass)"): na outra marca o
 * parêntese sai, só na exibição. O cadastro não muda, porque as duas marcas leem o mesmo banco.
 */
export function garageLabel(name: string): string {
  if (brand.id === 'transppass') return name;
  return brandText(name.replace(/\s*\(\s*transppass\s*\)/gi, '')).trim();
}

/** O mesmo, por dentro de um corpo JSON (só textos; chaves e números ficam como estão). */
export function brandPayload<T>(value: T): T {
  if (brand.id === 'transppass') return value;
  if (typeof value === 'string') return brandText(value) as T;
  if (Array.isArray(value)) return value.map((v) => brandPayload(v)) as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = brandPayload(v);
    return out as T;
  }
  return value;
}
