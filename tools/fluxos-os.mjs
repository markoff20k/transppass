// Gera o documento "Fluxos de OS" (PDF): do evento à liberação pela Garagem.
// Renderiza docs/fluxos-os/fluxos.html em A4 para docs/Fluxos-de-OS.pdf.
//
// Uso: node tools/fluxos-os.mjs
import puppeteer from 'puppeteer-core';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HTML = path.join(ROOT, 'docs', 'fluxos-os', 'fluxos.html');
const PDF = path.join(ROOT, 'docs', 'Fluxos-de-OS.pdf');

const browser = await puppeteer.launch({ executablePath: EDGE, headless: true, args: ['--no-sandbox', '--disable-gpu'] });
const page = await browser.newPage();
await page.goto(pathToFileURL(HTML).href, { waitUntil: 'networkidle0', timeout: 60000 });
await page.evaluate(() => document.fonts.ready);
await page.pdf({
  path: PDF,
  format: 'A4',
  printBackground: true,
  preferCSSPageSize: true,
  displayHeaderFooter: true,
  headerTemplate: '<span></span>',
  footerTemplate: '<div style="width:100%;font-family:Barlow,Segoe UI,sans-serif;font-size:7.5pt;color:#6b6c6b;padding:0 15mm;display:flex;justify-content:space-between;"><span>Transppass · Módulo PCM · Fluxos de OS · 18/12/2026</span><span>Página <span class="pageNumber"></span> de <span class="totalPages"></span></span></div>',
  margin: { top: '14mm', bottom: '16mm', left: '15mm', right: '15mm' },
});
console.log(`PDF: ${PDF}`);
await browser.close();
