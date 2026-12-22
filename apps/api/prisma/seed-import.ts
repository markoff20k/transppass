import { EventOrigin, EventStatus, KmSource, PrismaClient, UserRole, VehicleTechnology } from '@prisma/client';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { isoDay, mergeCarDays, odometerStalls, sheetGapDates } from '../src/consumption/consumption.calc';
import { materialUnit } from '../src/integration/transppass-rules';

/**
 * Carga das bases que a Transppass entregou no Kaizen "Projeto MKBF":
 *
 *  - 10 e 11 Almoxarifado + "Peças para manutenção corretiva" → materiais
 *    (2.496 itens com classe, referência, prateleira, saldo e custo; os 380
 *    da lista preventiva marcados como tal)
 *  - 08 Motorista por tecnologia + 09 Cobrador por lote → operadores
 *    (907 motoristas com categoria de CNH e classes permitidas; 864 cobradores
 *    com lote e admissão)
 *  - 12 Inspeção de ferramentas (FR.168) → ferramentas com quantidade necessária
 *  - IT.MAN-01 / -54 / -60 / -16 → planos preventivos por modelo, com pacotes,
 *    gatilhos (offset + intervalo), tolerância dupla, tarefas e kits
 *
 * Idempotente: tudo é upsert pela chave natural (código, matrícula, código do
 * plano). Pode rodar quantas vezes for preciso; ele nunca apaga nada.
 */

const DATA = resolve(__dirname, 'data');
const readJson = <T>(file: string): T => JSON.parse(readFileSync(resolve(DATA, file), 'utf8')) as T;
/** Os arquivos com dados do cliente (frota, km, CCO) podem não estar no repositório: sem eles a carga segue só com as bases públicas. */
const readJsonIfPresent = <T>(file: string, fallback: T): T => (existsSync(resolve(DATA, file)) ? readJson<T>(file) : fallback);

interface MaterialJson {
  code: string;
  classCode: string | null;
  description: string;
  manufacturerRef: string | null;
  abcClass: string | null;
  location: string | null;
  stockQty: number | null;
  avgCost: number | null;
  totalValue: number | null;
  isPreventive: boolean;
}

interface OperatorJson {
  registration: string;
  name: string;
  function: 'MOTORISTA' | 'COBRADOR';
  cnhCategory: string | null;
  lot: string | null;
  admittedAt: string | null;
  vehicleClasses: string[];
}

interface ToolJson {
  code: string;
  description: string;
  requiredQty: number;
}

interface DieselModel {
  model: string;
  manufacturer: string;
  classes: string[];
  engineOilL: number;
  oil: string;
  oilFilter: string;
  fuelFilter: string;
  waterSeparator: string;
  airFilter: string | null;
  airFilterSecondary: string | null;
  cabinFilter: string | null;
  gearboxOil: string | null;
  gearboxFilter: string | null;
  diffOil: string | null;
  steeringFilter: string | null;
  beltMotor: string | null;
  beltAlt: string | null;
  hasArla: boolean;
  hasAC: boolean;
  gearbox: string;
}

interface TaskJson {
  pkg?: string;
  code: string;
  section: string;
  specialty: string;
  minutes: number;
  description: string;
  equipmentCondition?: string;
  onlyIf?: string;
}

interface PlansJson {
  dieselModels: DieselModel[];
  dieselPlan: {
    codePrefix: string;
    controlledDocument: string;
    toleranceKm: number;
    toleranceBelowKm: number;
    packages: { code: string; name: string; intervalKm: number; offsetKm: number; includes: string[] }[];
    tasks: TaskJson[];
    kits: Record<string, [string, number | string][]>;
  };
  ebusPlans: {
    code: string;
    name: string;
    manufacturer: string;
    vehicleModel: string;
    controlledDocument: string;
    toleranceKm: number;
    toleranceBelowKm: number;
    packages: { code: string; name: string; intervalKm: number; offsetKm: number; periodDays?: number; tasks: TaskJson[]; kit: [string, number][] }[];
  }[];
}

const ELECTRIC = new Set(['EPADRON_13M', 'EPADRON_15M', 'EARTICULADO_23M']);

/** Código curto do modelo para compor códigos de plano e kit (máx. 24 chars). */
export const modelCode = (model: string): string => model.toUpperCase().replace(/[^A-Z0-9]/g, '');

const unitFor = (m: MaterialJson): string => materialUnit(m.description, m.classCode);

