import type { FoundDefectFamily, FoundDefectItem, FoundDefects, FoundDefectsScope, FoundDefectVehicle, PreventiveBurndownLot } from '@app/shared';

/**
 * Defeitos constatados nas fichas, por família de defeito semelhante, sem banco.
 *
 * Os grupos do cadastro de códigos misturam coisas (o grupo VIGIA tem lâmpada,
 * fusível, elevador e porta; FUNILARIA tem porta e itinerário; o motor tem caixa
 * de direção) e repetem o mesmo defeito em vários códigos (posição DD/DE, TD/TE,
 * 2º a 4º eixo; a troca "TR ..."; singular e plural). Aqui cada código cai num
 * item fixo, e cada item numa família: a conta é determinística, sem IA nem
 * semelhança de texto em tempo de execução. Código fora da tabela cai no item
 * conhecido cujo texto bate (sem troca, posição e plural), primeiro na família
 * do prefixo de 2 dígitos e depois nas outras; sem item, na família do prefixo.
 */

export const FOUND_DEFECT_FAMILIES = {
  lighting: 'Iluminação e sinalização',
  electrical: 'Elétrica: proteção, chicote e módulos',
  charging: 'Partida e carga',
  doors: 'Portas',
  accessibility: 'Acessibilidade',
  onboard: 'Embarcados e monitoramento',
  glass: 'Vidros e limpadores',
  body: 'Carroceria e acabamento',
  cabin: 'Salão de passageiros',
  engine: 'Motor',
  cooling: 'Arrefecimento',
  fuel: 'Combustível e Arla',
  fluids: 'Óleos e filtros',
  brakes: 'Freios',
  air: 'Ar comprimido',
  suspension: 'Suspensão',
  steering: 'Direção',
  transmission: 'Transmissão',
  wheels: 'Rodas, eixos e cubos',
  hvac: 'Ar-condicionado',
  tires: 'Pneus',
  routine: 'Rotina de garagem',
  misc: 'Mecânica geral e diversos',
} as const;
export type FoundDefectFamilyKey = keyof typeof FOUND_DEFECT_FAMILIES;

