import { afterEach, describe, expect, it, vi } from 'vitest';
import { STEP_ORDER, UPLOAD_SIZES, bogusIp, fmtSize, meteredNetwork, runUploadStep, uploadOutcome, cleanUrl, commonName, crashed, blankSteps, errorText, fmtMs, isLetsEncrypt, runDiagnosis, span, target, verdict, type Facts, type Probes, type Step, type VerdictCode } from './diagnosis';
import { SIM_SCENARIOS, simulatedProbes, type SimScenario } from './netdiag-sim';

/** O diagnóstico de conexão: a sequência dos passos, as regras do veredito e o relatório. */

const NOW = Date.UTC(2026, 11, 23, 14, 58, 2);
const OPTIONS = { server: 'https://transppass.online/api', pingPath: '/auth/me', appVersion: '1.3.0', defaultServer: 'https://transppass.online/api', knownIp: '147.182.211.163', now: () => NOW };
const run = (scenario: SimScenario, probes: Partial<Probes> = {}) => runDiagnosis({ ...simulatedProbes(scenario, { now: () => NOW }), ...probes }, OPTIONS);
const statusOf = (steps: Step[]) => Object.fromEntries(steps.map((s) => [s.id, s.status]));

describe('veredito de cada cenário', () => {
  const expected: Record<SimScenario, VerdictCode> = {
    ok: 'ok',
    'sem-rede': 'no-network',
    bloqueado: 'app-blocked',
    'bloqueado-nome': 'app-blocked',
    portal: 'captive-portal',
    'sem-internet': 'no-internet',
    'sem-validar': 'net-unconfirmed',
    'dns-geral': 'dns-broken',
    dns: 'dns-ours',
    'filtro-dns': 'dns-ours',
    porta: 'port-blocked',
    inspecao: 'cert-replaced',
    relogio: 'cert-clock',
    raiz: 'root-unknown',
    servidor: 'server-error',
    'fora-do-ar': 'server-down',
    aplicativo: 'app-fault',
    ipv6: 'slow-link',
    'envio-grande': 'upload-refused',
    'envio-cortado': 'upload-refused',
    'envio-instavel': 'upload-unstable',
    'dados-moveis': 'ok',
  };
  for (const scenario of Object.keys(SIM_SCENARIOS) as SimScenario[]) {
    it(`${SIM_SCENARIOS[scenario]}: ${expected[scenario]}`, async () => {
      const d = await run(scenario);
      expect(d.verdict.code).toBe(expected[scenario]);
      expect(d.verdict.title).not.toBe('');
      expect(d.verdict.what).not.toBe('');
      expect(d.verdict.todo.length).toBeGreaterThan(0);
      expect(d.steps.map((s) => s.id)).toEqual(STEP_ORDER);
      // Nenhum passo fica sem resultado nem sem frase.
      for (const s of d.steps) {
        expect(['ok', 'warn', 'fail', 'effect', 'unknown', 'held']).toContain(s.status);
        expect(s.summary).not.toBe('');
      }
    });
  }
});

describe('passos', () => {
  it('tudo certo: os dez passos certos, com a cadeia da Let’s Encrypt no detalhe', async () => {
    const d = await run('ok');
    expect(new Set(d.steps.map((s) => s.status))).toEqual(new Set(['ok']));
    const tls = d.steps.find((s) => s.id === 'tls')!;
    expect(tls.summary).toContain("Let's Encrypt (YE1)");
    expect(tls.detail.join('\n')).toContain("certificado · emissor: CN=YE1,O=Let's Encrypt,C=US");
    expect(tls.detail.join('\n')).toContain('o Android confiou: sim');
    expect(d.steps.find((s) => s.id === 'server')!.summary).toBe('O servidor respondeu (HTTP 401, o esperado sem login).');
  });

  it('avisa a cada passo: primeiro verificando, depois o resultado', async () => {
    const seen: string[] = [];
    await runDiagnosis(simulatedProbes('ok', { now: () => NOW }), OPTIONS, (steps) => seen.push(steps.map((s) => s.status[0]).join('')));
    expect(seen[0]).toBe('rppppppppp');
    expect(seen[1]).toBe('oppppppppp');
    expect(seen.at(-1)).toBe('oooooooooo');
  });

  it('DNS falha: porta e conexão segura ficam não conclusivas, e os passos 7 a 9 rodam mesmo assim', async () => {
    const d = await run('dns');
    expect(statusOf(d.steps)).toMatchObject({ internet: 'ok', dns: 'fail', tcp: 'unknown', tls: 'unknown', server: 'effect', app: 'effect', clock: 'ok' });
    const dns = d.steps.find((s) => s.id === 'dns')!;
    expect(dns.summary).toBe('A rede não encontrou transppass.online. Outros endereços são encontrados normalmente. Pelo número do servidor, a conexão abre: só o nome falha.');
    expect(dns.detail.join('\n')).toContain('UnknownHostException: Unable to resolve host "transppass.online"');
    expect(dns.detail.join('\n')).toContain('pelo número · IPv4 147.182.211.163:443: abriu');
    expect(d.verdict.todo[0]).toContain('dns.adguard.com');
    expect(d.steps.find((s) => s.id === 'server')!.summary).toBe('A chamada do Android não chegou ao servidor: o endereço do servidor não foi encontrado (passo 4).');
  });

  it('porta fechada: a conexão segura não roda', async () => {
    const d = await run('porta');
    expect(statusOf(d.steps)).toMatchObject({ dns: 'ok', tcp: 'fail', tls: 'unknown' });
    expect(d.steps.find((s) => s.id === 'tcp')!.summary).toBe('A porta 443 não abre: tempo esgotado.');
  });

  it('certificado trocado pela rede: diz com todas as letras que o emissor não é a Let’s Encrypt', async () => {
    const d = await run('inspecao');
    expect(d.steps.find((s) => s.id === 'tls')!.summary).toContain("emitido por FortiGate CA, NÃO pela Let's Encrypt");
    expect(d.verdict.what).toContain("emitido por FortiGate CA (Fortinet), e NÃO pela Let's Encrypt");
  });

  it('relógio errado: a hora vem do endereço de teste sem conexão segura, e o passo 6 passa a culpar a data', async () => {
    const d = await run('relogio');
    expect(statusOf(d.steps)).toMatchObject({ device: 'warn', internet: 'warn', tls: 'fail', clock: 'fail' });
    expect(d.facts.clock?.source).toBe('endereço de teste, sem conexão segura');
    expect(d.steps.find((s) => s.id === 'tls')!.summary).toBe('Certificado recusado pelo Android: pela data do aparelho, ele ainda não vale.');
    expect(d.verdict.what).toContain('O relógio está 5 anos atrasado: o aparelho marca ');
    expect(statusOf(d.steps)).toMatchObject({ server: 'effect', app: 'effect' });
    expect(d.steps.find((s) => s.id === 'app')!.summary).toBe('A chamada do aplicativo foi recusada no próprio aparelho: o certificado foi recusado pela data do aparelho (passo 6).');
  });

  it('nativo certo e aplicativo com falha: os passos 1 a 7 certos, o 8 falha', async () => {
    const d = await run('aplicativo');
    expect(statusOf(d.steps)).toMatchObject({ tls: 'ok', server: 'ok', app: 'fail' });
    expect(d.verdict.todo[0]).toContain('PCM da garagem');
    // Antes de culpar o aplicativo, cada chamada que falhou é repetida uma vez.
    expect(d.facts.app?.first?.plugin?.ok).toBe(false);
    expect(d.verdict.what).toContain('nas duas tentativas');
  });

  it('dados bloqueados: a rede do aparelho existe, mas não para o aplicativo', async () => {
    const d = await run('bloqueado');
    expect(d.steps.find((s) => s.id === 'network')!.summary).toBe('O aparelho tem internet (Wi-Fi), mas o Android bloqueia a rede para este aplicativo.');
    expect(d.verdict.todo[0]).toContain('Restringir uso de dados');
    // Só a causa fica como falha: o resto é consequência dela, e diz de qual passo.
    expect(statusOf(d.steps)).toMatchObject({ network: 'fail', internet: 'effect', dns: 'effect', server: 'effect', app: 'effect' });
    expect(d.steps.find((s) => s.id === 'dns')!.summary).toBe('Não foi possível consultar: o Android bloqueia a rede deste aplicativo (passo 2).');
    expect(d.steps.find((s) => s.id === 'dns')!.detail.join('\n')).toContain('UnknownHostException');
  });

  it('aparelho sem o plugin: os passos nativos ficam não conclusivos e vale o caminho do aplicativo', async () => {
    const missing = async (): Promise<never> => {
      throw Object.assign(new Error('"NetDiag" plugin is not implemented on android'), { code: 'UNIMPLEMENTED' });
    };
    const d = await run('ok', { device: missing, network: missing, resolve: missing, tcp: missing, tls: missing, http: missing, plainHttp: missing });
    expect(statusOf(d.steps)).toMatchObject({ device: 'unknown', network: 'unknown', internet: 'unknown', dns: 'unknown', tcp: 'unknown', tls: 'unknown', server: 'unknown', app: 'ok', clock: 'ok' });
    expect(d.steps[0]!.detail[0]).toContain('UNIMPLEMENTED');
    expect(d.verdict.code).toBe('ok');
  });

  it('chamada do aplicativo que estoura vira falha do passo, não do diagnóstico', async () => {
    const d = await run('ok', {
      appPlugin: async () => {
        throw new Error('quebrou');
      },
    });
    expect(d.steps.find((s) => s.id === 'app')!.status).toBe('fail');
    expect(d.verdict.code).toBe('app-fault');
    expect(d.steps.find((s) => s.id === 'app')!.detail.join('\n')).toContain('1ª tentativa: quebrou');
  });

  it('endereço do servidor inválido em Ajustes: nada estoura', async () => {
    const d = await runDiagnosis(simulatedProbes('ok', { now: () => NOW }), { ...OPTIONS, server: 'transppass' });
    expect(statusOf(d.steps)).toMatchObject({ device: 'ok', network: 'ok', internet: 'ok', dns: 'unknown', server: 'unknown', app: 'unknown' });
    expect(d.verdict.code).toBe('inconclusive');
  });
});

