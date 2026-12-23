/* eslint-disable @typescript-eslint/no-explicit-any -- os testes leem campos fundos da saída em JSON das ferramentas */
import { TechniciansService } from '../../technicians/technicians.module';
import { DailyChecksService } from '../../daily-checks/daily-checks.module';
import { AuditsService } from '../../audits/audits.module';
import { ComponentsService } from '../../components/components.module';
import { MetricsService } from '../../metrics/metrics.service';
import {
  CHECKLIST_MAX_DAYS,
  LIST_MAX,
  MAX_OUT_CHARS,
  NO_DATA,
  buildPeopleQualityTools,
  catalogLine,
  checklistPeriod,
  cut,
  filterComponents,
  fit,
  plainDeadline,
  productionByTechnician,
  reworkBreakdown,
  topNokItems,
  trainingState,
  withPrefix,
  type PeopleQualityDeps,
} from './people-quality';

const NOW = new Date('2026-12-22T15:00:00-03:00');
const DAY = 86_400_000;
const at = (days: number) => new Date(NOW.getTime() + days * DAY);

/** Cadastro de carros dos testes: a tela mostra o prefixo do CCO, os serviços devolvem o número. */
const CARS = [
  { id: 'v-759', code: '759', ccoPrefix: '81759', plate: 'FLP7356', lot: 'E8' },
  { id: 'v-015', code: '015', ccoPrefix: '80015', plate: 'ABC1D23', lot: 'AR9' },
  { id: 'v-412', code: '412', ccoPrefix: '81412', plate: 'XYZ9K88', lot: 'E8' },
];
const findVehicle = async (ref: string) =>
  CARS.find((c) => c.ccoPrefix === ref || c.code === ref || c.plate === ref) ?? null;
/** prisma.vehicle.findMany: por número (prefixMap) ou a frota inteira. */
const vehicleFindMany = jest.fn(async (args: any = {}) => {
  const codes: string[] | undefined = args.where?.code?.in;
  return codes ? CARS.filter((c) => codes.includes(c.code)) : CARS;
});

const unused = () => {
  throw new Error('serviço não esperado neste teste');
};
function build(over: Omit<Partial<PeopleQualityDeps>, 'prisma'> & { prisma?: any }) {
  const deps = {
    prisma: { vehicle: { findMany: vehicleFindMany }, ...(over.prisma ?? {}) },
    technicians: { list: unused },
    garage: { mechanics: unused },
    dailyChecks: { list: unused, summary: unused },
    audits: { summary: unused, list: unused },
    components: { list: unused, summary: unused },
    quality: { summary: unused, listInspections: unused, listSuppliers: unused },
    pending: { inbox: unused },
    metrics: { daily: unused, internalRework: unused },
    findVehicle,
    now: () => NOW,
    ...over,
  } as unknown as PeopleQualityDeps;
  if (over.prisma) (deps as any).prisma = { vehicle: { findMany: vehicleFindMany }, ...over.prisma };
  const tools = buildPeopleQualityTools(deps);
  const run = async (name: string, input: Record<string, unknown> = {}) => {
    const tool = tools.find((t) => t.name === name)!;
    const parsed = tool.schema.safeParse(input);
    if (!parsed.success) throw new Error(parsed.error.message);
    return (await tool.run(parsed.data)) as any;
  };
  return { tools, run };
}

// ---------------------------------------------------------------------------------------------

describe('regras puras', () => {
  it('cut diz o total: "mostrando N de M" ou "todos (M)"', () => {
    expect(cut([1, 2, 3], 2)).toEqual({ mostrando: 'mostrando 2 de 3', lista: [1, 2] });
    expect(cut([1, 2], 5)).toEqual({ mostrando: 'todos (2)', lista: [1, 2] });
  });

  it('fit encurta a maior lista até caber e reescreve o "mostrando" com o total verdadeiro', () => {
    const big = cut(
      Array.from({ length: 200 }, (_, i) => ({ carro: `81${i}`, texto: 'x'.repeat(80) })),
      40,
    );
    const small = cut(['a', 'b'], 5);
    const out = fit({ resumo: { total: 200 }, dentro: { ...big }, small }, 2_000);
    expect(JSON.stringify(out).length).toBeLessThanOrEqual(2_000);
    expect(out.dentro.lista.length).toBeLessThan(40);
    expect(out.dentro.mostrando).toMatch(new RegExp(`^mostrando ${out.dentro.lista.length} de 200`));
    expect(out.small).toEqual({ mostrando: 'todos (2)', lista: ['a', 'b'] });
    expect(out.resumo.total).toBe(200);
  });

  it('trainingState: vencido antes de agora, a vencer dentro de 30 dias, sem validade não vence', () => {
    expect(trainingState(at(-1), NOW)).toBe('vencido');
    expect(trainingState(at(10), NOW)).toBe('a_vencer');
    expect(trainingState(at(31), NOW)).toBe('valido');
    expect(trainingState(null, NOW)).toBe('sem_validade');
  });

  it('checklistPeriod: um dia, intervalo, nunca no futuro e no máximo 31 dias, sempre avisando', () => {
    expect(checklistPeriod({}, '2026-12-22')).toEqual({ de: '2026-12-22', ate: '2026-12-22', notes: [] });
    expect(checklistPeriod({ data: '2026-12-01' }, '2026-12-22')).toMatchObject({ de: '2026-12-01', ate: '2026-12-01' });
    const future = checklistPeriod({ de: '2026-12-20', ate: '2026-12-30' }, '2026-12-22');
    expect(future).toMatchObject({ de: '2026-12-20', ate: '2026-12-22' });
    expect(future.notes[0]).toContain('limitado a hoje');
    const long = checklistPeriod({ de: '2026-01-01', ate: '2026-12-22' }, '2026-12-22');
    expect(long.de).toBe('2026-11-22');
    expect(long.notes[0]).toContain(`${CHECKLIST_MAX_DAYS} dias`);
  });

  it('topNokItems soma por item, do que mais reprova ao que menos', () => {
    const rows = [
      { nokItems: [{ key: 'PNEUS', label: 'Pneus', note: null }, { key: 'LUZES', label: 'Luzes', note: null }] },
      { nokItems: [{ key: 'PNEUS', label: 'Pneus', note: 'TWI' }] },
      { nokItems: [] },
    ];
    expect(topNokItems(rows)).toEqual([
      { item: 'Pneus', reprovacoes: 2 },
      { item: 'Luzes', reprovacoes: 1 },
    ]);
  });

  it('withPrefix troca o número interno do título gravado pelo prefixo do CCO', () => {
    expect(withPrefix('Carro 015: S04 sem técnico definido', '015', '80015')).toBe('Carro 80015: S04 sem técnico definido');
    expect(withPrefix('Carro 0155 na fila', '015', '80015')).toBe('Carro 0155 na fila');
    expect(withPrefix(null, '015', '80015')).toBeNull();
  });

  it('plainDeadline: "previsão estourada" de registro antigo vira "vencida"; quebra de verdade fica', () => {
    expect(plainDeadline('Carro 80001: previsão de conclusão estourada')).toBe('Carro 80001: previsão de conclusão vencida');
    expect(plainDeadline('Prazo estourado há 2 h')).toBe('Prazo vencido há 2 h');
    expect(plainDeadline('Mangueira estourada no cofre')).toBe('Mangueira estourada no cofre');
  });

  it('catalogLine traz o prazo do catálogo do sininho, o dono e para quem escala', () => {
    expect(catalogLine('triage')).toEqual({ tipo: 'Ficha sem triagem', timeResponsavel: 'CCO', prazoParaResolver: '30 min', viraAtencaoApos: '10 min', escalaPara: 'Gestão' });
    expect(catalogLine('overdue').prazoParaResolver).toBe('1 dia');
    expect(catalogLine('preventive').prazoParaResolver).toBe('7 dias');
    expect(catalogLine('material').timeResponsavel).toBe('Almoxarifado');
  });

  it('filterComponents: situação, tipo e "vencem em N dias" (vencido não entra em "vencem")', () => {
    const c = (over: any) => ({ kind: 'TURBINA', status: 'OK', daysToLife: 200, ...over });
    const rows = [c({ status: 'OVER', daysToLife: -5 }), c({ status: 'NEAR', daysToLife: 20 }), c({ kind: 'ALTERNADOR' }), c({ daysToLife: null })] as any[];
    expect(filterComponents(rows, { situacao: 'atencao' })).toHaveLength(2);
    expect(filterComponents(rows, { situacao: 'vencida' })).toHaveLength(1);
    expect(filterComponents(rows, { situacao: 'todas', kind: 'ALTERNADOR' })).toHaveLength(1);
    expect(filterComponents(rows, { situacao: 'todas', withinDays: 30 })).toEqual([rows[1]]);
  });
});