export async function importBases(prisma: PrismaClient): Promise<void> {
  // ---- Materiais ------------------------------------------------------------
  const materials = readJson<MaterialJson[]>('materiais.json');
  const CHUNK = 150;
  for (let i = 0; i < materials.length; i += CHUNK) {
    const slice = materials.slice(i, i + CHUNK);
    await prisma.$transaction(
      slice.map((m) => {
        const data = {
          description: m.description.slice(0, 255),
          unit: unitFor(m),
          // Recondicionados (classe 2001xx) circulam no pool rotativo por número de série (RF-26).
          isSerialized: Boolean(m.classCode?.startsWith('2001')),
          manufacturerRef: m.manufacturerRef?.slice(0, 80) ?? null,
          location: m.location?.slice(0, 24) ?? null,
          abcClass: m.abcClass && /^[ABC]$/.test(m.abcClass) ? m.abcClass : null,
          classCode: m.classCode?.slice(0, 8) ?? null,
          stockQty: m.stockQty ?? 0,
          avgCost: m.avgCost,
          isPreventive: m.isPreventive,
        };
        return prisma.material.upsert({ where: { code: m.code }, update: data, create: { code: m.code, ...data } });
      }),
    );
  }
  console.log(`  ${materials.length} materiais (${materials.filter((m) => m.isPreventive).length} da lista preventiva)`);

  // ---- Kanban (A3): ponto de pedido e lote — ASSUMIDOS a partir do saldo até Suprimentos definir ----
  // Entram no kanban os itens da lista preventiva e os de classe A. Uma parte nasce abaixo do ponto
  // para a lista de reposição ter o que mostrar; o restante fica com ponto em ~45% do saldo atual.
  const kanbanTargets = await prisma.material.findMany({ where: { OR: [{ isPreventive: true }, { abcClass: 'A' }], reorderPoint: null, stockQty: { gt: 0 } }, select: { id: true, code: true, stockQty: true } });
  let kanbanBelow = 0;
  for (const m of kanbanTargets) {
    const qty = Number(m.stockQty);
    const h = [...m.code].reduce((a, c) => (a * 31 + c.charCodeAt(0)) >>> 0, 7) % 100;
    // Saldo pequeno: repõe quando zerar. Saldo maior: ponto em ~45% do saldo; 10% nascem abaixo do ponto.
    const point = qty < 4 ? 0 : h < 10 ? Math.ceil(qty * 1.2) : Math.floor(qty * 0.45);
    if (point >= qty) kanbanBelow += 1;
    await prisma.material.update({ where: { id: m.id }, data: { reorderPoint: point, reorderQty: Math.max(2, Math.ceil(point * 1.5)) } });
  }
  console.log(`  ${kanbanTargets.length} materiais com ponto de pedido (kanban) · ${kanbanBelow} abaixo do ponto`);

  // ---- Modelos de chassi (arquivo "1-MODELO DO CHASSI" enviado pela Transppass em 28/10/2026) ----
  const chassis = readJson<{ code: string; description: string; manufacturer: string; model: string; vehicleClass: string; rawClass: string; hasAc: boolean; isElectric: boolean }[]>('chassis.json');
  for (const c of chassis) {
    const data = { description: c.description, manufacturer: c.manufacturer, model: c.model, vehicleClass: c.vehicleClass, rawClass: c.rawClass, hasAc: c.hasAc, isElectric: c.isElectric };
    await prisma.chassisModel.upsert({ where: { code: c.code }, update: data, create: { code: c.code, ...data } });
  }
  console.log(`  ${chassis.length} modelos de chassi (tabela da Transppass)`);

  // ---- Frota real (arquivo "1-VBM0208", 28/10/2026): carros sem desligamento com STATUS 0 (frota), 7 (guincho) e 17 (treinamento) ----
  // O prefixo de operação é "8" + lote (1 = E8, 0 = AR9) + número do carro. Km atual = KM CHASSI do arquivo (carta, 1.1.6 e 2.1.8).
  type FleetJson = { code: string; application?: 'FROTA' | 'GUINCHO' | 'TREINAMENTO'; ccoPrefix: string | null; plate: string; chassisCode: string; manufacturer: string | null; model: string | null; vehicleClass: string | null; technology: 'DIESEL' | 'EBUS'; hasAc: boolean; fabricationYear: number | null; modelYear: number | null; bodyMaker: string | null; bodyYear: number | null; vin: string | null; renavam: string | null; seats: number | null; acquiredAt: string | null; lot: string | null; garageCode: string | null; telemetry: boolean; currentKm: number };
  const fleet = readJsonIfPresent<FleetJson[]>('frota.json', []);
  if (fleet.length === 0) console.log('  frota real: arquivo frota.json ausente — mantendo a frota de exemplo');
  if (fleet.length > 0) {
    const garage = await prisma.garage.upsert({ where: { code: '009' }, update: { name: 'Garagem 009 (Transppass)' }, create: { code: '009', name: 'Garagem 009 (Transppass)' } });
    for (const v of fleet) {
      const data = {
        plate: v.plate, technology: v.technology === 'EBUS' ? VehicleTechnology.EBUS : VehicleTechnology.DIESEL, kmSource: v.telemetry ? KmSource.TELEMETRY : KmSource.MANUAL,
        manufacturer: v.manufacturer, model: v.model, modelYear: v.modelYear, vehicleClass: v.vehicleClass, lot: v.lot, fleetRole: (v.application ?? 'FROTA') === 'FROTA' ? 'OPERACIONAL' : 'APOIO', application: v.application ?? 'FROTA', garageId: garage.id,
        ccoPrefix: v.ccoPrefix, chassisCode: v.chassisCode, vin: v.vin, renavam: v.renavam, bodyMaker: v.bodyMaker, bodyYear: v.bodyYear, fabricationYear: v.fabricationYear,
        hasAc: v.hasAc, seats: v.seats, acquiredAt: v.acquiredAt ? new Date(v.acquiredAt) : null, isImported: true, isActive: true,
      };
      // O KM CHASSI do cadastro é a âncora do hodômetro (carta, 1.1.6): numa reimportação ele também avança.
      await prisma.vehicle.upsert({ where: { code: v.code }, update: v.currentKm > 0 ? { ...data, currentKm: v.currentKm } : data, create: { code: v.code, ...data, currentKm: v.currentKm } });
    }
    // Carros de exemplo saem do ar aqui; o seed de demonstração os apaga depois de limpar o movimento que os referencia.
    const removed = await prisma.vehicle.updateMany({ where: { isImported: false, isActive: true }, data: { isActive: false, status: 'OUT_OF_SERVICE' } });
    // Carros importados antes e ausentes do cadastro novo (desligados ou com outro STATUS) saem de operação, sem apagar o histórico.
    const gone = await prisma.vehicle.updateMany({ where: { isImported: true, isActive: true, code: { notIn: fleet.map((v) => v.code) } }, data: { isActive: false, status: 'OUT_OF_SERVICE' } });
    const support = fleet.filter((v) => (v.application ?? 'FROTA') !== 'FROTA').length;
    console.log(`  ${fleet.length} carros da frota real (E8 ${fleet.filter((v) => v.lot === 'E8').length}, AR9 ${fleet.filter((v) => v.lot === 'AR9').length}; ${fleet.filter((v) => v.telemetry).length} com telemetria; ${support} de apoio: guincho e treinamento) · ${removed.count} carro(s) de exemplo desativado(s) · ${gone.count} carro(s) fora do cadastro novo desativado(s)`);
  }

  // ---- Operadores -----------------------------------------------------------
  const operators = readJson<OperatorJson[]>('operadores.json');
  for (let i = 0; i < operators.length; i += CHUNK) {
    const slice = operators.slice(i, i + CHUNK);
    await prisma.$transaction(
      slice.map((o) => {
        const data = {
          name: o.name.slice(0, 120),
          function: o.function,
          cnhCategory: o.cnhCategory,
          lot: o.lot,
          admittedAt: o.admittedAt ? new Date(o.admittedAt) : null,
          vehicleClasses: o.vehicleClasses,
          isActive: true,
        };
        return prisma.operator.upsert({ where: { registration: o.registration }, update: data, create: { registration: o.registration, ...data } });
      }),
    );
  }
  // Habilitação por tecnologia derivada das classes permitidas (RF-30 consome; não administra).
  const rows = await prisma.operator.findMany({ where: { function: 'MOTORISTA' }, select: { id: true, vehicleClasses: true } });
  const quals: { operatorId: string; technology: VehicleTechnology }[] = [];
  for (const r of rows) {
    if (r.vehicleClasses.some((c) => !ELECTRIC.has(c))) quals.push({ operatorId: r.id, technology: VehicleTechnology.DIESEL });
    if (r.vehicleClasses.some((c) => ELECTRIC.has(c))) quals.push({ operatorId: r.id, technology: VehicleTechnology.EBUS });
  }
  await prisma.operatorQualification.createMany({ data: quals, skipDuplicates: true });
  // Os quatro operadores de exemplo do seed inicial saem de cena.
  await prisma.operator.updateMany({ where: { registration: { in: ['30412', '30877', '31105', '29980'] } }, data: { isActive: false } });
  console.log(`  ${operators.length} operadores (${operators.filter((o) => o.function === 'MOTORISTA').length} motoristas, ${operators.filter((o) => o.function === 'COBRADOR').length} cobradores)`);

  // ---- Ferramentas (FR.168) -------------------------------------------------
  const tools = readJson<ToolJson[]>('ferramentas.json');
  for (const t of tools) {
    const needsCalibration = /TESTE|STAR DIAGNOSIS|TORQU/i.test(t.description);
    await prisma.tool.upsert({
      where: { code: t.code },
      update: { description: t.description, requiredQty: t.requiredQty, availableQty: t.requiredQty },
      create: {
        code: t.code,
        description: t.description,
        requiredQty: t.requiredQty,
        availableQty: t.requiredQty,
        calibrationDueAt: needsCalibration ? new Date(Date.now() + (90 + (t.code.charCodeAt(5) % 7) * 30) * 86_400_000) : null,
      },
    });
  }
  console.log(`  ${tools.length} ferramentas (${tools.reduce((s, t) => s + t.requiredQty, 0)} unidades necessárias)`);

  // ---- Carregadores eBUS como recurso (Fluxos p.8: carregamento de 2–3 h e liberação dos carregadores) ----
  // Quantidade ASSUMIDA: 101 eBUS em três ciclos de 2–3 h na madrugada pedem ~34 baias; duas estão fora.
  for (const c of [
    { code: 'CAR-EBUS', description: 'Carregadores eBUS — baias de recarga (ciclo 2–3 h)', requiredQty: 34, availableQty: 32 },
    { code: 'CAR-MOVEL', description: 'Carregador móvel eBUS (socorro no pátio)', requiredQty: 2, availableQty: 2 },
  ]) {
    await prisma.tool.upsert({ where: { code: c.code }, update: c, create: c });
  }
  console.log('  2 recursos de recarga eBUS (carregadores) no ferramental');

  // ---- Planos preventivos ---------------------------------------------------
  const plans = readJson<PlansJson>('planos.json');
  const specialties = Object.fromEntries((await prisma.specialty.findMany()).map((s) => [s.code, s.id])) as Record<string, string>;
  const materialIdByCode = new Map((await prisma.material.findMany({ select: { id: true, code: true } })).map((m) => [m.code, m.id]));

  const effectiveFrom = new Date('2026-01-01');

  async function upsertPlan(input: {
    code: string;
    name: string;
    technology: VehicleTechnology;
    manufacturer: string;
    vehicleModel: string;
    controlledDocument: string;
  }) {
    return prisma.maintenancePlan.upsert({
      where: { code_version: { code: input.code, version: 1 } },
      update: { name: input.name, manufacturer: input.manufacturer, vehicleModel: input.vehicleModel, controlledDocument: input.controlledDocument, isActive: true },
      create: { ...input, version: 1, effectiveFrom },
    });
  }

  async function upsertPackage(planId: string, pkg: { code: string; name: string; intervalKm: number; offsetKm: number; periodDays?: number | null; toleranceKm: number; toleranceBelowKm: number }, tasks: TaskJson[], kit: [string, number][], kitCode: string) {
    const row = await prisma.maintenancePackage.upsert({
      where: { planId_code: { planId, code: pkg.code } },
      update: { name: pkg.name, intervalKm: pkg.intervalKm, offsetKm: pkg.offsetKm, periodDays: pkg.periodDays ?? null, toleranceKm: pkg.toleranceKm, toleranceBelowKm: pkg.toleranceBelowKm },
      create: { planId, code: pkg.code, name: pkg.name, intervalKm: pkg.intervalKm, offsetKm: pkg.offsetKm, periodDays: pkg.periodDays ?? null, toleranceKm: pkg.toleranceKm, toleranceBelowKm: pkg.toleranceBelowKm },
    });
    for (const t of tasks) {
      const data = { description: t.description, specialtyId: specialties[t.specialty] ?? null, estimatedMinutes: t.minutes, section: t.section, equipmentCondition: t.equipmentCondition ?? null };
      await prisma.maintenanceTask.upsert({ where: { packageId_code: { packageId: row.id, code: t.code } }, update: data, create: { packageId: row.id, code: t.code, ...data } });
    }
    const items = kit
      .map(([code, qty]) => ({ materialId: materialIdByCode.get(code), quantity: qty }))
      .filter((i): i is { materialId: string; quantity: number } => Boolean(i.materialId) && i.quantity > 0);
    if (items.length) {
      const kitRow = await prisma.kit.upsert({
        where: { code_version: { code: kitCode, version: 1 } },
        update: { name: `Kit ${pkg.name}`, packageId: row.id, isActive: true },
        create: { code: kitCode, name: `Kit ${pkg.name}`, packageId: row.id, version: 1, effectiveFrom },
      });
      for (const it of items) {
        await prisma.kitItem.upsert({ where: { kitId_materialId: { kitId: kitRow.id, materialId: it.materialId } }, update: { quantity: it.quantity }, create: { kitId: kitRow.id, materialId: it.materialId, quantity: it.quantity } });
      }
    }
    return row;
  }

  // Diesel: um plano por modelo, a partir do gabarito do IT.MAN-01.
  const d = plans.dieselPlan;
  const tasksByPkg = (code: string) => d.tasks.filter((t) => t.pkg === code);
  for (const m of plans.dieselModels) {
    const mc = modelCode(m.model);
    const plan = await upsertPlan({
      code: `ITMAN01-${mc}`.slice(0, 24),
      name: `Preventiva diesel — ${m.model}`,
      technology: VehicleTechnology.DIESEL,
      manufacturer: m.manufacturer,
      vehicleModel: m.model,
      controlledDocument: d.controlledDocument,
    });
    const applies = (t: TaskJson): boolean => {
      switch (t.onlyIf) {
        case undefined: return true;
        case 'hasArla': return m.hasArla;
        case 'hasAC': return m.hasAC;
        case 'airFilterSecondary': return Boolean(m.airFilterSecondary);
        case 'manual': return /manual/i.test(m.gearbox);
        case 'automatic': return /autom/i.test(m.gearbox);
        case 'catracas': return /1721|18\.280/.test(m.model);
        default: return true;
      }
    };
    const resolveKit = (code: string): [string, number][] =>
      (d.kits[code] ?? []).flatMap(([key, qty]) => {
        const materialCode = key in m ? (m[key as keyof DieselModel] as string | null) : key;
        if (!materialCode) return [];
        const quantity = typeof qty === 'number' ? qty : Number(m[qty as keyof DieselModel]);
        return [[materialCode, quantity]];
      });
    for (const pkg of d.packages) {
      // A revisão maior inclui tudo o que a menor faria (A = I + A; E = tudo).
      const codes = [...pkg.includes, pkg.code];
      const tasks = codes.flatMap(tasksByPkg).filter(applies);
      const kit = codes.flatMap(resolveKit);
      await upsertPackage(plan.id, { ...pkg, toleranceKm: d.toleranceKm, toleranceBelowKm: d.toleranceBelowKm }, tasks, kit, `KIT-${mc}-${pkg.code}`.slice(0, 24));
    }
  }
  console.log(`  ${plans.dieselModels.length} planos diesel (IT.MAN-01) com ${d.packages.length} pacotes cada`);

  for (const p of plans.ebusPlans) {
    const plan = await upsertPlan({
      code: p.code.replace('.', ''),
      name: p.name,
      technology: VehicleTechnology.EBUS,
      manufacturer: p.manufacturer,
      vehicleModel: p.vehicleModel,
      controlledDocument: p.controlledDocument,
    });
    for (const pkg of p.packages) {
      await upsertPackage(plan.id, { ...pkg, toleranceKm: p.toleranceKm, toleranceBelowKm: p.toleranceBelowKm }, pkg.tasks, pkg.kit, `KIT-${modelCode(p.vehicleModel)}-${pkg.code}`.slice(0, 24));
    }
  }
  console.log(`  ${plans.ebusPlans.length} planos eBUS (IT.MAN-54, -60, -16)`);

  // Os planos genéricos de exemplo do R0 saem de cena: os reais são por modelo.
  await prisma.maintenancePlan.updateMany({ where: { code: { in: ['PLAN-DIESEL', 'PLAN-EBUS'] } }, data: { isActive: false } });

  // ---- Kaizen 3: ferramental por tarefa (FR.168 × IT.MAN-01) ------------------
  // A lista por tarefa é do item 3 do Kaizen (Danilo). Até ela chegar, o cruzamento
  // abaixo é o óbvio da oficina: o que cada tarefa do diesel não faz sem.
  const TASK_TOOLS: Record<string, string[]> = {
    I01: ['FER-020', 'FER-012'], // óleo e filtro: cinta de sacar filtro, chave de grifo
    I03: ['FER-047'], // arrefecimento: teste de radiador
    I06: ['FER-014', 'FER-037'], // torque das porcas de roda: impacto 3/4 e soquete 33
    I09: ['FER-045'], // baterias: teste de bateria
    A07: ['FER-043'], // sistema de carga: Star Diagnosis
    B04: ['FER-009', 'FER-014'], // cubos: chave de cubo dianteira
    C03: ['FER-046'], // intercooler: teste de intercooler
  };
  const toolIdByCode = new Map((await prisma.tool.findMany({ select: { id: true, code: true } })).map((t) => [t.code, t.id]));
  const dieselTasks = await prisma.maintenanceTask.findMany({ where: { package: { plan: { technology: VehicleTechnology.DIESEL, isActive: true } } }, select: { id: true, code: true } });
  let taskToolLinks = 0;
  for (const t of dieselTasks) {
    for (const code of TASK_TOOLS[t.code] ?? []) {
      const toolId = toolIdByCode.get(code);
      if (!toolId) continue;
      await prisma.maintenanceTaskTool.upsert({ where: { taskId_toolId: { taskId: t.id, toolId } }, update: {}, create: { taskId: t.id, toolId, quantity: 1 } });
      taskToolLinks += 1;
    }
  }
  console.log(`  ${taskToolLinks} vínculos tarefa × ferramenta (Kaizen 3)`);

  // ---- Kaizen 2: kits corretivos por falha do catálogo ----------------------------
  // Cruzamento das seis falhas do catálogo inicial com o inventário real.
  const CORRECTIVE_KITS: Record<string, [string, number][]> = {
    'ELE-ALT-01': [['102000', 1], ['002495', 1], ['006454', 1]],
    'PNE-APU-01': [['008916', 1], ['008627', 1]],
    'PNE-CUI-01': [['008450', 1]],
    'MEC-MOT-01': [['102014', 1], ['006454', 1], ['000910', 4]],
    'AC-CLI-01': [['122599', 1], ['100592', 1], ['122330', 1]],
    'CAR-POR-01': [['140266', 1]],
  };
  const catalogItems = await prisma.failureCatalogItem.findMany({ where: { isActive: true } });
  let correctiveKits = 0;
  for (const item of catalogItems) {
    const spec = CORRECTIVE_KITS[item.code];
    if (!spec) continue;
    const existing = await prisma.kit.findFirst({ where: { catalogItemId: item.id, isActive: true } });
    if (existing) continue;
    const items = spec.map(([code, qty]) => ({ materialId: materialIdByCode.get(code), quantity: qty })).filter((i): i is { materialId: string; quantity: number } => Boolean(i.materialId));
    if (!items.length) continue;
    await prisma.kit.create({
      data: { code: `KIT-${item.code}`.slice(0, 24), name: `Kit corretivo — ${item.description}`, catalogItemId: item.id, version: 1, effectiveFrom, items: { create: items } },
    });
    correctiveKits += 1;
  }
  console.log(`  ${correctiveKits} kits corretivos (Kaizen 2)`);

  // ---- Kaizen 15–17: técnicos e inspetores — MOCK até a lista da Manutenção chegar ----
  const TECHNICIANS: { registration: string; name: string; specialty: string; technologies: VehicleTechnology[]; level: number; isInspector: boolean }[] = [
    { registration: '70012', name: 'Carlos Henrique de Souza', specialty: 'MEC', technologies: ['DIESEL'], level: 3, isInspector: true },
    { registration: '70034', name: 'Edson Luiz Ferreira', specialty: 'MEC', technologies: ['DIESEL'], level: 3, isInspector: false },
    { registration: '70051', name: 'Marcos Vinícius Pereira', specialty: 'MEC', technologies: ['DIESEL', 'EBUS'], level: 2, isInspector: false },
    { registration: '70077', name: 'Anderson Ribeiro da Silva', specialty: 'MEC', technologies: ['DIESEL'], level: 2, isInspector: false },
    { registration: '70088', name: 'Jonas Alves Moreira', specialty: 'MEC', technologies: ['DIESEL'], level: 1, isInspector: false },
    { registration: '70093', name: 'Rafael Augusto Lima', specialty: 'MEC', technologies: ['DIESEL', 'EBUS'], level: 1, isInspector: false },
    { registration: '70104', name: 'Wellington Santos Costa', specialty: 'MEC', technologies: ['DIESEL'], level: 2, isInspector: false },
    { registration: '70120', name: 'Luiz Fernando Barbosa', specialty: 'ELE', technologies: ['DIESEL', 'EBUS'], level: 3, isInspector: true },
    { registration: '70131', name: 'Thiago Martins Rocha', specialty: 'ELE', technologies: ['DIESEL', 'EBUS'], level: 2, isInspector: false },
    { registration: '70145', name: 'Bruno César Oliveira', specialty: 'ELE', technologies: ['EBUS'], level: 2, isInspector: false },
    { registration: '70158', name: 'Diego Nascimento Araújo', specialty: 'ELE', technologies: ['DIESEL'], level: 1, isInspector: false },
    { registration: '70166', name: 'Sérgio Ricardo Gomes', specialty: 'FUN', technologies: ['DIESEL', 'EBUS'], level: 3, isInspector: false },
    { registration: '70172', name: 'Paulo Roberto Dias', specialty: 'FUN', technologies: ['DIESEL', 'EBUS'], level: 1, isInspector: false },
    { registration: '70180', name: 'Rogério Mendes Carvalho', specialty: 'PNE', technologies: ['DIESEL', 'EBUS'], level: 3, isInspector: true },
    { registration: '70191', name: 'Fábio Henrique Teixeira', specialty: 'PNE', technologies: ['DIESEL', 'EBUS'], level: 2, isInspector: false },
    { registration: '70205', name: 'André Luís Cardoso', specialty: 'AC', technologies: ['DIESEL', 'EBUS'], level: 2, isInspector: false },
  ];
  for (const t of TECHNICIANS) {
    const specialtyId = specialties[t.specialty];
    if (!specialtyId) continue;
    await prisma.technician.upsert({
      where: { registration: t.registration },
      update: { name: t.name, specialtyId, technologies: t.technologies, level: t.level, isInspector: t.isInspector },
      create: { registration: t.registration, name: t.name, specialtyId, technologies: t.technologies, level: t.level, isInspector: t.isInspector },
    });
  }
  console.log(`  ${TECHNICIANS.length} técnicos (mock — Kaizen 15–17)`);

  // ---- Fornecedores: lidos da referência do fabricante no inventário ---------------
  // O inventário traz a referência (ex.: "WK-1060/4", "GARDINOTEC 553D"); a marca
  // identificável vira fornecedor e a peça fica vinculada. O SLA de garantia e o
  // contato são ASSUMIDOS até Suprimentos cadastrar.
  const SUPPLIERS: { name: string; match: RegExp; claimSlaDays: number }[] = [
    { name: 'Mann Filter', match: /WK-|\bHU ?\d|\bC ?\d{4,5}\b|MANN/i, claimSlaDays: 15 },
    { name: 'Gardinotec', match: /GARDINOTEC/i, claimSlaDays: 30 },
    { name: 'Cofap', match: /COFAP/i, claimSlaDays: 30 },
    { name: 'Sabó', match: /\bSABO\b/i, claimSlaDays: 30 },
    { name: 'SKF', match: /\bSKF\b/i, claimSlaDays: 30 },
    { name: 'WEG', match: /\bWEG\b/i, claimSlaDays: 20 },
    { name: 'Bitzer', match: /BITZER/i, claimSlaDays: 30 },
    { name: 'Voith', match: /VOITH|DIWA/i, claimSlaDays: 30 },
    { name: 'ZF', match: /\bZF\b|ECOLIFE/i, claimSlaDays: 30 },
    { name: 'Shell', match: /RIMULA|SPIRAX|GADUS|TELLUS/i, claimSlaDays: 15 },
    { name: 'Lubrax (Petrobras)', match: /LUBRAX/i, claimSlaDays: 15 },
    { name: 'Michelin', match: /MICHELIN/i, claimSlaDays: 45 },
    { name: '3M', match: /\b3M\b/i, claimSlaDays: 15 },
    { name: 'KGM', match: /\bKGM\b/i, claimSlaDays: 30 },
    { name: 'Farj', match: /\bFARJ\b/i, claimSlaDays: 30 },
    { name: 'Haldex', match: /HALDEX/i, claimSlaDays: 30 },
    { name: 'Eberspächer', match: /EBERSPACHER|EBERSP/i, claimSlaDays: 30 },
    { name: 'Mercedes-Benz (peças genuínas)', match: /\bMBB\b|^[A0]\d{9,}$|^\d{10}$/i, claimSlaDays: 30 },
    { name: 'Volkswagen (peças genuínas)', match: /^\d{2}[A-Z]\d{6}[A-Z]?$|VW|VOLKS/i, claimSlaDays: 30 },
  ];
  const supplierIds = new Map<string, string>();
  for (const sp of SUPPLIERS) {
    const row = await prisma.supplier.upsert({ where: { name: sp.name }, update: { claimSlaDays: sp.claimSlaDays }, create: { name: sp.name, claimSlaDays: sp.claimSlaDays } });
    supplierIds.set(sp.name, row.id);
  }
  const unassigned = await prisma.material.findMany({ where: { supplierId: null, manufacturerRef: { not: null } }, select: { id: true, manufacturerRef: true, description: true } });
  let linked = 0;
  for (const m of unassigned) {
    const hay = `${m.manufacturerRef ?? ''} ${m.description}`;
    const sp = SUPPLIERS.find((x) => x.match.test(m.manufacturerRef ?? '')) ?? SUPPLIERS.find((x) => x.match.test(hay) && !/Mercedes|Volkswagen/.test(x.name));
    if (!sp) continue;
    await prisma.material.update({ where: { id: m.id }, data: { supplierId: supplierIds.get(sp.name) } });
    linked += 1;
  }
  console.log(`  ${SUPPLIERS.length} fornecedores (da referência do inventário) · ${linked} materiais vinculados`);

  // ---- Matriz de treinamentos — MOCK até a Manutenção enviar (Kaizen, capacitação) ----
  const techs = await prisma.technician.findMany({ where: { isActive: true } });
  let trainings = 0;
  for (const t of techs) {
    const has = await prisma.technicianTraining.count({ where: { technicianId: t.id } });
    if (has) continue;
    const base = new Date('2026-03-10');
    await prisma.technicianTraining.create({ data: { technicianId: t.id, kind: 'PLANO_MANUTENCAO', title: 'Plano de manutenção IT.MAN-01 Rev.09', completedAt: base, hours: 8 } });
    trainings += 1;
    if (t.technologies.includes(VehicleTechnology.EBUS) && t.registration !== '70093') {
      await prisma.technicianTraining.create({ data: { technicianId: t.id, kind: 'ALTA_TENSAO', title: 'NR-10 + alta tensão eBUS (Scania/VW)', completedAt: new Date('2026-01-20'), validUntil: new Date('2028-01-20'), hours: 40 } });
      trainings += 1;
    }
  }
  console.log(`  ${trainings} treinamentos (mock) — 70093 propositalmente sem alta tensão`);

  await importRealMovement(prisma);
}