describe('regras do veredito', () => {
  const base: Facts = { host: 'transppass.online', port: 443, secure: true };
  const wifi = { transports: ['wifi'], internet: true, validated: true };
  const online = { hasActive: true, active: wifi, all: [wifi] };
  const noHost = { ok: false, errorClass: 'UnknownHostException', error: 'Unable to resolve host' };
  const neutralOk = { https: { ok: true, status: 204 } };
  const leaf = (over: object = {}) => ({ subject: 'CN=transppass.online', issuer: "CN=YE1,O=Let's Encrypt,C=US", notBeforeMs: NOW - 1e9, notAfterMs: NOW + 1e9, ...over });

  it('Android diz que há internet e nada sai do aplicativo: bloqueio do sistema', () => {
    const v = verdict({ ...base, network: online, internet: { https: noHost, plain: noHost }, dns: noHost, nativeHttp: noHost });
    expect(v.code).toBe('app-blocked');
  });

  it('erro de permissão (EPERM) em qualquer sonda: bloqueio do sistema', () => {
    const eperm = { ok: false, errorClass: 'ConnectException', error: 'connect failed: EPERM (Operation not permitted)', errno: 'EPERM' };
    const v = verdict({ ...base, network: online, internet: neutralOk, dns: { ok: true, addresses: [{ ip: '1.2.3.4' }] }, tcp: [eperm], nativeHttp: eperm });
    expect(v.code).toBe('app-blocked');
  });

  it('rede sem VALIDATED e nada responde: rede sem internet', () => {
    const offline = { ...wifi, validated: false };
    const v = verdict({ ...base, network: { hasActive: true, active: offline, all: [offline] }, internet: { https: noHost, plain: noHost }, dns: noHost, nativeHttp: noHost });
    expect(v.code).toBe('no-internet');
  });

  it('modo avião: sem rede, e a orientação é desligar o modo avião', () => {
    const v = verdict({ ...base, network: { hasActive: false, all: [], airplaneMode: true }, internet: { https: noHost, plain: noHost }, dns: noHost });
    expect(v).toMatchObject({ code: 'no-network', tone: 'neutral' });
    expect(v.todo[0]).toBe('Desligue o modo avião.');
  });

  it('aperto de mãos cortado sem certificado: a rede corta a conexão segura', () => {
    const v = verdict({
      ...base,
      network: online,
      internet: neutralOk,
      dns: { ok: true, addresses: [{ ip: '1.2.3.4' }] },
      tcp: [{ ok: true, ip: '1.2.3.4' }],
      tls: { ok: false, errorClass: 'SSLHandshakeException', error: 'Connection reset by peer' },
      nativeHttp: { ok: false, errorClass: 'SSLHandshakeException', error: 'Connection reset by peer' },
    });
    expect(v.code).toBe('tls-blocked');
  });

  const withTls = (tls: object, clock?: Facts['clock']): Facts => ({
    ...base,
    network: online,
    internet: neutralOk,
    dns: { ok: true, addresses: [{ ip: '1.2.3.4' }] },
    tcp: [{ ok: true, ip: '1.2.3.4' }],
    tls: { ok: true, deviceNowMs: NOW, ...tls },
    nativeHttp: { ok: false, errorClass: 'SSLHandshakeException', error: 'Chain validation failed' },
    clock,
  });

  it('certificado vencido com o relógio certo: problema do servidor, não do aparelho', () => {
    const v = verdict(withTls({ trusted: false, chain: [leaf({ notAfterMs: NOW - 1000 })] }, { skewMs: 2000, source: 'x' }));
    expect(v.code).toBe('cert-server');
  });

  it('certificado vencido pela data do aparelho, sem hora de fora para comparar: manda conferir a data', () => {
    expect(verdict(withTls({ trusted: false, chain: [leaf({ notAfterMs: NOW - 1000 })] })).code).toBe('cert-clock');
  });

  it('relógio adiantado além da validade: certificado recusado por relógio', () => {
    const v = verdict(withTls({ trusted: false, chain: [leaf({ notAfterMs: NOW - 1000 })] }, { skewMs: 200 * 86_400_000, source: 'x' }));
    expect(v.code).toBe('cert-clock');
    expect(v.what).toContain('adiantado');
  });

  it('certificado da Let’s Encrypt dentro da validade e recusado: raiz não reconhecida', () => {
    const v = verdict(withTls({ trusted: false, chain: [leaf()], store: { isrgRootX1: false, isrgRootX2: false, rootYE: false } }, { skewMs: 0, source: 'x' }));
    expect(v.code).toBe('root-unknown');
    expect(v.what).toContain("não tem as raízes da Let's Encrypt");
  });

  it('certificado assinado por ele mesmo: trocado pela rede', () => {
    const v = verdict(withTls({ trusted: false, chain: [leaf({ issuer: 'CN=transppass.online', selfSigned: true })] }));
    expect(v.code).toBe('cert-replaced');
  });

  it('servidor responde ao Android e o relógio está errado: funcionando, com o aviso da hora', () => {
    const v = verdict({ ...base, nativeHttp: { ok: true, status: 401 }, app: { plugin: { ok: true, status: 401, ms: 1 }, fetch: { ok: true, status: 401, ms: 1 } }, clock: { skewMs: -3_600_000, source: 'x' } });
    expect(v.code).toBe('ok');
    expect(v.todo[0]).toContain('1 h atrasado');
  });

  it('conexão abre e a chamada não volta: servidor sem resposta', () => {
    const v = verdict({
      ...base,
      network: online,
      internet: neutralOk,
      dns: { ok: true, addresses: [{ ip: '1.2.3.4' }] },
      tcp: [{ ok: true, ip: '1.2.3.4' }],
      tls: { ok: true, trusted: true, hostnameOk: true, chain: [leaf()], deviceNowMs: NOW },
      nativeHttp: { ok: false, errorClass: 'SocketTimeoutException', error: 'timeout' },
    });
    expect(v.code).toBe('server-unreachable');
  });
});

