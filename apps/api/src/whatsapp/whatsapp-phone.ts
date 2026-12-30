/**
 * Telefone do WhatsApp × telefone do cadastro.
 *
 * O cadastro guarda o telefone como a pessoa digitou ("(11) 98765-4321", "+55 11 98765 4321").
 * O WhatsApp manda só números, com o código do país, e nos números brasileiros antigos pode vir
 * sem o nono dígito (5511 8765 4321). Para comparar, os dois viram a mesma chave: DDD + os oito
 * dígitos finais, sem 55 e sem o nono dígito.
 */

/**
 * A chave de comparação de um telefone brasileiro (10 números: DDD + 8), ou null quando o número
 * não tem DDD ou não é brasileiro. Telefone sem DDD não identifica ninguém.
 */
export function phoneKey(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let d = raw.replace(/\D/g, '').replace(/^0+/, '');
  if ((d.length === 12 || d.length === 13) && d.startsWith('55')) d = d.slice(2);
  // Celular com o nono dígito: DDD + 9 + oito números.
  if (d.length === 11 && d[2] === '9') d = `${d.slice(0, 2)}${d.slice(3)}`;
  if (d.length !== 10) return null;
  // DDD brasileiro não começa com zero.
  return /^[1-9][1-9]\d{8}$/.test(d) ? d : null;
}

/** Os dois telefones são o mesmo número. */
export function samePhone(a: string | null | undefined, b: string | null | undefined): boolean {
  const ka = phoneKey(a);
  return ka !== null && ka === phoneKey(b);
}

/** O telefone num registro de log: só o final, para não expor o número inteiro. */
export function maskPhone(raw: string | null | undefined): string {
  const d = (raw ?? '').replace(/\D/g, '');
  return d.length >= 4 ? `***${d.slice(-4)}` : '***';
}

export interface Credentials {
  re: string;
  pin: string;
}

/**
 * Lê "RE PIN" de uma mensagem: "12345 2027", "RE 12345 PIN 2027", "12345, 2027", "re: 12345 / pin: 2027",
 * em uma ou duas linhas. Devolve null quando a mensagem não é só isso (aí ela é uma pergunta).
 * O PIN tem de 4 a 6 números; o RE precisa ter pelo menos um número, salvo quando vem com o rótulo.
 */
export function parseCredentials(text: string): Credentials | null {
  const raw = text.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  if (raw.length > 80) return null;
  const labeled = /\b(re|matricula|registro|pin|senha)\b/i.test(raw);
  const tokens = raw
    .replace(/\b(meu|minha|e|o|a|re|matricula|registro|pin|senha)\b/gi, ' ')
    .split(/[\s,;:|/=\-–.]+/)
    .filter(Boolean);
  if (tokens.length !== 2) return null;
  const [re, pin] = tokens as [string, string];
  if (!/^\d{4,6}$/.test(pin)) return null;
  if (!/^[A-Za-z0-9]{1,32}$/.test(re)) return null;
  if (!labeled && !/\d/.test(re)) return null;
  return { re, pin };
}

/** O RE do cadastro e o RE digitado são o mesmo: sem pontuação, sem zeros à esquerda, sem diferença de maiúsculas. */
export function sameRegistration(stored: string | null | undefined, typed: string): boolean {
  const key = (s: string) => s.replace(/[^A-Za-z0-9]/g, '').replace(/^0+/, '').toLowerCase();
  return !!stored && key(stored) !== '' && key(stored) === key(typed);
}
