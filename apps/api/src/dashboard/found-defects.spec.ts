import { foundDefectsQuerySchema, INDICATOR_LARGE_KINDS } from '@app/shared';
import { FOUND_DEFECT_FAMILIES, FOUND_DEFECT_ITEMS, classifyFoundDefect, computeFoundDefects, defectBase, lastClassifiedDay, type FoundDefectRow } from './found-defects';

// Códigos do cadastro com ficha na base real (jan–nov/2026), fora os que não são defeito.
const DUMP_CODES = `1100 1101 1200 1201 1202 1203 1204 1205 1206 1208 1209 1210 1211 1212 1213 1214 1215 1300 1301 1302 1304 1305 1310 1311 1313 1314 1316 1400 1401 1402 1403 1404 1405 1406 1407 1408 1409 1410 1411 1413 1414 1415 1416 1417 1418 1419 1423 1424 1425 1426 1428 1429 1433 1434 1438 1443 1444 1448 1449 1450 1451 1500 1501 1502 1503 1504 1505 1506 1507 1508 1510 1511 1600 1601 1602 1603 1604 1605 1606 1607 1608 1609 1610 1611 1612 1613 1614 1615 1616 1617 1618 1619 1620 1621 1622 1624 1625 1626 1627 1628 1629 1630 1631 1632 1633 1634 1636 1700 1701 1702 1703 1705 1706 1707 2100 2101 2102 2103 2104 2105 2106 2107 2108 2109 2110 2111 2112 2113 2200 2201 2202 2203 2204 2205 2206 2207 2208 2209 2210 2211 2212 2213 2214 2215 2216 2217 2218 2219 2220 2221 2222 2223 2500 2501 2502 2503 2504 2505 2506 2507 2508 2509 2510 2511 2512 2513 2514 3000 3001 3002 3003 3004 3006 3008 3009 3011 3012 3013 3014 3015 3016 3017 3018 3019 3100 3101 3102 3103 3105 4100 4101 4102 4103 4104 4105 4106 4107 4200 4201 4202 4203 4204 4207 4208 4209 5100 5101 6000 7000 9000 9002`.split(' ');

const range = { from: '2026-10-01', to: '2026-10-31' };
const prevRange = { from: '2026-08-31', to: '2026-09-30' };
function run(current: FoundDefectRow[], previous: FoundDefectRow[] = []) {
  return computeFoundDefects({
    current,
    previous,
    vehicles: new Map([
      ['v1', { code: '759', ccoPrefix: '81759' }],
      ['v2', { code: '101', ccoPrefix: '80101' }],
      ['v3', { code: '102', ccoPrefix: '80102' }],
    ]),
    scope: 'all',
    lot: null,
    previousRange: prevRange,
    requested: range,
    used: range,
    fellBack: false,
  });
}
const row = (vehicleId: string, foundCode: string | null, foundText: string | null, count = 1): FoundDefectRow => ({ vehicleId, foundCode, foundText, count });