describe('regras do veredito: o que a revisão achou', () => {
  const base: Facts = { host: 'transppass.online', port: 443, secure: true };
  const wifi = { transports: ['wifi'], internet: true, validated: true };
  const online = { hasActive: true, active: wifi, all: [wifi] };
  const unvalidated = { hasActive: true, active: { ...wifi, validated: false }, all: [{ ...wifi, validated: false }] };
  const noHost = { ok: false, errorClass: 'UnknownHostException', error: 'Unable to resolve host' };
  const refused = { ok: false, errorClass: 'ConnectException', error: 'connect failed: ECONNREFUSED (Connection refused)', errno: 'ECONNREFUSED' };
  const timeout = { ok: false, errorClass: 'SocketTimeoutException', error: 'failed to connect after 5000ms' };
  const neutralOk = { https: { ok: true, status: 204 } };
  const found = { ok: true, addresses: [{ ip: '147.182.211.163' }] };
  const reply = { ok: true, status: 401, ms: 200 };
  const call = { ok: true, status: 401, ms: 200 };
  const leaf = (over: object = {}) => ({ subject: 'CN=transppass.online', issuer: "CN=YE1,O=Let's Encrypt,C=US", notBeforeMs: NOW - 1e9, notAfterMs: NOW + 1e9, ...over });

  it('bloqueio do sistema com o nome resolvendo e a conexão recusada: não é "servidor fora do ar"', () => {
    const v = verdict({ ...base, network: online, internet: { https: refused, plain: refused }, literal: [refused], dns: found, tcp: [{ ...refused, ip: '147.182.211.163' }], nativeHttp: refused });
    expect(v.code).toBe('app-blocked');
    expect(v.what).toContain('O endereço do servidor é encontrado; as conexões é que são cortadas.');
  });

  it('bloqueio do sistema com o nome resolvendo e tempo esgotado: não é "a rede bloqueia o caminho"', () => {
    const v = verdict({ ...base, network: online, internet: { https: timeout, plain: timeout }, literal: [timeout], dns: found, tcp: [{ ...timeout, ip: '147.182.211.163' }], nativeHttp: timeout });
    expect(v.code).toBe('app-blocked');
  });

  it('o mesmo, sem a internet confirmada pelo Android: rede sem internet', () => {
    const v = verdict({ ...base, network: unvalidated, internet: { https: timeout, plain: timeout }, literal: [timeout], dns: found, tcp: [{ ...timeout, ip: '147.182.211.163' }], nativeHttp: timeout });
    expect(v.code).toBe('no-internet');
  });

  it('servidor recusa a conexão e a internet responde: aí sim, servidor fora do ar', () => {
    const v = verdict({ ...base, network: online, internet: neutralOk, dns: found, tcp: [{ ...refused, ip: '147.182.211.163' }], nativeHttp: refused });
    expect(v.code).toBe('server-down');
  });

  it('nenhum nome resolve e um endereço numérico abre: o defeito é o DNS, e o DNS privado é citado pelo nome', () => {
    const facts: Facts = {
      ...base,
      network: { ...unvalidated, privateDnsMode: 'hostname', privateDnsSpecifier: 'dns.exemplo.net' },
      internet: { https: noHost, plain: noHost },
      literal: [{ ok: true, ip: '1.1.1.1' }],
      dns: noHost,
      neutralDns: noHost,
      nativeHttp: noHost,
    };
    const v = verdict(facts);
    expect(v.code).toBe('dns-broken');
    expect(v.todo[0]).toContain('Desligue o DNS privado (dns.exemplo.net)');
    // Sem o endereço numérico abrindo, continua sendo rede sem internet, com a dica do DNS privado.
    const v2 = verdict({ ...facts, literal: [timeout] });
    expect(v2.code).toBe('no-internet');
    expect(v2.todo.join(' ')).toContain('dns.exemplo.net');
  });

  it('DNS privado que o aparelho não deixa ler na configuração: vale o que a rede informa', () => {
    const active = { ...wifi, privateDnsActive: true, privateDnsServer: 'dns.rede.net' };
    const v = verdict({ ...base, network: { hasActive: true, active, all: [active] }, internet: neutralOk, dns: noHost, neutralDns: found, nativeHttp: noHost });
    expect(v.code).toBe('dns-ours');
    expect(v.todo[0]).toContain('dns.rede.net');
  });

  it('filtro de DNS devolve 0.0.0.0: endereço bloqueado, não "servidor fora do ar"', () => {
    const v = verdict({ ...base, network: online, internet: neutralOk, dns: { ok: true, addresses: [{ ip: '0.0.0.0' }] }, nativeHttp: refused });
    expect(v).toMatchObject({ code: 'dns-ours', title: 'Um filtro de DNS bloqueia o endereço do servidor' });
    expect(v.what).toContain('0.0.0.0');
  });

  it('o Android responde devagar e o aplicativo estoura o prazo: conexão lenta, não defeito do aplicativo', () => {
    const late = { ok: false, ms: 19_000, error: 'sem resposta em 19 s' };
    const v = verdict({ ...base, network: online, internet: neutralOk, dns: found, tcp: [{ ok: true, ip: '147.182.211.163' }], nativeHttp: { ...reply, ms: 10_300 }, app: { plugin: late, fetch: late, first: { plugin: late, fetch: late } } });
    expect(v).toMatchObject({ code: 'slow-link', title: 'Conexão lenta demais' });
    expect(v.what).toContain('10,3 s');
  });

  it('um endereço do servidor abre e o outro não, com o aplicativo estourando o prazo: diz qual família falha', () => {
    const late = { ok: false, ms: 8000, error: 'SocketTimeoutException: failed to connect after 8000ms' };
    const v = verdict({ ...base, network: online, internet: neutralOk, dns: found, tcp: [{ ok: true, ip: '147.182.211.163' }, { ...timeout, ip: '2604:a880::1' }], nativeHttp: { ...reply, ms: 900 }, app: { plugin: late, fetch: late } });
    expect(v).toMatchObject({ code: 'slow-link', title: 'Um dos endereços do servidor não responde' });
    expect(v.what).toContain('só o IPv4 abre; o IPv6 não responde');
  });

  it('o aplicativo falha rápido com o Android certo: defeito do aplicativo', () => {
    const broke = { ok: false, ms: 30, error: 'TypeError: Failed to fetch' };
    const v = verdict({ ...base, network: online, internet: neutralOk, dns: found, tcp: [{ ok: true, ip: '147.182.211.163' }], nativeHttp: reply, app: { plugin: call, fetch: broke, first: { fetch: broke } } });
    expect(v.code).toBe('app-fault');
  });

  it('falha passageira do aplicativo: a segunda tentativa passa e o veredito é "funcionando", com o aviso', async () => {
    let calls = 0;
    const d = await run('ok', { appFetch: async () => (++calls === 1 ? { ok: false, ms: 12, error: 'TypeError: Failed to fetch' } : { ok: true, status: 401, ms: 190 }) });
    expect(calls).toBe(2);
    expect(d.verdict.code).toBe('ok');
    expect(d.verdict.what).toContain('a conexão está instável');
    expect(d.steps.find((s) => s.id === 'app')).toMatchObject({ status: 'warn', summary: 'O aplicativo alcança o servidor, mas só na segunda tentativa.' });
  });

  it('servidor responde numa rede que o Android não confirmou: explica o "Sem internet" do aplicativo', () => {
    const v = verdict({ ...base, network: unvalidated, internet: neutralOk, nativeHttp: reply, app: { plugin: call, fetch: call }, appView: { connected: false, type: 'wifi', last: { at: NOW - 60_000, url: 'https://transppass.online/api/fuel/today', ok: false, reason: 'o aparelho está sem rede' } } });
    expect(v).toMatchObject({ code: 'net-unconfirmed', tone: 'attention' });
    expect(v.what).toContain('o Android não confirmou a internet desta rede (Wi-Fi)');
    expect(v.title).toBe('O Android não confirma a internet desta rede');
    expect(v.what).toContain('A última chamada do aplicativo antes deste teste falhou em ');
    expect(v.what).toContain('(o aparelho está sem rede)');
  });

  it('tudo certo, mas a última chamada do aplicativo tinha falhado: o veredito conta', () => {
    const v = verdict({ ...base, network: online, internet: neutralOk, nativeHttp: reply, app: { plugin: call, fetch: call }, appView: { connected: true, last: { at: NOW - 60_000, url: 'x', ok: false, reason: 'tempo esgotado' } } });
    expect(v.code).toBe('ok');
    expect(v.what).toContain('(tempo esgotado)');
  });

  const withTls = (tls: object, more: Partial<Facts> = {}): Facts => ({
    ...base,
    network: online,
    internet: neutralOk,
    dns: found,
    tcp: [{ ok: true, ip: '147.182.211.163' }],
    tls: { ok: false, deviceNowMs: NOW, ...tls },
    nativeHttp: { ok: false, errorClass: 'SSLHandshakeException', error: 'Chain validation failed' },
    ...more,
  });
  const other = leaf({ issuer: 'CN=FortiGate CA,O=Fortinet,C=US' });

  it('emissor trocado E relógio errado: primeiro o relógio, que é o conserto mais simples', () => {
    const v = verdict(withTls({ trusted: false, chain: [leaf({ issuer: 'CN=FortiGate CA,O=Fortinet,C=US', notBeforeMs: NOW + 1000 })] }, { clock: { skewMs: -400 * 86_400_000, source: 'x' } }));
    expect(v.code).toBe('cert-clock');
  });

  it('servidor trocado em Ajustes, com outra autoridade: a regra da Let’s Encrypt não vale', () => {
    const v = verdict(withTls({ trusted: false, chain: [other] }, { host: 'teste.interno', ours: false, clock: { skewMs: 0, source: 'x' } }));
    expect(v.code).toBe('root-unknown');
    expect(v.what).toContain('O certificado de teste.interno foi emitido por FortiGate CA (Fortinet)');
  });

  it('servidor trocado em Ajustes, com outra autoridade que o Android aceita: passo 6 certo, veredito funcionando', async () => {
    const tls = async () => ({ ok: true, protocol: 'TLSv1.3', deviceNowMs: NOW, hostnameOk: true, trusted: true, chain: [{ ...other, subject: 'CN=teste.interno' }] });
    const d = await runDiagnosis({ ...simulatedProbes('ok', { now: () => NOW }), tls }, { ...OPTIONS, server: 'https://teste.interno/api' });
    expect(d.facts.ours).toBe(false);
    expect(d.steps.find((s) => s.id === 'tls')).toMatchObject({ status: 'ok', summary: 'TLSv1.3, certificado emitido por FortiGate CA aceito pelo Android.' });
  });

  it('produção com outra autoridade que o Android aceita: atenção no passo 6, sem acusar a rede no veredito', async () => {
    const tls = async () => ({ ok: true, protocol: 'TLSv1.3', deviceNowMs: NOW, hostnameOk: true, trusted: true, chain: [other] });
    const d = await run('ok', { tls });
    expect(d.steps.find((s) => s.id === 'tls')!.status).toBe('warn');
    expect(d.steps.find((s) => s.id === 'tls')!.summary).toContain("NÃO pela Let's Encrypt");
    expect(d.verdict.code).toBe('ok');
  });
});