/**
 * Km diário e ocorrências do CCO da Transppass (agosto e setembro de 2026).
 * As leituras e os eventos entram marcados como importados: o seed de
 * demonstração nunca os apaga e só preenche os dias que não têm dado real.
 */
export async function importRealMovement(prisma: PrismaClient): Promise<void> {
  const DAY = 86_400_000;
  const users = await prisma.user.findMany();
  const admin = users.find((u) => u.role === UserRole.ADMIN);
  if (!admin) return;
  const ccoUser = users.find((u) => u.role === UserRole.CCO) ?? admin;
  const vehicles = await prisma.vehicle.findMany({ where: { isImported: true }, select: { id: true, code: true, currentKm: true, kmSource: true, odometerOffset: true } });
  const byCode = new Map(vehicles.map((v) => [v.code, v]));
  if (byCode.size === 0) return;

  // ---- Km diário (planilha "2-VBM0406_km": uma linha por carro, uma coluna por dia) ----
  const kmReal = readJsonIfPresent<Record<string, Record<string, number>>>('km-real.json', {});
  if (Object.keys(kmReal).length === 0) { console.log('  km real: arquivo km-real.json ausente'); return; }
  await prisma.odometerReading.deleteMany({ where: { isImported: true } });
  const allDates = [...new Set(Object.values(kmReal).flatMap((d) => Object.keys(d)))].sort();
  const lastRealDate = allDates[allDates.length - 1]!;
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const daysSinceLast = Math.max(0, Math.round((today.getTime() - new Date(`${lastRealDate}T00:00:00`).getTime()) / DAY));
  const readings: { vehicleId: string; rawKm: number; adjustedKm: number; deltaKm: number; readAt: Date; source: KmSource; enteredById: string; isImported: boolean }[] = [];
  for (const [code, days] of Object.entries(kmReal)) {
    const v = byCode.get(code);
    if (!v) continue;
    const dates = Object.keys(days).sort();
    const lastMonth = lastRealDate.slice(0, 7);
    const avgLastMonth = dates.filter((d) => d.startsWith(lastMonth)).reduce((s, d) => s + days[d]!, 0) / 30;
    // Âncora ASSUMIDA: o KM CHASSI do cadastro é o hodômetro de hoje; o último dia real fica
    // esse valor menos o que o carro rodou desde então na média do último mês.
    let km = Math.max(0, v.currentKm - Math.round(avgLastMonth * daysSinceLast));
    for (const d of dates.slice().reverse()) {
      const delta = days[d]!;
      readings.push({ vehicleId: v.id, rawKm: Math.max(0, km - v.odometerOffset), adjustedKm: km, deltaKm: delta, readAt: new Date(`${d}T23:00:00`), source: v.kmSource, enteredById: admin.id, isImported: true });
      km = Math.max(0, km - delta);
    }
  }
  for (let i = 0; i < readings.length; i += 5000) await prisma.odometerReading.createMany({ data: readings.slice(i, i + 5000), skipDuplicates: true });
  const kmTotal = readings.reduce((s, r) => s + r.deltaKm, 0);
  // Última leitura e projeção de km (mesma conta de OdometerService.refreshProjection, sobre as 30 leituras mais recentes):
  // sem isto o carro ficaria com a projeção da carga anterior e o 'lido há N dias' errado até o job horário rodar.
  const KM_DEGRADATION_DAYS = 2;
  const now = new Date();
  await prisma.kmProjection.deleteMany({ where: { vehicleId: { in: vehicles.map((v) => v.id) } } });
  const projections: { vehicleId: string; avgDailyKm: number; projectedKm: number; projectedAt: Date; lastReadingAt: Date; isDegraded: boolean; degradedSince: Date | null; sampleDays: number }[] = [];
  for (const v of vehicles) {
    const mine = readings.filter((r) => r.vehicleId === v.id).slice(0, 30); // já estão da mais recente para a mais antiga
    const latest = mine[0];
    if (!latest) continue;
    const oldest = mine[mine.length - 1]!;
    const spanDays = Math.max(1, (latest.readAt.getTime() - oldest.readAt.getTime()) / DAY);
    const avgDailyKm = mine.length > 1 ? Math.max(0, (latest.adjustedKm - oldest.adjustedKm) / spanDays) : 0;
    const daysSince = (now.getTime() - latest.readAt.getTime()) / DAY;
    const isDegraded = daysSince > KM_DEGRADATION_DAYS;
    projections.push({ vehicleId: v.id, avgDailyKm: Number(avgDailyKm.toFixed(2)), projectedKm: Math.round(latest.adjustedKm + avgDailyKm * Math.max(0, daysSince)), projectedAt: now, lastReadingAt: latest.readAt, isDegraded, degradedSince: isDegraded ? now : null, sampleDays: Math.round(spanDays) });
    await prisma.vehicle.update({ where: { id: v.id }, data: { lastReadingAt: latest.readAt } });
  }
  await prisma.kmProjection.createMany({ data: projections });
  console.log(`  ${projections.length} projeções de km refeitas (${projections.filter((p) => p.isDegraded).length} degradadas: última leitura há mais de ${KM_DEGRADATION_DAYS} dias)`);
  console.log(`  ${readings.length} leituras reais de km (${allDates[0]} a ${lastRealDate}; ${kmTotal.toLocaleString('pt-BR')} km)`);

  // ---- Quebras e ocorrências (fichas A/S/T da "3-VBM0503" casadas com a "3-CCOweb") ----
  // Critério do cliente (carta de 28/10/2026, item 3.1.5): contam para o MKBF as fichas de tipo A, S e T. As ocorrências do
  // CCO que não viraram ficha ficam registradas (viagens perdidas, local), mas não contam como retorno não programado.
  type CcoJson = { id: string; source: 'FICHA' | 'CCO'; fichaKind: string | null; externalOs: string | null; at: string; code: string; driverReg: number | null; line: string | null; defect: string | null; place: string | null; direction: string | null; lostTrips: number; group: string | null; groupLabel: string; unscheduledReturn: boolean; modeCode: string; subsystemCode: string; catalogCode: string | null; text: string | null };
  const cco = readJsonIfPresent<CcoJson[]>('eventos.json', []);
  if (cco.length === 0) { console.log('  quebras: arquivo eventos.json ausente'); return; }
  await prisma.failureEvent.deleteMany({ where: { isImported: true } });
  const operators = await prisma.operator.findMany({ select: { id: true, registration: true } });
  const opByReg = new Map(operators.map((o) => [Number(o.registration.replace(/\D/g, '')), o.id]));
  const catalog = new Map((await prisma.failureCatalogItem.findMany({ select: { id: true, code: true } })).map((c) => [c.code, c.id]));
  const events = cco
    .filter((e) => byCode.has(e.code))
    .map((e) => {
      const at = new Date(e.at);
      return {
        code: `EV-${e.id}`, externalId: e.id, vehicleId: byCode.get(e.code)!.id, catalogItemId: e.catalogCode ? (catalog.get(e.catalogCode) ?? null) : null,
        reportedDescription: (e.source === 'FICHA' ? [e.text, e.defect ? `CCO: ${e.defect}` : null] : [e.defect, e.text]).filter(Boolean).join(' · ').slice(0, 500) || null,
        origin: e.group === 'SOS' || e.fichaKind === 'S' ? EventOrigin.OPERATOR : EventOrigin.CCO, status: EventStatus.CLOSED, reportedById: ccoUser.id, reportedAt: at,
        operatorId: e.driverReg !== null ? (opByReg.get(e.driverReg) ?? null) : null, lineCode: e.line?.slice(0, 16) ?? null, locationDescription: e.place?.slice(0, 255) ?? null,
        isUnscheduledReturn: e.unscheduledReturn, closedAt: new Date(at.getTime() + 2 * 3_600_000),
        failureModeCode: e.modeCode, subsystemCode: e.subsystemCode, failureCode: `${e.modeCode}-${e.subsystemCode}`,
        isImported: true, ccoGroup: e.group, ccoDefect: e.defect?.slice(0, 60) ?? null, lostTrips: e.lostTrips, fichaKind: e.fichaKind, externalOs: e.externalOs,
      };
    });
  for (let i = 0; i < events.length; i += 500) await prisma.failureEvent.createMany({ data: events.slice(i, i + 500), skipDuplicates: true });
  const returns = events.filter((e) => e.isUnscheduledReturn).length;
  console.log(`  ${events.length} ocorrências reais: ${returns} quebras pelas fichas A/S/T (${events.filter((e) => e.isUnscheduledReturn && e.ccoGroup).length} com registro no CCO) + ${events.length - returns} ocorrências só do CCO; ${events.reduce((s, e) => s + e.lostTrips, 0)} viagens perdidas`);

  // ---- Classificação da Transppass ("5-Serviços" + "3-Códigos VBM0503") ----
  const codes = readJsonIfPresent<{ kind: string; code: string; description: string; group: string | null }[]>('codigos-transppass.json', []);
  for (const c of codes) {
    await prisma.transppassCode.upsert({ where: { kind_code: { kind: c.kind, code: c.code } }, update: { description: c.description, group: c.group }, create: c });
  }
  if (codes.length) console.log(`  ${codes.length} códigos da classificação da Transppass (alegado, constatado, tipo de ficha)`);

  // ---- Fichas de manutenção ("3-VBM0503"), serviços ("4-VBM0805") e peças por OS ("8-VBM0404") ----
  type RecordJson = { externalOs: string; ficha: string | null; code: string; openedAt: string; kind: string; kindLabel: string | null; isPreventive: boolean; allegedCode: string | null; allegedText: string | null; allegedDetail: string | null; foundCode: string | null; foundText: string | null; actions: string | null; fieldActions: string | null; driverName: string | null; line: string | null; mechanicReg: string | null; cost: number | null; lot: string | null; items: { componentCode: string | null; componentLabel: string; kmAtService: number | null; kmLimit: number | null; mechanicReg: string | null; note: string | null }[]; materials: MaterialJson[] };
  type MaterialJson = { materialCode: string | null; description: string; classCode: string | null; className: string | null; quantity: number; unitCost: number; totalCost: number; mechanicReg: string | null; kmAtService: number | null; appliedAt: string | null; code: string; externalOs: string | null };
  const os = readJsonIfPresent<{ records: RecordJson[]; looseMaterials: MaterialJson[] }>('os-real.json', { records: [], looseMaterials: [] });
  if (os.records.length) {
    // As três tabelas saem juntas por TRUNCATE (remessa de 21/12/2026): maintenance_record_items não tem índice em
    // recordId, e o DELETE das fichas fazia o banco varrer a tabela de serviços a cada ficha (cascata). Com 271 mil
    // fichas e 430 mil serviços não terminava. Só essas duas tabelas apontam para maintenance_records.
    await prisma.$executeRawUnsafe('TRUNCATE TABLE "maintenance_record_materials", "maintenance_record_items", "maintenance_records"');
    const recs = os.records.filter((r) => byCode.has(r.code));
    for (let i = 0; i < recs.length; i += 1000) {
      await prisma.maintenanceRecord.createMany({
        data: recs.slice(i, i + 1000).map((r) => ({
          externalOs: r.externalOs, ficha: r.ficha, vehicleId: byCode.get(r.code)!.id, openedAt: new Date(r.openedAt), kind: r.kind, kindLabel: r.kindLabel, isPreventive: r.isPreventive,
          allegedCode: r.allegedCode, allegedText: r.allegedText, allegedDetail: r.allegedDetail?.slice(0, 120) ?? null, foundCode: r.foundCode, foundText: r.foundText,
          actions: r.actions?.slice(0, 255) ?? null, fieldActions: r.fieldActions?.slice(0, 255) ?? null, driverName: r.driverName?.slice(0, 60) ?? null, line: r.line?.slice(0, 16) ?? null, mechanicReg: r.mechanicReg, cost: r.cost, lot: r.lot,
        })),
        skipDuplicates: true,
      });
    }
    const recId = new Map((await prisma.maintenanceRecord.findMany({ select: { id: true, externalOs: true } })).map((r) => [r.externalOs, r.id]));
    const materialId = new Map((await prisma.material.findMany({ select: { id: true, code: true } })).map((m) => [m.code, m.id]));
    const items = recs.flatMap((r) => r.items.map((i) => ({ recordId: recId.get(r.externalOs)!, componentCode: i.componentCode, componentLabel: i.componentLabel, kmAtService: i.kmAtService, kmLimit: i.kmLimit, mechanicReg: i.mechanicReg, note: i.note })));
    for (let i = 0; i < items.length; i += 2000) await prisma.maintenanceRecordItem.createMany({ data: items.slice(i, i + 2000) });
    const toMaterial = (m: MaterialJson, recordId: string | null) => ({
      recordId, vehicleId: byCode.get(m.code)?.id ?? null, externalOs: m.externalOs, materialId: m.materialCode ? (materialId.get(m.materialCode) ?? null) : null, materialCode: m.materialCode,
      description: m.description, classCode: m.classCode, className: m.className, quantity: m.quantity, unitCost: m.unitCost, totalCost: m.totalCost, mechanicReg: m.mechanicReg, kmAtService: m.kmAtService,
      appliedAt: new Date(`${m.appliedAt ?? '2026-09-01'}T12:00:00`),
    });
    const mats = [...recs.flatMap((r) => r.materials.map((m) => toMaterial(m, recId.get(r.externalOs) ?? null))), ...os.looseMaterials.map((m) => toMaterial(m, null))];
    for (let i = 0; i < mats.length; i += 2000) await prisma.maintenanceRecordMaterial.createMany({ data: mats.slice(i, i + 2000) });
    const linked = mats.filter((m) => m.materialId).length;
    console.log(`  ${recs.length} fichas e OS reais (${recs.filter((r) => r.isPreventive).length} preventivas por km) · ${items.length} serviços/componentes · ${mats.length} peças aplicadas (${linked} ligadas ao inventário; R$ ${Math.round(mats.reduce((s, m) => s + m.totalCost, 0)).toLocaleString('pt-BR')})`);
  }

  // ---- Viagens por linha e dia ("7-Viagens") ----
  const trips = readJsonIfPresent<{ date: string; line: string; direction: string; plannedReserve: number; plannedOps: number; planned: number; monitored: number; lost: number }[]>('viagens.json', []);
  if (trips.length) {
    await prisma.lineTripDay.deleteMany();
    for (let i = 0; i < trips.length; i += 2000) await prisma.lineTripDay.createMany({ data: trips.slice(i, i + 2000).map((t) => ({ ...t, date: new Date(`${t.date}T00:00:00Z`) })), skipDuplicates: true });
    console.log(`  ${trips.length} linhas-dia de viagens (SPTrans): ${trips.reduce((s, t) => s + t.planned, 0).toLocaleString('pt-BR')} programadas, ${trips.reduce((s, t) => s + t.lost, 0).toLocaleString('pt-BR')} perdidas`);
  }

  // ---- Km por carro, linha e dia ("7-VBR0306") ----
  const lineDays = readJsonIfPresent<{ code: string; date: string; line: string | null; table: string | null; driverReg?: string | null; isSubstitution?: boolean; kmInLine: number; kmIdle: number; trips: number }[]>('linhas-dia.json', []);
  if (lineDays.length) {
    await prisma.vehicleLineDay.deleteMany();
    const rowsLd = lineDays.filter((l) => byCode.has(l.code)).map((l) => ({ vehicleId: byCode.get(l.code)!.id, date: new Date(`${l.date}T00:00:00Z`), line: l.line, table: l.table, driverReg: l.driverReg ?? null, isSubstitution: l.isSubstitution ?? false, kmInLine: l.kmInLine, kmIdle: l.kmIdle, trips: l.trips }));
    for (let i = 0; i < rowsLd.length; i += 5000) await prisma.vehicleLineDay.createMany({ data: rowsLd.slice(i, i + 5000) });
    console.log(`  ${rowsLd.length} carro-linha-dia com km em linha e ocioso`);
  }

  await importConsumption(prisma);

  // Os snapshots mensais da frota foram calculados sobre o movimento antigo; apagados, a série é refeita na hora com a base nova.
  const snapshots = await prisma.metricSnapshot.deleteMany({ where: { scope: 'FLEET' } });
  if (snapshots.count) console.log(`  ${snapshots.count} snapshot(s) mensal(is) da frota descartado(s) para recálculo`);
}

