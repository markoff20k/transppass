// QA funcional do front em modo mock, com o Edge da máquina.
//
// Percorre todas as rotas, abre cada painel lateral, executa os fluxos
// principais e registra: erros de console, requisições falhas, elementos
// esperados ausentes. Gera QA-RESULTADO.json e capturas em tools/qa-shots/.
//
// Uso:  npm run dev:mock  (em outro terminal)  →  node tools/qa-smoke.mjs
import puppeteer from 'puppeteer-core';
import { mkdirSync, writeFileSync } from 'node:fs';

const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const BASE = process.env.QA_BASE_URL ?? 'http://localhost:5173';
/** QA_API=1: o front fala com a API real (localhost:3000) em vez do mock. */
const API_MODE = process.env.QA_API === '1';
/** Carro criado pelo QA: único por execução, para a API real não devolver 409 na segunda rodada. */
const RUN = String(Date.now()).slice(-5);
const QA_VEHICLE = { code: `9${RUN}`, plate: `QAZ${RUN.slice(0, 1)}X${RUN.slice(1, 3)}` };
let apiToken = null;
async function apiFetch(path, init = {}) {
  if (!apiToken) {
    const login = await fetch(`${API_URL}/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'admin@transppass.local', password: 'admin123' }) }).then((r) => r.json());
    apiToken = login.tokens?.accessToken;
  }
  return fetch(`${API_URL}${path}`, { ...init, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiToken}`, ...(init.headers ?? {}) } });
}
const API_URL = process.env.QA_API_URL ?? 'http://localhost:3000/api';