describe('consequência e textos dos passos', () => {
  it('certificado trocado pela rede: os passos 7 e 8 são consequência do 6, não "o servidor não respondeu"', async () => {
    const d = await run('inspecao');
    expect(statusOf(d.steps)).toMatchObject({ tls: 'fail', server: 'effect', app: 'effect' });
    expect(d.steps.find((s) => s.id === 'server')!.summary).toBe('A chamada do Android foi recusada no próprio aparelho: o certificado foi recusado (passo 6).');
    expect(d.steps.filter((s) => s.status === 'fail').map((s) => s.id)).toEqual(['tls']);
  });

  it('sem rede e sem internet: só a causa fica como falha', async () => {
    expect((await run('sem-rede')).steps.filter((s) => s.status === 'fail').map((s) => s.id)).toEqual(['network']);
    const d = await run('sem-internet');
    expect(d.steps.filter((s) => s.status === 'fail').map((s) => s.id)).toEqual(['internet']);
    expect(d.steps.find((s) => s.id === 'dns')!.summary).toBe('Não foi possível consultar: a rede está sem internet (passo 3).');
  });

  it('portal de login: o passo 6 diz que quem respondeu foi a página da rede, não fala em inspeção', async () => {
    const d = await run('portal');
    const tls = d.steps.find((s) => s.id === 'tls')!;
    expect(tls).toMatchObject({ status: 'effect', summary: 'Quem respondeu foi a página de login da rede, não o nosso servidor (passo 3).' });
    expect(d.verdict.what).toContain('A rede (Wi-Fi) está ligada');
  });

  it('bloqueio com o nome resolvendo: a causa é o primeiro passo que falha, e o endereço é encontrado', async () => {
    const d = await run('bloqueado-nome');
    expect(statusOf(d.steps)).toMatchObject({ network: 'ok', internet: 'fail', dns: 'ok', tcp: 'effect', server: 'effect', app: 'effect' });
    expect(d.steps.find((s) => s.id === 'tcp')!.summary).toBe('Não abriu: o Android bloqueia as chamadas deste aplicativo (passo 3).');
    expect(d.steps.find((s) => s.id === 'internet')!.detail.join('\n')).toContain('número · IPv4 1.1.1.1:443: ConnectException');
  });

  it('nenhum nome resolve: o passo 3 mostra que a internet sai por número, e o 4 prova o caminho pelo número do servidor', async () => {
    const d = await run('dns-geral');
    expect(d.steps.find((s) => s.id === 'internet')).toMatchObject({ status: 'warn', summary: 'A internet responde por número, mas o endereço de teste não foi encontrado pelo nome.' });
    expect(d.steps.find((s) => s.id === 'dns')!.summary).toContain('Nenhum outro nome é encontrado. Pelo número do servidor, a conexão abre');
    expect(d.verdict.what).toContain('o DNS privado dns.adguard.com está ligado');
    expect(d.verdict.what).toContain('Pelo número do servidor (147.182.211.163), a conexão abre.');
  });

  it('filtro de DNS: o passo 4 falha com o endereço falso, e a porta nem é testada nele', async () => {
    const d = await run('filtro-dns');
    expect(statusOf(d.steps)).toMatchObject({ dns: 'fail', tcp: 'unknown', server: 'effect' });
    expect(d.steps.find((s) => s.id === 'dns')!.summary).toContain('endereço falso para transppass.online (0.0.0.0)');
    expect(d.facts.tcp).toBeUndefined();
  });

  it('IPv6 sem resposta: o passo 5 agrupa por família', async () => {
    const d = await run('ipv6');
    expect(d.steps.find((s) => s.id === 'tcp')).toMatchObject({ status: 'warn', summary: 'A porta 443 abre por IPv4 e não abre por IPv6.' });
    expect(d.steps.find((s) => s.id === 'tcp')!.detail[0]).toMatch(/^IPv6 2604:/);
    expect(d.steps.find((s) => s.id === 'server')!.summary).toBe('O servidor respondeu (HTTP 401, o esperado sem login), mas demorou 8,2 s.');
  });

  it('passo 2 sem palavra repetida, com o DNS privado', async () => {
    expect((await run('dns')).steps.find((s) => s.id === 'network')).toMatchObject({ status: 'warn', summary: 'Wi-Fi com internet. DNS privado ligado (dns.adguard.com).' });
  });

  it('o que o aplicativo vê vai para o passo 2 e para o cabeçalho do relatório', async () => {
    const d = await run('sem-validar');
    const detail = d.steps.find((s) => s.id === 'network')!.detail.join('\n');
    expect(detail).toContain('o aplicativo vê a rede: SEM INTERNET (wifi)');
    expect(detail).toMatch(/última chamada do aplicativo: \d{2}\/12\/2026 \d{2}:\d{2}:\d{2} · FALHOU \(o aparelho está sem rede\) · 18 ms · https:\/\/transppass\.online\/api\/fuel\/today/);
    expect(detail).toContain('erro da última chamada: UnknownHostException');
    expect(d.report).toMatch(/\nO aplicativo vê: SEM INTERNET · última chamada em \d{2}\/12\/2026 às \d{2}:\d{2}: falhou \(o aparelho está sem rede\)\n/);
  });
});