/** Itens: a chave começa pela família. */
export const FOUND_DEFECT_ITEMS: Record<string, string> = {
  'lighting.lamps': 'Lâmpadas e faróis',
  'lighting.turnSwitch': 'Chave de seta',
  'lighting.reverseAlarm': 'Sirene de ré',
  'electrical.harness': 'Chicote',
  'electrical.fuses': 'Fusíveis',
  'electrical.relays': 'Relés',
  'electrical.sensors': 'Sensores',
  'electrical.modules': 'Módulos',
  'electrical.short': 'Curto-circuito',
  'electrical.mainSwitch': 'Chave geral',
  'electrical.integrated': 'Sistemas elétricos integrados',
  'electrical.general': 'Elétrica geral',
  'charging.starter': 'Motor de partida',
  'charging.alternator': 'Alternador',
  'charging.battery': 'Bateria',
  'charging.belts': 'Correias',
  'doors.system': 'Sistema de portas',
  'doors.electric': 'Sistema elétrico de portas',
  'doors.lube': 'Lubrificação de chaves e portas',
  'accessibility.lift': 'Elevador',
  'accessibility.ramps': 'Rampas',
  'accessibility.liftRamps': 'Elevador e rampas (estrutura)',
  'onboard.vigia': 'Vigia',
  'onboard.cameras': 'Câmeras',
  'onboard.validator': 'Validador',
  'onboard.av': 'Áudio e vídeo',
  'onboard.gps': 'GPS',
  'onboard.fuelControl': 'Controle de abastecimento',
  'onboard.guardian': 'Anjo da guarda',
  'onboard.tbi': 'Teste TBI',
  'onboard.tachograph': 'Tacógrafo',
  'onboard.destination': 'Itinerário',
  'glass.glass': 'Vidros',
  'glass.wipers': 'Limpadores de para-brisa',
  'body.general': 'Funilaria e carroceria',
  'body.plate': 'Chaparia',
  'body.paint': 'Pintura',
  'body.joints': 'Sanfonas e articulações',
  'body.hatch': 'Alçapão',
  'body.handrail': 'Balaústre',
  'body.decals': 'Adesivos',
  'body.damage': 'Avaria',
  'body.weld': 'Solda',
  'body.fasteners': 'Parafusos e fixações',
  'cabin.seats': 'Bancos',
  'cabin.belt': 'Cinto de segurança',
  'cabin.turnstile': 'Catraca do passageiro',
  'cabin.bell': 'Campainha',
  'engine.engine': 'Motor',
  'engine.power': 'Motor sem força',
  'engine.head': 'Cabeçote',
  'engine.ecu': 'Controle eletrônico',
  'engine.lube': 'Sistema de lubrificação',
  'engine.intakeExhaust': 'Admissão de ar e escapamento',
  'engine.belt': 'Correia do motor',
  'engine.injectionPump': 'Bomba injetora',
  'engine.turbo': 'Turbina',
  'engine.mounts': 'Coxim do motor',
  'engine.injector': 'Bico injetor',
  'engine.intercooler': 'Intercooler',
  'engine.noise': 'Motor com barulho',
  'engine.pulleys': 'Polias e rolamentos',
  'cooling.general': 'Arrefecimento',
  'cooling.reservoir': 'Reservatório de água',
  'cooling.radiator': 'Radiador',
  'cooling.thermostat': 'Válvula termostática',
  'cooling.hoses': 'Mangueiras',
  'cooling.waterPump': "Bomba d'água",
  'cooling.clamps': 'Abraçadeiras',
  'fuel.injection': 'Sistema de injeção e Arla',
  'fuel.arla': 'Sistema Arla',
  'fuel.dieselFilter': 'Filtro de diesel',
  'fuel.racor': 'Filtro racor',
  'fuel.dry': 'Pane seca',
  'fluids.airFilter': 'Filtro de ar',
  'fluids.hydraulicFilter': 'Filtro hidráulico',
  'fluids.filters': 'Filtros',
  'fluids.engineOil': 'Óleo do motor',
  'fluids.gearOil': 'Óleo de câmbio',
  'fluids.diffOil': 'Óleo do diferencial',
  'fluids.hydraulicOil': 'Óleo hidráulico',
  'fluids.general': 'Óleos e lubrificação',
  'brakes.system': 'Sistema de freio',
  'brakes.chambers': 'Cuícas de freio',
  'brakes.engineBrake': 'Freio motor',
  'brakes.linings': 'Lonas de freio',
  'brakes.pads': 'Pastilhas de freio',
  'brakes.discs': 'Discos de freio',
  'brakes.calipers': 'Pinças de freio',
  'brakes.drums': 'Tambores de freio',
  'brakes.slackAdjusters': 'Catracas de freio',
  'brakes.pedalValve': 'Válvula do pedal',
  'brakes.handle': 'Manete de freio',
  'air.system': 'Sistema de ar',
  'air.valves': 'Válvulas e circuitos',
  'air.compressor': 'Compressor de ar',
  'air.apu': 'Válvula APU',
  'suspension.general': 'Suspensão',
  'suspension.leaf': 'Feixe de mola',
  'suspension.air': 'Suspensão a ar',
  'suspension.shocks': 'Amortecedores e estabilizadores',
  'suspension.bars': 'Barras',
  'suspension.rods': 'Haste da suspensão',
  'suspension.springMount': 'Suporte de mola',
  'suspension.bushings': 'Buchas e grampos',
  'suspension.bags': 'Bolsa de ar',
  'suspension.banana': 'Banana',
  'steering.general': 'Direção',
  'steering.box': 'Caixa de direção',
  'steering.rod': 'Barra de direção',
  'transmission.general': 'Transmissão',
  'transmission.clutch': 'Embreagem',
  'transmission.gearbox': 'Câmbio',
  'transmission.differential': 'Diferencial',
  'transmission.shifter': 'Trambulador do câmbio',
  'transmission.electric': 'Sistema elétrico do câmbio',
  'wheels.axles': 'Eixos',
  'wheels.hubs': 'Cubos de freio',
  'hvac.general': 'Ar-condicionado',
  'hvac.blanket': 'Manta do ar-condicionado',
  'hvac.alternator': 'Alternador do ar-condicionado',
  'hvac.belt': 'Correia do ar-condicionado',
  'hvac.fan': 'Ventilador do ar-condicionado',
  'hvac.compressor': 'Compressor do ar-condicionado',
  'hvac.evaporators': 'Evaporadores',
  'hvac.condensers': 'Condensadores',
  'hvac.controls': 'Controles e sensores',
  'hvac.gas': 'Gás e tubulações',
  'hvac.pollen': 'Filtro de pólen',
  'hvac.clutch': 'Embreagem magnética',
  'tires.general': 'Borracharia',
  'tires.pressure': 'Calibragem',
  'tires.new': 'Pneus novos',
  'tires.retread': 'Pneus recapados',
  'tires.puncture': 'Pneu furado',
  'tires.worn': 'Pneu liso ou cortado',
  'routine.cleaning': 'Limpeza',
  'routine.extinguisher': 'Extintor',
  'routine.pit': 'Valetamento',
  'misc.mechanics': 'Mecânica',
  'misc.general': 'Manutenção diversa',
  'misc.thirdParty': 'Serviços de terceiros',
};

/**
 * Código de defeito constatado → [item, descrição do cadastro]. A descrição
 * vale quando a ficha vem sem texto (troca ou não) e no casamento do código
 * fora da tabela. Desvios do grupo do cadastro, de propósito:
 * - 1204–1208 "amortecedores de freio" são amortecedores da suspensão;
 * - cubos de freio (1304, 1310–1314) ficam com rodas e eixos, onde o cadastro os põe;
 * - 1305 "sem embreagem" (grupo EIXOS) é embreagem;
 * - 1411/1448 válvula APU é do circuito de ar, não do freio;
 * - 4204 pane seca é falta de combustível, não lubrificação;
 * - 2514 fusíveis do A/C e 2512 pressostato vão com controles e sensores do A/C;
 * - 1705–1707 (válvulas reguladora, de retenção e de descarga) juntam com válvulas e circuitos;
 * - 1506 "KMS do câmbio" fica com o câmbio;
 * - 2106 itinerário eletrônico e 3003 itinerário são um item só.
 * Os vazios do cadastro (1611, 2500, 3000) levam o texto que vem nas fichas.
 */
