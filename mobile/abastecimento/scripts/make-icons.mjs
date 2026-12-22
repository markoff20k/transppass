// Regenera os PNG de reserva do ícone (res/mipmap-*dpi) a partir do mesmo desenho das camadas
// vetoriais (res/drawable/ic_launcher_background.xml e ic_launcher_foreground.xml).
// O Android 8 em diante usa o ícone adaptativo em vetor; estes PNG só existem como reserva.
// Uso: node scripts/make-icons.mjs   (usa o puppeteer-core da raiz do repositório e o Chrome instalado)
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const res = join(root, 'android', 'app', 'src', 'main', 'res');
const puppeteer = createRequire(join(root, '..', '..', 'package.json'))('puppeteer-core');
const chrome = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/google-chrome'].find((p) => p && existsSync(p));
if (!chrome) throw new Error('Chrome não encontrado: informe o caminho em CHROME_PATH.');

const MARK = 'M84 95 H170 C184 95 194 106 194 122 V134 C194 152 184 164 168 167 L152 169 Q144 170 146 162 L150 150 H162 C168 150 170 144 170 136 V128 C170 122 166 120 160 120 H130 V208 Q130 215 123 215 H115 Q108 215 108 208 V120 H84 Q76 120 76 112 V103 Q76 95 84 95 Z';
// As mesmas medidas dos vetores: tela de 108, símbolo com 40 de altura no centro.
const fg = `<g transform="translate(38.885 34) scale(0.232558) translate(-70 -48)"><circle cx="118" cy="72" r="18.5" fill="#f87509"/><path fill="#f4f4f2" d="${MARK}"/></g>`;
const bg = `<defs><radialGradient id="g" gradientUnits="userSpaceOnUse" cx="54" cy="16" r="86"><stop offset="0" stop-color="#4a4b4a"/><stop offset=".6" stop-color="#232423"/><stop offset="1" stop-color="#171817"/></radialGradient></defs><rect width="108" height="108" fill="url(#g)"/>`;
// Ícone de reserva: a parte visível do adaptativo (72 de 108), recortada em quadrado arredondado ou círculo.
const legacy = (clip) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="18 18 72 72"><clipPath id="c">${clip}</clipPath><g clip-path="url(#c)">${bg}${fg}</g></svg>`;
const kinds = {
  ic_launcher: [48, legacy('<rect x="21" y="21" width="66" height="66" rx="15"/>')],
  ic_launcher_round: [48, legacy('<circle cx="54" cy="54" r="33"/>')],
  ic_launcher_foreground: [108, `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 108 108">${fg}</svg>`],
};
const densities = { mdpi: 1, hdpi: 1.5, xhdpi: 2, xxhdpi: 3, xxxhdpi: 4 };

const browser = await puppeteer.launch({ executablePath: chrome, headless: 'new', args: ['--force-color-profile=srgb'] });
const page = await browser.newPage();
for (const [name, [dp, svg]] of Object.entries(kinds)) {
  for (const [density, scale] of Object.entries(densities)) {
    const px = Math.round(dp * scale);
    await page.setViewport({ width: px, height: px, deviceScaleFactor: 1 });
    await page.setContent(`<style>html,body{margin:0;background:transparent}svg{display:block;width:${px}px;height:${px}px}</style>${svg}`);
    await page.screenshot({ path: join(res, `mipmap-${density}`, `${name}.png`), omitBackground: true });
  }
}
// Conferência visual: as três formas em que o Android recorta o ícone adaptativo, e a camada temática.
const full = (mask, tint) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="18 18 72 72" width="192" height="192"><clipPath id="m${mask.length}">${mask}</clipPath><g clip-path="url(#m${mask.length})">${tint ? `<rect width="108" height="108" fill="#dbe4f0"/>${fg.replaceAll(/#f87509|#f4f4f2/g, '#27405f')}` : bg + fg}</g></svg>`;
const out = process.argv[2];
if (out) {
  await page.setViewport({ width: 880, height: 240, deviceScaleFactor: 2 });
  await page.setContent(`<body style="margin:0;padding:24px;display:flex;gap:16px;background:#3c4856">${[full('<circle cx="54" cy="54" r="36"/>'), full('<rect x="18" y="18" width="72" height="72" rx="18"/>'), full('<rect x="18" y="18" width="72" height="72" rx="30" />'), full('<circle cx="54" cy="54" r="36.0"/> ', true)].join('')}</body>`);
  await page.screenshot({ path: out });
}
await browser.close();
console.log('Ícones de reserva regenerados em', res);