describe('a tela nunca fica presa', () => {
  afterEach(() => vi.useRealTimers());

  it('sonda do Android que não volta: vira "sem resposta do aparelho" e os outros passos rodam', async () => {
    vi.useFakeTimers();
    const never = () => new Promise<never>(() => undefined);
    const running = run('ok', { network: never, resolve: never });
    await vi.advanceTimersByTimeAsync(60_000);
    const d = await running;
    expect(statusOf(d.steps)).toMatchObject({ device: 'ok', network: 'unknown', internet: 'ok', dns: 'fail', server: 'ok', app: 'ok' });
    expect(d.steps.find((s) => s.id === 'network')!.detail[0]).toBe('erro: SemResposta: o aparelho não respondeu em 8 s');
    expect(d.verdict.code).toBe('ok');
    expect(d.report).toContain('VEREDITO');
  });

  it('chamada do aplicativo que não volta: o passo 8 falha por tempo, sem prender a tela', async () => {
    vi.useFakeTimers();
    const never = () => new Promise<never>(() => undefined);
    const running = run('ok', { appPlugin: never, appFetch: never, webFetch: never });
    await vi.advanceTimersByTimeAsync(200_000);
    const d = await running;
    expect(d.steps.find((s) => s.id === 'app')!.status).toBe('fail');
    expect(d.report).toContain('o aparelho não respondeu em 22 s');
  });

  it('erro nas regras ou no relatório: a rodada termina com "não deu para concluir" e o relatório do que já rodou', async () => {
    const broken = { ...simulatedProbes('ok', { now: () => NOW }), device: async () => ({ manufacturer: 'X', utcOffsetMinutes: Symbol('quebra') as unknown as number }) };
    const d = await runDiagnosis(broken, OPTIONS);
    expect(d.verdict.code).toBe('inconclusive');
    expect(d.report).toContain('DIAGNÓSTICO DE CONEXÃO');
    expect(d.report).toContain('parou no meio');
  });

  it('rodada interrompida pela tela: os passos que não rodaram ficam marcados e há relatório', () => {
    const steps = blankSteps();
    steps[0] = { ...steps[0]!, status: 'ok', summary: 'Aparelho.' };
    const d = crashed(OPTIONS, steps, new Error('token=abc123 quebrou'), NOW);
    expect(d.steps[1]).toMatchObject({ status: 'unknown', summary: 'Não chegou a rodar.' });
    expect(d.verdict.todo[0]).toBe('Toque em Rodar de novo.');
    expect(d.report).toContain('Erro do diagnóstico: token=*** quebrou');
  });
});