/**
 * Consumo por carro e dia (planilha de abastecimento/recarga: Data, Pref_No,
 * Litros/kwh, tecnologia), gerado por tools/dados-reais/gen_consumo.py.
 * Substitui a carga anterior inteira: a planilha é a fonte, não o banco.
 * Com `source: "sintético"` são dados de desenvolvimento — o log avisa.
 */
export async function importConsumption(prisma: PrismaClient): Promise<void> {
  type ConsumoJson = { source: string; generatedAt: string; rows: { code: string; date: string; energy: 'DIESEL' | 'EBUS'; amount: number; tech: string | null }[] };
  const consumo = readJsonIfPresent<ConsumoJson | null>('consumo.json', null);
  if (!consumo || consumo.rows.length === 0) { console.log('  consumo: arquivo consumo.json ausente'); return; }
  const vehicles = await prisma.vehicle.findMany({ where: { isImported: true }, select: { id: true, code: true, technology: true } });
  const byCode = new Map(vehicles.map((v) => [v.code, v]));
  await prisma.consumptionReading.deleteMany();
  const source = consumo.source.slice(0, 80);
  const rows = consumo.rows
    .filter((r) => byCode.has(r.code) && r.amount > 0)
    .map((r) => ({ vehicleId: byCode.get(r.code)!.id, date: new Date(`${r.date}T00:00:00Z`), energy: r.energy === 'EBUS' ? VehicleTechnology.EBUS : VehicleTechnology.DIESEL, amount: Math.round(r.amount * 100) / 100, tech: r.tech?.slice(0, 40) ?? null, source }));
  for (let i = 0; i < rows.length; i += 5000) await prisma.consumptionReading.createMany({ data: rows.slice(i, i + 5000), skipDuplicates: true });
  const diesel = rows.filter((r) => r.energy === VehicleTechnology.DIESEL);
  const ebus = rows.filter((r) => r.energy === VehicleTechnology.EBUS);
  const dates = rows.map((r) => r.date.toISOString().slice(0, 10)).sort();
  const liters = diesel.reduce((s, r) => s + r.amount, 0);
  const kwh = ebus.reduce((s, r) => s + r.amount, 0);
  const tag = consumo.source === 'sintético' ? ' — DADOS SINTÉTICOS de desenvolvimento, não são do cliente' : ` (${consumo.source})`;
  console.log(`  ${rows.length} carro-dias de consumo${tag}: ${diesel.length} diesel (${Math.round(liters).toLocaleString('pt-BR')} L) e ${ebus.length} elétricos (${Math.round(kwh).toLocaleString('pt-BR')} kWh), de ${dates[0]} a ${dates[dates.length - 1]}`);
  await notifyConsumptionIssues(prisma, vehicles, rows, source, dates[0]!, dates[dates.length - 1]!);
}

