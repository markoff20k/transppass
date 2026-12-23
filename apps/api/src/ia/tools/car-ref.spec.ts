import { ccoPrefixOf } from '../../integration/transppass-rules';
import {
  carNotFound,
  carNotFoundMessage,
  carRefInput,
  carRefWhere,
  formatCar,
  formatCars,
  lookupVehicleRef,
  parseCarRef,
  pickVehicle,
  resolveVehicleRef,
  resolveVehicleRefs,
  splitCarRefs,
  type VehicleRefRow,
} from './car-ref';

/** Cadastro no formato real: número com três dígitos, prefixo 81 (E8) / 80 (AR9), placa sem hífen, guincho sem prefixo. */
const FLEET: VehicleRefRow[] = [
  { id: 'v759', code: '759', ccoPrefix: '81759', plate: 'FLP7356', lot: 'E8' },
  { id: 'v015', code: '015', ccoPrefix: '80015', plate: 'GBA2F72', lot: 'AR9' },
  { id: 'v175', code: '175', ccoPrefix: '80175', plate: 'GBA1A75', lot: 'AR9' },
  { id: 'v059', code: '059', ccoPrefix: '81059', plate: 'FLP0059', lot: 'E8' },
  { id: 'v590', code: '590', ccoPrefix: '80590', plate: 'GBA5A90', lot: 'AR9' },
  { id: 'v817', code: '817', ccoPrefix: '80817', plate: 'GBA8A17', lot: 'AR9' },
  { id: 'g8102', code: '8102', ccoPrefix: null, plate: 'GUI8102', lot: 'E8' },
];

type Where = { OR?: Where[]; ccoPrefix?: { in: string[] }; code?: { equals: string; mode?: string }; plate?: { equals: string; mode?: string } };

/** Aplica o filtro como o banco aplicaria (igualdade; "insensitive" ignora a caixa). */
function matches(where: Where | undefined, v: VehicleRefRow): boolean {
  if (!where) return true;
  if (where.OR) return where.OR.some((w) => matches(w, v));
  if (where.ccoPrefix) return v.ccoPrefix !== null && where.ccoPrefix.in.includes(v.ccoPrefix);
  if (where.code) return v.code.toLowerCase() === where.code.equals.toLowerCase();
  if (where.plate) return (v.plate ?? '').toLowerCase() === where.plate.equals.toLowerCase();
  throw new Error(`filtro não previsto: ${JSON.stringify(where)}`);
}

function db(fleet: VehicleRefRow[] = FLEET) {
  const findMany = jest.fn(async (args: { where?: Where }) => fleet.filter((v) => matches(args.where, v)));
  return { prisma: { vehicle: { findMany } } as never, findMany };
}