describe('relatório', () => {
  it('cabeçalho com a versão e a data, veredito no topo e os dez passos embaixo', async () => {
    const d = await run('inspecao');
    const lines = d.report.split('\n');
    expect(lines[0]).toBe('DIAGNÓSTICO DE CONEXÃO · Abastecimento Transppass');
    expect(lines[1]).toMatch(/^Aplicativo 1\.3\.0 · \d{2}\/12\/2026 \d{2}:\d{2}:\d{2} \(UTC-03:00\)$/);
    expect(lines[2]).toBe('Aparelho: Xiaomi 21051182G · Android 13 (API 33) · OS1.0.6.0.TKXMIXM');
    expect(lines[3]).toBe('Servidor: https://transppass.online/api');
    expect(d.report).toContain('VEREDITO: A rede trocou o certificado do servidor [cert-replaced]');
    expect(d.report.indexOf('VEREDITO')).toBeLessThan(d.report.indexOf('PASSOS'));
    for (const n of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]) expect(d.report).toMatch(new RegExp(`\\n${n}\\. .+ · (CERTO|ATENÇÃO|FALHOU|CONSEQUÊNCIA|NÃO CONCLUSIVO)`));
    expect(d.report).toContain('certificado · emissor: CN=FortiGate CA,O=Fortinet,C=US');
  });

  it('não leva segredo: usuário e senha do endereço, token, PIN e e-mail ficam de fora', async () => {
    const d = await runDiagnosis(
      {
        ...simulatedProbes('ok', { now: () => NOW }),
        appPlugin: async () => ({ ok: false, ms: 5, error: 'falhou com Authorization: Bearer eyJhbGciOi.abc.def de maria@transppass.com.br pin=123456 refreshToken: "zzz999"' }),
      },
      { ...OPTIONS, server: 'https://admin:segredo@transppass.online/api?token=abc123' },
    );
    expect(d.server).toBe('https://transppass.online/api');
    for (const secret of ['segredo', 'abc123', 'eyJhbGciOi', 'maria@', '123456', 'zzz999']) expect(d.report).not.toContain(secret);
    expect(d.report).toContain('Servidor: https://transppass.online/api');
  });
});

describe('apoio', () => {
  it('endereço do servidor: nome, porta e a rota de leitura', () => {
    expect(target('https://transppass.online/api', '/auth/me')).toEqual({ secure: true, host: 'transppass.online', port: 443, url: 'https://transppass.online/api/auth/me' });
    expect(target('http://192.168.0.10:3100/api/', '/auth/me')).toEqual({ secure: false, host: '192.168.0.10', port: 3100, url: 'http://192.168.0.10:3100/api/auth/me' });
    expect(target('/api', '/auth/me')).toBeNull();
  });

  it('endereço sem usuário, senha nem parâmetros', () => {
    expect(cleanUrl('https://u:p@transppass.online/api/?x=1#y')).toBe('https://transppass.online/api');
  });

  it('nomes de certificado', () => {
    expect(commonName("CN=YE1,O=Let's Encrypt,C=US")).toBe('YE1');
    expect(commonName('C=US,O=Fortinet,CN=FortiGate CA')).toBe('FortiGate CA');
    expect(isLetsEncrypt("CN=YE1,O=Let's Encrypt,C=US")).toBe(true);
    expect(isLetsEncrypt('CN=R11,O=Let\\\'s Encrypt,C=US')).toBe(true);
    expect(isLetsEncrypt('CN=FortiGate CA,O=Fortinet,C=US')).toBe(false);
  });

  it('erro numa linha, com o código do sistema e as causas', () => {
    expect(errorText({ ok: false, errorClass: 'ConnectException', error: 'failed to connect', errno: 'ENETUNREACH', causes: ['ErrnoException: connect failed'] })).toBe(
      'ConnectException: failed to connect [ENETUNREACH] <- ErrnoException: connect failed',
    );
    expect(errorText({ ok: false, errorClass: 'Timeout', error: 'null' })).toBe('Timeout');
  });

  it('diferença de tempo em palavras', () => {
    expect(span(3000)).toBe('3 s');
    expect(span(-4 * 60_000)).toBe('4 min');
    expect(span(3 * 3_600_000 + 12 * 60_000)).toBe('3 h 12 min');
    expect(span(12 * 86_400_000)).toBe('12 dias');
    expect(span(200 * 86_400_000)).toBe('7 meses');
    expect(span(1826 * 86_400_000)).toBe('5 anos');
  });

  it('tempo de resposta: milissegundos até um segundo, segundos daí em diante', () => {
    expect(fmtMs(148)).toBe('148 ms');
    expect(fmtMs(1234)).toBe('1,2 s');
    expect(fmtMs(10_004)).toBe('10 s');
  });

  it('endereço falso: o que um filtro de DNS devolve', () => {
    for (const ip of ['0.0.0.0', '127.0.0.1', '::', '::1']) expect(bogusIp(ip, false)).toBe(true);
    for (const ip of ['10.0.0.5', '192.168.1.1', '172.20.0.1', '100.64.0.1']) {
      expect(bogusIp(ip, true)).toBe(true);
      // Servidor trocado em Ajustes pode ficar na rede interna.
      expect(bogusIp(ip, false)).toBe(false);
    }
    for (const ip of ['147.182.211.163', '172.15.0.1', '100.128.0.1', '2604:a880::1']) expect(bogusIp(ip, true)).toBe(false);
  });
});