const CODES: Record<string, [string, string]> = {
  '1100': ['misc.mechanics', 'MECANICA'],
  '1101': ['steering.general', 'DIRECAO'],
  '1200': ['suspension.general', 'SUSPENSAO'],
  '1201': ['suspension.leaf', 'FEIXE DE MOLA'],
  '1202': ['suspension.air', 'SUSPENSAO DE AR'],
  '1203': ['suspension.shocks', 'AMORTECEDOR/ESTABILIZADOR'],
  '1204': ['suspension.shocks', 'AMORTECEDORES DE FREIO DD/DE'],
  '1205': ['suspension.shocks', 'AMORTECEDORES DE FREIO TD/TE'],
  '1206': ['suspension.shocks', 'AMORTECEDORES FREIO 2 EIXO D/E'],
  '1208': ['suspension.shocks', 'AMORTECEDORES FREIO 4 EIXO D/E'],
  '1209': ['suspension.bars', 'BARRAS'],
  '1210': ['suspension.rods', 'HASTE DA SUSPENSAO'],
  '1211': ['suspension.springMount', 'SUPORTE DE MOLA'],
  '1212': ['suspension.bushings', 'BUCHAS E GRAMPOS'],
  '1213': ['suspension.bags', 'BOLSA DE AR'],
  '1214': ['suspension.banana', 'BANANA'],
  '1215': ['suspension.bushings', 'GRAMPO DE MOLA'],
  '1300': ['wheels.axles', 'EIXOS'],
  '1301': ['wheels.axles', 'EIXO DIANTEIRO'],
  '1302': ['wheels.axles', 'EIXO TRASEIRO'],
  '1303': ['wheels.axles', 'EIXO DIRECIONAL(ERA)'],
  '1304': ['wheels.hubs', 'CUBOS DE FREIO'],
  '1305': ['transmission.clutch', 'SEM EMBREAGEM'],
  '1310': ['wheels.hubs', 'CUBOS DE FREIO DD/DE'],
  '1311': ['wheels.hubs', 'CUBOS DE FREIO TD/TE'],
  '1313': ['wheels.hubs', 'CUBOS DE FREIO 3 EIXO D/E'],
  '1314': ['wheels.hubs', 'CUBOS DE FREIO 4 EIXO D/E'],
  '1316': ['wheels.axles', 'TR EIXO DIANTEIRO'],
  '1400': ['brakes.system', 'SISTEMA DE FREIO'],
  '1401': ['brakes.chambers', 'CUICAS DE FREIO'],
  '1402': ['brakes.system', 'EIXOS E ARTICULACOES'],
  '1403': ['brakes.engineBrake', 'FREIO MOTOR'],
  '1404': ['brakes.linings', 'LONAS'],
  '1405': ['brakes.pads', 'PASTILHAS'],
  '1406': ['brakes.discs', 'DISCOS DE FREIO'],
  '1407': ['brakes.calipers', 'PINCAS DE FREIO'],
  '1408': ['brakes.chambers', 'CUICAS DE FREIO'],
  '1409': ['brakes.drums', 'TAMBOR DE FREIO'],
  '1410': ['brakes.slackAdjusters', 'CATRACA DE FREIO'],
  '1411': ['air.apu', 'VALVULA APU'],
  '1413': ['brakes.chambers', 'CUICAS DE FREIO DD/DE'],
  '1414': ['brakes.chambers', 'CUICAS DE FREIO TD/TE'],
  '1415': ['brakes.chambers', 'CUICAS DE FREIO 2 EIXO D/E'],
  '1416': ['brakes.chambers', 'CUICAS DE FREIO 3 EIXO D/E'],
  '1417': ['brakes.chambers', 'CUICAS DE FREIO 4 EIXO D/E'],
  '1418': ['brakes.linings', 'LONAS DE FREIO DD/DE'],
  '1419': ['brakes.linings', 'LONAS DE FREIO TD/TE'],
  '1423': ['brakes.pads', 'PASTILHAS DE FREIO DD/DE'],
  '1424': ['brakes.pads', 'PASTILHAS DE FREIO TD/TE'],
  '1425': ['brakes.pads', 'PASTILHAS DE FREIO 2 EIXO D/E'],
  '1426': ['brakes.pads', 'PASTILHAS DE FREIO 3 EIXO D/E'],
  '1428': ['brakes.discs', 'DISCOS DE FREIO DD/DE'],
  '1429': ['brakes.discs', 'DISCOS DE FREIO TD/TE'],
  '1433': ['brakes.calipers', 'PINCAS DE FREIO DD/DE'],
  '1434': ['brakes.calipers', 'PINCAS DE FREIO TD/TE'],
  '1438': ['brakes.drums', 'TAMBORES DE FREIO DD/DE'],
  '1443': ['brakes.slackAdjusters', 'CATRACAS DE FREIO DD/DE'],
  '1444': ['brakes.slackAdjusters', 'CATRACAS DE FREIO TD/TE'],
  '1448': ['air.apu', 'TR VALVULA APU'],
  '1449': ['brakes.pedalValve', 'TR VALVULA PEDAL'],
  '1450': ['routine.pit', 'VALETAMENTO'],
  '1451': ['brakes.handle', 'MANECO DE FREIO'],
  '1500': ['transmission.general', 'SISTEMA DE TRANSMISSAO'],
  '1501': ['transmission.clutch', 'EMBREAGEM'],
  '1502': ['transmission.gearbox', 'CAIXA DE MARCHA'],
  '1503': ['transmission.general', 'TRANSMISSAO'],
  '1504': ['transmission.differential', 'DIFERENCIAL'],
  '1505': ['transmission.shifter', 'TRAMBULADOR DO CAMBIO'],
  '1506': ['transmission.gearbox', 'KMS DO CAMBIO'],
  '1507': ['transmission.clutch', 'TR EMBREAGEM'],
  '1508': ['transmission.differential', 'TR DIFERENCIAL'],
  '1510': ['transmission.shifter', 'TR TERMINAL DO TRAMBULADOR'],
  '1511': ['transmission.gearbox', 'CAMBIO'],
  '1600': ['engine.engine', 'SISTEMA MOTRIZ'],
  '1601': ['engine.power', 'MOTOR SEM FORCA'],
  '1602': ['engine.head', 'CABECOTE'],
  '1603': ['engine.ecu', 'CONTROLE ELETRONICA'],
  '1604': ['fuel.injection', 'SISTEMA DE INJECAO COM. E ARLA'],
  '1605': ['cooling.general', 'ARREFECIMENTO'],
  '1606': ['engine.lube', 'SISTEMA DE LUBRIFICACAO'],
  '1607': ['engine.intakeExhaust', 'SISTEMA DE ADMISSA AR E ESCAPA'],
  '1608': ['engine.belt', 'CORREIA DO MOTOR'],
  '1609': ['engine.injectionPump', 'BOMBA INJETORA'],
  '1610': ['cooling.reservoir', 'RESERVATORIO DE AGUA'],
  '1611': ['cooling.radiator', 'RADIADOR'],
  '1612': ['engine.turbo', 'TURBINA'],
  '1613': ['cooling.thermostat', 'VALVULA TERMOSTATICA'],
  '1614': ['engine.mounts', 'COXIM DO MOTOR'],
  '1615': ['engine.belt', 'TR CORREIA DO MOTOR'],
  '1616': ['engine.turbo', 'TR TURBINA'],
  '1617': ['cooling.radiator', 'TR RADIADOR'],
  '1618': ['fuel.dieselFilter', 'TR FILTRO DIESEL'],
  '1619': ['fuel.racor', 'TR FILTRO RACOR'],
  '1620': ['fluids.airFilter', 'FILTRO DE AR'],
  '1621': ['fluids.hydraulicFilter', 'TR FILTRO HIDRAULICO'],
  '1622': ['engine.injector', 'TR BICO INJETOR'],
  '1624': ['steering.box', 'TR CAIXA DE DIRECAO'],
  '1625': ['steering.rod', 'TR BARRA DE DIRECAO'],
  '1626': ['engine.intercooler', 'INTERCOOLER'],
  '1627': ['cooling.general', 'REVISAO DE ARREFECIMENTO 3O'],
  '1628': ['fuel.arla', 'SISTEMA ARLA'],
  '1629': ['engine.noise', 'MOTOR COM BARULHO'],
  '1630': ['fluids.filters', 'FILTROS'],
  '1631': ['cooling.hoses', 'MANGUEIRAS'],
  '1632': ['engine.pulleys', 'POLIAS E ROLAMENTOS'],
  '1633': ['engine.engine', 'MOTOR'],
  '1634': ['cooling.waterPump', "BOMBA D'AGUA"],
  '1636': ['cooling.clamps', 'ABRACADEIRAS'],
  '1700': ['air.system', 'SISTEMA DE AR'],
  '1701': ['air.valves', 'VALVULAS E CIRCUITOS'],
  '1702': ['air.compressor', 'COMPRESSOR DE AR'],
  '1703': ['air.compressor', 'TR COMPRESSO'],
  '1705': ['air.valves', 'VALVULA REGULADORA DE PRESSAO'],
  '1706': ['air.valves', 'VALVULA RETENCAO'],
  '1707': ['air.valves', 'VALVULA DESCARGA RAPIDA'],
  '2100': ['electrical.general', 'ELETRICA'],
  '2101': ['charging.starter', 'MOTOR DE PARTIDA'],
  '2102': ['charging.alternator', 'ALTERNADOR'],
  '2103': ['charging.battery', 'BATERIA'],
  '2104': ['electrical.general', 'SISTEMA ELETRICO CHASSI'],
  '2105': ['electrical.general', 'SISTEMA ELETRICO CARROCERIA'],
  '2106': ['onboard.destination', 'ITINERARIO ELETRONICO'],
  '2107': ['onboard.tachograph', 'TACOGRAFO'],
  '2108': ['electrical.harness', 'CHICOTE'],
  '2109': ['transmission.electric', 'SISTEMA ELETRICO DE CAMBIO'],
  '2110': ['charging.starter', 'TR MOTOR DE PARTIDA'],
  '2111': ['charging.alternator', 'TR ALTERNADOR'],
  '2112': ['charging.battery', 'TR BATERIA'],
  '2113': ['charging.belts', 'CORREIAS'],
  '2200': ['electrical.integrated', 'SISTEMA ELETRICOS INTEGRADOS'],
  '2201': ['onboard.cameras', 'SISTEMA DE CAMERAS'],
  '2202': ['onboard.validator', 'VALIDADOR'],
  '2203': ['onboard.av', 'AUDIO E VIDEO'],
  '2204': ['onboard.gps', 'GPS'],
  '2205': ['onboard.fuelControl', 'CONTROLE DE ABASTECIMENTO'],
  '2206': ['onboard.guardian', 'ANJO DA GUARDA E AFINS'],
  '2207': ['accessibility.lift', 'ELEVADOR'],
  '2208': ['accessibility.ramps', 'SISTEMA DE RAMPAS'],
  '2209': ['onboard.tbi', 'TESTE TBI'],
  '2210': ['electrical.modules', 'MODULOS'],
  '2211': ['electrical.sensors', 'SENSORES'],
  '2212': ['electrical.short', 'CURTO CIRCUITO'],
  '2213': ['lighting.lamps', 'LAMPADAS E FAROIS'],
  '2214': ['electrical.fuses', 'FUSIVEIS'],
  '2215': ['glass.wipers', 'LIMPADORES'],
  '2216': ['electrical.relays', 'RELE'],
  '2217': ['lighting.turnSwitch', 'CHAVE DE SETA'],
  '2218': ['cabin.bell', 'CAMPAINHA'],
  '2219': ['onboard.vigia', 'VIGIA'],
  '2220': ['lighting.reverseAlarm', 'SIRENE DE RE'],
  '2221': ['glass.wipers', 'LIMPADOR DE PARA-BRISA'],
  '2222': ['electrical.mainSwitch', 'CHAVE GERAL'],
  '2223': ['doors.electric', 'SISTEMA ELETRICO DE PORTAS'],
  '2500': ['hvac.general', 'AR CONDICIONADO'],
  '2501': ['hvac.blanket', 'MANTA DO AR CONDICIONADO'],
  '2502': ['hvac.alternator', 'ALTERNADOR DO AR CONDICIONADO'],
  '2503': ['hvac.belt', 'CORREIA DO AR CONDICIONADO'],
  '2504': ['hvac.fan', 'VENTILADOR DO AR CONDICIONADO'],
  '2505': ['hvac.compressor', 'COMPRESSOR DO AR CONDICIONADO'],
  '2506': ['hvac.evaporators', 'EVAPORADORES'],
  '2507': ['hvac.condensers', 'CONDESADORES'],
  '2508': ['hvac.controls', 'CONTROLES E SENSORES'],
  '2509': ['hvac.gas', 'GAS E TUBULACOES'],
  '2510': ['hvac.pollen', 'FILTRO POLEN'],
  '2511': ['hvac.blanket', 'TROCA DE MANTA'],
  '2512': ['hvac.controls', 'PRESSOSTATO'],
  '2513': ['hvac.clutch', 'EMBREAGEM MAGNETICA'],
  '2514': ['hvac.controls', 'FUSIVEIS DO A/C'],
  '3000': ['body.general', 'FUNILARIA'],
  '3001': ['body.general', 'CARROCERIA'],
  '3002': ['glass.glass', 'VIDROS'],
  '3003': ['onboard.destination', 'ITINERARIO'],
  '3004': ['body.plate', 'MATERIAL DE CHAPARIA'],
  '3006': ['body.paint', 'MATERIAL DE PINTURA'],
  '3008': ['body.general', 'CARROCERIA INTERNA'],
  '3009': ['accessibility.liftRamps', 'ELEVADOR E RAMPAS'],
  '3011': ['body.joints', 'SANFONAS E ARTICULACOES'],
  '3012': ['cabin.seats', 'BANCOS'],
  '3013': ['body.hatch', 'ALCAPAO'],
  '3014': ['body.handrail', 'BALAUSTRE'],
  '3015': ['body.decals', 'ADESIVOS'],
  '3016': ['doors.system', 'SISTEMA DE PORTAS'],
  '3017': ['body.damage', 'AVARIA'],
  '3018': ['body.weld', 'SOLDA'],
  '3019': ['cabin.belt', 'CINTO DE SEGURANCA'],
  '3100': ['misc.general', 'MANUTENCAO DIVERSOS'],
  '3101': ['body.fasteners', 'PARAFUSOS E FIXACOES'],
  '3102': ['misc.general', 'OUTROS DIVERSOS'],
  '3103': ['fluids.general', 'OLEOS GERAIS'],
  '3105': ['cabin.turnstile', 'CATRACA DO PASSAGEIRO'],
  '4100': ['tires.general', 'BORRACHARIA'],
  '4101': ['tires.pressure', 'CALIBROU PNEUS'],
  '4102': ['tires.new', 'PNEUS NOVOS'],
  '4103': ['tires.retread', 'PNEUS RECAPADOS'],
  '4104': ['tires.general', 'MATERIAL DE BORRACHARIA'],
  '4105': ['tires.puncture', 'PNEU FURADO'],
  '4106': ['tires.worn', 'PNEU LISO'],
  '4107': ['tires.worn', 'PNEU CORTADO'],
  '4200': ['fluids.general', 'OLEO E LUBRIFICACAO'],
  '4201': ['fluids.engineOil', 'OLEO MOTOR'],
  '4202': ['fluids.gearOil', 'OLEO DE CAIXA DE MARCHA'],
  '4203': ['fluids.diffOil', 'TR OLEO DIFERENCIAL'],
  '4204': ['fuel.dry', 'PANE SECA'],
  '4207': ['fluids.gearOil', 'TR OLEO DE CAMBIO'],
  '4208': ['fluids.diffOil', 'TR OLEO DE DIFERENCIAL'],
  '4209': ['fluids.hydraulicOil', 'OLEO HIDRAULICO'],
  '5100': ['routine.cleaning', 'LIMPEZA'],
  '5101': ['routine.cleaning', 'LIMPEZA FINA'],
  '6000': ['hvac.pollen', 'FILTRO POLEM'],
  '7000': ['misc.thirdParty', 'SERVICOS DE TERCEIROS'],
  '9000': ['routine.extinguisher', 'SUBST.EXTINTOR'],
  '9002': ['doors.lube', 'LUBRIF.CHAVES/PORTAS'],
};