describe('resolveVehicleRef', () => {
  it.each([
    ['81759', 'v759'],
    ['8 1759', 'v759'],
    ['81.759', 'v759'],
    ['759', 'v759'],
    ['0759', 'v759'],
    ['FLP7356', 'v759'],
    ['FLP-7356', 'v759'],
    ['flp 7356', 'v759'],
    ['carro 81759', 'v759'],
    ['Prefixo 81759', 'v759'],
    ['nº 759', 'v759'],
    ['E8 759', 'v759'],
    ['80015', 'v015'],
    ['015', 'v015'],
    ['15', 'v015'],
    ['AR9 15', 'v015'],
    ['gba2f72', 'v015'],
    ['GBA-2F72', 'v015'],
    ['8102', 'g8102'],
    // "59" é o carro 059 (zeros à esquerda), nunca o 759.
    ['59', 'v059'],
  ])('"%s" é o carro %s', async (ref, id) => {
    const { prisma } = db();
    const v = await resolveVehicleRef(prisma, ref);
    expect(v?.id).toBe(id);
  });

  it('devolve só id, número, prefixo e placa', async () => {
    const { prisma } = db();
    expect(await resolveVehicleRef(prisma, '81759')).toEqual({ id: 'v759', code: '759', ccoPrefix: '81759', plate: 'FLP7356' });
  });

  it.each(['75', '1759', '7590', '80759', '81015', '8175', '817590', 'E8 015', 'AR9 759', 'XYZ0000', '', '   ', '--', 'carro'])('"%s" não é nenhum carro: null', async (ref) => {
    const { prisma } = db();
    expect(await resolveVehicleRef(prisma, ref)).toBeNull();
  });

  it('nunca casa por pedaço: "17" não vira 175 nem 817', async () => {
    const { prisma } = db();
    expect(await resolveVehicleRef(prisma, '17')).toBeNull();
    expect((await resolveVehicleRef(prisma, '817'))?.id).toBe('v817');
  });

  it('sem texto para procurar não consulta o banco', async () => {
    const { prisma, findMany } = db();
    expect(await resolveVehicleRef(prisma, ' - ')).toBeNull();
    expect(findMany).not.toHaveBeenCalled();
  });

  it('o filtro do banco traz só igualdade (nada de contém ou termina com)', () => {
    const text = JSON.stringify(carRefWhere(['81759']));
    expect(text).not.toMatch(/contains|endsWith|startsWith/);
    expect(carRefWhere(['81759'])).toEqual({
      OR: [
        { ccoPrefix: { in: ['81759'] } },
        { code: { equals: '81759', mode: 'insensitive' } },
        { code: { equals: '759', mode: 'insensitive' } },
        { plate: { equals: '81759', mode: 'insensitive' } },
      ],
    });
    expect(carRefWhere(['', ' - '])).toBeNull();
  });

  it('ambíguo devolve null e o motivo diz quais carros', async () => {
    // Base com o mesmo número escrito de dois jeitos: "0015" serve aos dois.
    const fleet: VehicleRefRow[] = [
      { id: 'a', code: '15', ccoPrefix: null, plate: 'AAA0A15', lot: null },
      { id: 'b', code: '015', ccoPrefix: '80015', plate: 'BBB0B15', lot: 'AR9' },
    ];
    const { prisma } = db(fleet);
    expect(await resolveVehicleRef(prisma, '0015')).toBeNull();
    const r = await lookupVehicleRef(prisma, '0015');
    expect(r.status).toBe('ambiguous');
    expect(carNotFoundMessage(r)).toContain('serve a mais de um carro (15, 80015)');
    // A escrita exata desempata: "15" é o carro 15, "015" é o 80015.
    expect((await resolveVehicleRef(prisma, '15'))?.id).toBe('a');
    expect((await resolveVehicleRef(prisma, '015'))?.id).toBe('b');
  });

  it('número igual ao prefixo de outro carro é ambíguo', () => {
    const fleet: VehicleRefRow[] = [
      { id: 'a', code: '81759', ccoPrefix: null, plate: 'AAA0A00', lot: null },
      { id: 'b', code: '759', ccoPrefix: '81759', plate: 'BBB0B00', lot: 'E8' },
    ];
    expect(pickVehicle('81759', fleet).status).toBe('ambiguous');
  });

  it('carro sem ccoPrefix gravado: vale a regra da carta (81 = E8, 80 = demais lotes)', async () => {
    const fleet: VehicleRefRow[] = [
      { id: 'a', code: '759', ccoPrefix: null, plate: 'AAA0A00', lot: 'E8' },
      { id: 'b', code: '015', ccoPrefix: null, plate: 'BBB0B00', lot: 'AR9' },
      { id: 'c', code: '8102', ccoPrefix: null, plate: 'CCC0C00', lot: 'E8' },
    ];
    expect(ccoPrefixOf('759', 'E8')).toBe('81759');
    const { prisma } = db(fleet);
    expect((await resolveVehicleRef(prisma, '81759'))?.id).toBe('a');
    expect(await resolveVehicleRef(prisma, '80759')).toBeNull();
    expect((await resolveVehicleRef(prisma, '80015'))?.id).toBe('b');
    // Carro de apoio (quatro dígitos) não tem prefixo.
    expect(await resolveVehicleRef(prisma, '818102')).toBeNull();
  });

  it('cadastro com placa no formato antigo (hífen) e código com letras', async () => {
    const fleet: VehicleRefRow[] = [
      { id: 'a', code: '10001', ccoPrefix: null, plate: 'ABC-1234', lot: null },
      { id: 'b', code: 'D-101', ccoPrefix: null, plate: 'ABC1D23', lot: null },
    ];
    const { prisma } = db(fleet);
    expect((await resolveVehicleRef(prisma, 'abc1234'))?.id).toBe('a');
    expect((await resolveVehicleRef(prisma, 'ABC-1234'))?.id).toBe('a');
    expect((await resolveVehicleRef(prisma, '10001'))?.id).toBe('a');
    expect((await resolveVehicleRef(prisma, 'd-101'))?.id).toBe('b');
  });

  it('o filtro do banco nunca deixa de fora o carro que a regra escolheria', () => {
    const refs = ['81759', '8 1759', '759', '0759', '15', 'FLP-7356', 'E8 759', 'AR9 15', '8102', '80015', 'gba2f72'];
    for (const ref of refs) {
      const fromAll = pickVehicle(ref, FLEET);
      const where = carRefWhere([ref]) as Where;
      const fromQuery = pickVehicle(ref, FLEET.filter((v) => matches(where, v)));
      expect(fromQuery).toEqual(fromAll);
      expect(fromAll.status).toBe('found');
    }
  });
});