describe('envio grande', () => {
  const upload = (d: { steps: Step[] }) => d.steps.find((s) => s.id === 'upload')!;
  const [SMALL, MID, BIG] = UPLOAD_SIZES as [number, number, number];

  it('os três tamanhos: abaixo de 1 MB, o de um registro com fotos e folga acima', () => {
    expect(UPLOAD_SIZES.map(fmtSize)).toEqual(['300 KB', '1,5 MB', '4 MB']);
    expect(SMALL).toBeLessThan(1024 * 1024);
    expect(MID).toBeGreaterThan(1024 * 1024);
  });

  it('tudo certo: os três envios chegam à API (HTTP 422, nada gravado) e o passo é o 9', async () => {
    const d = await run('ok');
    const s = upload(d);
    expect(s).toMatchObject({ n: 9, status: 'ok', summary: 'O servidor recebe envio grande: até 4 MB passou.' });
    expect(d.facts.upload!.tries.map((t) => [t.bytes, t.outcome, t.call.status])).toEqual([[SMALL, 'reached', 422], [MID, 'reached', 422], [BIG, 'reached', 422]]);
    const text = s.detail.join('\n');
    expect(text).toContain('rota: POST https://transppass.online/api/fuel/sync/records');
    expect(text).toContain('nada é gravado');
    expect(text).toMatch(/300 KB: HTTP 422 em .+ · chegou à API/);
    expect(d.verdict.code).toBe('ok');
  });

  it('HTTP 413 acima de 1 MB: "O servidor recusa envios grandes", certo até 300 KB, recusado a partir de 1,5 MB', async () => {
    const d = await run('envio-grande');
    expect(statusOf(d.steps)).toMatchObject({ server: 'ok', app: 'ok', upload: 'fail', clock: 'ok' });
    expect(upload(d).summary).toBe('Envio de até 300 KB passa; o de 1,5 MB é recusado pelo servidor (HTTP 413).');
    expect(d.verdict).toMatchObject({ code: 'upload-refused', tone: 'attention', title: 'O servidor recusa envios grandes' });
    expect(d.verdict.what).toContain('um envio de 300 KB passa');
    expect(d.verdict.what).toContain('um envio de 1,5 MB é recusado (HTTP 413)');
    // O que fazer: avisar o PCM da garagem, e não mexer no aparelho nem na rede.
    expect(d.verdict.todo.join(' ')).toMatch(/PCM da garagem/);
    expect(d.verdict.todo.join(' ')).not.toMatch(/suporte|sobem|tente de novo/i);
    expect(d.verdict.todo.join(' ')).toMatch(/o ajuste é no servidor/);
    expect(d.verdict.todo.join(' ')).not.toMatch(/roteador|outra rede|Restringir|DNS/);
    // O maior não é enviado: o anterior já não passou.
    expect(d.facts.upload!.tries.map((t) => t.bytes)).toEqual([SMALL, MID]);
    const text = upload(d).detail.join('\n');
    expect(text).toMatch(/1,5 MB: HTTP 413 em 640 ms · RECUSADO pelo tamanho/);
    expect(text).toContain('4 MB: não enviado');
    // Vai para o relatório.
    expect(d.report).toContain('VEREDITO: O servidor recusa envios grandes [upload-refused]');
    expect(d.report).toMatch(/9\. Envio grande · FALHOU/);
    expect(d.report).toContain('1,5 MB: HTTP 413 em 640 ms · RECUSADO pelo tamanho');
  });

  it('conexão cortada no meio do envio (o caso do tablet): repete o tamanho; cortado nas duas, com o menor passando, é o mesmo veredito, com o erro cru', async () => {
    const d = await run('envio-cortado');
    expect(d.verdict.code).toBe('upload-refused');
    expect(d.verdict.what).toContain('um envio de 300 KB passa');
    expect(d.verdict.what).toContain('(conexão cortada no meio do envio, nas duas tentativas)');
    // As duas tentativas ficam no detalhe; o maior não é enviado.
    expect(d.facts.upload!.tries.map((t) => [t.bytes, t.outcome, !!t.again])).toEqual([[SMALL, 'reached', false], [MID, 'cut', false], [MID, 'cut', true]]);
    const text = upload(d).detail.join('\n');
    expect(text).toContain('1,5 MB: SocketException: Connection reset (1,1 s) · conexão cortada no meio do envio');
    expect(text).toContain('1,5 MB, 2ª tentativa: SocketException: Connection reset (1,1 s) · conexão cortada no meio do envio: RECUSADO pelo tamanho');
    expect(upload(d)).toMatchObject({ status: 'fail', summary: 'Envio de até 300 KB passa; o de 1,5 MB é recusado pelo servidor (conexão cortada no meio do envio, nas duas tentativas).' });
  });

  it('rede que oscila: cortou uma vez e passou na repetição: atenção "conexão instável", sem acusar o servidor', async () => {
    const d = await run('envio-instavel');
    expect(d.facts.upload!.tries.map((t) => [t.bytes, t.outcome, !!t.again])).toEqual([[SMALL, 'reached', false], [MID, 'cut', false], [MID, 'reached', true], [BIG, 'reached', false]]);
    expect(upload(d)).toMatchObject({ status: 'warn', summary: 'O envio de 1,5 MB teve a conexão cortada uma vez e passou na segunda tentativa: conexão instável.' });
    expect(d.verdict).toMatchObject({ code: 'upload-unstable', tone: 'attention', title: 'Conexão instável no envio grande' });
    expect(d.verdict.what).toContain('só passou na segunda tentativa');
    expect(d.verdict.todo.join(' ')).not.toMatch(/Não mexa no Wi-Fi/);
    expect(d.verdict.todo.join(' ')).toMatch(/roteador|rede/);
    expect(d.report).toContain('[upload-unstable]');
    expect(d.report).toContain('1,5 MB, 2ª tentativa: HTTP 422');
    expect(d.report).not.toContain('RECUSADO');
  });

  it('cortado já no menor tamanho, nas duas tentativas, sem nenhum passar: não dá para culpar o tamanho', async () => {
    const sent = vi.fn(async () => ({ ok: false, ms: 900, error: 'SocketException: Connection reset' }));
    const d = await run('ok', { upload: sent });
    expect(sent).toHaveBeenCalledTimes(2);
    expect(d.verdict.code).toBe('upload-unstable');
    expect(d.verdict.what).toContain('nas duas tentativas, sem nenhum envio menor ter passado');
    expect(upload(d).status).toBe('warn');
    expect(upload(d).detail.join('\n')).not.toContain('RECUSADO');
  });

  it('cortado uma vez e, na repetição, HTTP 413: aí o servidor respondeu, e é recusa', async () => {
    let n = 0;
    const d = await run('ok', { upload: async (bytes) => (bytes < 1024 * 1024 ? { ok: true, status: 422, ms: 300 } : n++ === 0 ? { ok: false, ms: 900, error: 'SocketException: Connection reset' } : { ok: true, status: 413, ms: 200 }) });
    expect(d.verdict.code).toBe('upload-refused');
    expect(d.verdict.what).toContain('(HTTP 413)');
  });

  it('servidor com erro (HTTP 502) no passo 8: o passo 9 não diz "sem resposta"', async () => {
    const d = await run('servidor');
    expect(upload(d)).toMatchObject({ status: 'unknown', summary: 'Não rodou: o servidor respondeu com erro ao aplicativo (passo 8).' });
  });

  it('o menor já é recusado: não há "certo até"', async () => {
    const d = await run('ok', { upload: async () => ({ ok: true, status: 413, ms: 90 }) });
    expect(upload(d).summary).toBe('O servidor recusa o envio de 300 KB (HTTP 413).');
    expect(d.verdict.code).toBe('upload-refused');
    expect(d.verdict.what).not.toContain('passa.');
  });

  it('o que cada resposta quer dizer', () => {
    expect(uploadOutcome({ ok: true, status: 422, ms: 1 })).toBe('reached');
    expect(uploadOutcome({ ok: true, status: 401, ms: 1 })).toBe('reached');
    expect(uploadOutcome({ ok: true, status: 413, ms: 1 })).toBe('refused');
    expect(uploadOutcome({ ok: true, status: 502, ms: 1 })).toBe('error');
    expect(uploadOutcome({ ok: false, ms: 1, error: 'SocketException: Connection reset' })).toBe('cut');
    expect(uploadOutcome({ ok: false, ms: 1, error: 'SocketException: Broken pipe' })).toBe('cut');
    expect(uploadOutcome({ ok: false, ms: 1, error: 'SocketTimeoutException: timeout' })).toBe('slow');
    expect(uploadOutcome({ ok: false, ms: 1, error: 'sem resposta em 45 s' })).toBe('slow');
    expect(uploadOutcome({ ok: false, ms: 1, error: 'ConnectException: Failed to connect to transppass.online/147.182.211.163:443' })).toBe('failed');
    expect(uploadOutcome({ ok: false, ms: 1, error: 'UnknownHostException: Unable to resolve host' })).toBe('failed');
  });

  it('rede lenta: o envio que não termina é atenção, não "o servidor recusa"', async () => {
    const d = await run('ok', { upload: async (bytes) => (bytes > 2_000_000 ? { ok: false, ms: 45_000, error: 'sem resposta em 45 s' } : { ok: true, status: 422, ms: 900 }) });
    expect(upload(d)).toMatchObject({ status: 'warn', summary: 'Envio de até 1,5 MB passa; o de 4 MB não terminou a tempo: a rede é lenta para envio grande.' });
    expect(d.verdict.code).toBe('ok');
    expect(d.verdict.what).toContain('O envio de teste de 4 MB não terminou a tempo');
  });

  it('servidor sem resposta ao aplicativo: o envio de teste nem roda', async () => {
    const sent = vi.fn(async () => ({ ok: true, status: 422, ms: 1 }));
    const d = await run('porta', { upload: sent });
    expect(sent).not.toHaveBeenCalled();
    expect(upload(d)).toMatchObject({ status: 'unknown', summary: 'Não rodou: sem resposta do servidor ao aplicativo (passo 8).' });
    expect(d.verdict.code).toBe('port-blocked');
  });

  it('aparelho sem o envio de teste: não conclusivo, e o resto vale', async () => {
    const probes = { ...simulatedProbes('ok', { now: () => NOW }) };
    delete probes.upload;
    const d = await runDiagnosis(probes, OPTIONS);
    expect(upload(d).status).toBe('unknown');
    expect(d.verdict.code).toBe('ok');
  });

  it('dados móveis: o passo espera a confirmação e avisa quanto gasta; nada é enviado antes', async () => {
    const probes = simulatedProbes('dados-moveis', { now: () => NOW });
    const sent = vi.fn(probes.upload!);
    const d = await runDiagnosis({ ...probes, upload: sent }, OPTIONS);
    expect(sent).not.toHaveBeenCalled();
    expect(upload(d)).toMatchObject({ status: 'held', summary: 'Em dados móveis, este teste só roda com a sua confirmação: usa cerca de 6 MB de dados.' });
    expect(d.facts.upload).toEqual({ tries: [], held: true });
    expect(d.verdict.code).toBe('ok');
    // O resultado não esconde o teste que falta: está no título, no texto e é o primeiro item do que fazer.
    expect(d.verdict.title).toBe('Conexão funcionando, falta um teste');
    expect(d.verdict.what).toContain('Falta o teste de envio grande: em dados móveis ele espera a sua confirmação.');
    expect(d.verdict.todo[0]).toBe('Toque em Testar envio grande: é o teste que mostra se um abastecimento com fotos é enviado. Usa cerca de 6 MB de dados.');
    expect(d.report).not.toMatch(/dados medidos/);
    expect(d.report).toMatch(/9\. Envio grande · NÃO RODOU/);

    // A pessoa confirmou: só esse passo roda, e o veredito e o relatório são refeitos.
    const seen: string[] = [];
    const after = await runUploadStep(d, { ...probes, upload: sent }, OPTIONS, (steps) => seen.push(steps.find((s) => s.id === 'upload')!.status));
    expect(sent).toHaveBeenCalledTimes(3);
    expect(seen[0]).toBe('running');
    expect(upload(after).status).toBe('ok');
    expect(after.facts.upload!.held).toBeUndefined();
    expect(after.verdict.title).toBe('Conexão funcionando');
    expect(after.report).toMatch(/9\. Envio grande · CERTO/);
    // Os outros passos não rodam de novo nem mudam.
    expect(after.steps.filter((s) => s.id !== 'upload')).toEqual(d.steps.filter((s) => s.id !== 'upload'));
    // O diagnóstico de antes fica como estava.
    expect(upload(d).status).toBe('held');
  });

  it('dados móveis com o servidor recusando: a confirmação leva ao veredito certo', async () => {
    const probes = { ...simulatedProbes('dados-moveis', { now: () => NOW }), upload: async (bytes: number) => ({ ok: true, status: bytes > 1024 * 1024 ? 413 : 422, ms: 500 }) };
    const d = await runDiagnosis(probes, OPTIONS);
    expect(d.verdict.code).toBe('ok');
    expect((await runUploadStep(d, probes, OPTIONS)).verdict.code).toBe('upload-refused');
  });

  it('opção "sempre": roda mesmo em rede medida; "nunca": não roda', async () => {
    const probes = simulatedProbes('dados-moveis', { now: () => NOW });
    expect(upload(await runDiagnosis(probes, { ...OPTIONS, upload: 'always' })).status).toBe('ok');
    expect(upload(await runDiagnosis(probes, { ...OPTIONS, upload: 'never' })).status).toBe('unknown');
  });

  it('rede medida: o que o Android diz vale; sem ele, o tipo de rede que o aplicativo vê', () => {
    expect(meteredNetwork({ network: { activeMetered: true } })).toBe(true);
    expect(meteredNetwork({ network: { active: { metered: true } } })).toBe(true);
    expect(meteredNetwork({ network: { activeMetered: false, active: { metered: false } }, appView: { type: 'cellular' } })).toBe(false);
    expect(meteredNetwork({ appView: { type: 'cellular' } })).toBe(true);
    expect(meteredNetwork({ appView: { type: 'wifi' } })).toBe(false);
    expect(meteredNetwork({})).toBe(false);
  });
});