/** Família do código fora da tabela, pelo prefixo de 2 dígitos. */
const PREFIX_FAMILY: Record<string, FoundDefectFamilyKey> = {
  '11': 'misc',
  '12': 'suspension',
  '13': 'wheels',
  '14': 'brakes',
  '15': 'transmission',
  '16': 'engine',
  '17': 'air',
  '21': 'electrical',
  '22': 'electrical',
  '25': 'hvac',
  '30': 'body',
  '31': 'misc',
  '41': 'tires',
  '42': 'fluids',
  '51': 'routine',
  '60': 'hvac',
  '70': 'misc',
  '90': 'routine',
};

/** Fichas que não são defeito: ficam fora do total e da parte de cada família. */
const NOT_DEFECT: Record<string, string> = {
  '7002': 'Ficha incompleta',
  '7003': 'Falta material',
  '7101': 'Ficha duplicada',
  '8000': 'Aguardando material',
  '8002': 'Examinado, em observação',
};
const NOT_DEFECT_RESCHEDULED = 'Serviço reprogramado';
const NOT_DEFECT_NONE = 'Não consta defeito';
const NOT_DEFECT_INVALID = 'Código inválido';

export type FoundDefectClass =
  | { notDefect: false; family: FoundDefectFamilyKey; item: string; label: string; replaced: boolean; mapped: boolean }
  | { notDefect: true; label: string };