describe('taxonomia dos defeitos constatados', () => {
  it('todo código do cadastro com ficha cai num item da tabela', () => {
    expect(DUMP_CODES).toHaveLength(211);
    for (const code of DUMP_CODES) {
      const k = classifyFoundDefect(code, null);
      expect({ code, notDefect: k.notDefect, mapped: !k.notDefect && k.mapped }).toEqual({ code, notDefect: false, mapped: true });
      if (!k.notDefect) {
        expect(FOUND_DEFECT_FAMILIES[k.family]).toBeTruthy();
        expect(FOUND_DEFECT_ITEMS[k.item]).toBe(k.label);
      }
    }
  });

  it('junta posição, troca e plural no mesmo item', () => {
    const pads = ['1405', '1423', '1424', '1425', '1426'].map((c) => classifyFoundDefect(c, null));
    expect(new Set(pads.map((k) => !k.notDefect && k.item))).toEqual(new Set(['brakes.pads']));
    const chambers = ['1401', '1408', '1413', '1414', '1415', '1416', '1417'].map((c) => classifyFoundDefect(c, null));
    expect(new Set(chambers.map((k) => !k.notDefect && k.label))).toEqual(new Set(['Cuícas de freio']));
    expect(classifyFoundDefect('1411', 'VALVULA APU')).toMatchObject({ item: 'air.apu', label: 'Válvula APU', replaced: false });
    expect(classifyFoundDefect('1448', 'TR VALVULA APU')).toMatchObject({ item: 'air.apu', replaced: true });
    expect(defectBase('PASTILHAS DE FREIO 2 EIXO D/E')).toBe(defectBase('TR PASTILHAS DE FREIO TD/TE'));
  });

  it('a troca vem do texto da ficha; sem texto, da descrição do cadastro', () => {
    expect(classifyFoundDefect('1449', 'VALVULA PEDAL')).toMatchObject({ item: 'brakes.pedalValve', replaced: false });
    expect(classifyFoundDefect('1449', 'TR VALVULA PEDAL')).toMatchObject({ item: 'brakes.pedalValve', replaced: true });
    expect(classifyFoundDefect('1449', null)).toMatchObject({ replaced: true });
    expect(classifyFoundDefect('1620', 'TR FILTRO DE AR')).toMatchObject({ item: 'fluids.airFilter', replaced: true });
  });

  it('código sem cadastro cai na família do prefixo e, se o texto bater, no item conhecido', () => {
    expect(classifyFoundDefect('1435', 'PINCAS DE FREIO 2 EIXO D/E')).toMatchObject({ family: 'brakes', item: 'brakes.calipers', label: 'Pinças de freio', mapped: false });
    expect(classifyFoundDefect('1439', 'TAMBORES DE FREIO TD/TE')).toMatchObject({ item: 'brakes.drums', mapped: false });
    expect(classifyFoundDefect('1446', 'CATRACAS DE FREIO 3 EIXO D/E')).toMatchObject({ item: 'brakes.slackAdjusters' });
    expect(classifyFoundDefect('1315', 'TR RETENTOR DO CUBO DIANTEIRO')).toMatchObject({ family: 'wheels', label: 'Retentor do cubo dianteiro', replaced: true, mapped: false });
    expect(classifyFoundDefect('1635', 'ESTICADOR DA CORREIA DO MOTOR')).toMatchObject({ family: 'engine', label: 'Esticador da correia do motor' });
    expect(classifyFoundDefect('1690', null)).toMatchObject({ family: 'engine', label: 'Código 1690' });
  });

  it('código sem cadastro com texto de item de outra família vai para o item conhecido', () => {
    expect(classifyFoundDefect('1412', 'TR VALVULA APU')).toMatchObject({ family: 'air', item: 'air.apu', replaced: true, mapped: false });
    expect(classifyFoundDefect('1623', 'TR RADIADOR')).toMatchObject({ family: 'cooling', item: 'cooling.radiator', replaced: true });
    expect(classifyFoundDefect('1637', "BOMBA D'AGUA")).toMatchObject({ family: 'cooling', item: 'cooling.waterPump' });
    expect(classifyFoundDefect('1623', 'TR CAIXA DE DIRECAO')).toMatchObject({ family: 'steering', item: 'steering.box', replaced: true });
    expect(classifyFoundDefect('2224', 'ELEVADOR')).toMatchObject({ family: 'accessibility', item: 'accessibility.lift' });
  });

  it('item tirado do texto leva acento e sigla', () => {
    expect(classifyFoundDefect('1690', 'TR VALVULA DE PRESSAO DO OLEO')).toMatchObject({ family: 'engine', label: 'Válvula de pressão do óleo', replaced: true });
    expect(classifyFoundDefect('1490', 'SENSOR ABS DD/DE')).toMatchObject({ family: 'brakes', label: 'Sensor ABS' });
  });

  it('código conhecido com texto de outro defeito segue o texto', () => {
    expect(classifyFoundDefect('2200', 'VIGIA')).toMatchObject({ item: 'onboard.vigia', mapped: true });
    expect(classifyFoundDefect('3019', 'REPASSE DE CARROCERIA E CHASSI')).toMatchObject({ family: 'body', item: 'body.general' });
    expect(classifyFoundDefect('3019', 'CINTO DE SEGURANCA')).toMatchObject({ item: 'cabin.belt' });
    expect(classifyFoundDefect('2100', 'ELETRICA')).toMatchObject({ label: 'Elétrica geral' });
  });

  it('não é defeito: reprogramado, não consta, aguardando material, duplicada e lixo', () => {
    expect(classifyFoundDefect('1199', 'NAO CONSTA DEFEITO')).toEqual({ notDefect: true, label: 'Não consta defeito' });
    expect(classifyFoundDefect('1698', null)).toEqual({ notDefect: true, label: 'Serviço reprogramado' });
    expect(classifyFoundDefect('8002', null)).toEqual({ notDefect: true, label: 'Examinado, em observação' });
    expect(classifyFoundDefect('7101', null)).toEqual({ notDefect: true, label: 'Ficha duplicada' });
    for (const junk of ['ASG', 'DESA', 'RASG', 'LD L', '12']) expect(classifyFoundDefect(junk, null)).toEqual({ notDefect: true, label: 'Código inválido' });
  });
});

