import { maskPhone, parseCredentials, phoneKey, samePhone, sameRegistration } from './whatsapp-phone';

describe('Telefone do WhatsApp × telefone do cadastro', () => {
  it('compara só os números, com ou sem o 55 e com ou sem o nono dígito', () => {
    const forms = ['(11) 98765-4321', '+55 11 98765-4321', '5511987654321', '551187654321', '11 8765-4321', '011 98765 4321'];
    for (const f of forms) expect(phoneKey(f)).toBe('1187654321');
    expect(samePhone('(11) 98765-4321', '551187654321')).toBe(true);
  });

  it('números diferentes não se confundem, nem o mesmo número em outro DDD', () => {
    expect(samePhone('(11) 98765-4321', '5511987654322')).toBe(false);
    expect(samePhone('(11) 98765-4321', '5521987654321')).toBe(false);
  });

  it('telefone sem DDD, vazio ou de outro país não identifica ninguém', () => {
    expect(phoneKey('98765-4321')).toBeNull();
    expect(phoneKey('')).toBeNull();
    expect(phoneKey(null)).toBeNull();
    expect(phoneKey('16505551234')).toBeNull();
    expect(samePhone(null, null)).toBe(false);
  });

  it('no log aparece só o final do número', () => {
    expect(maskPhone('5511987654321')).toBe('***4321');
    expect(maskPhone('')).toBe('***');
  });
});

describe('RE e PIN numa mensagem', () => {
  it('aceita as formas comuns de escrever', () => {
    const ok = ['12345 2027', ' 12345   2027 ', '12345,2027', '12345, 2027', '12345-2027', '12345/2027', '12345\n2027', 'RE 12345 PIN 2027', 're: 12345 pin: 2027', 'Matrícula 12345 e senha 2027', 'meu RE 12345 e o PIN 2027'];
    for (const t of ok) expect(parseCredentials(t)).toEqual({ re: '12345', pin: '2027' });
    expect(parseCredentials('RE A123 PIN 123456')).toEqual({ re: 'A123', pin: '123456' });
  });

  it('PIN tem de 4 a 6 números', () => {
    expect(parseCredentials('12345 123')).toBeNull();
    expect(parseCredentials('12345 1234567')).toBeNull();
    expect(parseCredentials('12345 20a7')).toBeNull();
  });

  it('pergunta não é confundida com RE e PIN', () => {
    for (const t of ['Como está o MKBF?', 'MKBF 2026', 'quebras do 81759 em dezembro', '81759', 'frota 2027', 'quantas quebras em 2026 no carro 81759?']) expect(parseCredentials(t)).toBeNull();
  });

  it('o RE do cadastro bate sem pontuação, sem zeros à esquerda e sem diferença de maiúsculas', () => {
    expect(sameRegistration('012345', '12345')).toBe(true);
    expect(sameRegistration('12.345', '12345')).toBe(true);
    expect(sameRegistration('a123', 'A123')).toBe(true);
    expect(sameRegistration('12345', '12346')).toBe(false);
    expect(sameRegistration(null, '12345')).toBe(false);
    expect(sameRegistration('', '0')).toBe(false);
  });
});