describe('parseCarRef', () => {
  it('junta o prefixo escrito com espaço e tira o que não é do número', () => {
    expect(parseCarRef('8 1759')?.key).toBe('81759');
    expect(parseCarRef(' Carro nº 81.759 ')?.key).toBe('81759');
    expect(parseCarRef('Veículo 759')?.key).toBe('759');
    expect(parseCarRef('0759')?.codes).toEqual(expect.arrayContaining(['759']));
    expect(parseCarRef('15')?.codes).toEqual(expect.arrayContaining(['015']));
    expect(parseCarRef('E8 759')).toMatchObject({ key: '759', lot: 'E8' });
    expect(parseCarRef('')).toBeNull();
  });
});

describe('resolveVehicleRefs', () => {
  it('lista pronta: acha, tira repetido e devolve o que ficou de fora', async () => {
    const { prisma, findMany } = db();
    const r = await resolveVehicleRefs(prisma, ['81759', '759', '8 0015', '999', 'FLP-7356', 'GBA2F72']);
    expect(r.found.map((v) => v.id)).toEqual(['v759', 'v015']);
    expect(r.notFound).toEqual(['999']);
    expect(r.ambiguous).toEqual([]);
    expect(r.asked).toBe(6);
    expect(findMany).toHaveBeenCalledTimes(1);
  });

  it('texto corrido: vírgula, "e", ponto e vírgula e espaço', async () => {
    const { prisma } = db();
    expect(splitCarRefs('81759, 80015 e 8 0175; 8102')).toEqual(['81759', '80015', '8 0175', '8102']);
    const r = await resolveVehicleRefs(prisma, '81759, 80015 e 8 0175; 8102');
    expect(r.found.map(formatCar)).toEqual(['81759', '80015', '80175', '8102']);
    const spaced = await resolveVehicleRefs(prisma, '81759 80015 81999');
    expect(spaced.found.map(formatCar)).toEqual(['81759', '80015']);
    expect(spaced.notFound).toEqual(['81999']);
    expect(spaced.asked).toBe(3);
  });

  it('placa escrita com espaço segue um carro só', async () => {
    const { prisma } = db();
    const r = await resolveVehicleRefs(prisma, 'FLP 7356, E8 759');
    expect(r.found.map((v) => v.id)).toEqual(['v759']);
    expect(r.asked).toBe(2);
  });

  it('lista vazia não consulta o banco', async () => {
    const { prisma, findMany } = db();
    expect(await resolveVehicleRefs(prisma, [])).toEqual({ found: [], notFound: [], ambiguous: [], asked: 0 });
    expect(findMany).not.toHaveBeenCalled();
  });

  it('lista longa usa o cadastro inteiro numa consulta', async () => {
    const { prisma, findMany } = db();
    const refs = Array.from({ length: 45 }, (_, i) => (i === 0 ? '81759' : `9${String(i).padStart(2, '0')}`));
    const r = await resolveVehicleRefs(prisma, refs);
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany.mock.calls[0]![0].where).toBeUndefined();
    expect(r.found.map((v) => v.id)).toEqual(['v759']);
    expect(r.notFound).toHaveLength(44);
  });
});

describe('formatCar e mensagens', () => {
  it('mostra o prefixo do CCO; carro de apoio, o próprio número', () => {
    expect(formatCar({ code: '759', ccoPrefix: '81759' })).toBe('81759');
    expect(formatCar({ code: '8102', ccoPrefix: null })).toBe('8102');
    expect(formatCar({ code: '8102' })).toBe('8102');
  });

  it('lista cortada diz quantos mostra e quantos são', () => {
    expect(formatCars(FLEET, 2)).toBe('81759, 80015 (mostrando 2 de 7)');
    expect(formatCars(FLEET.slice(0, 2))).toBe('81759, 80015');
  });

  it('carro não achado nunca vira zero: a saída diz que não achou', () => {
    expect(carNotFound('99999')).toEqual({ encontrado: false, erro: 'Carro "99999" não encontrado no cadastro. Informe o prefixo do CCO (ex.: 81759), o número do carro (759) ou a placa.' });
  });

  it('o campo de entrada aceita o prefixo com espaço e recusa vazio', () => {
    expect(carRefInput.parse(' 8 1759 ')).toBe('8 1759');
    expect(carRefInput.safeParse('').success).toBe(false);
  });
});