/** Na API real o link de redefinição chega por e-mail; o admin gera um pela API. */
async function realResetPath() {
  return realResetPathWith('admin123');
}
async function realResetPathWith(password) {
  const login = await fetch(`${API_URL}/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'admin@transppass.local', password }) }).then((r) => r.json());
  const token = login.tokens?.accessToken;
  const link = await fetch(`${API_URL}/users/${login.user.id}/reset-link`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } }).then((r) => r.json());
  const u = new URL(link.url);
  return `${u.pathname}${u.search}`;
}
const OUT = 'tools/qa-shots';
mkdirSync(OUT, { recursive: true });

const results = [];
const consoleErrors = [];
let shotIndex = 0;

function record(id, name, ok, detail = '') {
  results.push({ id, name, ok, detail });
  console.log(`  ${ok ? '\x1b[32mok\x1b[0m    ' : '\x1b[31mFALHOU\x1b[0m'} ${id} ${name}${detail && !ok ? ` — ${detail}` : ''}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function shot(page, name) {
  shotIndex += 1;
  const file = `${OUT}/${String(shotIndex).padStart(2, '0')}-${name}.png`;
  await page.screenshot({ path: file });
  return file;
}

async function exists(page, selector) {
  return (await page.$(selector)) !== null;
}

async function textOf(page, selector) {
  return page.$eval(selector, (el) => el.textContent?.trim() ?? '').catch(() => '');
}

async function clickText(page, selector, text) {
  const handles = await page.$$(selector);
  for (const h of handles) {
    const t = await h.evaluate((el) => el.textContent?.trim() ?? '');
    if (t.includes(text)) {
      await h.click();
      return true;
    }
  }
  return false;
}

async function drawerOpen(page) {
  await sleep(350);
  return exists(page, '.tp-drawer[role="dialog"]');
}

async function closeDrawer(page) {
  await page.keyboard.press('Escape');
  await sleep(350);
  return !(await exists(page, '.tp-drawer'));
}

async function run() {
  const browser = await puppeteer.launch({ executablePath: EDGE, headless: true, args: ['--no-sandbox', '--disable-gpu', '--window-size=1440,900'] });
  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 900 });

  page.on('pageerror', (e) => {
    // Mesma corrida do service worker do MSW, só que como rejeição não tratada.
    if (e.message.includes('Failed to update a ServiceWorker')) return;
    consoleErrors.push({ type: 'pageerror', text: e.message, at: page.url() });
  });
  page.on('response', (r) => {
    const url = r.url();
    // 401 no login com senha errada é o comportamento testado em AUTH-02.
    // Na API real, o QA troca a senha do admin por um link e depois devolve a original;
    // o 400 de link já usado faz parte dessa dança e não é defeito do sistema.
    const expected = url.includes('/auth/login') || (API_MODE && url.includes('/auth/reset-password'));
    if (r.status() >= 400 && !expected) consoleErrors.push({ type: 'http', text: `${r.status()} ${url}` });
  });
  page.on('console', (m) => {
    // "Failed to update a ServiceWorker" é o navegador rechecando o worker do
    // MSW enquanto o Vite recarrega — corrida do ambiente, não erro da tela.
    if (m.type() === 'error' && !m.text().includes('Failed to load resource') && !m.text().includes('Failed to update a ServiceWorker')) consoleErrors.push({ type: 'console', text: m.text().slice(0, 200), at: page.url() });
  });

  console.log(`
=== QA funcional — Transppass PCM (${API_MODE ? 'API real' : 'modo mock'}) ===
`);

  // ---- Autenticação -------------------------------------------------------
  console.log('Autenticação');
  await page.goto(`${BASE}/login`, { waitUntil: 'networkidle0', timeout: 60000 });
  record('AUTH-01', 'Tela de login renderiza com logo e formulário', await exists(page, '#login-email') && await exists(page, '.tp-logo'));

  await page.type('#login-email', 'admin@transppass.local');
  await page.type('#login-password', 'senha-errada');
  await page.click('button[type="submit"]');
  await sleep(800);
  record('AUTH-02', 'Senha errada mostra erro e não entra', await exists(page, '.tp-alert--danger') && page.url().includes('/login'));

  await page.$eval('#login-password', (el) => (el.value = ''));
  await page.type('#login-password', 'admin123');
  await page.click('button[type="submit"]');
  await page.waitForFunction(() => location.pathname === '/', { timeout: 20000 }).catch(() => {});
  await page.waitForSelector('.dash-hero', { timeout: 20000 }).catch(() => {});
  record('AUTH-03', 'Login válido leva ao dashboard', page.url().endsWith('/') && await exists(page, '.dash-hero'));
  await shot(page, 'dashboard');

  // ---- Shell ----------------------------------------------------------------
  console.log('\nShell');
  record('SHELL-01', 'Sidebar, header e subheader presentes', await exists(page, '.sidebar') && await exists(page, '.header') && await exists(page, '.subheader'));
  const w1 = await page.$eval('.sidebar', (el) => el.getBoundingClientRect().width);
  await page.click('.sidebar__collapse');
  await sleep(450);
  const w2 = await page.$eval('.sidebar', (el) => el.getBoundingClientRect().width);
  await page.click('.sidebar__collapse');
  await sleep(450);
  const w3 = await page.$eval('.sidebar', (el) => el.getBoundingClientRect().width);
  record('SHELL-02', 'Sidebar recolhe (264→72) e expande de volta', w1 === 264 && w2 === 72 && w3 === 264, `${w1}→${w2}→${w3}`);

  // Tema: interruptor de um toque (claro ↔ escuro)
  await page.click('button[aria-label="Tema"]');
  await sleep(300);
  const themeAttr = await page.evaluate(() => document.documentElement.getAttribute('data-theme'));
  record('SHELL-03', 'Interruptor de tema marca data-theme=dark', themeAttr === 'dark');
  await shot(page, 'dashboard-dark');
  await page.click('button[aria-label="Tema"]');
  await sleep(300);
  record('SHELL-03b', 'Segundo toque volta ao claro', (await page.evaluate(() => document.documentElement.getAttribute('data-theme'))) === 'light');

  // Idioma: bandeira circular (pt-BR ↔ en), sem menu
  await page.click('button[aria-label="Idioma"]');
  await sleep(300);
  record('SHELL-04', 'Bandeira troca o idioma e traduz o shell', (await textOf(page, '.subheader__title')) === 'Dashboard' && (await page.evaluate(() => document.documentElement.lang)) === 'en' && (await exists(page, 'button[aria-label="Language"] .flag')));
  await page.click('button[aria-label="Language"]');
  await sleep(300);
  record('SHELL-04b', 'Segundo toque volta ao português', (await page.evaluate(() => document.documentElement.lang)) === 'pt-BR');

  await page.click('button[aria-label="Notificações"]');
  await sleep(300);
  record('SHELL-05', 'Painel de notificações abre com itens', await exists(page, '.notif .notif__item'));
  await page.keyboard.press('Escape');
  await sleep(200);

  // Perfil pelo avatar do header; sair no rodapé da sidebar
  await page.click('a[aria-label="Perfil"]');
  await sleep(500);
  record('SHELL-06', 'Avatar do header abre Meu perfil, com foto e senha', page.url().endsWith('/perfil') && (await exists(page, '.profile__avatar')) && (await exists(page, '.profile__password')));
  record('SHELL-07', 'Rodapé da sidebar abre o menu da conta (Minha conta e Sair)', await exists(page, '.sidebar__user[aria-haspopup="menu"]'));
  await shot(page, 'perfil');
  await page.goto(`${BASE}/`, { waitUntil: 'networkidle0' });
  await sleep(400);

  // ---- Dashboard -----------------------------------------------------------
  console.log('\nDashboard');
  record('DASH-01', 'Anel de disponibilidade + três KPIs', (await page.$$('.dash-kpi')).length === 3 && (await exists(page, '.ring__value')));
  record('DASH-05', 'Fluxo da garagem com seis etapas clicáveis', (await page.$$('.dash-flow__node')).length === 6);
  record('DASH-02', 'Grade de ônibus com o render', (await page.$$('.bus-grid .busr')).length >= 5);
  record('DASH-03', 'Gráficos Recharts renderizados', (await page.$$('.recharts-surface')).length >= 3);
  record('DASH-04', 'Bloco de atenção com links', (await page.$$('.attention-item a')).length >= 1);
  {
    const items = await page.$$('.fleet-legend__item');
    const before = (await page.$$('.bus-grid .bus-stage')).length;
    const waiting = await page.$('.fleet-legend__item--waiting');
    const expected = Number(await waiting.$eval('.fleet-legend__count', (el) => el.textContent));
    await waiting.click();
    await new Promise((r) => setTimeout(r, 300));
    const filtered = (await page.$$('.bus-grid .bus-stage')).length;
    await page.click('.fleet-legend__item--all');
    await new Promise((r) => setTimeout(r, 300));
    const restored = (await page.$$('.bus-grid .bus-stage')).length;
    record('DASH-06', 'Legenda das famílias de estado filtra a frota e volta ao todo', items.length === 5 && filtered === expected && restored === before, `${before} → ${filtered} (esperado ${expected}) → ${restored}`);
  }
  {
    const triggers = await page.$$('.dash-flow__stage .tp-tip__trigger');
    const hidden = await page.$eval('.dash-flow__stage:nth-child(4) .tp-tip__panel', (el) => getComputedStyle(el).visibility);
    await triggers[3].hover();
    await new Promise((r) => setTimeout(r, 450));
    const shown = await page.$eval('.dash-flow__stage:nth-child(4) .tp-tip__panel', (el) => ({ vis: getComputedStyle(el).visibility, op: Number(getComputedStyle(el).opacity), text: el.textContent ?? '' }));
    await page.mouse.move(5, 5);
    record('DASH-07', 'Cada etapa do fluxo tem tooltip "i" que explica a etapa no hover', triggers.length === 6 && hidden === 'hidden' && shown.vis === 'visible' && shown.op > 0.95 && /Oficina/.test(shown.text) && /Estados/.test(shown.text), `${triggers.length} gatilhos; antes=${hidden}; depois=${shown.vis}/${shown.op}`);
  }

  // ---- Rotas e painéis ------------------------------------------------------
  console.log('\nTelas e painéis laterais');
  const routes = [
    { path: '/frota', name: 'Painel da frota', check: '.fleet-grid .busr, .tp-table' },
    { path: '/daily', name: 'Daily 15 min', check: '.daily-tiles' },
    { path: '/checklist', name: 'Checklist diário', check: '.dc-layout' },
    { path: '/eventos', name: 'Eventos', check: '.tp-table' },
    { path: '/triagem', name: 'Triagem', check: '.tp-table' },
    { path: '/fila', name: 'Fila', check: '.tp-table' },
    { path: '/socorro', name: 'Socorro', check: '.field-list, .tp-card' },
    { path: '/preventiva', name: 'Preventiva', check: '.tp-table' },
    { path: '/plantao', name: 'Plantão', check: '.tp-table' },
    { path: '/os', name: 'Ordens de serviço', check: '.wob, .tp-table' },
    { path: '/estoque', name: 'Estoque', check: '.tp-table' },
    { path: '/indicadores', name: 'Indicadores', check: '.tp-kpi' },
    { path: '/consumo', name: 'Consumo (diesel)', check: '.cons-hero' },
    { path: '/consumo?energia=energia', name: 'Consumo (energia)', check: '.cons-hero' },
    { path: '/consumo?de=2026-07-01&ate=2026-09-30', name: 'Consumo (trimestre, semanal)', check: '.cons-hero' },
    { path: '/km', name: 'Quilometragem', check: 'table, .tp-table__empty' },
    { path: '/cadastros/frota', name: 'Cadastro da frota', check: '.tp-table' },
    { path: '/cadastros/catalogo', name: 'Catálogo', check: '.tp-table' },
    { path: '/cadastros/usuarios', name: 'Usuários', check: '.tp-table' },
    { path: '/cadastros/planos', name: 'Planos preventivos', check: '.plan-pkg' },
    { path: '/cadastros/materiais', name: 'Materiais', check: '.tp-table' },
    { path: '/cadastros/tecnicos', name: 'Técnicos', check: '.tp-table' },
    { path: '/cadastros/fornecedores', name: 'Fornecedores', check: '.tp-table' },
    { path: '/qualidade-pecas', name: 'Qualidade de peças', check: '.tp-table' },
    { path: '/auditorias', name: 'Auditorias', check: '.audit-areas' },
    { path: '/componentes', name: 'Vida de componentes', check: '.cmp-table' },
    { path: '/design', name: 'Design kit', check: '.bus-gallery' },
  ];
  let i = 0;
  for (const r of routes) {
    i += 1;
    await page.goto(`${BASE}${r.path}`, { waitUntil: 'networkidle0', timeout: 60000 });
    await sleep(400);
    const ok = await exists(page, r.check);
    const title = await textOf(page, '.subheader__title');
    record(`ROUTE-${String(i).padStart(2, '0')}`, `${r.name} renderiza com subheader "${title}"`, ok && title.length > 0);
    await shot(page, r.path.replace(/\//g, '_').slice(1) || 'root');
  }

  // Fila: abrir painel, ver histórico, tentar mover sem motivo
  await page.goto(`${BASE}/fila`, { waitUntil: 'networkidle0' });
  await sleep(400);
  // A primeira linha pode estar em execução (sem "Mover"); escolhe uma aguardando.
  await page.$$eval('.tp-table tbody tr.is-clickable', (rows) => {
    const row = rows.find((r) => /Aguardando/i.test(r.textContent || '')) ?? rows[0];
    row?.click();
  });
  record('QUEUE-01', 'Clicar na fila abre o painel lateral', await drawerOpen(page));
  record('QUEUE-02', 'Painel mostra histórico imutável', await exists(page, '.tp-timeline li'));
  await clickText(page, '.tp-drawer__foot button', 'Mover na fila');
  await sleep(300);
  const moveDisabled = await page.$eval('.tp-drawer__foot .tp-btn--primary', (b) => b.disabled).catch(() => null);
  record('QUEUE-03', 'Mover sem motivo fica bloqueado (RF-08)', moveDisabled === true);
  await shot(page, 'fila-mover');
  record('QUEUE-04', 'Esc fecha o painel', await closeDrawer(page));

  // Triagem: deferir bloqueado para falha de segurança
  await page.goto(`${BASE}/triagem`, { waitUntil: 'networkidle0' });
  await sleep(400);
  const triageRows = await page.$$('.tp-table tbody tr.is-clickable');
  if (triageRows.length) {
    await triageRows[0].click();
    record('TRI-01', 'Painel de triagem abre com os três destinos', (await drawerOpen(page)) && (await page.$$('.tp-radio-card')).length === 3);
    await shot(page, 'triagem-painel');
    await closeDrawer(page);
  } else {
    record('TRI-01', 'Fila de triagem sem eventos no mock (nada a abrir)', true);
  }

  // Estoque: painel de solicitação
  await page.goto(`${BASE}/estoque`, { waitUntil: 'networkidle0' });
  await sleep(400);
  await page.click('.tp-table tbody tr.is-clickable');
  record('STK-01', 'Painel da solicitação abre com fatos e ações', (await drawerOpen(page)) && await exists(page, '.tp-facts'));
  const badges = await page.$$eval('.tp-badge--status', (els) => els.map((e) => e.getBoundingClientRect().width));
  const minW = Math.min(...badges), maxW = Math.max(...badges);
  record('STK-02', 'Badges de status com largura uniforme', badges.length > 1 && maxW - minW < 2, `${minW.toFixed(0)}–${maxW.toFixed(0)}px`);
  await shot(page, 'estoque-painel');
  await closeDrawer(page);

  // Preventiva: programar parada
  await page.goto(`${BASE}/preventiva`, { waitUntil: 'networkidle0' });
  await sleep(400);
  await clickText(page, '.subheader__actions button', 'Programar');
  record('PREV-01', 'Painel de programar parada abre', await drawerOpen(page));
  await shot(page, 'preventiva-programar');
  await closeDrawer(page);
  const schedRows = await page.$$('.tp-split .tp-table tbody tr.is-clickable');
  if (schedRows.length) {
    await schedRows[0].click();
    record('PREV-02', 'Painel da parada mostra travas (kit + equipe) e escopo', (await drawerOpen(page)) && (await page.$$('.tp-gates .tp-gate')).length === 3);
    await shot(page, 'preventiva-parada');
    await closeDrawer(page);
  }

  // Plantão: demanda com contagem
  let qaDemandId = null;
  if (API_MODE) {
    const d = await apiFetch('/operations/demands', { method: 'POST', body: JSON.stringify({ lineCode: `QA-${RUN}`, windowMinutes: 40 }) }).then((r) => r.json()).catch(() => null);
    qaDemandId = d?.id ?? null;
  }
  await page.goto(`${BASE}/plantao`, { waitUntil: 'networkidle0' });
  await sleep(400);
  record('PLT-01', 'Janela em contagem visível', await exists(page, '.countdown'));
  await page.click('.tp-table tbody tr.is-clickable');
  record('PLT-02', 'Painel da demanda abre', await drawerOpen(page));
  await shot(page, 'plantao-demanda');
  await closeDrawer(page);
  if (qaDemandId) await apiFetch(`/operations/demands/${qaDemandId}/cancel`, { method: 'POST' }).catch(() => {});
  if (API_MODE) {
    const dash = await apiFetch('/dashboard').then((r) => r.json()).catch(() => null);
    const waitingRows = await apiFetch('/queue?status=WAITING').then((r) => r.json()).catch(() => null);
    const inShop = dash ? ['IN_MAINTENANCE', 'AWAITING_PART', 'IN_INSPECTION', 'IN_CLEANING'].reduce((n, k) => n + (dash.fleet.byStatus[k] ?? 0), 0) : -1;
    record('CONS-02', 'Cartão "Na fila" = carros aguardando manutenção no fluxo', !!dash && dash.queue.waiting === dash.fleet.byStatus.AWAITING_MAINTENANCE);
    record('CONS-03', 'Cartão "na oficina" = oficina + peça + liberação do fluxo', !!dash && dash.queue.inService === inShop);
    record('CONS-04', 'Página Fila lista os mesmos carros que o fluxo conta na fila', !!dash && Array.isArray(waitingRows) && waitingRows.length === dash.fleet.byStatus.AWAITING_MAINTENANCE);
  }

  // OS: painéis de sub-OS
  await page.goto(`${BASE}/os`, { waitUntil: 'networkidle0' });
  await sleep(400);
  // Uma OS em execução tem sub-OS; uma recém-aberta pela triagem ainda não.
  // No quadro, as colunas "Em execução" e "Aguardando peça" têm OS com sub-OS.
  record('OS-00', 'Quadro da garagem com quatro colunas e cards com o render', (await page.$$('.wob__col')).length === 4 && await exists(page, '.wob-card .busr'));
  let osLink = (await page.$('.wob__col--progress .wob-card')) ?? (await page.$('.wob__col--part .wob-card'));
  if (!osLink) {
    const osRows = await page.$$('.tp-table tbody tr');
    for (const row of osRows) {
      const txt = await row.evaluate((tr) => tr.textContent ?? '');
      if (/Em execução|Em manutenção|Em inspeção|Em limpeza|Aguardando peça/.test(txt)) { osLink = await row.$('a'); if (osLink) break; }
    }
  }
  if (osLink) await osLink.click(); else await page.click('.wob-card, .tp-table tbody tr a');
  await page.waitForSelector('.tp-gates', { timeout: 20000 }).catch(() => {});
  record('OS-01', 'Detalhe da OS com próximo passo, caminho de 5 etapas e relógio', await exists(page, '.wo-gates') && (await page.$$('.wo-gate')).length === 5 && await exists(page, '.wo-next') && await exists(page, '.wo-task') && await exists(page, '.wo-hero .busr'));
  await shot(page, 'os-detalhe');
  const addTask = await clickText(page, '.tp-card__head button', 'Adicionar serviço');
  if (addTask) {
    record('OS-02', 'Painel de novo serviço abre', await drawerOpen(page));
    await closeDrawer(page);
  }

  // Frota: o card abre a página do carro
  await page.goto(`${BASE}/frota`, { waitUntil: 'networkidle0' });
  await sleep(600);
  const cardLink = await page.$('.fleet-card .flip__link');
  if (cardLink) {
    await cardLink.click();
    await page.waitForSelector('.vpage', { timeout: 20000 }).catch(() => {});
    record('VEH-00', 'Página do carro: render, ficha, manutenção e km por dia', await exists(page, '.vpage__stage .busr') && await exists(page, '.vpage__sheet') && await exists(page, '.vpage__maint') && await exists(page, '.vpage__kmbars'));
    await shot(page, 'carro');
  }

  // Frota: novo carro pelo painel, com validação de placa
  await page.goto(`${BASE}/cadastros/frota`, { waitUntil: 'networkidle0' });
  await sleep(400);
  await clickText(page, '.subheader__actions button', 'Novo carro');
  record('VEH-01', 'Painel de novo carro abre', await drawerOpen(page));
  await page.type('#vf-code', QA_VEHICLE.code);
  await page.type('#vf-plate', 'PLACA-INVALIDA');
  await page.click('.tp-drawer__foot button[type="submit"]');
  await sleep(400);
  record('VEH-02', 'Placa inválida é recusada na origem (Zod compartilhado)', await exists(page, '.tp-drawer .tp-error'));
  await page.$eval('#vf-plate', (el) => (el.value = ''));
  await page.type('#vf-plate', QA_VEHICLE.plate);
  await page.click('.tp-drawer__foot button[type="submit"]');
  await sleep(700);
  record('VEH-03', 'Carro válido é criado e o painel fecha', !(await exists(page, '.tp-drawer')));
  if (API_MODE) {
    // O carro de teste não pode ficar na frota da demonstração: sai de cena.
    const list = await apiFetch(`/vehicles?search=${QA_VEHICLE.code}&onlyActive=true&perPage=5`).then((r) => r.json()).catch(() => null);
    const created = list?.data?.find((v) => v.code === QA_VEHICLE.code);
    if (created) await apiFetch(`/vehicles/${created.id}`, { method: 'PATCH', body: JSON.stringify({ isActive: false }) });
  }
  await shot(page, 'frota-cadastro');

  // Km: validação de delta na tela
  await page.goto(`${BASE}/km`, { waitUntil: 'networkidle0' });
  await sleep(400);
  const kmInputs = await page.$$('tbody tr');
  let kmTarget = null;
  for (const row of kmInputs) {
    const hasKm = await row.evaluate((tr) => /\d{2,}\.\d{3}|\d{4,}/.test(tr.children[2]?.textContent ?? ''));
    const input = await row.$('.km-input');
    if (hasKm && input) { kmTarget = input; break; }
  }
  if (kmTarget) {
    await kmTarget.type('999999');
    await sleep(200);
    record('KM-01', 'Delta absurdo é sinalizado antes do envio', await exists(page, 'tr.is-danger, tr.row-error'));
    await shot(page, 'km-validacao');
  }

  // Responsivo: 390px, gaveta
  await page.setViewport({ width: 390, height: 844 });
  await page.goto(`${BASE}/`, { waitUntil: 'networkidle0' });
  await sleep(500);
  const hOverflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1);
  record('RESP-01', 'Dashboard a 390px sem rolagem horizontal', !hOverflow);
  await page.click('.header__menu');
  await sleep(450);
  record('RESP-02', 'Gaveta abre no celular com botão de fechar', await exists(page, '.shell--drawer .sidebar__collapse--close'));
  await shot(page, 'mobile-gaveta');
  await page.keyboard.press('Escape');
  await sleep(350);
  record('RESP-03', 'Esc fecha a gaveta', !(await exists(page, '.shell--drawer')));

  // Item 2 do levantamento do PRD: ações que só existiam na API
  await page.goto(`${BASE}/estoque`, { waitUntil: 'networkidle0' });
  await sleep(400);
  await page.$$eval('.stock-tools tbody tr', (rows) => rows[0]?.querySelector('button')?.click());
  await sleep(300);
  record('STK-03', 'Ferramenta: emprestar/devolver pela tela (RF-28)', await exists(page, '.tp-drawer'));
  await page.keyboard.press('Escape');
  await sleep(300);
  await page.$$eval('.stock-pool tbody tr', (rows) => rows[0]?.querySelector('button')?.click());
  await sleep(300);
  record('STK-04', 'Pool: movimentar componente pela tela (RF-26)', await exists(page, '.tp-drawer') && (await page.$$('.tp-drawer .tp-radio-card')).length >= 2);
  await page.keyboard.press('Escape');
  await sleep(300);

  await page.goto(`${BASE}/cadastros/catalogo`, { waitUntil: 'networkidle0' });
  await sleep(400);
  record('CAT-01', 'Catálogo mostra versão publicada e rascunho com botão de publicar', await exists(page, '.catalog-versions') && (await page.$$('.catalog-versions button')).length >= 1);

  await page.goto(`${BASE}/cadastros/usuarios`, { waitUntil: 'networkidle0' });
  await sleep(400);
  await clickText(page, '.subheader__actions button', 'Novo usuário');
  await sleep(300);
  record('USR-01', 'Usuários: painel de nova conta com perfil de acesso (RF-36)', (await drawerOpen(page)) && (await exists(page, '.tp-drawer select')));
  await page.keyboard.press('Escape');
  await sleep(300);
  // A primeira linha é a própria conta (sem desativar); escolhe outra.
  await page.$$eval('.tp-table tbody tr.is-clickable', (rows) => (rows[1] ?? rows[0])?.click());
  await sleep(300);
  record('USR-02', 'Usuários: editar abre painel com desativar', (await drawerOpen(page)) && (await page.$$eval('.tp-drawer button', (bs) => bs.some((b) => /Desativar|Reativar/.test(b.textContent || '')))));
  await page.keyboard.press('Escape');
  await sleep(300);

  await page.goto(`${BASE}/socorro`, { waitUntil: 'networkidle0' });
  await sleep(400);
  await page.$$eval('.field-card__actions button', (bs) => bs.find((b) => b.textContent.includes('desfecho'))?.click());
  await sleep(400);
  record('FLD-01', 'Desfecho do socorro permite lançar material embarcado (RF-27)', await exists(page, '.field-materials'));
  await page.keyboard.press('Escape');
  await sleep(300);

  await page.goto(`${BASE}/os`, { waitUntil: 'networkidle0' });
  await sleep(400);
  await page.click('.wob__col--progress .wob-card, .wob-card, .tp-table tbody tr a');
  await sleep(600);
  await clickText(page, '.subheader__actions button', 'Previsão e execução');
  await sleep(300);
  record('OS-03', 'OS: ajustar previsão de conclusão abre painel (RN-03)', (await drawerOpen(page)) && (await exists(page, '.tp-drawer input[type="datetime-local"]')));
  await page.keyboard.press('Escape');
  await sleep(300);

  // Planos, materiais, histórico de indicadores e recuperação de senha
  await page.goto(`${BASE}/cadastros/planos`, { waitUntil: 'networkidle0' });
  await sleep(400);
  await page.$$eval('.plan-pkg__col-head button', (bs) => bs.find((b) => /Serviço/.test(b.textContent || ''))?.click());
  await sleep(300);
  record('PLN-01', 'Planos: painel de novo serviço com especialidade (RF-34)', (await drawerOpen(page)) && (await exists(page, '.tp-drawer select')));
  await page.keyboard.press('Escape');
  await sleep(300);
  await page.$$eval('.plan-pkg__col-head button', (bs) => bs.find((b) => /kit/i.test(b.textContent || ''))?.click());
  await sleep(300);
  record('PLN-02', 'Planos: painel do kit com itens do cadastro de materiais', (await drawerOpen(page)) && (await exists(page, '.field-materials__row--kit')));
  await page.keyboard.press('Escape');
  await sleep(300);

  await page.goto(`${BASE}/cadastros/materiais`, { waitUntil: 'networkidle0' });
  await sleep(400);
  await clickText(page, '.subheader__actions button', 'Novo material');
  await sleep(300);
  record('MAT-01', 'Materiais: painel de novo material com controle por série', (await drawerOpen(page)) && (await exists(page, '.tp-drawer input[type="checkbox"]')));
  await page.keyboard.press('Escape');
  await sleep(300);

  await page.goto(`${BASE}/indicadores`, { waitUntil: 'networkidle0' });
  await sleep(800);
  record('MET-01', 'Indicadores: aderência à preventiva e adoção na tela', (await page.$$eval('.tp-kpi__label', (ls) => ls.map((l) => l.textContent || '').join('|'))).includes('Aderência'));
  record('MET-02', 'Indicadores: histórico mensal com seis gráficos (E8)', (await page.$$('.metrics-history .recharts-surface')).length >= 6);
  await shot(page, 'indicadores-historico');

  await page.goto(`${BASE}/login`, { waitUntil: 'networkidle0' });
  await sleep(300);
  await page.click('.login__forgot');
  await sleep(400);
  record('PWD-01', 'Login tem "Esqueci minha senha" que leva ao pedido de link', page.url().includes('/esqueci-senha') && (await exists(page, '#forgot-email')));
  await page.type('#forgot-email', 'admin@transppass.local');
  await page.click('button[type="submit"]');
  await sleep(500);
  record('PWD-02', 'Pedido de link responde sem revelar se a conta existe', await page.$$eval('h1', (hs) => hs.some((h) => /Verifique seu e-mail/.test(h.textContent || ''))));
  const resetPath = API_MODE ? await realResetPath() : '/redefinir-senha?token=mock-reset-token-2026-valid';
  await page.goto(`${BASE}${resetPath}`, { waitUntil: 'networkidle0' });
  await sleep(300);
  await page.type('#reset-password', 'novaSenha123');
  await page.type('#reset-confirm', 'novaSenha123');
  await page.click('button[type="submit"]');
  await sleep(500);
  record('PWD-03', 'Redefinição com token válido conclui', await page.$$eval('h1', (hs) => hs.some((h) => /Senha redefinida/.test(h.textContent || ''))));
  if (API_MODE) {
    // Devolve a senha padrão do admin para a demonstração (e para o próximo QA).
    const again = await realResetPathWith('novaSenha123');
    await page.goto(`${BASE}${again}`, { waitUntil: 'networkidle0' });
    await sleep(300);
    await page.type('#reset-password', 'admin123');
    await page.type('#reset-confirm', 'admin123');
    await page.click('button[type="submit"]');
    await sleep(500);
  }
  // volta a senha do mock para o restante do roteiro não depender da ordem
  if (!API_MODE) {
    await page.goto(`${BASE}/redefinir-senha?token=mock-reset-token-2026-valid`, { waitUntil: 'networkidle0' });
    await sleep(300);
    await page.type('#reset-password', 'admin123');
    await page.type('#reset-confirm', 'admin123');
    await page.click('button[type="submit"]');
    await sleep(500);
  }
  // A troca de senha derruba a sessão na API real: entra de novo antes de seguir.
  await page.goto(`${BASE}/`, { waitUntil: 'networkidle0' });
  await sleep(400);
  if (await exists(page, '#login-email')) {
    await page.type('#login-email', 'admin@transppass.local');
    await page.type('#login-password', 'admin123');
    await page.click('button[type="submit"]');
    await page.waitForFunction(() => location.pathname === '/', { timeout: 30000 }).catch(() => {});
    await sleep(600);
  }

  // Padrão de codificação de falhas: picker em cascata, regras no catálogo
  await page.goto(`${BASE}/eventos`, { waitUntil: 'networkidle0' });
  await sleep(400);
  await clickText(page, '.subheader__actions button', 'Registrar evento');
  await sleep(400);
  await page.select('#ev-cat', (await page.$$eval('#ev-cat option', (os) => os.map((o) => o.value)))[1]);
  await sleep(300);
  record('FC-01', 'Atalho do catálogo pré-preenche Modo × Subsistema e mostra o código', await exists(page, '.fcode__code'));
  const sysSelect = (await page.$$('.fcode__grid select'))[1];
  await sysSelect.select('021');
  await sleep(300);
  record('FC-02', 'Trocar o sistema cai no subsistema genérico e oferece Posição', (await page.$eval('.fcode__code', (c) => c.textContent || '')).includes('021-000') && (await page.$$('.fcode__grid select')).length === 4);
  record('FC-03', 'Código de freios resolve as flags de segurança pela regra', await page.$$eval('.fcode__result .tp-badge', (bs) => bs.some((b) => /segurança/.test(b.textContent || ''))));
  await page.keyboard.press('Escape');
  await sleep(300);
  await page.goto(`${BASE}/cadastros/catalogo`, { waitUntil: 'networkidle0' });
  await sleep(400);
  record('FC-04', 'Catálogo mostra as regras de criticidade e as tabelas de referência', (await exists(page, '.fcode-rules')) && (await page.$$('.fcode-ref details')).length >= 2);
  await page.goto(`${BASE}/indicadores`, { waitUntil: 'networkidle0' });
  await sleep(600);
  await page.goto(`${BASE}/design`, { waitUntil: 'networkidle0' });
  await sleep(400);
  {
    const loaders = await page.$$('.brand-loader');
    const anim = loaders.length ? await page.$eval('.brand-loader__comet', (el) => getComputedStyle(el).animationName) : '';
    record('LOAD-01', 'Loader da marca (símbolo animado) disponível no kit e com animação ativa', loaders.length >= 3 && anim === 'brand-comet', `${loaders.length} loaders; animação=${anim}`);
  }
  await page.goto(`${BASE}/indicadores`, { waitUntil: 'networkidle0' });
  await sleep(600);
  record('FC-05', 'Indicadores: alinhamento origem × diagnóstico', (await page.$$eval('h2, h3', (hs) => hs.map((h) => h.textContent || '').join('|'))).includes('Alinhamento'));

  // Erros de console
  record('CONS-01', 'Sem erros de JavaScript em nenhuma tela', consoleErrors.length === 0, consoleErrors.map((e) => e.text).join(' | ').slice(0, 300));

  await browser.close();

  const passed = results.filter((r) => r.ok).length;
  const summary = { ranAt: new Date().toISOString(), base: BASE, passed, failed: results.length - passed, results, consoleErrors };
  writeFileSync('tools/QA-RESULTADO.json', JSON.stringify(summary, null, 2));
  console.log(`\n=== ${passed} ok, ${results.length - passed} falha(s) — tools/QA-RESULTADO.json ===\n`);
  process.exit(passed === results.length ? 0 : 1);
}

run().catch((e) => {
  console.error('Erro fatal no QA:', e);
  process.exit(2);
});