// ---------------------------------------------------------------------------------------------

describe('equipe_tecnica', () => {
  const spec = (code: string, name: string) => ({ id: `s-${code}`, code, name });
  const TECHS = [
    { id: 't1', registration: '70012', name: 'Carlos Henrique de Souza', specialtyId: 's-MEC', specialty: spec('MEC', 'Mecânica'), technologies: ['DIESEL'], level: 3, isInspector: true, isActive: true, userId: null, trainings: [{ kind: 'NR', validUntil: at(-5) }] },
    { id: 't2', registration: '70145', name: 'Bruno César Oliveira', specialtyId: 's-ELE', specialty: spec('ELE', 'Elétrica'), technologies: ['DIESEL', 'EBUS'], level: 2, isInspector: false, isActive: true, userId: null, trainings: [{ kind: 'ALTA_TENSAO', validUntil: at(12) }, { kind: 'PLANO_MANUTENCAO', validUntil: null }] },
    // Atua em elétrico e a alta tensão venceu: é o caso que a tela marca.
    { id: 't3', registration: '70093', name: 'Rafael Augusto Lima', specialtyId: 's-ELE', specialty: spec('ELE', 'Elétrica'), technologies: ['EBUS'], level: 1, isInspector: false, isActive: true, userId: null, trainings: [{ kind: 'ALTA_TENSAO', validUntil: at(-40) }] },
  ];
  const TRAININGS = TECHS.flatMap((t) => t.trainings.map((x, i) => ({ technicianId: t.id, kind: x.kind, title: `${x.kind} ${i}`, completedAt: at(-400), validUntil: x.validUntil, hours: 8 })));
  const OPEN_TASKS = [
    { technicianId: 't2', technicianIds: ['t2', 't1'] },
    { technicianId: 't2', technicianIds: [] },
  ];
  const mechanics = {
    generatedAt: NOW.toISOString(),
    counters: { total: 3, busy: 1, free: 2, runningTasks: 1, unassigned: 4 },
    rows: [
      {
        technicianId: 't2',
        name: 'Bruno César Oliveira',
        nickname: 'Bruno',
        registration: '70145',
        specialtyName: 'Elétrica',
        status: 'EM_SERVICO',
        current: { taskId: 'a', code: 'S01', description: 'Trocar o alternador', status: 'IN_PROGRESS', workOrderId: 'w1', workOrderCode: 'OS-2026-000050', vehicleCode: '759', startedAt: at(-0.1).toISOString(), finishedAt: null },
        alsoRunning: 0,
        since: at(-0.1).toISOString(),
        today: { done: 1, running: 1, todo: 0 },
        tasks: [{ taskId: 'a', code: 'S01', description: 'Trocar o alternador', status: 'IN_PROGRESS', workOrderId: 'w1', workOrderCode: 'OS-2026-000050', vehicleCode: '759', startedAt: at(-0.1).toISOString(), finishedAt: null }],
      },
      { technicianId: 't1', name: 'Carlos Henrique de Souza', nickname: 'Carlos', registration: '70012', specialtyName: 'Mecânica', status: 'LIVRE', current: null, alsoRunning: 0, since: null, today: { done: 0, running: 0, todo: 0 }, tasks: [] },
      { technicianId: 't3', name: 'Rafael Augusto Lima', nickname: 'Rafael', registration: '70093', specialtyName: 'Elétrica', status: 'LIVRE', current: null, alsoRunning: 0, since: null, today: { done: 0, running: 0, todo: 0 }, tasks: [] },
    ],
  };
  function team() {
    const realNow = Date.now;
    const prisma = {
      technician: { findMany: jest.fn().mockResolvedValue(TECHS) },
      workOrderTask: { findMany: jest.fn().mockResolvedValue(OPEN_TASKS), aggregate: jest.fn().mockResolvedValue({ _min: { finishedAt: at(-20) }, _max: { finishedAt: at(-1) } }) },
      technicianTraining: { findMany: jest.fn(async (a: any) => TRAININGS.filter((t) => a.where.technicianId.in.includes(t.technicianId))) },
    };
    // O serviço real da tela Técnicos, sobre o mesmo cadastro: é dele que vêm carga e avisos.
    const technicians = new TechniciansService(prisma as never, {} as never);
    const list = async (onlyActive: boolean) => {
      Date.now = () => NOW.getTime();
      try {
        return await technicians.list(onlyActive);
      } finally {
        Date.now = realNow;
      }
    };
    return { prisma, ...build({ prisma, technicians: { list } as never, garage: { mechanics: jest.fn().mockResolvedValue(mechanics) } as never }) };
  }

  it('quadro: níveis, especialidades, carga (serviço com dois mecânicos conta para os dois) e alta tensão', async () => {
    const out = await team().run('equipe_tecnica', { foco: 'quadro' });
    expect(out.quadro.tecnicosAtivos).toBe(3);
    expect(out.quadro.niveis).toEqual({ 'Nível 1 (iniciante)': 1, 'Nível 2 (pleno)': 1, 'Nível 3 (sênior)': 1 });
    expect(out.quadro.porEspecialidade[0]).toMatchObject({ especialidade: 'Elétrica', total: 2 });
    expect(out.quadro.cargaDeServico.lista).toEqual([
      expect.objectContaining({ tecnico: 'Bruno César Oliveira', servicosAbertos: 2 }),
      expect.objectContaining({ tecnico: 'Carlos Henrique de Souza', servicosAbertos: 1 }),
    ]);
    expect(out.quadro.eletricoSemAltaTensaoValida).toMatchObject({ total: 1, tecnicos: ['Rafael Augusto Lima (70093)'] });
    expect(out.alocacaoAgora).toBeUndefined();
  });

  it('treinamentos: vencidos + a vencer de cada técnico fecham com o "vencendo" da tela Técnicos', async () => {
    const t = team();
    const out = await t.run('equipe_tecnica', { foco: 'treinamentos' });
    const tr = out.treinamentos;
    expect(tr.vencidos.total).toBe(2);
    expect(tr.aVencer.total).toBe(1);
    expect(tr.semDataDeValidade).toBe(1);
    expect(tr.vencidos.lista.map((x: any) => x.tecnico).sort()).toEqual(['Carlos Henrique de Souza', 'Rafael Augusto Lima']);
    expect(tr.aVencer.lista[0]).toMatchObject({ tecnico: 'Bruno César Oliveira', tipo: 'Alta tensão / eBUS (NR-10 + fabricante)', venceEm: '12 dias' });
    expect(tr.altaTensao.semAltaTensaoValida).toEqual(['Rafael Augusto Lima (70093)']);
    // A prova: a mesma soma que TechniciansService devolve em trainingsExpiring.
    const realNow = Date.now;
    Date.now = () => NOW.getTime();
    const rows = await new TechniciansService(t.prisma as never, {} as never).list(true);
    Date.now = realNow;
    for (const row of rows) {
      const mine = [...tr.vencidos.lista, ...tr.aVencer.lista].filter((x: any) => x.matricula === row.registration).length;
      expect(mine).toBe(row.trainingsExpiring);
    }
  });

  it('alocação: quem está em serviço, em qual carro (pelo prefixo do CCO) e quem está livre', async () => {
    const out = await team().run('equipe_tecnica', { foco: 'alocacao' });
    expect(out.alocacaoAgora).toMatchObject({ mecanicosAtivos: 3, emServico: 1, livres: 2, servicosSemMecanico: 4 });
    expect(out.alocacaoAgora.mecanicosEmServico.lista[0]).toMatchObject({ mecanico: 'Bruno César Oliveira', carro: '81759', os: 'OS-2026-000050' });
    expect(out.alocacaoAgora.mecanicosLivres.mostrando).toBe('todos (2)');
  });

  it('"quem está no 81759?": aceita prefixo, número e placa, e responde pelo prefixo', async () => {
    for (const ref of ['81759', '759', 'FLP7356']) {
      const out = await team().run('equipe_tecnica', { carro: ref });
      expect(out.alocacaoAgora.carro).toBe('81759');
      expect(out.alocacaoAgora.mecanicosNoCarro).toEqual(['Bruno César Oliveira']);
      expect(out.alocacaoAgora.servicos.lista[0]).toMatchObject({ carro: '81759', situacaoDoServico: 'Em execução' });
      expect(out.quadro).toBeUndefined();
    }
  });

  it('carro que não existe: "não encontrado", nunca uma equipe vazia', async () => {
    const out = await team().run('equipe_tecnica', { carro: '99999' });
    expect(out.encontrado).toBe(false);
    expect(out.erro).toContain('99999');
    expect(out.alocacaoAgora).toBeUndefined();
  });

  it('recorte por especialidade e ficha de um técnico pela matrícula', async () => {
    const ele = await team().run('equipe_tecnica', { especialidade: 'eletrica', foco: 'quadro' });
    expect(ele).toMatchObject({ tecnicosNoRecorte: 2, tecnicosAtivosNoTotal: 3 });
    const one = await team().run('equipe_tecnica', { tecnico: '70093' });
    expect(one.ficha).toMatchObject({ tecnico: 'Rafael Augusto Lima', semAltaTensaoValida: true, tecnologias: ['elétrico'] });
    const none = await team().run('equipe_tecnica', { tecnico: 'Zacarias' });
    expect(none.encontrado).toBe(false);
  });

  it('produção: serviços concluídos por mecânico, com o período usado e até onde há dado', async () => {
    const t = team();
    const done = (over: any) => ({ code: 'S01', description: 'Trocar o alternador', technicianId: 't2', technicianIds: [], startedAt: at(-2), finishedAt: new Date(at(-2).getTime() + 2 * 3_600_000), reopenedCount: 0, workOrder: { code: 'OS-2026-000050', vehicle: { code: '759', ccoPrefix: '81759' } }, ...over });
    t.prisma.workOrderTask.findMany.mockResolvedValue([done({}), done({ technicianIds: ['t2', 't1'], reopenedCount: 1 }), done({ technicianId: null })]);
    t.prisma.technician.findMany.mockImplementation(async (a: any) => (a?.where?.id ? TECHS.filter((x) => a.where.id.in.includes(x.id)).map((x) => ({ id: x.id, name: x.name })) : TECHS));
    const out = await t.run('equipe_tecnica', { foco: 'producao', carro: '81759' });
    const p = out.producao;
    expect(p.periodo).toBe('16/12/2026 a 22/12/2026');
    expect(p.cobertura).toContain('02/12/2026');
    expect(p).toMatchObject({ carro: '81759', servicosConcluidos: 3, concluidosSemMecanicoRegistrado: 1 });
    expect(p.porMecanico.lista).toEqual([
      { mecanico: 'Bruno César Oliveira', servicosConcluidos: 2, horasDeServico: 4, servicosReabertos: 1, carros: 1 },
      { mecanico: 'Carlos Henrique de Souza', servicosConcluidos: 1, horasDeServico: 2, servicosReabertos: 1, carros: 1 },
    ]);
    expect(p.ultimosServicos.lista[2].mecanicos).toBe('sem mecânico registrado');
    expect(t.prisma.workOrderTask.findMany.mock.calls.at(-1)![0].where.workOrder).toEqual({ vehicleId: 'v-759' });
    expect(productionByTechnician([], () => null)).toEqual({ rows: [], unassigned: 0 });
  });

  it('produção sem serviço no período: "Sem dados para este período", com a cobertura', async () => {
    const t = team();
    t.prisma.workOrderTask.findMany.mockResolvedValue([]);
    const out = await t.run('equipe_tecnica', { foco: 'producao', de: '2026-01-01', ate: '2026-01-31' });
    expect(out.producao.semDados).toBe(NO_DATA);
    expect(out.producao.porMecanico).toBeUndefined();
    expect(out.producao.cobertura).toContain('Serviços concluídos registrados no sistema de');
  });
});

