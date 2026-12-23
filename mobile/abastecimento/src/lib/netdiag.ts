/**
 * Ponte do diagnóstico de conexão com o aparelho.
 *
 * No Android, as verificações saem pelo plugin nativo NetDiag (NetDiagPlugin.java): rede segundo
 * o Android, DNS, porta, conexão segura e chamada HTTP. O caminho do aplicativo é testado aqui,
 * do mesmo jeito que o src/lib/api.ts chama o servidor: o plugin CapacitorHttp direto e o `fetch`
 * (que o Capacitor troca pelo CapacitorHttp), mais o `fetch` original do WebView.
 *
 * No navegador, em desenvolvimento (npm run dev), o plugin não existe: as sondas são simuladas
 * (src/lib/netdiag-sim.ts), no cenário "ok" ou no que a página pedir com `?diag=<cenário>`. O
 * simulador é carregado sob demanda e só em desenvolvimento: não entra no pacote do APK.
 *
 * Nenhuma chamada daqui leva login nem token. Só o passo "Envio grande" manda corpo: enchimento que
 * a API rejeita com HTTP 422, sem gravar nada (ver `uploadProbe` em src/lib/api.ts).
 */
import { Capacitor, CapacitorHttp, registerPlugin } from '@capacitor/core';
import { DEFAULT_SERVER, PING_PATH, RECORDS_PATH, currentServer, deviceNetwork, lastCall, uploadProbe } from './api';
import { scrub, type AppCall, type AppView, type DeviceInfo, type HttpResult, type NetworkInfo, type Options, type Probes, type ResolveResult, type TcpResult, type TlsResult } from './diagnosis';
import { explain, rawError } from './link';

interface NetDiagPlugin {
  device(): Promise<DeviceInfo>;
  network(): Promise<NetworkInfo>;
  resolve(o: { host: string; timeoutMs?: number }): Promise<ResolveResult>;
  tcp(o: { ip: string; port: number; timeoutMs?: number }): Promise<TcpResult>;
  tls(o: { host: string; ip?: string; port?: number; timeoutMs?: number }): Promise<TlsResult>;
  http(o: { url: string; timeoutMs?: number }): Promise<HttpResult>;
  plainHttp(o: { host: string; path?: string; port?: number; timeoutMs?: number }): Promise<HttpResult>;
  share(o: { text: string; title?: string }): Promise<void>;
  copy(o: { text: string }): Promise<void>;
}

const NetDiag = registerPlugin<NetDiagPlugin>('NetDiag');

const REPORT_TITLE = 'Diagnóstico de conexão · Abastecimento';

/** O número (IP) do servidor de produção: com ele o diagnóstico testa o caminho mesmo quando o nome não resolve. Se o servidor mudar de máquina, troque aqui. */
const PRODUCTION = { host: 'transppass.online', ip: '147.182.211.163' };

/** O mesmo prazo total que o plugin nativo dá à chamada do Android (conexão + leitura + folga): a diferença entre os dois caminhos não pode ser de paciência. */
const budget = (timeoutMs: number) => 2 * timeoutMs + 3000;

/**
 * O que o próprio aplicativo vê: o sinal de rede que decide o selo "Sem internet" (só é verdadeiro
 * com a internet confirmada pelo Android) e a última chamada que ele fez ao servidor, com o erro cru.
 * As chamadas do diagnóstico não passam pelo api.ts: este retrato é o de antes do teste.
 */
async function appView(): Promise<AppView> {
  const net = await deviceNetwork();
  const call = lastCall();
  return {
    connected: net.connected,
    type: net.type,
    last: call
      ? {
          at: call.at,
          url: call.url,
          ok: call.ok,
          ...(call.status != null ? { status: call.status } : {}),
          ...(call.ms != null ? { ms: call.ms } : {}),
          ...(call.failure ? { reason: explain(call.failure, currentServer()).reason, raw: scrub(call.failure.raw) } : {}),
        }
      : null,
  };
}

/** Uma chamada do aplicativo com prazo próprio: a que não volta vira falha, não fica pendurada. */
async function timed(timeoutMs: number, call: (signal: AbortSignal) => Promise<Omit<AppCall, 'ms'>>): Promise<AppCall> {
  const started = Date.now();
  const ctrl = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      call(ctrl.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          ctrl.abort();
          reject(new Error(`sem resposta em ${Math.round(timeoutMs / 1000)} s`));
        }, timeoutMs);
      }),
    ]);
    return { ...result, ms: Date.now() - started };
  } catch (err) {
    return { ok: false, ms: Date.now() - started, error: rawError(err) };
  } finally {
    clearTimeout(timer);
  }
}

/** O cabeçalho Date, com a hora do aparelho no instante da resposta, para o passo do relógio. */
function dated(date: string | null | undefined): Pick<AppCall, 'date' | 'dateMs' | 'deviceNowMs'> {
  if (!date) return {};
  const ms = Date.parse(date);
  return Number.isFinite(ms) ? { date, dateMs: ms, deviceNowMs: Date.now() } : { date };
}

type AnyFetch = (input: string, init?: RequestInit) => Promise<Response>;