describe('computeFoundDefects', () => {
  const current = [
    row('v1', '1411', 'VALVULA APU', 3),
    row('v2', '1448', 'TR VALVULA APU', 2),
    row('v1', '1405', 'PASTILHAS', 1),
    row('v3', '1424', 'PASTILHAS DE FREIO TD/TE', 4),
    row('v2', '2213', 'LAMPADAS E FAROIS', 10),
    row('v1', '1199', 'NAO CONSTA DEFEITO', 5),
    row('v2', 'ASG', null, 1),
    row('v3', null, null, 7),
  ];

  it('soma variantes, conta trocas e carros distintos, e deixa fora o que não é defeito', () => {
    const r = run(current);
    expect(r.total).toBe(20);
    // v3 só entra pelas pastilhas: a ficha sem código não conta carro.
    expect(r.vehicles).toBe(3);
    expect(r.unclassified).toBe(7);
    expect(r.notDefect).toEqual({ count: 6, items: [{ label: 'Não consta defeito', count: 5 }, { label: 'Código inválido', count: 1 }] });
    expect(r.families.map((f) => [f.key, f.count])).toEqual([['lighting', 10], ['air', 5], ['brakes', 5]]);
    const apu = r.families.find((f) => f.key === 'air')!.items[0]!;
    expect(apu).toMatchObject({ key: 'air.apu', label: 'Válvula APU', count: 5, replaced: 2, vehicles: 2, share: 1 });
    expect(apu.codes).toEqual(['1411', '1448']);
    const pads = r.families.find((f) => f.key === 'brakes')!.items[0]!;
    expect(pads).toMatchObject({ label: 'Pastilhas de freio', count: 5, vehicles: 2, replaced: 0 });
    expect(pads.codes).toEqual(['1405', '1423', '1424', '1425', '1426']);
  });

  it('a parte das famílias soma 1 e a dos itens também, dentro da família', () => {
    const r = run([...current, row('v1', '1401', 'CUICAS DE FREIO', 5)]);
    expect(r.families.reduce((s, f) => s + f.share, 0)).toBeCloseTo(1, 10);
    const brakes = r.families.find((f) => f.key === 'brakes')!;
    expect(brakes.items.reduce((s, i) => s + i.share, 0)).toBeCloseTo(1, 10);
    expect(brakes.items.map((i) => i.label)).toEqual(['Cuícas de freio', 'Pastilhas de freio']);
  });

  it('período anterior por família e por item, sem contar o que não é defeito', () => {
    const r = run(current, [row('v1', '1426', null, 2), row('v2', '1499', null, 9), row('v3', '1448', null, 1)]);
    expect(r.families.find((f) => f.key === 'brakes')).toMatchObject({ previous: 2 });
    expect(r.families.find((f) => f.key === 'brakes')!.items[0]).toMatchObject({ previous: 2 });
    expect(r.families.find((f) => f.key === 'air')).toMatchObject({ previous: 1 });
    expect(r.families.find((f) => f.key === 'lighting')).toMatchObject({ previous: 0 });
    expect(r.previousTotal).toBe(3);
    expect(r.previousRange).toEqual(prevRange);
  });

  it('ranking dos carros da família com código e prefixo do CCO', () => {
    const r = run(current);
    expect(r.families.find((f) => f.key === 'brakes')!.topVehicles).toEqual([
      { vehicleId: 'v3', code: '102', ccoPrefix: '80102', count: 4 },
      { vehicleId: 'v1', code: '759', ccoPrefix: '81759', count: 1 },
    ]);
  });

  it('sem ficha: listas vazias e partes zeradas', () => {
    const r = run([]);
    expect(r).toMatchObject({ total: 0, families: [], unclassified: 0, notDefect: { count: 0, items: [] } });
  });
});

describe('foundDefectsQuerySchema', () => {
  it('escopo padrão "all", lote 80/81 e cartão grande', () => {
    expect(foundDefectsQuerySchema.parse(range)).toEqual({ ...range, scope: 'all' });
    expect(foundDefectsQuerySchema.safeParse({ ...range, lot: '82' }).success).toBe(false);
    expect(foundDefectsQuerySchema.safeParse({ ...range, scope: 'breakdowns', lot: '81' }).success).toBe(true);
    expect(INDICATOR_LARGE_KINDS).toContain('foundDefects');
  });
});

describe('lastClassifiedDay', () => {
  it('o último dia com ficha e menos de 20% sem código, até o dia pedido', () => {
    const days = new Map([
      ['2026-12-08', { total: 100, unclassified: 10 }],
      ['2026-12-09', { total: 100, unclassified: 19 }],
      ['2026-12-10', { total: 100, unclassified: 20 }],
      ['2026-12-11', { total: 50, unclassified: 50 }],
      ['2026-12-12', { total: 0, unclassified: 0 }],
    ]);
    expect(lastClassifiedDay(days, '2026-12-13')).toBe('2026-12-09');
    expect(lastClassifiedDay(days, '2026-12-08')).toBe('2026-12-08');
    expect(lastClassifiedDay(days, '2026-12-07')).toBeNull();
    expect(lastClassifiedDay(new Map(), '2026-12-13')).toBeNull();
  });
});
