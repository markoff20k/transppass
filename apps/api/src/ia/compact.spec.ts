/* eslint-disable @typescript-eslint/no-explicit-any */
import { compact, COMPACT_MIN_LIST } from './ia-tools.service';

/**
 * O teto de tamanho da resposta das ferramentas. Em 22/12/2026 o corte encolhia TODO array pela
 * metade: sumiam colunas de tabela (e as células de cada linha), etapas do fluxo, fontes de
 * cobertura e notas, e o aviso chamava isso de "lista cortada". Aqui se trava a regra nova: só
 * lista de registros encolhe; valor simples e lista curta de estrutura fixa nunca.
 */
describe('compact: o teto de tamanho só corta lista de registros', () => {
  const parse = (s: string) => JSON.parse(s) as Record<string, any>;

  it('abaixo do teto devolve tudo, com data e hora no horário de São Paulo', () => {
    const out = parse(compact({ tool: 'x', abertaEm: new Date('2026-12-15T01:07:44.196Z'), agora: '2026-12-23T01:38:52.339Z', dia: new Date('2026-12-15T00:00:00.000Z'), texto: 'sem data' }));
    // 01:07 UTC do dia 15 são 22:07 do dia 14 em São Paulo.
    expect(out.abertaEm).toBe('14/12/2026 22:07');
    expect(out.agora).toBe('22/12/2026 22:38');
    // Coluna de data civil (meia-noite UTC) não recua três horas.
    expect(out.dia).toBe('15/12/2026');
    expect(out.texto).toBe('sem data');
  });

  it('saída em colunas e linhas acima do teto: nenhuma coluna some, nenhuma célula some, e a série fica com o FIM', () => {
    const colunas = ['dia', 'diaDaSemana', 'quebras', 'km', 'viagensProgramadas', 'viagensPerdidas', 'disponibilidadePct', 'frotaAptaNaSaidaPct', 'carrosRetidosNaSaida', 'dieselKmPorLitro', 'eletricoKwhPorKm'];
    const linhas = Array.from({ length: 90 }, (_, i) => {
      const d = new Date(Date.UTC(2026, 8, 1 + i)).toISOString().slice(0, 10);
      return [d, 'seg', 40 + i, 90_000 + i, 4490, 250 + i, 93.5, 95.4, 21, 1.72, 1.31];
    });
    const value = {
      tool: 'serie_diaria',
      cobertura: [{ fonte: 'km e quebras' }, { fonte: 'viagens' }, { fonte: 'disponibilidade' }, { fonte: 'diesel' }, { fonte: 'elétrico' }],
      notas: ['nota 1', 'nota 2', 'nota 3', 'nota 4'],
      colunas,
      linhas,
    };
    const out = parse(compact(value, 4000));
    expect(out.colunas).toEqual(colunas);
    expect(out.cobertura).toHaveLength(5);
    expect(out.notas).toHaveLength(4);
    expect(out.linhas.length).toBeLessThan(90);
    for (const l of out.linhas as unknown[][]) expect(l).toHaveLength(colunas.length);
    // Série por dia: ficam os dias mais recentes.
    expect(out.linhas[out.linhas.length - 1][0]).toBe(linhas[89]![0]);
    expect(out.listasCortadasPorTamanho.listas.linhas).toBe(`mostrando ${out.linhas.length} de 90`);
    expect(JSON.stringify(out).length).toBeLessThanOrEqual(4000);
  });

  it('frota_agora acima do teto: as 8 etapas ficam; só a lista de carros de uma etapa encolhe, e o "mostrando" dela é reescrito', () => {
    const etapas = ['Triagem', 'Socorro', 'Fila da garagem', 'Oficina', 'Bacalhau', 'Inspeção', 'Limpeza', 'Liberação'].map((etapa, e) => ({
      etapa,
      carros: e === 3 ? 40 : 2,
      mostrando: e === 3 ? 'todos (40)' : 'todos (2)',
      lista: Array.from({ length: e === 3 ? 40 : 2 }, (_, i) => ({ carro: `81${String(100 + i)}`, os: `OS-2026-0000${i}`, naEtapaHa: '5 h', motivo: 'Motor sem força ao subir a ladeira, perde potência' })),
    }));
    const out = parse(compact({ tool: 'frota_agora', emOperacaoAgora: { frota: 456, emOperacao: 427, indisponiveis: 29 }, etapas, criterios: ['quebras', 'custoCorretivo', 'reincidencias', 'horasParadas'] }, 5000));
    expect(out.etapas.map((e: { etapa: string }) => e.etapa)).toEqual(etapas.map((e) => e.etapa));
    expect(out.criterios).toHaveLength(4);
    expect(out.emOperacaoAgora).toEqual({ frota: 456, emOperacao: 427, indisponiveis: 29 });
    const oficina = out.etapas[3];
    expect(oficina.carros).toBe(40);
    expect(oficina.lista.length).toBeLessThan(40);
    expect(oficina.lista.length).toBeGreaterThanOrEqual(COMPACT_MIN_LIST);
    // Ranking (não é série): fica o começo.
    expect(oficina.lista[0].carro).toBe('81100');
    expect(oficina.mostrando).toBe(`mostrando ${oficina.lista.length} de 40 (lista encurtada pelo tamanho da resposta)`);
    // As etapas pequenas seguem inteiras, com o texto delas.
    expect(out.etapas[0].lista).toHaveLength(2);
    expect(out.etapas[0].mostrando).toBe('todos (2)');
  });

  it('texto enorme fora de lista: devolve o aviso em JSON válido, nunca JSON cortado no meio', () => {
    const out = parse(compact({ tool: 'x', texto: 'a'.repeat(5000) }, 1000));
    expect(out).toEqual({ tool: 'x', erro: expect.stringMatching(/grande demais/) });
  });
});