const nativeProbes: Probes = {
  device: () => NetDiag.device(),
  network: () => NetDiag.network(),
  resolve: (host, timeoutMs) => NetDiag.resolve({ host, timeoutMs }),
  tcp: (ip, port, timeoutMs) => NetDiag.tcp({ ip, port, timeoutMs }),
  tls: (host, ip, port, timeoutMs) => NetDiag.tls({ host, port, timeoutMs, ...(ip ? { ip } : {}) }),
  http: (url, timeoutMs) => NetDiag.http({ url, timeoutMs }),
  plainHttp: (host, path, timeoutMs) => NetDiag.plainHttp({ host, path, timeoutMs }),

  // Igual ao `ping` e ao `send` do api.ts: o plugin direto, com os prazos de conexão e de leitura.
  appPlugin: (url, timeoutMs) =>
    timed(budget(timeoutMs), async () => {
      const r = await CapacitorHttp.request({ url, method: 'GET', headers: { Accept: 'application/json' }, connectTimeout: timeoutMs, readTimeout: timeoutMs });
      const headers = (r.headers ?? {}) as Record<string, string>;
      return { ok: true, status: r.status, ...dated(headers.Date ?? headers.date) };
    }),

  // Igual ao GET do api.ts: o `fetch` da página, que no Android já é o do CapacitorHttp.
  appFetch: (url, timeoutMs) =>
    timed(budget(timeoutMs), async (signal) => {
      const r = await fetch(url, { headers: { Accept: 'application/json' }, signal });
      return { ok: true, status: r.status, ...dated(r.headers.get('date')) };
    }),

  // O `fetch` original do WebView, que o Capacitor guarda ao trocar o da página. Entre origens o
  // WebView não deixa ler a resposta ("no-cors"): chegar a resposta já prova que a rede respondeu.
  webFetch: async (url, timeoutMs) => {
    const original = (globalThis as { CapacitorWebFetch?: AnyFetch }).CapacitorWebFetch;
    if (typeof original !== 'function') return null;
    return timed(timeoutMs, async (signal) => {
      const r = await original(url, { mode: 'no-cors', cache: 'no-store', signal });
      return r.type === 'opaque' ? { ok: true, opaque: true } : { ok: true, status: r.status };
    });
  },

  // O envio de teste, pelo mesmo `send` do api.ts que leva o abastecimento de verdade.
  upload: (bytes, timeoutMs) =>
    timed(2 * timeoutMs + 8000, async () => {
      const r = await uploadProbe(bytes, timeoutMs);
      return { ok: true, status: r.status };
    }),

  appView,
};

/** O cenário simulado pedido pela página (`?diag=dns`). */
function askedScenario(): string | null {
  try {
    return new URLSearchParams(globalThis.location?.search ?? '').get('diag');
  } catch {
    return null;
  }
}

/** As sondas simuladas, carregadas só quando a primeira é chamada (e só em desenvolvimento). */
function simulated(): Probes {
  let loaded: Promise<Probes> | null = null;
  const get = () =>
    (loaded ??= import('./netdiag-sim').then((m) => {
      const asked = askedScenario();
      return m.simulatedProbes(m.isSimScenario(asked) ? asked : 'ok', { delayMs: 320 });
    }));
  const names: (keyof Probes)[] = ['device', 'network', 'resolve', 'tcp', 'tls', 'http', 'plainHttp', 'appPlugin', 'appFetch', 'webFetch', 'appView', 'upload'];
  const lazy = (name: keyof Probes) => async (...args: unknown[]) => ((await get())[name] as (...a: unknown[]) => unknown)(...args);
  return Object.fromEntries(names.map((name) => [name, lazy(name)])) as unknown as Probes;
}

/** As sondas do diagnóstico: as do aparelho no Android; no navegador, em desenvolvimento, as simuladas. */
export function diagnosisProbes(): Probes {
  if (Capacitor.isNativePlatform() || !import.meta.env.DEV) return nativeProbes;
  return simulated();
}

/** O servidor configurado em Ajustes e a rota de leitura sem login que o teste de conexão já usa. */
export function diagnosisOptions(): Options {
  return {
    server: Capacitor.isNativePlatform() ? currentServer() : DEFAULT_SERVER,
    pingPath: PING_PATH,
    uploadPath: RECORDS_PATH,
    appVersion: __APP_VERSION__,
    defaultServer: DEFAULT_SERVER,
    ...(DEFAULT_SERVER.includes(`//${PRODUCTION.host}`) ? { knownIp: PRODUCTION.ip } : {}),
  };
}

/** Copia o relatório. Devolve se copiou. */
export async function copyReport(text: string): Promise<boolean> {
  try {
    if (Capacitor.isNativePlatform()) {
      await NetDiag.copy({ text });
      return true;
    }
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // tenta o jeito antigo, abaixo
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const done = document.execCommand('copy');
    area.remove();
    return done;
  } catch {
    return false;
  }
}

/** Abre o compartilhamento do Android (WhatsApp, e-mail) com o relatório. Devolve se abriu. */
export async function shareReport(text: string): Promise<boolean> {
  try {
    if (Capacitor.isNativePlatform()) {
      await NetDiag.share({ text, title: REPORT_TITLE });
      return true;
    }
    if (typeof navigator.share === 'function') {
      await navigator.share({ title: REPORT_TITLE, text });
      return true;
    }
  } catch {
    // a pessoa fechou a folha, ou o aparelho não tem com quem compartilhar
  }
  return false;
}