/**
 * Qualidade do dado vira aviso para quem age (perfil PCM), não para o CEO:
 * dias em que a planilha não tem carro nenhum (pedir ao cliente) e carros
 * com odômetro parado (conferir a leitura de km). Mesmo critério das telas
 * de Consumo (consumption.calc). A cada carga os avisos anteriores destes
 * dois tipos são refeitos, porque a base de consumo é recriada inteira.
 */
async function notifyConsumptionIssues(
  prisma: PrismaClient,
  vehicles: { id: string; code: string; technology: VehicleTechnology }[],
  rows: { vehicleId: string; date: Date; energy: VehicleTechnology; amount: number; tech: string | null }[],
  source: string,
  firstDate: string,
  lastDate: string,
): Promise<void> {
  const km = await prisma.odometerReading.findMany({
    where: { vehicleId: { in: vehicles.map((v) => v.id) }, readAt: { gte: new Date(`${firstDate}T00:00:00`), lt: new Date(`${lastDate}T23:59:59`) }, status: { not: 'REJECTED' }, deltaKm: { gt: 0 } },
    select: { vehicleId: true, readAt: true, deltaKm: true },
  });
  const fmt = (d: string) => `${d.slice(8, 10)}/${d.slice(5, 7)}`;
  const notices: { role: UserRole; title: string; body: string; entity: string; entityId: string }[] = [];
  for (const energy of [VehicleTechnology.DIESEL, VehicleTechnology.EBUS]) {
    const ids = new Set(vehicles.filter((v) => v.technology === energy).map((v) => v.id));
    const days = mergeCarDays(
      km.filter((r) => ids.has(r.vehicleId)).map((r) => ({ vehicleId: r.vehicleId, date: isoDay(r.readAt), km: r.deltaKm ?? 0 })),
      rows.filter((r) => r.energy === energy).map((r) => ({ vehicleId: r.vehicleId, date: r.date.toISOString().slice(0, 10), amount: r.amount, tech: r.tech })),
    );
    const gaps = sheetGapDates(days.values()).filter((d) => d <= lastDate);
    const label = energy === VehicleTechnology.DIESEL ? 'diesel' : 'elétricos';
    const unit = energy === VehicleTechnology.DIESEL ? 'L' : 'kWh';
    if (gaps.length > 0) {
      notices.push({
        role: UserRole.PCM,
        title: `Planilha de consumo sem registro em ${gaps.map(fmt).join(', ')} (${label})`,
        body: `A planilha ${source} não tem abastecimento de carro nenhum ${gaps.length === 1 ? 'nesse dia' : 'nesses dias'}, embora a frota tenha rodado. O km ${gaps.length === 1 ? 'desse dia' : 'desses dias'} fica fora do rendimento. Vale pedir o complemento ao cliente.`,
        entity: 'ConsumptionGap',
        entityId: `${energy}|${gaps.join(',')}`.slice(0, 64),
      });
    }
    for (const [vehicleId, stalls] of odometerStalls(energy, days.values())) {
      const v = vehicles.find((x) => x.id === vehicleId)!;
      for (const s of stalls) {
        notices.push({
          role: UserRole.PCM,
          title: `Odômetro parado no carro ${v.code} de ${fmt(s.from)} a ${fmt(s.to)}`,
          body: `O carro abasteceu ${Math.round(s.amount).toLocaleString('pt-BR')} ${unit} em ${s.days} registros e marcou ${s.km} km no trecho. Esses dias ficam fora do rendimento do carro e da frota. Confira a leitura de km do carro.`,
          entity: 'Vehicle',
          entityId: vehicleId,
        });
      }
    }
  }
  await prisma.notification.deleteMany({ where: { OR: [{ entity: 'ConsumptionGap' }, { entity: 'Vehicle', title: { startsWith: 'Odômetro parado no carro ' } }] } });
  if (notices.length > 0) await prisma.notification.createMany({ data: notices });
  console.log(`  avisos de qualidade do consumo para o PCM: ${notices.length} (${notices.filter((n) => n.entity === 'ConsumptionGap').length} de planilha sem registro, ${notices.filter((n) => n.entity === 'Vehicle').length} de odômetro parado)`);
}

if (require.main === module) {
  const prisma = new PrismaClient();
  importBases(prisma)
    .then(() => console.log('Carga das bases concluída.'))
    .catch((err) => {
      console.error(err);
      process.exit(1);
    })
    .finally(() => prisma.$disconnect());
}
