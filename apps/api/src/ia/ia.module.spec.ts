import { Test } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import { PrismaModule } from '../prisma/prisma.module';
import { CommonModule } from '../common/common.module';
import { LiveModule } from '../live/live.module';
import { FuelModule } from '../fuel/fuel.module';
import { FuelService } from '../fuel/fuel.service';
import { IaModule } from './ia.module';
import { IaToolsService } from './ia-tools.service';
import { IaService } from './ia.service';
import { chatToolNamesInPrompt } from './ia.service';

/**
 * O módulo da IA de pé, com os módulos de verdade: prova que toda dependência das ferramentas
 * resolve (sem ciclo de módulos) e que as ferramentas novas ficam registradas. Nada consulta o
 * banco: o módulo é só compilado (sem init), o arquivo de ambiente é ignorado e a IA fica desligada.
 */
describe('IaModule: as ferramentas do chat sobem com todas as dependências', () => {
  const env = {
    NODE_ENV: 'test',
    DATABASE_URL: 'postgresql://teste:teste@localhost:1/nao_existe',
    JWT_ACCESS_SECRET: 'segredo-de-teste-com-mais-de-trinta-e-dois-caracteres',
    JWT_REFRESH_SECRET: 'outro-segredo-de-teste-com-mais-de-trinta-e-dois',
    JWT_ACCESS_TTL: '15m',
    JWT_REFRESH_TTL: '7d',
    IA_PROVIDER: 'off',
  };
  const before: Record<string, string | undefined> = { ...process.env };

  beforeAll(() => {
    Object.assign(process.env, env);
    delete process.env.ANTHROPIC_API_KEY;
  });
  afterAll(() => {
    for (const k of Object.keys(env)) {
      if (before[k] === undefined) delete process.env[k];
      else process.env[k] = before[k];
    }
  });

  async function compile() {
    return Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true, load: [() => env] }), PrismaModule, CommonModule, LiveModule, IaModule, FuelModule],
    }).compile();
  }

  it('compila, sem dependência circular, e registra as ferramentas sem nome repetido', async () => {
    const app = await compile();
    const tools = app.get(IaToolsService);
    const names = tools.definitions.map((d) => d.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names).toEqual(
      expect.arrayContaining([
        'frota_agora', 'fila', 'os_lista', 'carro', 'raio_x_carro', 'carros_criticos', 'eventos', 'pendencias_do_carro', 'socorros', 'plano_de_hoje', 'falhas_reincidentes',
        'carros_em_risco', 'fichas_manutencao', 'tempo_parado', 'diagnostico_falha', 'defeitos_constatados', 'impacto_disponibilidade', 'indicador', 'cobertura_dos_dados',
        'serie_diaria', 'dia_da_operacao', 'mkbf_cartao', 'quadro_mes', 'ranking_grupos', 'indicadores_oficina', 'tempo_de_resposta', 'preventivas_na_tolerancia',
        'preventivas_aderencia', 'preventiva_carro', 'acoes_recomendadas', 'abastecimentos_app', 'consumo_por_dia', 'custo_pecas', 'viagens', 'viagens_perdidas', 'almoxarifado',
        'consumo_pecas', 'equipe_tecnica', 'checklist_diario', 'auditorias', 'componentes', 'laboratorio_pecas', 'pendencias_abertas', 'quadro_daily', 'retrabalho', 'contexto_da_rua',
      ]),
    );
    // As aposentadas não voltam: cada pergunta tem uma ferramenta só.
    for (const gone of ['frota_resumo', 'mkbf', 'consumo_frota', 'consumo_carro', 'preventivas', 'aderencia_preventivas', 'custo_manutencao']) expect(names).not.toContain(gone);
    await app.close();
  });

  it('o serviço de abastecimento é alcançado na hora da consulta, sem o módulo da IA importar o FuelModule', async () => {
    const app = await compile();
    const fuel = app.get(FuelService, { strict: false });
    const tools = app.get(IaToolsService) as unknown as { fuelService(): FuelService };
    expect(tools.fuelService()).toBe(fuel);
    await app.close();
  });

  it('toda ferramenta citada no prompt do chat existe, e toda ferramenta registrada está no mapa do prompt', async () => {
    const app = await compile();
    const names = app.get(IaToolsService).definitions.map((d) => d.name);
    const prompt = app.get(IaService).chatSystemPromptText();
    const cited = chatToolNamesInPrompt(prompt);
    expect(cited.filter((n) => !names.includes(n))).toEqual([]);
    expect(names.filter((n) => !cited.includes(n))).toEqual([]);
    await app.close();
  });
});