/** Maiúsculas, sem acento e com um espaço só. */
function normalize(text: string | null | undefined): string {
  return (text ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toUpperCase()
    .replace(/\s+/g, ' ')
    .trim();
}

const REPLACED = /^(TR|TROCA DE|TROCA)\s/;
const POSITION = /\s+(DD\/DE|TD\/TE|\d\s*O?\s*EIXO\s*D\/E)$/;

/** O defeito sem troca, sem posição e sem plural: o que junta as variantes. */
export function defectBase(text: string | null | undefined): string {
  return normalize(text)
    .replace(REPLACED, '')
    .replace(POSITION, '')
    .split(' ')
    .map((w) => (w.length > 3 ? w.replace(/S$/, '') : w))
    .join(' ');
}

/** Palavras que as fichas trazem sem acento, para o nome do item tirado do texto. */
const ACCENTED: Record<string, string> = {
  AGUA: 'água',
  CAMBIO: 'câmbio',
  CAMERA: 'câmera',
  CAMERAS: 'câmeras',
  DIRECAO: 'direção',
  ELETRICA: 'elétrica',
  ELETRICO: 'elétrico',
  ELETRONICA: 'eletrônica',
  ELETRONICO: 'eletrônico',
  HIDRAULICA: 'hidráulica',
  HIDRAULICO: 'hidráulico',
  INJECAO: 'injeção',
  LAMPADA: 'lâmpada',
  LAMPADAS: 'lâmpadas',
  OLEO: 'óleo',
  PINCA: 'pinça',
  PINCAS: 'pinças',
  PRESSAO: 'pressão',
  RE: 'ré',
  RETENCAO: 'retenção',
  SUSPENSAO: 'suspensão',
  TRANSMISSAO: 'transmissão',
  VALVULA: 'válvula',
  VALVULAS: 'válvulas',
};
/** Siglas que ficam em maiúsculas. */
const ACRONYMS = new Set(['APU', 'TBI', 'GPS', 'ARLA', 'ABS', 'EBS', 'ECU', 'A/C', 'LED']);

/** Nome do item tirado do texto da ficha: primeira letra maiúscula, acentos e siglas no lugar. */
function sentenceCase(text: string): string {
  const words = text.split(' ').map((w) => ACRONYMS.has(w) ? w : (ACCENTED[w] ?? w.toLowerCase()));
  const out = words.join(' ');
  return out.charAt(0).toUpperCase() + out.slice(1);
}

/** Textos fora do cadastro que já têm item (vale também com código conhecido de outro defeito). */
const TEXT_ITEMS: Record<string, string> = {
  // 3019 é cinto de segurança, mas há fichas com este texto: é repasse de carroceria.
  'REPASSE DE CARROCERIA E CHASSI': 'body.general',
};

/** Base do texto → item, por família, a partir das descrições do cadastro. */
const BASE_INDEX = new Map<string, string>();
/** Base do texto → item em qualquer família; base que cai em dois itens fica de fora (null). */
const GLOBAL_INDEX = new Map<string, string | null>();
for (const [item, desc] of [...Object.values(CODES), ...Object.entries(TEXT_ITEMS).map(([t, i]) => [i, t] as const)]) {
  const base = defectBase(desc);
  const key = `${item.split('.')[0]}|${base}`;
  if (!BASE_INDEX.has(key)) BASE_INDEX.set(key, item);
  const seen = GLOBAL_INDEX.get(base);
  GLOBAL_INDEX.set(base, seen === undefined || seen === item ? item : null);
}

const familyOf = (item: string) => item.split('.')[0] as FoundDefectFamilyKey;

/** Família, item e troca de uma ficha pelo código (e pelo texto, quando o código não está na tabela). */
export function classifyFoundDefect(code: string | null | undefined, text: string | null | undefined): FoundDefectClass {
  const c = (code ?? '').trim().toUpperCase();
  if (!/^\d{4}$/.test(c)) return { notDefect: true, label: NOT_DEFECT_INVALID };
  if (c.endsWith('98')) return { notDefect: true, label: NOT_DEFECT_RESCHEDULED };
  if (c.endsWith('99')) return { notDefect: true, label: NOT_DEFECT_NONE };
  const nd = NOT_DEFECT[c];
  if (nd) return { notDefect: true, label: nd };
  const known = CODES[c];
  const full = normalize(text) || normalize(known?.[1]);
  const replaced = REPLACED.test(full);
  const base = defectBase(full);
  if (known) {
    // Texto que é claramente outro defeito conhecido (2200 com "VIGIA") vai para o item do texto.
    const byText = base && base !== defectBase(known[1]) ? GLOBAL_INDEX.get(base) : null;
    const item = byText ?? known[0];
    return { notDefect: false, family: familyOf(item), item, label: FOUND_DEFECT_ITEMS[item] ?? item, replaced, mapped: true };
  }
  // Fora da tabela: 80xx/71xx também são "não é defeito" (aguardando material, ficha duplicada).
  if (c.startsWith('80')) return { notDefect: true, label: NOT_DEFECT['8000']! };
  if (c.startsWith('71')) return { notDefect: true, label: NOT_DEFECT['7101']! };
  const family = PREFIX_FAMILY[c.slice(0, 2)] ?? 'misc';
  // Primeiro na família do prefixo; senão no item conhecido de outra família (APU no ar, radiador no arrefecimento).
  const match = base ? (BASE_INDEX.get(`${family}|${base}`) ?? GLOBAL_INDEX.get(base) ?? undefined) : undefined;
  if (match) return { notDefect: false, family: familyOf(match), item: match, label: FOUND_DEFECT_ITEMS[match] ?? match, replaced, mapped: false };
  const plain = full.replace(REPLACED, '').replace(POSITION, '');
  if (!plain) return { notDefect: false, family, item: `${family}.code${c}`, label: `Código ${c}`, replaced, mapped: false };
  return { notDefect: false, family, item: `${family}.x.${base}`, label: sentenceCase(plain), replaced, mapped: false };
}

/** Códigos da tabela por item (o detalhe do item mostra todos, vistos ou não no período). */
const ITEM_CODES = new Map<string, string[]>();
for (const [code, [item]] of Object.entries(CODES)) ITEM_CODES.set(item, [...(ITEM_CODES.get(item) ?? []), code]);

/** Fichas agrupadas por carro e código (o banco já soma): `count` vale 1 quando falta. */
export interface FoundDefectRow {
  vehicleId: string;
  foundCode: string | null;
  foundText: string | null;
  count?: number;
}

export interface FoundDefectsInput {
  current: FoundDefectRow[];
  previous: FoundDefectRow[];
  /** Código e prefixo do CCO dos carros (para o ranking da família). */
  vehicles: Map<string, { code: string; ccoPrefix: string | null }>;
  scope: FoundDefectsScope;
  lot: PreventiveBurndownLot | null;
  previousRange: { from: string; to: string };
  requested: { from: string; to: string };
  used: { from: string; to: string };
  fellBack: boolean;
}

/** Quantos carros entram no ranking de cada família. */
export const FOUND_DEFECT_TOP_VEHICLES = 5;

interface Acc {
  label: string;
  count: number;
  replaced: number;
  codes: Set<string>;
  vehicles: Map<string, number>;
}
const acc = (label: string): Acc => ({ label, count: 0, replaced: 0, codes: new Set(), vehicles: new Map() });
const byCount = <T extends { count: number; label: string }>(a: T, b: T) => b.count - a.count || a.label.localeCompare(b.label, 'pt-BR');

export function computeFoundDefects(input: FoundDefectsInput): FoundDefects {
  const families = new Map<FoundDefectFamilyKey, Acc & { items: Map<string, Acc> }>();
  const notDefect = new Map<string, number>();
  let total = 0;
  let unclassified = 0;
  const cars = new Set<string>();
  for (const r of input.current) {
    const n = r.count ?? 1;
    if (!r.foundCode || !r.foundCode.trim()) {
      unclassified += n;
      continue;
    }
    const k = classifyFoundDefect(r.foundCode, r.foundText);
    if (k.notDefect) {
      notDefect.set(k.label, (notDefect.get(k.label) ?? 0) + n);
      continue;
    }
    total += n;
    cars.add(r.vehicleId);
    const fam = families.get(k.family) ?? { ...acc(FOUND_DEFECT_FAMILIES[k.family]), items: new Map<string, Acc>() };
    const item = fam.items.get(k.item) ?? acc(k.label);
    for (const a of [fam, item]) {
      a.count += n;
      if (k.replaced) a.replaced += n;
      a.codes.add(r.foundCode.trim().toUpperCase());
      a.vehicles.set(r.vehicleId, (a.vehicles.get(r.vehicleId) ?? 0) + n);
    }
    fam.items.set(k.item, item);
    families.set(k.family, fam);
  }

  const prevFamily = new Map<string, number>();
  const prevItem = new Map<string, number>();
  let previousTotal = 0;
  for (const r of input.previous) {
    if (!r.foundCode || !r.foundCode.trim()) continue;
    const k = classifyFoundDefect(r.foundCode, r.foundText);
    if (k.notDefect) continue;
    const n = r.count ?? 1;
    previousTotal += n;
    prevFamily.set(k.family, (prevFamily.get(k.family) ?? 0) + n);
    prevItem.set(k.item, (prevItem.get(k.item) ?? 0) + n);
  }

  const out: FoundDefectFamily[] = [...families.entries()].map(([key, f]) => {
    const items: FoundDefectItem[] = [...f.items.entries()]
      .map(([ik, it]) => ({
        key: ik,
        label: it.label,
        codes: [...new Set([...(ITEM_CODES.get(ik) ?? []), ...it.codes])].sort(),
        count: it.count,
        share: f.count ? it.count / f.count : 0,
        vehicles: it.vehicles.size,
        previous: prevItem.get(ik) ?? 0,
        replaced: it.replaced,
      }))
      .sort(byCount);
    const topVehicles: FoundDefectVehicle[] = [...f.vehicles.entries()]
      .map(([vehicleId, count]) => {
        const v = input.vehicles.get(vehicleId);
        return { vehicleId, code: v?.code ?? '', ccoPrefix: v?.ccoPrefix ?? null, count };
      })
      .sort((a, b) => b.count - a.count || a.code.localeCompare(b.code, 'pt-BR', { numeric: true }))
      .slice(0, FOUND_DEFECT_TOP_VEHICLES);
    return {
      key,
      label: f.label,
      count: f.count,
      share: total ? f.count / total : 0,
      vehicles: f.vehicles.size,
      previous: prevFamily.get(key) ?? 0,
      replaced: f.replaced,
      items,
      topVehicles,
    };
  });
  out.sort(byCount);

  const ndItems = [...notDefect.entries()].map(([label, count]) => ({ label, count })).sort(byCount);
  return {
    scope: input.scope,
    lot: input.lot,
    families: out,
    total,
    vehicles: cars.size,
    previousTotal,
    notDefect: { count: ndItems.reduce((s, i) => s + i.count, 0), items: ndItems },
    unclassified,
    previousRange: input.previousRange,
    requested: input.requested,
    used: input.used,
    fellBack: input.fellBack,
  };
}

/**
 * Dia com ficha classificada: as fichas sem código de defeito constatado ficam abaixo desta parte
 * do dia. As fichas dos últimos dias chegam sem código e são codificadas depois; contar esses dias
 * fazia o período parecer ter muito menos defeito do que o anterior, já codificado.
 */
export const FOUND_DEFECT_MAX_UNCLASSIFIED_SHARE = 0.2;

/**
 * O último dia, até `upTo` (inclusive), com ficha e com a parte sem código abaixo de
 * FOUND_DEFECT_MAX_UNCLASSIFIED_SHARE. `null` quando nenhum dia da lista passa.
 */
export function lastClassifiedDay(days: ReadonlyMap<string, { total: number; unclassified: number }>, upTo: string): string | null {
  let best: string | null = null;
  for (const [day, d] of days) {
    if (day > upTo || d.total <= 0) continue;
    if (d.unclassified / d.total >= FOUND_DEFECT_MAX_UNCLASSIFIED_SHARE) continue;
    if (best === null || day > best) best = day;
  }
  return best;
}