// ---------------------------------------------------------------------------------------------

describe('checklist_diario', () => {
  const CHECK_DAY = '2026-12-21';
  const checkedAt = new Date(`${CHECK_DAY}T05:30:00`);
  const CHECKS = [
    { id: 'c1', vehicleId: 'v-759', checkedAt, checkedById: 'u1', operatorId: null, odometerKm: 120_000, result: 'NOK', note: null, eventId: 'e1', vehicle: { code: '759', plate: 'FLP7356', technology: 'DIESEL' }, operator: { name: 'João Motorista' }, event: { code: 'EV-2026-000005' }, items: [{ key: 'PNEUS', label: 'Pneus', ok: false, note: 'TWI no limite' }] },
    { id: 'c2', vehicleId: 'v-015', checkedAt, checkedById: 'u1', operatorId: null, odometerKm: null, result: 'OK', note: null, eventId: null, vehicle: { code: '015', plate: 'ABC1D23', technology: 'DIESEL' }, operator: null, event: null, items: [] },
  ];
  function checklist(checks = CHECKS) {
    const inRange = (a: any) =>
      checks.filter((c) => {
        const w = a.where ?? {};
        if (w.vehicleId && c.vehicleId !== w.vehicleId) return false;
        if (w.result && c.result !== w.result) return false;
        if (w.checkedAt?.gte && c.checkedAt < w.checkedAt.gte) return false;
        if (w.checkedAt?.lt && c.checkedAt >= w.checkedAt.lt) return false;
        return true;
      });
    const prisma = {
      vehicle: { findMany: vehicleFindMany, count: jest.fn().mockResolvedValue(CARS.length) },
      dailyCheck: {
        findMany: jest.fn(async (a: any) => inRange(a)),
        count: jest.fn(async (a: any) => inRange(a).length),
        aggregate: jest.fn(async () => ({ _min: { checkedAt: checks[0]?.checkedAt ?? null }, _max: { checkedAt: checks.at(-1)?.checkedAt ?? null }, _count: { _all: checks.length } })),
      },
      user: { findMany: jest.fn().mockResolvedValue([{ id: 'u1', name: 'Marta Conferente' }]) },
    };
    // O serviço real da tela Checklist: resumo e lista saem dele.
    const service = new DailyChecksService(prisma as never, {} as never, {} as never);
    return { prisma, service, ...build({ prisma, dailyChecks: service as never }) };
  }

  it('um dia: o mesmo resumo da tela, reprovados com item e evento, e os carros sem checklist fecham com o "pendentes"', async () => {
    const c = checklist();
    const out = await c.run('checklist_diario', { data: CHECK_DAY });
    const summary = await c.service.summary(CHECK_DAY);
    expect(out.periodo).toBe('21/12/2026');
    expect(out.resumo).toEqual({ frota: summary.fleet, conferidos: summary.checked, aprovados: summary.ok, reprovados: summary.nok, semChecklist: summary.pending, cobertura: '67%' });
    expect(out.carrosSemChecklist).toEqual({ mostrando: `todos (${summary.pending})`, lista: ['81412'] });
    expect(out.carrosReprovados.lista).toEqual([
      { carro: '81759', quando: expect.stringContaining('21/12/2026'), resultado: 'Reprovado', conferente: 'Marta Conferente', motorista: 'João Motorista', itensReprovados: ['Pneus (TWI no limite)'], eventoAberto: 'EV-2026-000005' },
    ]);
    expect(out.itensMaisReprovados.lista).toEqual([{ item: 'Pneus', reprovacoes: 1 }]);
    expect(out.porConferente.lista).toEqual([{ conferente: 'Marta Conferente', checklists: 2, reprovados: 1 }]);
    expect(out.cobertura).toContain('2 checklist(s)');
  });

  it('dia sem nenhum checklist: "Sem dados para este período" e até quando há registro, nunca "0 conferidos"', async () => {
    const out = await checklist().run('checklist_diario', {});
    expect(out.semDados).toContain(NO_DATA);
    expect(out.semDados).toContain('22/12/2026');
    expect(out.cobertura).toContain('21/12/2026');
    expect(out.resumo).toBeUndefined();
    expect(out.carrosSemChecklist).toBeUndefined();
    expect(JSON.stringify(out)).not.toContain('"conferidos":0');
  });

  it('intervalo: dia a dia só dos dias com registro, e os dias sem registro contados à parte', async () => {
    const out = await checklist().run('checklist_diario', { de: '2026-12-15', ate: '2026-12-22' });
    expect(out).toMatchObject({ periodo: '15/12/2026 a 22/12/2026', diasNoPeriodo: 8, diasComChecklist: 1, diasSemNenhumRegistro: 7, checklistsNoPeriodo: 2, checklistsReprovados: 1 });
    expect(out.porDia.lista).toEqual([{ dia: '21/12/2026', frota: 3, conferidos: 2, reprovados: 1, semChecklist: 1 }]);
    expect(out.carrosReprovados.lista).toEqual([{ carro: '81759', reprovacoes: 1, itens: ['Pneus'] }]);
  });

  it('intervalo longo é encurtado para 31 dias, com o aviso do período usado', async () => {
    const out = await checklist().run('checklist_diario', { de: '2026-06-01', ate: '2026-12-22' });
    expect(out.periodo).toBe('22/11/2026 a 22/12/2026');
    expect(out.avisos[0]).toContain('31 dias');
  });

  it('carro com data: os checklists dele naquele dia, pelo prefixo; pelo número interno dá o mesmo', async () => {
    const byPrefix = await checklist().run('checklist_diario', { carro: '81759', data: CHECK_DAY });
    const byCode = await checklist().run('checklist_diario', { carro: '759', data: CHECK_DAY });
    expect(byPrefix).toEqual(byCode);
    expect(byPrefix).toMatchObject({ carro: '81759', checklistsNoPeriodo: 1, reprovados: 1 });
    expect(byPrefix.checklists.lista[0].itensReprovados).toEqual(['Pneus (TWI no limite)']);
  });

  it('carro sem data: os últimos checklists dele; carro sem nenhum diz que não há registro', async () => {
    const withData = await checklist().run('checklist_diario', { carro: '80015' });
    expect(withData).toMatchObject({ carro: '80015', checklistsDoCarro: 1, reprovados: 0 });
    expect(withData.checklists).toMatchObject({ mostrando: 'todos (1)' });
    const none = await checklist().run('checklist_diario', { carro: '81412' });
    expect(none.semDados).toContain('Nenhum checklist diário registrado para este carro');
    const missing = await checklist().run('checklist_diario', { carro: '99999' });
    expect(missing.encontrado).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------

describe('auditorias', () => {
  const audit = (over: any) => ({ id: `a-${Math.random()}`, kind: 'FIVE_S', area: 'Almoxarifado', auditedAt: at(-10), auditorId: 'u1', score: 80, actions: 'Demarcar o piso do corredor B', nextDueAt: at(20), items: [{ key: 'SEIRI_1', label: 'Utilização — só o necessário na área', score: 2, max: 4, note: null }, { key: 'SEISO_1', label: 'Limpeza — piso', score: 4, max: 4, note: null }], ...over });
  const AUDITS = [
    audit({}),
    audit({ auditedAt: at(-40), score: 70, nextDueAt: at(-10), actions: null }),
    // Borracharia: a próxima data já venceu.
    audit({ area: 'Borracharia', auditedAt: at(-45), score: 75, nextDueAt: at(-15) }),
    audit({ kind: 'COMPLIANCE', area: 'Oficina mecânica', auditedAt: at(-10), score: 60, nextDueAt: at(80) }),
  ];
  function audits(rows = AUDITS) {
    const pick = (a: any) => rows.filter((r) => !a?.where?.kind || r.kind === a.where.kind).sort((x, y) => y.auditedAt.getTime() - x.auditedAt.getTime());
    const prisma = {
      processAudit: { findMany: jest.fn(async (a: any) => pick(a)), count: jest.fn(async (a: any) => pick(a).length) },
      user: { findMany: jest.fn().mockResolvedValue([{ id: 'u1', name: 'Paula Auditora' }]) },
    };
    const service = new AuditsService(prisma as never, {} as never);
    return { service, ...build({ prisma, audits: service as never }) };
  }

  it('resumo por área com nota atual e anterior, e o "devendo" igual ao da tela e da Daily', async () => {
    const a = audits();
    const out = await a.run('auditorias', {});
    const summary = await a.service.summary(NOW);
    expect(out.auditoriasDevendoNoTotal).toBe(summary.overdue);
    expect(out.auditoriasDevendoNoTotal).toBe(12);
    expect(out.cincoS).toMatchObject({ notaMedia: summary.averageFiveS, areasDevendo: 6 });
    expect(out.cincoS.areas[0]).toMatchObject({ area: 'Almoxarifado', nota: 80, notaAnterior: 70, variacao: 10, situacao: 'Em dia' });
    expect(out.cincoS.areas.find((x: any) => x.area === 'Borracharia').situacao).toBe('Devendo: a próxima data venceu há 15 dias');
    expect(out.cincoS.areas.find((x: any) => x.area === 'Funilaria')).toEqual({ area: 'Funilaria', situacao: 'Devendo: nunca auditada', nota: null });
    expect(out.conformidade.notaMedia).toBe(60);
    const last = out.ultimaAuditoriaDeCadaArea.lista.find((x: any) => x.area === 'Almoxarifado');
    expect(last).toMatchObject({ nota: 80, auditor: 'Paula Auditora', planoDeAcao: 'Demarcar o piso do corredor B', criteriosAbaixoDoMaximo: ['Utilização — só o necessário na área: 2 de 4'] });
  });

  it('área e tipo: só aquele recorte, com o histórico de notas; área que não existe é dita', async () => {
    const out = await audits().run('auditorias', { tipo: '5s', area: 'almox' });
    expect(out.recorte).toBe('Auditoria 5S (mensal), Almoxarifado');
    expect(out.conformidade).toBeUndefined();
    expect(out.cincoS.areas).toHaveLength(1);
    expect(out.historicoDaArea.lista.map((x: any) => x.nota)).toEqual([80, 70]);
    const none = await audits().run('auditorias', { area: 'Cozinha' });
    expect(none.encontrado).toBe(false);
    expect(none.areasAuditadas).toContain('Almoxarifado');
  });

  it('sem nenhuma auditoria: diz que não há registro; a nota média não vira zero', async () => {
    const out = await audits([]).run('auditorias', {});
    expect(out.semDados).toContain('Nenhuma auditoria registrada');
    expect(out.cincoS.notaMedia).toBe('Sem auditoria registrada');
    expect(out.auditoriasDevendoNoTotal).toBe(14);
  });
});

// ---------------------------------------------------------------------------------------------

describe('componentes', () => {
  const comp = (over: any) => ({ id: `k-${Math.random()}`, vehicleId: 'v-759', kind: 'TURBINA', serialNumber: null, installedAt: at(-300), installedAtKm: 100_000, expectedLifeKm: 350_000, installReason: 'INICIAL', note: null, removedAt: null, removedAtKm: null, removalReason: null, vehicle: { code: '759', ccoPrefix: '81759', technology: 'DIESEL', currentKm: 460_000, kmProjection: { avgDailyKm: 250 } }, ...over });
  const ROWS = [
    comp({}), // 360.000 km rodados: vida esperada vencida
    comp({ kind: 'ALTERNADOR', expectedLifeKm: 200_000, installedAtKm: 280_000 }), // 180.000 de 200.000 = 90%: perto do fim
    comp({ vehicleId: 'v-015', kind: 'COMPRESSOR', expectedLifeKm: 300_000, installedAtKm: 0, vehicle: { code: '015', ccoPrefix: '80015', technology: 'DIESEL', currentKm: 50_000, kmProjection: null } }),
    // Trocas: um alternador que falhou cedo e uma turbina trocada no fim da vida.
    comp({ kind: 'ALTERNADOR', expectedLifeKm: 200_000, installedAtKm: 150_000, removedAt: at(-200), removedAtKm: 280_000, removalReason: 'FALHA' }),
    comp({ kind: 'TURBINA', installedAtKm: 0, removedAt: at(-300), removedAtKm: 100_000, removalReason: 'PREVENTIVA' }),
  ];
  function components(rows = ROWS) {
    const prisma = {
      vehicleComponent: {
        findMany: jest.fn(async (a: any) =>
          rows
            .filter((r) => (a.where.removedAt === null ? r.removedAt === null : r.removedAt !== null))
            .filter((r) => !a.where.vehicleId || r.vehicleId === a.where.vehicleId)
            .filter((r) => !a.where.kind || r.kind === a.where.kind)
            .sort((x, y) => (y.removedAt?.getTime() ?? 0) - (x.removedAt?.getTime() ?? 0)),
        ),
      },
    };
    const service = new ComponentsService(prisma as never, {} as never);
    return { service, ...build({ prisma, components: service as never }) };
  }

  it('frota: os mesmos totais da tela, por tipo, e a lista do que pede atenção pelo prefixo do CCO', async () => {
    const c = components();
    const out = await c.run('componentes', {});
    const summary = await c.service.summary();
    expect(out.frota).toEqual({ rastreados: summary.tracked, vidaEsperadaVencida: summary.over, pertoDoFim: summary.near });
    expect(out.frota).toEqual({ rastreados: 3, vidaEsperadaVencida: 1, pertoDoFim: 1 });
    expect(out.recorte).toBe('frota, todos os tipos, vencidos e perto do fim');
    expect(out.componentes.mostrando).toBe('todos (2)');
    expect(out.componentes.lista[0]).toMatchObject({ carro: '81759', componente: 'Turbina', situacao: 'Vida esperada vencida', vidaUsada: '103%', kmAlemDaVida: '10.000 km', vidaRealDoAnterior: '100.000 km' });
    expect(out.componentes.lista[1]).toMatchObject({ carro: '81759', componente: 'Alternador', vidaUsada: '90%', kmRestante: '20.000 km', diasEstimados: 80 });
    expect(out.porTipo.find((k: any) => k.componente === 'Alternador')).toMatchObject({ ativos: 1, pertoDoFim: 1, trocas: 1, trocasPorFalha: 1, vidaMediaNaRetirada: '130.000 km' });
    expect(out.regra).toContain('ASSUMIDAS');
  });

  it('carro pelo prefixo, tipo e "vencem em N dias"', async () => {
    const car = await components().run('componentes', { carro: '80015' });
    expect(car.componentesDoCarro).toBe(1);
    expect(car.componentes.lista[0]).toMatchObject({ carro: '80015', componente: 'Compressor de ar', situacao: 'Dentro da vida esperada' });
    expect(car.componentes.lista[0].diasEstimados).toBeUndefined(); // carro sem média diária
    const soon = await components().run('componentes', { vencem_em_dias: 90 });
    expect(soon.componentes.lista.map((x: any) => x.componente)).toEqual(['Alternador']);
    const none = await components().run('componentes', { tipo: 'bateria_tracao', situacao: 'todas' });
    expect(none.componentes).toMatchObject({ nenhum: 'Nenhum componente neste recorte.', mostrando: 'todos (0)' });
  });

  it('trocas: motivo, vida real contra a esperada e quantas falharam antes da vida', async () => {
    const out = await components().run('componentes', { trocas: true, tipo: 'alternador' });
    expect(out.trocas).toMatchObject({ total: 1, porFalha: 1, porFalhaAntesDaVidaEsperada: 1, emGarantia: 0 });
    expect(out.trocas.lista[0]).toMatchObject({ carro: '81759', componente: 'Alternador', motivo: 'Falhou em serviço', vidaReal: '130.000 km', vidaEsperada: '200.000 km', vidaRealSobreAEsperada: '65%' });
  });

  it('tela vazia: "nenhum componente rastreado", nunca "0 vencidos"', async () => {
    const out = await components([]).run('componentes', {});
    expect(out.semDados).toContain('Nenhum componente rastreado');
    expect(out.frota).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------------------------

describe('laboratorio_pecas', () => {
  const insp = (over: any) => ({ id: `i-${Math.random()}`, materialId: 'm1', materialCode: '002551', materialDescription: 'ALTERNADOR 28V 140A', supplierId: 's1', supplierName: 'Bosch', workOrderId: 'w1', workOrderCode: 'OS-2026-000050', vehicleCode: '759', serialNumber: null, quantity: 1, result: 'REJECTED', reason: 'FALHA_PREMATURA', kmInService: 12_000, underWarranty: true, claimStatus: 'OPENED', note: null, inspectedByName: 'Lia', inspectedAt: at(-3).toISOString(), ...over });
  const INSPECTIONS = [insp({}), insp({ supplierName: 'Cofap', materialCode: '000036', materialDescription: 'MOLA TRASEIRA', vehicleCode: '015', reason: 'DEFEITO_FABRICACAO', claimStatus: 'NONE', underWarranty: false }), insp({ result: 'APPROVED', reason: 'DESGASTE_NORMAL', claimStatus: 'NONE', vehicleCode: null, workOrderCode: null })];
  const summary = { inspected90d: 3, rejected90d: 2, warrantyOpen: 1, bySupplier: [{ supplierId: 's1', supplierName: 'Bosch', inspected: 2, rejected: 1, claimsOpen: 1 }, { supplierId: 's2', supplierName: 'Cofap', inspected: 1, rejected: 1, claimsOpen: 0 }], byReason: [{ reason: 'FALHA_PREMATURA', count: 1 }, { reason: 'DEFEITO_FABRICACAO', count: 1 }] };
  const suppliers = [
    { id: 's1', name: 'Bosch', cnpj: null, contact: null, claimSlaDays: 15, isActive: true, materials: 4, rejections90d: 1, claimsOpen: 1 },
    { id: 's2', name: 'Cofap', cnpj: null, contact: null, claimSlaDays: null, isActive: true, materials: 1, rejections90d: 1, claimsOpen: 0 },
    { id: 's3', name: 'Sem Problema Ltda', cnpj: null, contact: null, claimSlaDays: 30, isActive: true, materials: 9, rejections90d: 0, claimsOpen: 0 },
  ];
  function lab(total = INSPECTIONS.length, rows = INSPECTIONS, sum: any = summary) {
    const prisma = { partInspection: { aggregate: jest.fn().mockResolvedValue({ _min: { inspectedAt: total ? at(-60) : null }, _max: { inspectedAt: total ? at(-3) : null }, _count: { _all: total } }) } };
    return build({ prisma, quality: { summary: jest.fn().mockResolvedValue(sum), listInspections: jest.fn().mockResolvedValue(rows), listSuppliers: jest.fn().mockResolvedValue(suppliers) } as never });
  }

  it('resumo de 90 dias igual ao da tela, fornecedores com reprovação e o prazo dito como garantia', async () => {
    const out = await lab().run('laboratorio_pecas', {});
    expect(out.resumo90dias).toMatchObject({ inspecionadas: 3, reprovadas: 2, reclamacoesDeGarantiaAbertas: 1 });
    expect(out.resumo90dias.reprovacoesPorMotivo).toEqual([{ motivo: 'Falha prematura em uso', reprovacoes: 1 }, { motivo: 'Defeito de fabricação', reprovacoes: 1 }]);
    expect(out.fornecedores.lista).toEqual([
      { fornecedor: 'Bosch', pecasNoCadastro: 4, reprovadas90dias: 1, reclamacoesAbertas90dias: 1, prazoDeRespostaDaGarantia: '15 dias' },
      { fornecedor: 'Cofap', pecasNoCadastro: 1, reprovadas90dias: 1, reclamacoesAbertas90dias: 0, prazoDeRespostaDaGarantia: 'Não cadastrado' },
    ]);
    expect(out.regra).toContain('não é prazo de entrega');
    expect(out.inspecoes).toMatchObject({ total: 3, reprovadas: 2, naGarantia: 2, reclamacoesAbertas: 1, mostrando: 'todos (3)' });
    expect(out.inspecoes.lista[0]).toMatchObject({ carro: '81759', resultado: 'Reprovada', motivo: 'Falha prematura em uso', kmEmServico: '12.000 km', reclamacao: 'Reclamação aberta' });
  });

  it('"o alternador que falhou no 81759 estava na garantia?": filtra por carro (prefixo) e por peça', async () => {
    const out = await lab().run('laboratorio_pecas', { carro: '81759', material: 'alternador', resultado: 'reprovada' });
    expect(out.inspecoes.recorte).toBe('peça "alternador", carro 81759, resultado reprovada');
    expect(out.inspecoes.total).toBe(1);
    expect(out.inspecoes.lista[0]).toMatchObject({ carro: '81759', naGarantia: true, fornecedor: 'Bosch' });
    const claims = await lab().run('laboratorio_pecas', { garantia: 'aberta' });
    expect(claims.inspecoes).toMatchObject({ total: 1, recorte: 'garantia: reclamação aberta' });
    const none = await lab().run('laboratorio_pecas', { fornecedor: 'Inexistente' });
    expect(none.inspecoes.semDados).toBe('Nenhuma inspeção neste recorte.');
    expect(none.fornecedores.nenhum).toBeDefined();
  });

  it('avisa quando a busca leu só as mais recentes, e diz "sem dados" quando o laboratório está vazio ou parado há 90 dias', async () => {
    const cut2 = await lab(900).run('laboratorio_pecas', {});
    expect(cut2.aviso).toBe('A busca leu as 3 inspeções mais recentes de 900; as mais antigas ficam fora da lista.');
    const empty = await lab(0, []).run('laboratorio_pecas', {});
    expect(empty.semDados).toContain('Nenhuma inspeção de peça registrada');
    expect(empty.resumo90dias).toBeUndefined();
    const stale = await lab(3, INSPECTIONS, { inspected90d: 0, rejected90d: 0, warrantyOpen: 0, bySupplier: [], byReason: [] }).run('laboratorio_pecas', {});
    expect(stale.resumo90dias.semDados).toContain(NO_DATA);
    expect(stale.resumo90dias.semDados).toContain('Última inspeção em 19/12/2026');
  });
});

// ---------------------------------------------------------------------------------------------

describe('pendencias_abertas', () => {
  const item = (over: any) => ({ id: `p-${Math.random()}`, kind: 'unassigned', teams: ['MANUTENCAO'], severity: 'critical', title: 'Carro 015: S04 sem técnico definido', detail: 'OS-2026-000036 · Drenar os reservatórios de ar', vehicleCode: '015', href: null, since: at(-2).toISOString(), dueAt: at(-1.9).toISOString(), openedAt: at(-2).toISOString(), escalatedAt: at(-1.9).toISOString(), overdue: true, seen: false, ...over });
  const MAINT = item({});
  const STOCK = item({ kind: 'material', teams: ['ESTOQUE'], title: 'Carro 759: material a separar', detail: null, vehicleCode: '759', since: at(-0.01).toISOString(), dueAt: at(0.02).toISOString(), escalatedAt: null, overdue: false });
  const TASK = item({ kind: 'task', teams: ['MECANICO'], title: 'Carro 759: S01 atribuído a você', vehicleCode: '759', escalatedAt: null, overdue: false });
  const ALL = [MAINT, STOCK, TASK];
  function pendings() {
    const inbox = jest.fn(async (_user: string, role: string) => ({
      // Administrador vê tudo; o time vê as dele (a pessoal não aparece para o usuário neutro) e as escaladas para ele.
      items: role === 'ADMIN' ? ALL : role === 'PCM' ? [MAINT] : ALL.filter((p) => p.teams.includes(role) && p.kind !== 'task'),
      teams: [role],
      generatedAt: NOW.toISOString(),
    }));
    const notes = [{ role: 'ESTOQUE', title: 'Carro 759: material a separar', body: 'Filtro diesel', severity: 'info', createdAt: at(-0.5) }];
    const prisma = { notification: { count: jest.fn().mockResolvedValue(7), findMany: jest.fn().mockResolvedValue(notes) } };
    return { inbox, prisma, ...build({ prisma, pending: { inbox } as never }) };
  }

  it('todos os times: totais, por time e por tipo com o prazo do catálogo, e o carro pelo prefixo até no título', async () => {
    const p = pendings();
    const out = await p.run('pendencias_abertas', {});
    expect(p.inbox).toHaveBeenCalledWith('00000000-0000-0000-0000-000000000000', 'ADMIN');
    expect(out).toMatchObject({ recorte: 'todos os times', abertas: 3, comPrazoVencido: 1, escaladas: 1 });
    expect(out.porTime).toEqual(expect.arrayContaining([{ time: 'Manutenção', abertas: 1, comPrazoVencido: 1 }, { time: 'Almoxarifado', abertas: 1, comPrazoVencido: 0 }]));
    expect(out.porTipo).toEqual(expect.arrayContaining([{ tipo: 'Serviço sem técnico', abertas: 1, comPrazoVencido: 1, prazoParaResolver: '2 h' }, { tipo: 'Material a separar', abertas: 1, comPrazoVencido: 0, prazoParaResolver: '45 min' }]));
    expect(out.pendencias.lista[0]).toMatchObject({ pendencia: 'Carro 80015: S04 sem técnico definido', carro: '80015', time: 'Manutenção', esperandoHa: '2 dias', prazoVencidoHa: '46 h' });
    expect(out.pendencias.lista[0].escaladaEm).toBeDefined();
    expect(JSON.stringify(out)).not.toContain('Carro 015');
  });

  it('por time: as do time pelo sininho dele, as escaladas de outros times e as pessoais contadas à parte', async () => {
    const p = pendings();
    const pcm = await p.run('pendencias_abertas', { time: 'PCM' });
    expect(p.inbox).toHaveBeenCalledWith(expect.any(String), 'PCM');
    expect(pcm).toMatchObject({ recorte: 'time PCM', abertas: 1, doTime: 0, escaladasDeOutrosTimesParaEste: 1, pessoaisDeAlguemDoTime: 0 });
    const mec = await p.run('pendencias_abertas', { time: 'MECANICO' });
    expect(mec).toMatchObject({ abertas: 1, doTime: 0, pessoaisDeAlguemDoTime: 1 });
    expect(mec.pendencias.lista[0]).toMatchObject({ pessoal: true, carro: '81759' });
    expect(mec.porTime).toBeUndefined();
  });

  it('carro, só com o prazo vencido e limite: o corte aparece como "mostrando N de M"', async () => {
    const p = pendings();
    const car = await p.run('pendencias_abertas', { carro: '81759' });
    expect(car).toMatchObject({ recorte: 'todos os times, carro 81759', abertas: 2 });
    const late = await p.run('pendencias_abertas', { so_atrasadas: true });
    expect(late.abertas).toBe(1);
    const one = await p.run('pendencias_abertas', { limite: 1 });
    expect(one.pendencias.mostrando).toBe('mostrando 1 de 3');
    expect(one.abertas).toBe(3);
    const none = await p.run('pendencias_abertas', { tipo: 'triage' });
    expect(none.nenhuma).toContain('3 abertas no sistema');
    expect(none.prazosDoCatalogo).toEqual([catalogLine('triage')]);
  });

  it('prazos: o catálogo inteiro; avisos: só os enviados a time, com a janela e o total', async () => {
    const p = pendings();
    const out = await p.run('pendencias_abertas', { time: 'ESTOQUE', prazos: true, avisos: true, limite: 5 });
    expect(out.prazosDoCatalogo).toHaveLength(21);
    expect(out.avisosEnviados).toMatchObject({ recorte: 'avisos para o time Almoxarifado', total: 7, mostrando: 'mostrando 1 de 7' });
    expect(out.avisosEnviados.janela).toContain('últimos 2 dias');
    expect(p.prisma.notification.findMany.mock.calls[0]![0].where.role).toBe('ESTOQUE');
    const all = await p.run('pendencias_abertas', { avisos: true, avisos_dias: 1 });
    expect(p.prisma.notification.findMany.mock.calls[1]![0].where.role).toEqual({ not: null });
    expect(all.avisosEnviados.janela).toContain('último dia');
  });

  it('500 pendências não passam do teto: a lista encurta e continua dizendo o total', async () => {
    const many = Array.from({ length: 500 }, (_, i) => item({ id: `p${i}`, detail: 'x'.repeat(380) }));
    const { run } = build({ pending: { inbox: jest.fn().mockResolvedValue({ items: many, teams: [], generatedAt: NOW.toISOString() }) } as never });
    const out = await run('pendencias_abertas', { limite: LIST_MAX });
    expect(JSON.stringify(out).length).toBeLessThanOrEqual(MAX_OUT_CHARS);
    expect(out.abertas).toBe(500);
    expect(out.pendencias.mostrando).toMatch(/^mostrando \d+ de 500/);
  });
});

// ---------------------------------------------------------------------------------------------

describe('quadro_daily', () => {
  const board = (over: any = {}) => ({
    date: NOW.toISOString(),
    mkbf: { last30: 3702.4, previous30: 4863.1, kmLast30: 2_221_099, returnsLast30: 600 },
    availability: { now: 0.936, last7: 0.959, target: 0.93 },
    rework: { rateLast30: 0.25, inspectionsLast30: 12, rejectionsLast30: 3 },
    lostTrips: { yesterday: 4, last7: 30, last30: 1378, note: 'viagens perdidas apuradas pelo CCO (ocorrências com V_Perdida)' },
    workOrders: { open: 20, overdue: 5, openedYesterday: 3, releasedYesterday: 2, waitingPart: 3, inQueue: 8 },
    events: { yesterday: 12, last7: 140, avgPerDay7: 20 },
    dailyChecks: { fleet: 456, checked: 200, nok: 3 },
    topFailures7d: [{ key: 'X', description: 'Não carrega · Geração e partida', count: 9 }],
    repeatVehicles30d: [{ vehicleId: 'v-759', vehicleCode: '759', count: 4, lastAt: at(-2).toISOString() }],
    staleOdometer: 6,
    auditsOverdue: 11,
    kanbanBelow: 2,
    componentsOverLife: 1,
    maintenanceRecords: { last30: 900, partsCostLast30: 123_456, topFound: [{ code: '01', label: 'LONA GASTA', count: 30 }] },
    trips: { planned30: 1000, monitored30: 950, lost30: 50 },
    ...over,
  });
  function daily(d = board(), lastBreak: Date | null = at(-0.2)) {
    const aggregate = jest.fn(async () => ({ _max: { reportedAt: lastBreak } }));
    return build({ prisma: { failureEvent: { aggregate } }, metrics: { daily: jest.fn().mockResolvedValue(d) } as never });
  }

  it('os números do quadro com a janela de cada um, a meta de 93% e o carro pelo prefixo', async () => {
    const out = await daily().run('quadro_daily');
    expect(out.mkbf).toMatchObject({ mkbfKm: 3702, mkbf30DiasAnteriores: 4863, variacao: '−24%', quebras: 600 });
    // A janela do MKBF é a do "MKBF últimos 30 dias" do Dashboard: hoje e os 29 dias anteriores.
    expect(out.mkbf.janela).toContain('últimos 30 dias (de 23/11/2026 até hoje)');
    expect(out.mkbf.nota).toContain('Não é o MKBF do mês');
    expect(out.disponibilidade).toMatchObject({ agora: '93,6%', media7Dias: '95,9%', meta: '93%' });
    expect(out.retrabalho).toMatchObject({ taxa: '25,0%', inspecoes: 12, reprovacoes: 3 });
    expect(out.quebras).toMatchObject({ ontem: 12, ultimos7Dias: 140, mediaPorDia7Dias: 20, ontemEh: '21/12/2026' });
    expect(out.os).toMatchObject({ abertas: 20, comPrevisaoVencida: 5, liberadasOntem: 2, carrosNaFilaDaGaragem: 8, carrosAguardandoPeca: 3 });
    // Os dois números são o fluxo da garagem (carros), não OS contadas pelo status.
    expect(out.os.filaEPecaSaoDoFluxo).toContain('frota_agora');
    expect(JSON.stringify(out.os)).not.toMatch(/osComStatus|naoEOFluxo/);
    expect(out.viagensPerdidas).toMatchObject({ ontem: 4, ultimos7Dias: 30, ultimos30Dias: 1378 });
    expect(out.checklistDiarioHoje).toEqual({ frota: 456, carrosComChecklistHoje: 200, reprovados: 3 });
    expect(out.carrosComDuasOuMaisQuebrasEm30Dias.lista).toEqual([{ carro: '81759', quebras: 4, ultima: '20/12/2026' }]);
    expect(out.carrosComDuasOuMaisQuebrasEm30Dias.nota).toContain('falhas_reincidentes');
    expect(out.rotinaDeHoje).toEqual({ carrosSemKmLancadoHaMaisDe2Dias: 6, materiaisNoPontoDePedido: 2, componentesAlemDaVidaEsperada: 1, auditoriasDevendo: 11 });
    const text = JSON.stringify(out);
    expect(text).not.toMatch(/estourad|fora da rua|On-Condition/i);
  });

  it('remessa antiga: o zero de ontem e dos 7 dias vira "Sem dados para este período", com a última quebra', async () => {
    // A Daily devolve nulo na janela inteira depois da última ocorrência do CCO, com o último dia.
    const d = board({ events: { yesterday: 0, last7: 0, avgPerDay7: 0 }, lostTrips: { yesterday: null, last7: null, last30: 1378, through: '2026-12-09', note: 'viagens perdidas apuradas pelo CCO (ocorrências com V_Perdida)' } });
    const out = await daily(d, at(-8)).run('quadro_daily');
    expect(out.quebras.ultimaQuebraRegistrada).toContain('14/12/2026');
    expect(out.quebras.ontem).toContain(NO_DATA);
    expect(out.quebras.ultimos7Dias).toMatch(/^Sem dados para este período\. Quebras atualizadas até 14\/12\. Nota interna \(não repita ao usuário\)/);
    expect(out.viagensPerdidas.ontem).toMatch(/^Sem dados para este período\. Ocorrências do CCO atualizadas até 09\/12\. Nota interna/);
    expect(out.viagensPerdidas.ultimos7Dias).toContain(NO_DATA);
    expect(out.quebras.mediaPorDia7Dias).toBeUndefined();
    expect(out.viagensPerdidas.ontem).toContain(NO_DATA);
    expect(out.viagensPerdidas.ultimos30Dias).toBe(1378);
  });

  it('viagens perdidas: semana coberta em parte diz o último dia; a estimativa vem marcada; 30 dias sem ocorrência é sem dado', async () => {
    const note = 'viagens perdidas apuradas pelo CCO (ocorrências com V_Perdida)';
    const partial = await daily(board({ lostTrips: { yesterday: null, last7: 7, last30: 37, through: '2026-12-18', note } })).run('quadro_daily');
    expect(partial.viagensPerdidas.ultimos7Dias).toBe(7);
    expect(partial.viagensPerdidas.ocorrenciasDoCcoAte).toMatch(/^18\/12\/2026\./);
    const estimated = await daily(board({ lostTrips: { yesterday: 3, last7: 3, last30: 3, estimated: true, note: 'janelas de reposição vencidas' } })).run('quadro_daily');
    expect(estimated.viagensPerdidas.estimativa).toContain('estimativa');
    const stale = await daily(board({ lostTrips: { yesterday: null, last7: null, last30: null, through: '2026-10-01', note } })).run('quadro_daily');
    expect(stale.viagensPerdidas.ultimos30Dias).toMatch(/^Sem dados para este período\. Ocorrências do CCO atualizadas até 01\/10\./);
    expect(stale.viagensPerdidas.estimativa).toBeUndefined();
  });

  it('sem base: MKBF, disponibilidade de 7 dias, checklist, fichas e viagens dizem "sem dados", não zero', async () => {
    const d = board({ mkbf: { last30: null, previous30: null, kmLast30: 0, returnsLast30: 0 }, availability: { now: 0.9, last7: null, target: 0.93 }, rework: { rateLast30: null, inspectionsLast30: 0, rejectionsLast30: 0 }, dailyChecks: { fleet: 456, checked: 0, nok: 0 }, maintenanceRecords: null, trips: null });
    const out = await daily(d).run('quadro_daily');
    expect(out.mkbf.semDados).toContain(NO_DATA);
    expect(out.mkbf.mkbfKm).toBeUndefined();
    expect(out.disponibilidade.media7Dias).toBe(NO_DATA);
    expect(out.retrabalho.semDados).toContain(NO_DATA);
    expect(out.retrabalho.taxa).toBeUndefined();
    expect(out.checklistDiarioHoje.semDados).toContain('Nenhum checklist diário registrado hoje');
    expect(out.fichasDeManutencao30Dias.semDados).toContain(NO_DATA);
    expect(out.viagens30Dias.semDados).toContain(NO_DATA);
  });
});

// ---------------------------------------------------------------------------------------------

describe('retrabalho', () => {
  const inspection = (over: any = {}, task: any = {}) => ({
    inspectedAt: at(-5),
    inspectorId: 'u1',
    result: 'APPROVED',
    note: null,
    reasonCode: null,
    measurements: [],
    task: { id: `t-${Math.random()}`, code: 'S01', description: 'Regular freio', technicianId: 't1', technicianIds: [], reopenedCount: 0, specialty: { name: 'Mecânica' }, workOrder: { code: 'OS-2026-000050', vehicle: { id: 'v-759', code: '759', ccoPrefix: '81759' } }, ...task },
    ...over,
  });
  const ROWS = [
    inspection(),
    inspection({ result: 'REJECTED', note: 'Folga no pedal', reasonCode: { code: 'R1', description: 'Folga fora de especificação' }, measurements: [{ description: 'Folga do pedal', value: 14, unit: 'mm', minValue: 5, maxValue: 10, isWithinSpec: false }, { description: 'Pressão', value: 8, unit: 'bar', minValue: 7, maxValue: 9, isWithinSpec: true }] }, { id: 'task-freio', technicianIds: ['t1', 't2'], reopenedCount: 2 }),
    inspection({ result: 'REJECTED', reasonCode: { code: 'R1', description: 'Folga fora de especificação' } }, { id: 'task-freio', technicianIds: ['t1', 't2'], reopenedCount: 2 }),
    inspection({ result: 'REJECTED' }, { technicianId: null, specialty: { name: 'Elétrica' }, workOrder: { code: 'OS-2026-000051', vehicle: { id: 'v-015', code: '015', ccoPrefix: '80015' } } }),
  ];
  function rework(rows = ROWS) {
    const prisma = {
      inspection: {
        findMany: jest.fn(async (a: any) => rows.filter((r) => !a.where?.task || r.task.workOrder.vehicle.id === a.where.task.workOrder.vehicleId)),
        aggregate: jest.fn().mockResolvedValue({ _min: { inspectedAt: at(-20) }, _max: { inspectedAt: at(-5) }, _count: { _all: 12 } }),
      },
      technician: { findMany: jest.fn().mockResolvedValue([{ id: 't1', name: 'Carlos Henrique de Souza' }, { id: 't2', name: 'Bruno César Oliveira' }]) },
      user: { findMany: jest.fn().mockResolvedValue([{ id: 'u1', name: 'Ivo Inspetor' }]) },
    };
    // O serviço real do indicador Retrabalho.
    const metrics = new MetricsService(prisma as never, {} as never);
    return { prisma, metrics, ...build({ prisma, metrics: metrics as never }) };
  }

  it('o total é o do indicador; o detalhe abre por motivo, mecânico, carro e medição fora da faixa', async () => {
    const r = rework();
    const out = await r.run('retrabalho', { de: '2026-12-01', ate: '2026-12-22' });
    const total = await r.metrics.internalRework(new Date('2026-12-01T00:00:00'), new Date('2026-12-22T23:59:59.999'));
    expect(out).toMatchObject({ periodo: '01/12/2026 a 22/12/2026', inspecoes: total.inspections, reprovacoes: total.rejections, taxaDeRetrabalho: '75,0%' });
    // A repartição da ferramenta fecha com o total do serviço.
    const b = reworkBreakdown(ROWS as never, () => null);
    expect({ inspections: b.inspections, rejections: b.rejections, rate: b.rate }).toEqual(total);
    expect(out.reprovacoesPorMotivo).toEqual([{ motivo: 'Folga fora de especificação', reprovacoes: 2 }, { motivo: 'Sem motivo registrado', reprovacoes: 1 }]);
    expect(out.reprovacoesPorMotivo.reduce((s: number, x: any) => s + x.reprovacoes, 0)).toBe(total.rejections);
    expect(out.porMecanico.lista).toEqual([
      { mecanico: 'Bruno César Oliveira', reprovacoes: 2, servicosInspecionados: 2 },
      { mecanico: 'Carlos Henrique de Souza', reprovacoes: 2, servicosInspecionados: 3 },
      { mecanico: 'Sem mecânico registrado', reprovacoes: 1, servicosInspecionados: 1 },
    ]);
    expect(out.porCarro.lista).toEqual([{ carro: '81759', reprovacoes: 2, servicosReprovados: 1 }, { carro: '80015', reprovacoes: 1, servicosReprovados: 1 }]);
    expect(out.ultimasReprovacoes.lista[0]).toMatchObject({ carro: '81759', mecanicos: 'Carlos Henrique de Souza, Bruno César Oliveira', inspetor: 'Ivo Inspetor', motivo: 'Folga fora de especificação', medicoesForaDaFaixa: ['Folga do pedal: 14 mm (faixa 5 a 10)'], vezesQueOServicoFoiReaberto: 2 });
    expect(out.cobertura).toContain('12 inspeção(ões)');
  });

  it('carro pelo prefixo: o serviço e a ferramenta filtram o mesmo carro', async () => {
    const r = rework();
    const out = await r.run('retrabalho', { de: '2026-12-01', ate: '2026-12-22', carro: '80015' });
    expect(out).toMatchObject({ carro: '80015', inspecoes: 1, reprovacoes: 1, taxaDeRetrabalho: '100,0%' });
    for (const call of r.prisma.inspection.findMany.mock.calls) expect(call[0].where.task).toEqual({ workOrder: { vehicleId: 'v-015' } });
    expect((await r.run('retrabalho', { de: '2026-12-01', ate: '2026-12-22', carro: '99999' })).encontrado).toBe(false);
  });

  it('período sem inspeção: "Sem dados para este período" e taxa nula, nunca 0%', async () => {
    const out = await rework([]).run('retrabalho', { de: '2026-01-01', ate: '2026-01-31' });
    expect(out.semDados).toContain(NO_DATA);
    expect(out.taxaDeRetrabalho).toBeNull();
    expect(out.porMecanico).toBeUndefined();
    expect(out.cobertura).toContain('02/12/2026 a 17/12/2026');
  });
});

// ---------------------------------------------------------------------------------------------

describe('definições', () => {
  const { tools } = build({});

  it('oito ferramentas, nomes únicos, descrição em português e schema JSON fechado', () => {
    expect(tools.map((t) => t.name)).toEqual(['equipe_tecnica', 'checklist_diario', 'auditorias', 'componentes', 'laboratorio_pecas', 'pendencias_abertas', 'quadro_daily', 'retrabalho']);
    for (const t of tools) {
      expect(t.description.length).toBeGreaterThan(200);
      expect(t.description).not.toMatch(/estourad|fora da rua|On-Condition|\bJB\b|ERP/i);
      expect((t.inputSchema as any).additionalProperties).toBe(false);
      expect(typeof t.label({})).toBe('string');
    }
  });

  it('entrada: tudo opcional menos o período do retrabalho; campos do schema JSON batem com o zod', () => {
    for (const t of tools) {
      const ok = t.schema.safeParse({}).success;
      expect(ok).toBe(t.name !== 'retrabalho');
      const keys = Object.keys((t.schema as any).shape).sort();
      expect(Object.keys((t.inputSchema as any).properties).sort()).toEqual(keys);
    }
    const rework = tools.find((t) => t.name === 'retrabalho')!;
    expect(rework.schema.safeParse({ de: '2026-12-01', ate: '2026-12-22' }).success).toBe(true);
    expect(rework.schema.safeParse({ de: '01/12/2026', ate: '2026-12-22' }).success).toBe(false);
    const pend = tools.find((t) => t.name === 'pendencias_abertas')!;
    expect(pend.schema.safeParse({ time: 'ALMOXARIFADO' }).success).toBe(false);
    expect(pend.schema.safeParse({ time: 'ESTOQUE', limite: 41 }).success).toBe(false);
  });

  it('rótulos do que a IA está consultando', () => {
    const label = (name: string, i: Record<string, unknown>) => tools.find((t) => t.name === name)!.label(i);
    expect(label('equipe_tecnica', { carro: '81759' })).toBe('Mecânicos no carro 81759');
    expect(label('checklist_diario', {})).toBe('Checklist diário de hoje');
    expect(label('checklist_diario', { de: '2026-12-01', ate: '2026-12-22', carro: '81759' })).toBe('Checklist diário do carro 81759 de 01/12 a 22/12');
    expect(label('pendencias_abertas', { time: 'ESTOQUE', so_atrasadas: true })).toBe('Pendências abertas · Almoxarifado com o prazo vencido');
    expect(label('componentes', { tipo: 'turbina', trocas: true })).toBe('Componentes (Turbina) e trocas');
    expect(label('retrabalho', { de: '2026-12-01', ate: '2026-12-22' })).toBe('Retrabalho de 01/12 a 22/12');
  });
});
