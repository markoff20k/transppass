import type { NextFunction, Request, Response } from 'express';
import { BRANDS, brandMiddleware, brandOf, brandPayload, brandSender, brandText, currentBrand, iaName, runWithBrand } from './brand';

describe('marca do pedido (X-Brand)', () => {
  it('só "csc" troca a marca; ausente ou desconhecido é a Transppass', () => {
    expect(brandOf('csc').id).toBe('csc');
    expect(brandOf(' CSC ').id).toBe('csc');
    expect(brandOf(['csc', 'transppass']).id).toBe('csc');
    expect(brandOf(undefined).id).toBe('transppass');
    expect(brandOf('transppass').id).toBe('transppass');
    expect(brandOf('outra').id).toBe('transppass');
    expect(brandOf(42).id).toBe('transppass');
  });

  it('fora de um pedido vale a Transppass (rotina agendada, carga de dados)', () => {
    expect(currentBrand()).toBe(BRANDS.transppass);
    expect(iaName()).toBe('ia.Transppass');
  });

  it('o middleware entrega a marca a tudo o que o pedido dispara, também depois de esperas', async () => {
    const seen: string[] = [];
    const handle = (header: string | undefined) =>
      new Promise<void>((resolve) => {
        const req = { headers: header ? { 'x-brand': header } : {} } as unknown as Request;
        const next: NextFunction = () => {
          void (async () => {
            await new Promise((r) => setTimeout(r, header === 'csc' ? 15 : 5));
            seen.push(`${header ?? 'nenhum'}=${iaName()}`);
            await Promise.resolve();
            seen.push(`${header ?? 'nenhum'}=${currentBrand().basePath || '/'}`);
            resolve();
          })();
        };
        brandMiddleware(req, {} as Response, next);
      });
    // Dois pedidos ao mesmo tempo, de marcas diferentes: um não enxerga a marca do outro.
    await Promise.all([handle('csc'), handle(undefined)]);
    expect(seen.sort()).toEqual(['csc=/csc', 'csc=ia.CSC', 'nenhum=/', 'nenhum=ia.Transppass']);
    expect(currentBrand().id).toBe('transppass');
  });

  it('a Transppass segue com os mesmos nomes de antes', () => {
    expect(BRANDS.transppass).toMatchObject({
      name: 'Transppass',
      system: 'Transppass PCM',
      ia: 'ia.Transppass',
      iaIntro: 'ia.Transppass (apelido Tipê)',
      iaCompany: 'da Transppass (ônibus urbanos, São Paulo)',
      iaCompanyChat: 'da Transppass, empresa de ônibus urbanos de São Paulo',
      basePath: '',
    });
  });
});

describe('texto já redigido, lido pela outra marca', () => {
  const text = 'A ia.Transppass leu as planilhas da Transppass. TRANSPPASS PCM.';

  it('na Transppass o texto sai como está', () => {
    expect(brandText(text)).toBe(text);
    expect(brandPayload({ a: text })).toEqual({ a: text });
  });

  it('na CSC troca o nome da IA e da empresa', () => {
    expect(runWithBrand(BRANDS.csc, () => brandText(text))).toBe('A ia.CSC leu as planilhas da CSC. CSC PCM.');
  });

  it('não mexe em e-mail, endereço nem identificador', () => {
    const keep = 'admin@transppass.local, pcm@Transppass.com.br, https://Transppass.online/x, /catalog/transppass-codes, TransppassCodeRow';
    expect(brandText(keep, BRANDS.csc)).toBe(keep);
  });

  it('percorre listas e objetos sem tocar em chave, número ou nulo', () => {
    const value = { Transppass: 1, items: [{ title: 'Leitura da ia.Transppass', n: 3, when: null }], ok: true };
    expect(brandPayload(value, BRANDS.csc)).toEqual({ Transppass: 1, items: [{ title: 'Leitura da ia.CSC', n: 3, when: null }], ok: true });
  });

  it('remetente: o nome acompanha a marca, o endereço configurado fica', () => {
    const from = 'Transppass PCM <no-reply@transppass.online>';
    expect(brandSender(from)).toBe(from);
    expect(brandSender(from, BRANDS.csc)).toBe('CSC PCM <no-reply@transppass.online>');
    expect(brandSender('no-reply@empresa.com', BRANDS.csc)).toBe('CSC PCM <no-reply@empresa.com>');
  });
});
