import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { UPLOAD_REFUSED } from './link';

/**
 * Frases do aplicativo (1.3.1). O texto que a pessoa lê segue as decisões de linguagem do
 * sistema: um nome só para o veículo ("ônibus"), "enviar" (nunca "subir"), "Tente novamente",
 * quem avisar quando o problema não é do aparelho ("o PCM da garagem"), nada de reticências
 * nem plural com "(s)". A varredura olha só os textos entre aspas: comentários ficam de fora.
 */

const SRC = fileURLToPath(new URL('..', import.meta.url));

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return sources(p);
    return /\.(ts|tsx)$/.test(e.name) && !/\.test\.ts$|\.preview\.tsx$|netdiag-sim\.ts$|env\.d\.ts$/.test(e.name) ? [p] : [];
  });
}

/** O código sem os comentários, para a varredura não acusar a explicação de quem lê o código. */
const strip = (code: string) =>
  code
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, '')
    .replace(/(^|[^:'"`])\/\/.*$/gm, '$1');

/** Textos entre aspas, crases e o texto solto do JSX (entre `>` e `<`). */
function texts(code: string): string[] {
  const out: string[] = [];
  for (const m of code.matchAll(/'([^'\n]*)'|"([^"\n]*)"|`([^`]*)`|>([^<>{}]*[A-Za-zÀ-ú][^<>{}]*)</g)) out.push(m[1] ?? m[2] ?? m[3] ?? m[4] ?? '');
  return out;
}

const all = sources(SRC).flatMap((file) => texts(strip(readFileSync(file, 'utf8'))).map((t) => ({ file: file.slice(SRC.length), t })));
const hits = (re: RegExp) => all.filter((x) => re.test(x.t)).map((x) => `${x.file}: ${x.t.trim().slice(0, 90)}`);

describe('frases do aplicativo', () => {
  it('a varredura enxerga os textos das telas (aspas, crases e texto do JSX)', () => {
    const t = all.map((x) => x.t.trim());
    expect(t).toContain('Abastecer um ônibus');
    expect(t).toContain('Tirar da lista');
    expect(t.some((x) => x.startsWith('Pode continuar. ${plural('))).toBe(true);
    expect(all.length).toBeGreaterThan(500);
  });

  it('o veículo é "ônibus", nunca "carro"', () => {
    expect(hits(/\b[Cc]arros?\b/)).toEqual([]);
  });

  it('"enviar", nunca "subir"', () => {
    expect(hits(/\b[Ss](obe|obem|ubir|ubiu|ubindo|ubiram)\b/)).toEqual([]);
  });

  it('"Tente novamente", nunca "tente de novo"', () => {
    expect(hits(/\btent(e|ar|ando|ado) de novo\b/i)).toEqual([]);
  });

  it('diz quem avisar: o PCM da garagem, nunca "o suporte"', () => {
    expect(hits(/\bsuporte\b/i)).toEqual([]);
    expect(UPLOAD_REFUSED.advice).toBe('O registro fica guardado e é enviado sozinho quando o servidor for ajustado. Avise o PCM da garagem.');
  });

  it('sem reticências nem plural com "(s)"', () => {
    expect(hits(/…|\w\.\.\.$|\w\(s\)/)).toEqual([]);
  });

  it('sem "estourado" nem o nome do sistema anterior', () => {
    expect(hits(/estourad|\bJB\b|\bERP\b/i)).toEqual([]);
  });

  it('o PIN errado usa a frase decidida; as tentativas que restam vão em linha separada', () => {
    const app = readFileSync(join(SRC, 'app.tsx'), 'utf8');
    const ui = readFileSync(join(SRC, 'ui.tsx'), 'utf8');
    expect(ui).toContain("export const PIN_WRONG = 'PIN incorreto. Confira e tente novamente.';");
    expect(app).toContain('setPinError(PIN_WRONG);');
    expect(app).toMatch(/setPinNote\(res\.left === 1 \? 'Resta 1 tentativa\.' : `Restam \$\{res\.left\} tentativas\.`\)/);
    expect(app).not.toMatch(/PIN incorreto\. \$\{/);
  });

  it('tirar da lista e tirar do celular pedem confirmação no próprio aplicativo', () => {
    const settings = readFileSync(join(SRC, 'screens', 'settings.tsx'), 'utf8');
    expect(settings).not.toMatch(/\bconfirm\(/);
    expect(settings).toContain('Tirar este registro da lista?');
    expect(settings).toMatch(/title=\{`Tirar \$\{first\} deste celular\?`\}/);
    // A tecla da linha não apaga nada: só abre a confirmação.
    expect(settings).toContain('onClick={() => setDropping(r.id)}');
    expect(settings).toContain('onClick={() => setRemoving(u.userId)}');
  });
});
