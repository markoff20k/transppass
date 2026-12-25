/**
 * Diagnóstico de conexão: a sequência de verificações, o veredito e o relatório.
 *
 * Este arquivo é puro: não toca em rede, em armazenamento nem no Capacitor. Quem faz as
 * verificações de verdade é quem entrega as sondas (`Probes`): no aparelho, o plugin nativo
 * NetDiag e as chamadas do próprio aplicativo (src/lib/netdiag.ts); nos testes e no navegador,
 * os cenários simulados (src/lib/netdiag-sim.ts).
 *
 *   runDiagnosis(sondas, opções, aCadaPasso)  roda os 10 passos, na ordem, e devolve tudo.
 *   runUploadStep(diagnóstico, sondas, opções) roda só o "Envio grande", quando ele esperou a confirmação.
 *   verdict(fatos)                            as regras: dos resultados crus ao que dizer à pessoa.
 *   buildReport(diagnóstico)                  o texto para copiar ou compartilhar, sem nenhum segredo.
 *
 * Um passo que falha não impede os seguintes, a não ser quando o seguinte depende dele (sem
 * endereço IP não há porta para testar; sem porta aberta não há conexão segura para negociar).
 * No fim, só a causa fica como "Falhou": o passo que falha por causa de outro vira "Consequência".
 */

// ---------------------------------------------------------------------------
// O que as sondas devolvem (os mesmos nomes do NetDiagPlugin.java)

/** A falha como o Android a descreve. */
export interface Failed {
  ok?: boolean;
  /** Classe da exceção Java ("UnknownHostException", "SSLHandshakeException", "Timeout"). */
  errorClass?: string;
  error?: string;
  causes?: string[];
  /** Código do sistema, quando há ("ECONNREFUSED", "EPERM", "ENETUNREACH"). */
  errno?: string;
  ms?: number;
}

export interface DeviceInfo extends Failed {
  manufacturer?: string;
  brand?: string;
  model?: string;
  device?: string;
  androidRelease?: string;
  sdkInt?: number;
  securityPatch?: string;
  buildDisplay?: string;
  /** Versão do sistema do fabricante (HyperOS, MIUI). */
  vendorOs?: string;
  vendorBuild?: string;
  webViewPackage?: string;
  webViewVersion?: string;
  webViewError?: string;
  appPackage?: string;
  appVersion?: string;
  appVersionCode?: number;
  appError?: string;
  nowMs?: number;
  timeZone?: string;
  utcOffsetMinutes?: number;
  /** 1 = data e hora automáticas; 0 = acertadas à mão; -1 = o aparelho não disse. */
  autoTime?: number;
  autoTimeZone?: number;
}

export interface NetworkDesc {
  id?: string;
  transports?: string[];
  internet?: boolean;
  /** O Android conseguiu sair para a internet por esta rede. */
  validated?: boolean;
  captivePortal?: boolean;
  metered?: boolean;
  restricted?: boolean;
  vpn?: boolean;
  suspended?: boolean;
  foreground?: boolean;
  downKbps?: number;
  upKbps?: number;
  interface?: string;
  dns?: string[];
  addresses?: string[];
  privateDnsActive?: boolean;
  privateDnsServer?: string;
  proxy?: string;
  mtu?: number;
}

export interface NetworkInfo extends Failed {
  hasActive?: boolean;
  active?: NetworkDesc;
  /** A rede como ESTE aplicativo a vê: BLOCKED é o sistema cortando a rede dele. */
  activeInfo?: { type?: string; state?: string; detailedState?: string; connected?: boolean };
  activeInfoError?: string;
  all?: NetworkDesc[];
  allError?: string;
  activeMetered?: boolean;
  /** disabled = sem restrição; whitelisted = economia de dados ligada, aplicativo liberado; enabled = restrito em segundo plano. */
  restrictBackground?: 'disabled' | 'whitelisted' | 'enabled';
  dataSaver?: boolean;
  defaultProxy?: string;
  systemProxy?: string;
  privateDnsMode?: string;
  privateDnsSpecifier?: string;
  airplaneMode?: boolean;
  powerSave?: boolean;
  ignoringBatteryOptimizations?: boolean;
  deviceIdle?: boolean;
  backgroundRestricted?: boolean;
}

export interface ResolveResult extends Failed {
  host?: string;
  addresses?: { ip: string; v6?: boolean }[];
}

export interface TcpResult extends Failed {
  ip?: string;
  port?: number;
  local?: string;
}

export interface CertInfo {
  subject: string;
  issuer: string;
  notBeforeMs: number;
  notAfterMs: number;
  serial?: string;
  signature?: string;
  key?: string;
  selfSigned?: boolean;
  sha256?: string;
  names?: string[];
}

export interface TrustStore {
  system?: number;
  /** Autoridades que alguém instalou no aparelho (empresa, antivírus). */
  user?: number;
  userCas?: string[];
  isrgRootX1?: boolean;
  isrgRootX2?: boolean;
  rootYE?: boolean;
  error?: string;
}

export interface TlsResult extends Failed {
  host?: string;
  port?: number;
  ip?: string;
  deviceNowMs?: number;
  store?: TrustStore;
  /** Protocolo e cifra: só quando o Android confiou e o aperto de mãos de verdade terminou. */
  protocol?: string;
  cipher?: string;
  hostnameOk?: boolean;
  hostnameError?: string;
  /** A cadeia que o servidor (ou a rede) entregou, do certificado do endereço para cima. */
  chain?: CertInfo[];
  /** O validador do Android (o mesmo das chamadas do aplicativo) aceitou a cadeia. */
  trusted?: boolean;
  trustedPath?: string[];
  trustErrorClass?: string;
  trustError?: string;
  trustCauses?: string[];
}

export interface HttpResult extends Failed {
  url?: string;
  status?: number;
  statusLine?: string;
  deviceNowMs?: number;
  /** Cabeçalho Date, como veio. */
  date?: string;
  dateMs?: number;
  server?: string;
  via?: string;
  location?: string;
  usingProxy?: boolean;
}

/** Uma chamada feita pelo caminho do aplicativo (plugin CapacitorHttp, fetch trocado, fetch do WebView). */
export interface AppCall {
  ok: boolean;
  status?: number;
  ms: number;
  /** Texto cru do erro. */
  error?: string;
  date?: string;
  dateMs?: number;
  deviceNowMs?: number;
  /** Resposta que o WebView não deixa ler (chamada entre origens): prova que a rede respondeu, sem o código. */
  opaque?: boolean;
}

/** O que o próprio aplicativo vê, e que decide o selo "Sem internet" / "Sem resposta do servidor". */
export interface AppView {
  /** O sinal de rede que o aplicativo usa: só é verdadeiro com internet confirmada pelo Android. */
  connected?: boolean;
  type?: string;
  /** A última chamada que o aplicativo fez ao servidor, antes do diagnóstico. */
  last?: {
    at: number;
    url: string;
    ok: boolean;
    status?: number;
    ms?: number;
    /** O motivo da falha em palavras ("endereço não encontrado"). */
    reason?: string;
    /** O texto cru do erro. */
    raw?: string;
  } | null;
}

export interface Probes {
  device(): Promise<DeviceInfo>;
  network(): Promise<NetworkInfo>;
  resolve(host: string, timeoutMs: number): Promise<ResolveResult>;
  tcp(ip: string, port: number, timeoutMs: number): Promise<TcpResult>;
  tls(host: string, ip: string | undefined, port: number, timeoutMs: number): Promise<TlsResult>;
  /** GET pelo Android (HttpURLConnection), sem login. */
  http(url: string, timeoutMs: number): Promise<HttpResult>;
  /** GET por HTTP simples, porta 80, escrito direto no soquete. */
  plainHttp(host: string, path: string, timeoutMs: number): Promise<HttpResult>;
  /** O plugin CapacitorHttp chamado direto, como o aplicativo faz em POST, PATCH e no teste de conexão. */
  appPlugin(url: string, timeoutMs: number): Promise<AppCall>;
  /** O `fetch` do aplicativo (no Android, trocado pelo CapacitorHttp), como o aplicativo faz em GET. */
  appFetch(url: string, timeoutMs: number): Promise<AppCall>;
  /** O `fetch` original do WebView; nulo quando não há como chamá-lo. */
  webFetch(url: string, timeoutMs: number): Promise<AppCall | null>;
  /** A rede e a última chamada como o aplicativo as vê. */
  appView?(): Promise<AppView>;
  /**
   * Envio de teste: um POST de `bytes` bytes pelo mesmo caminho do envio de um abastecimento, para a
   * rota dos abastecimentos, com um corpo de enchimento que a API rejeita (HTTP 422) sem gravar nada.
   */
  upload?(bytes: number, timeoutMs: number): Promise<AppCall>;
}

/** O que deu um envio de teste: chegou à API, foi recusado pelo tamanho (413 ou conexão cortada), demorou demais, erro do servidor ou outra falha. */
export type UploadOutcome = 'reached' | 'refused' | 'cut' | 'slow' | 'error' | 'failed';
export interface UploadTry {
  bytes: number;
  outcome: UploadOutcome;
  call: AppCall;
  /** A segunda tentativa do mesmo tamanho: só existe quando a primeira teve a conexão cortada. */
  again?: boolean;
}

// ---------------------------------------------------------------------------
// Passos, fatos e veredito

export type StepId = 'device' | 'network' | 'internet' | 'dns' | 'tcp' | 'tls' | 'server' | 'app' | 'upload' | 'clock';
/** ok = certo; warn = certo com ressalva; fail = falhou (a causa); effect = falhou por causa de outro passo; unknown = não conclusivo; held = não rodou, espera a confirmação da pessoa. */
export type StepStatus = 'pending' | 'running' | 'ok' | 'warn' | 'fail' | 'effect' | 'unknown' | 'held';

export interface Step {
  id: StepId;
  n: number;
  title: string;
  status: StepStatus;
  /** Uma frase para quem lê a tela. */
  summary: string;
  ms?: number;
  /** Valores crus, uma linha cada ("chave: valor"), para o técnico. */
  detail: string[];
}

export const STEP_TITLES: Record<StepId, string> = {
  device: 'Aparelho e aplicativo',
  network: 'Rede do aparelho',
  internet: 'Internet',
  dns: 'Endereço do servidor',
  tcp: 'Porta do servidor',
  tls: 'Conexão segura',
  server: 'Servidor, pelo Android',
  app: 'Servidor, pelo aplicativo',
  upload: 'Envio grande',
  clock: 'Relógio',
};
export const STEP_ORDER: StepId[] = ['device', 'network', 'internet', 'dns', 'tcp', 'tls', 'server', 'app', 'upload', 'clock'];

export const STATUS_TEXT: Record<StepStatus, string> = {
  pending: 'Aguardando',
  running: 'Verificando',
  ok: 'Certo',
  warn: 'Atenção',
  fail: 'Falhou',
  effect: 'Consequência',
  unknown: 'Não conclusivo',
  held: 'Não rodou',
};

/** Tudo o que as sondas devolveram, para as regras do veredito. Campo ausente = verificação que não rodou. */
export interface Facts {
  host: string;
  port: number;
  secure: boolean;
  /** O servidor testado é o nosso de produção (falso quando o endereço foi trocado em Ajustes). Ausente vale como verdadeiro. */
  ours?: boolean;
  device?: DeviceInfo;
  network?: NetworkInfo;
  appView?: AppView;
  internet?: { https?: HttpResult; plain?: HttpResult };
  /** Conexão direta a endereços numéricos conhecidos (sem depender de nome): só quando o endereço de teste não respondeu. */
  literal?: TcpResult[];
  dns?: ResolveResult;
  /** Outro endereço resolvido para comparar, só quando o do servidor falha. */
  neutralDns?: ResolveResult;
  /** O servidor pelo número conhecido, sem depender do nome: só quando o nome falha. */
  direct?: { ip: string; tcp?: TcpResult; tls?: TlsResult };
  tcp?: TcpResult[];
  tls?: TlsResult;
  nativeHttp?: HttpResult;
  app?: {
    plugin?: AppCall;
    fetch?: AppCall;
    web?: AppCall | null;
    /** A primeira tentativa que falhou, quando houve segunda. */
    first?: { plugin?: AppCall; fetch?: AppCall };
  };
  /** Os envios de teste, do menor para o maior. `held`: não rodou, a rede é medida e a pessoa ainda não confirmou. */
  upload?: { tries: UploadTry[]; held?: boolean };
  /** Hora do aparelho menos a hora de fora (positivo = aparelho adiantado). */
  clock?: { skewMs: number; source: string };
}

export type VerdictCode =
  | 'ok'
  | 'net-unconfirmed'
  | 'no-network'
  | 'app-blocked'
  | 'captive-portal'
  | 'no-internet'
  | 'dns-broken'
  | 'dns-ours'
  | 'port-blocked'
  | 'server-down'
  | 'tls-blocked'
  | 'cert-clock'
  | 'cert-replaced'
  | 'root-unknown'
  | 'cert-server'
  | 'server-error'
  | 'server-unreachable'
  | 'slow-link'
  | 'upload-refused'
  | 'upload-unstable'
  | 'app-fault'
  | 'inconclusive';

export interface Verdict {
  code: VerdictCode;
  /** ok = verde; attention = âmbar (há o que fazer); neutral = cinza (sem rede ou sem conclusão). */
  tone: 'ok' | 'attention' | 'neutral';
  title: string;
  /** O que está acontecendo. */
  what: string;
  /** O que fazer, uma frase por linha. */
  todo: string[];
}

export interface Diagnosis {
  startedAt: number;
  finishedAt: number;
  appVersion: string;
  server: string;
  steps: Step[];
  facts: Facts;
  verdict: Verdict;
  report: string;
}

export interface Options {
  /** Endereço da API configurado ("https://transppass.online/api"). */
  server: string;
  /** Rota de leitura, sem login, que não grava nada ("/auth/me"). */
  pingPath: string;
  appVersion: string;
  /** O endereço de produção: a regra "o certificado é da Let's Encrypt" só vale para ele. Sem isto, o servidor testado vale como o nosso. */
  defaultServer?: string;
  /** O número (IP) conhecido do servidor de produção, para testar o caminho quando o nome não resolve. */
  knownIp?: string;
  /**
   * O passo "Envio grande": `auto` (padrão) roda sozinho, menos em rede medida (dados móveis), onde
   * espera a confirmação da pessoa; `always` roda sempre; `never` não roda.
   */
  upload?: 'auto' | 'always' | 'never';
  /** A rota dos abastecimentos, para o relatório ("/fuel/sync/records"). */
  uploadPath?: string;
  now?: () => number;
}

/** Os tamanhos do envio de teste: abaixo do antigo limite do servidor (1 MB), o de um registro com fotos e folga acima dele. */
export const UPLOAD_SIZES = [300 * 1024, 1536 * 1024, 4 * 1024 * 1024];
/** Quanto o passo "Envio grande" gasta de dados, para avisar antes: "cerca de 6 MB". */
export const UPLOAD_DATA_TEXT = `cerca de ${Math.round(UPLOAD_SIZES.reduce((a, b) => a + b, 0) / (1024 * 1024))} MB`;
/** Prazo de conexão e de leitura de cada envio de teste (o aplicativo ainda espera o dobro mais 5 s pelo corpo subir). */
const UPLOAD_TIMEOUT_MS = 20_000;

/** Endereço neutro e leve, que não é o nosso: responde 204, sem corpo. */
export const NEUTRAL_HOST = 'connectivitycheck.gstatic.com';
export const NEUTRAL_PATH = '/generate_204';
/** Endereços numéricos públicos e estáveis: abrir a porta 443 de um deles prova que há internet sem depender de nome. */
export const LITERAL_IPS = ['1.1.1.1', '8.8.8.8', '2606:4700:4700::1111'];

const CLOCK_WARN_MS = 2 * 60_000;
/** Acima disto, o relógio errado já é causa de certificado recusado. */
export const CLOCK_FAIL_MS = 5 * 60_000;
/** O aplicativo desiste de uma chamada em 10 s (src/lib/api.ts): resposta acima disto ele não vê. */
const APP_PATIENCE_MS = 10_000;

// ---------------------------------------------------------------------------
// Textos

const two = (n: number) => String(n).padStart(2, '0');
/** "23/12/2026 11:58:02", na hora do aparelho. */
export const stamp = (ms: number): string => {
  const d = new Date(ms);
  return `${two(d.getDate())}/${two(d.getMonth() + 1)}/${d.getFullYear()} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
};
/** "23/12/2026 às 11:58" */
const stampShort = (ms: number): string => {
  const [day, time] = stamp(ms).split(' ');
  return `${day} às ${time!.slice(0, 5)}`;
};
/** "23/12/2026 14:58:02 UTC": validade de certificado, igual em qualquer fuso. */
const stampUtc = (ms: number): string => {
  const d = new Date(ms);
  return `${two(d.getUTCDate())}/${two(d.getUTCMonth() + 1)}/${d.getUTCFullYear()} ${two(d.getUTCHours())}:${two(d.getUTCMinutes())}:${two(d.getUTCSeconds())} UTC`;
};
/** "148 ms" até um segundo; daí em diante, em segundos: "1,2 s", "10 s". */
export const fmtMs = (ms: number | undefined): string => {
  if (ms == null) return '';
  if (Math.abs(ms) < 1000) return `${Math.round(ms)} ms`;
  return `${(Math.round(ms / 100) / 10).toLocaleString('pt-BR', { maximumFractionDigits: 1 })} s`;
};
/** "300 KB", "1,5 MB", "4 MB". */
export const fmtSize = (bytes: number): string =>
  bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toLocaleString('pt-BR', { maximumFractionDigits: 1 })} MB` : `${Math.max(1, Math.round(bytes / 1024)).toLocaleString('pt-BR')} KB`;
const utcOffset = (minutes: number): string => `UTC${minutes < 0 ? '-' : '+'}${two(Math.floor(Math.abs(minutes) / 60))}:${two(Math.abs(minutes) % 60)}`;
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** "3 s", "4 min", "3 h 12 min", "12 dias", "7 meses", "5 anos". */
export function span(ms: number): string {
  const s = Math.round(Math.abs(ms) / 1000);
  if (s < 60) return `${s} s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 48) return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
  const days = Math.round(h / 24);
  if (days < 60) return `${days} dias`;
  if (days < 700) return plural(Math.round(days / 30.44), 'mês', 'meses');
  return plural(Math.round(days / 365.25), 'ano', 'anos');
}
const skewText = (skewMs: number): string => `${span(skewMs)} ${skewMs > 0 ? 'adiantado' : 'atrasado'}`;

/** O erro inteiro numa linha: classe, texto, código do sistema e a fila de causas. */
export function errorText(f: Failed | undefined): string {
  if (!f) return 'sem resultado';
  const head = [f.errorClass, f.error && f.error !== 'null' ? f.error : ''].filter(Boolean).join(': ') || 'falhou sem dizer o motivo';
  const errno = f.errno && !head.includes(f.errno) ? ` [${f.errno}]` : '';
  const causes = f.causes?.length ? ` <- ${f.causes.join(' <- ')}` : '';
  return `${head}${errno}${causes}`.slice(0, 600);
}

/** O nome comum de um titular ou emissor ("CN=YE1,O=Let's Encrypt,C=US" → "YE1"). */
export const commonName = (dn: string): string => /(?:^|,)\s*CN=((?:\\.|[^,])+)/i.exec(dn)?.[1]?.replace(/\\(.)/g, '$1') ?? dn;
/** A organização de um titular ou emissor ("Let's Encrypt"). */
export const organization = (dn: string): string => /(?:^|,)\s*O=((?:\\.|[^,])+)/i.exec(dn)?.[1]?.replace(/\\(.)/g, '$1') ?? '';
/** Quem assina os certificados do nosso servidor. */
export const isLetsEncrypt = (issuer: string): boolean => /let'?s encrypt|internet security research group|ISRG/i.test(issuer.replace(/\\/g, ''));

/** O endereço sem usuário, senha nem parâmetros: nada de segredo vai para a tela ou para o relatório. */
export function cleanUrl(url: string): string {
  return url
    .replace(/^(\w+:\/\/)[^/@]*@/, '$1')
    .replace(/[?#].*$/, '')
    .replace(/\/+$/, '');
}

/** Nada que pareça segredo sai no relatório nem na tela, mesmo que um erro o traga no texto. */
export const scrub = (line: string): string =>
  line
    .replace(/(bearer\s+)[\w.~+/=-]+/gi, '$1***')
    .replace(/((?:access|refresh)?_?token|senha|password|pin|authorization)(["']?\s*[:=]\s*["']?)[^\s"',;&]+/gi, '$1$2***')
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, '***@***');

export interface Target {
  secure: boolean;
  host: string;
  port: number;
  /** A rota de leitura sem login. */
  url: string;
}

/** Para onde o diagnóstico aponta: o servidor configurado. Nulo quando o endereço não é um endereço. */
export function target(server: string, pingPath: string): Target | null {
  const base = cleanUrl(server.trim());
  const m = /^(https?):\/\/(\[[^\]]+\]|[^/:]+)(?::(\d+))?(\/.*)?$/i.exec(base);
  if (!m) return null;
  const secure = m[1]!.toLowerCase() === 'https';
  return { secure, host: m[2]!.replace(/^\[|\]$/g, ''), port: m[3] ? Number(m[3]) : secure ? 443 : 80, url: `${base}${pingPath}` };
}

/**
 * Endereço que não leva a servidor nenhum: é o que um filtro de DNS devolve para um nome bloqueado
 * (0.0.0.0, ::, 127.0.0.1). Para o servidor de produção, que é público, endereço de rede interna
 * (10.x, 172.16 a 31, 192.168.x, 100.64 a 127, 169.254.x) também é falso.
 */
export function bogusIp(ip: string, publicExpected: boolean): boolean {
  const v = ip.toLowerCase();
  if (v === '::' || v === '::1' || /^0\./.test(v) || /^127\./.test(v)) return true;
  if (!publicExpected) return false;
  return /^10\./.test(v) || /^192\.168\./.test(v) || /^172\.(1[6-9]|2\d|3[01])\./.test(v) || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(v) || /^169\.254\./.test(v);
}

// ---------------------------------------------------------------------------
// Leitura dos fatos

const answered = (r: HttpResult | undefined): r is HttpResult & { status: number } => !!r && r.ok === true && typeof r.status === 'number';
const reached = (r: HttpResult | AppCall | undefined | null): boolean => !!r && r.ok === true && (r.status == null || r.status < 500);
const PERMISSION = /\bEPERM\b|\bEACCES\b|operation not permitted|permission denied/i;
const CERT_ERROR = /certpath|certificate|trust anchor|chain validation|peerunverified|not verified/i;
const TIMEOUT = /timeout|timed out|sem resposta em|não respondeu em|ETIMEDOUT/i;
const NO_NAME = /unknownhost|unable to resolve host|no address associated|EAI_/i;
const REFUSED = /ECONNREFUSED|refused/i;
/** A conexão abriu e foi cortada no meio do envio: é o que o aparelho vê quando o servidor recusa o corpo pelo tamanho sem esperar por ele. */
const CUT = /reset|broken pipe|EPIPE|closed|unexpected end of stream|SocketException|SSLException|ProtocolException/i;
const CONNECT_STAGE = /ECONNREFUSED|connection refused|failed to connect|ConnectException|ENETUNREACH|EHOSTUNREACH|NoRouteToHost|EPERM|EACCES|handshake/i;

/** O que um envio de teste quer dizer. Qualquer resposta HTTP abaixo de 500 que não seja 413 prova que o corpo chegou à API. */
export function uploadOutcome(c: AppCall): UploadOutcome {
  if (c.ok) return c.status === 413 ? 'refused' : (c.status ?? 0) >= 500 ? 'error' : 'reached';
  const text = c.error ?? '';
  if (TIMEOUT.test(text)) return 'slow';
  if (NO_NAME.test(text) || CONNECT_STAGE.test(text)) return 'failed';
  return CUT.test(text) ? 'cut' : 'failed';
}

interface UploadRead {
  /** O maior tamanho que chegou à API. */
  okMax?: number;
  /**
   * O primeiro tamanho recusado pelo servidor: HTTP 413, ou a conexão cortada no meio do envio nas
   * DUAS tentativas com um tamanho menor passando (aí o que muda é só o tamanho).
   */
  refused?: UploadTry;
  /**
   * Conexão cortada que não prova recusa: cortou uma vez e passou na repetição, ou cortou sem nenhum
   * tamanho menor ter passado. Rede que oscila também faz isso, e um teste só não separa os dois.
   */
  unstable?: UploadTry;
  /** A repetição do tamanho que teve a conexão cortada passou. */
  recovered?: boolean;
  /** O primeiro envio que não deu certo por outro motivo (demora, erro do servidor, falha). */
  other?: UploadTry;
}

function readUpload(f: Pick<Facts, 'upload'>): UploadRead {
  const tries = f.upload?.tries ?? [];
  const ok = tries.filter((t) => t.outcome === 'reached').map((t) => t.bytes);
  const okMax = ok.length ? Math.max(...ok) : undefined;
  const cuts = tries.filter((t) => t.outcome === 'cut');
  // Cortado duas vezes no mesmo tamanho, com um menor passando: recusa pelo tamanho.
  const twice = cuts.find((t) => t.again && cuts.some((c) => c !== t && c.bytes === t.bytes) && tries.some((x) => x.outcome === 'reached' && x.bytes < t.bytes));
  const refused = tries.find((t) => t.outcome === 'refused') ?? twice;
  const unstable = refused ? undefined : cuts[0];
  return {
    ...(okMax != null ? { okMax } : {}),
    refused,
    unstable,
    ...(unstable && tries.some((t) => t.bytes === unstable.bytes && t.outcome === 'reached') ? { recovered: true } : {}),
    other: tries.find((t) => t.outcome === 'slow' || t.outcome === 'error' || t.outcome === 'failed'),
  };
}

/** A rede em uso é medida (dados móveis, ou Wi-Fi marcado como medido): envio grande só com confirmação. */
export function meteredNetwork(f: Pick<Facts, 'network' | 'appView'>): boolean {
  const n = f.network && f.network.ok !== false ? f.network : undefined;
  if (n?.activeMetered != null || n?.active?.metered != null) return n.activeMetered === true || n.active?.metered === true;
  return f.appView?.type === 'cellular';
}

const refusedHow = (t: UploadTry): string => (t.outcome === 'refused' ? `HTTP ${t.call.status ?? 413}` : 'conexão cortada no meio do envio, nas duas tentativas');
/** Como a pessoa lê a rede medida: "dados móveis" (ninguém no pátio diz "dados medidos"). */
const meteredText = (f: Pick<Facts, 'appView'>): string => (f.appView?.type === 'wifi' ? 'Wi-Fi com franquia de dados' : 'dados móveis');

const failText = (f: Failed | undefined): string => `${f?.errorClass ?? ''} ${f?.errno ?? ''} ${f?.error ?? ''} ${(f?.causes ?? []).join(' ')}`;

function denied(f: Failed | undefined): boolean {
  if (!f || f.ok !== false) return false;
  return PERMISSION.test(failText(f));
}

const transportText = (n: NetworkDesc | undefined): string => {
  const names: Record<string, string> = { wifi: 'Wi-Fi', cellular: 'dados móveis', ethernet: 'cabo de rede', vpn: 'VPN', bluetooth: 'Bluetooth' };
  const list = (n?.transports ?? []).map((t) => names[t] ?? t);
  return list.length ? list.join(' + ') : 'rede';
};

/** Rede com internet que o aparelho tem, mesmo que este aplicativo não a veja. */
const deviceOnline = (n: NetworkInfo | undefined): NetworkDesc | undefined => n?.all?.find((x) => x.internet && x.validated);

/** O nome do DNS privado ligado, pela configuração ou, se o aparelho não a deixa ler, pela própria rede. */
function privateDns(n: NetworkInfo | undefined): { on: boolean; name: string } {
  const set = n?.privateDnsMode === 'hostname';
  const live = !!n?.active?.privateDnsActive && !!n.active.privateDnsServer;
  return { on: set || live, name: (set && n?.privateDnsSpecifier) || (live && n?.active?.privateDnsServer) || '' };
}
const PRIVATE_DNS_PATH = 'Configurações › Conexão e compartilhamento › DNS privado';

interface DnsRead {
  /** O nome foi encontrado e há endereço que leva a algum lugar. */
  ok: boolean;
  /** O nome foi "encontrado", mas só com endereço falso: resposta de filtro. */
  filtered: boolean;
  good: string[];
  bad: string[];
}

function readDns(f: Pick<Facts, 'dns' | 'ours'>): DnsRead {
  const ips = f.dns?.ok === true ? (f.dns.addresses ?? []).map((a) => a.ip) : [];
  const bad = ips.filter((ip) => bogusIp(ip, f.ours !== false));
  const good = ips.filter((ip) => !bad.includes(ip));
  return { ok: good.length > 0, filtered: ips.length > 0 && good.length === 0, good, bad };
}

const family = (ip: string | undefined): 'IPv4' | 'IPv6' => (ip?.includes(':') ? 'IPv6' : 'IPv4');

/** Parte dos endereços do servidor abre e parte não. */
function tcpSplit(tcp: TcpResult[] | undefined): { mixed: boolean; good: string; bad: string } {
  const ok = (tcp ?? []).filter((t) => t.ok);
  const no = (tcp ?? []).filter((t) => !t.ok);
  const fam = (list: TcpResult[]) => [...new Set(list.map((t) => family(t.ip)))].join(' e ');
  return { mixed: ok.length > 0 && no.length > 0, good: fam(ok), bad: fam(no) };
}

interface CertRead {
  leaf?: CertInfo;
  /** O emissor do certificado do endereço é a Let's Encrypt. */
  letsEncrypt: boolean;
  /** A hora do aparelho está fora da validade de algum certificado da cadeia. */
  outside: 'before' | 'after' | null;
  nameMismatch: boolean;
}

function readCert(tls: TlsResult | undefined): CertRead {
  const chain = tls?.chain ?? [];
  const leaf = chain[0];
  const now = tls?.deviceNowMs;
  let outside: CertRead['outside'] = null;
  if (now != null) {
    if (chain.some((c) => now < c.notBeforeMs)) outside = 'before';
    else if (chain.some((c) => now > c.notAfterMs)) outside = 'after';
  }
  return { leaf, letsEncrypt: !!leaf && !leaf.selfSigned && isLetsEncrypt(leaf.issuer), outside, nameMismatch: tls?.hostnameOk === false };
}

/** A recusa do certificado é culpa do relógio do aparelho: fora da validade, com o relógio errado (ou sem hora de fora para conferir). */
const clockCause = (cert: CertRead, skewMs: number | undefined): boolean => !!cert.outside && (skewMs == null || Math.abs(skewMs) > CLOCK_FAIL_MS);

const issuerText = (leaf: CertInfo): string => {
  if (leaf.selfSigned) return 'ele mesmo (certificado sem autoridade)';
  const issuer = commonName(leaf.issuer);
  const org = organization(leaf.issuer);
  return `${issuer}${org && org !== issuer ? ` (${org})` : ''}`;
};

// ---------------------------------------------------------------------------
// Veredito

const SUPPORT = 'Envie este relatório ao PCM da garagem.';
const OTHER_NETWORK = 'Teste em outra rede (dados móveis ou outro Wi-Fi).';
const UNBLOCK = [
  'Abra Configurações › Apps › Gerenciar apps › Abastecimento › Restringir uso de dados e marque Wi-Fi e Dados móveis.',
  'No aplicativo Segurança › Uso de dados, confira se o Abastecimento está liberado.',
];

function certVerdict(f: Facts): Verdict {
  const cert = readCert(f.tls);
  const skew = f.clock?.skewMs;
  const ours = f.ours !== false;
  // Primeiro o relógio: com a data errada, qualquer certificado é recusado, e é o conserto mais simples.
  if (clockCause(cert, skew)) {
    const nowMs = f.tls?.deviceNowMs ?? f.device?.nowMs;
    const how = skew == null ? '' : ` O relógio está ${skewText(skew)}${nowMs != null ? `: o aparelho marca ${stampShort(nowMs)}` : ''}.`;
    return {
      code: 'cert-clock',
      tone: 'attention',
      title: 'Data e hora do aparelho erradas',
      what: `O certificado de segurança foi recusado porque, pela data do aparelho, ele ${cert.outside === 'before' ? 'ainda não vale' : 'já venceu'}.${how}`,
      todo: ['Acerte a data e a hora em Configurações › Data e hora, com "Usar hora da rede" ligado.', 'Rode o diagnóstico de novo.'],
    };
  }
  // No servidor de produção, quem assina é a Let's Encrypt: outro emissor é a rede abrindo o tráfego.
  if (ours && cert.leaf && !cert.letsEncrypt) {
    return {
      code: 'cert-replaced',
      tone: 'attention',
      title: 'A rede trocou o certificado do servidor',
      what: `O certificado que chegou ao aparelho foi emitido por ${issuerText(cert.leaf)}, e NÃO pela Let's Encrypt, que assina o do nosso servidor. A rede (filtro ou proxy) ou um antivírus está abrindo o tráfego.`,
      todo: [OTHER_NETWORK, `Peça a quem cuida da rede para liberar ${f.host} sem inspeção.`, SUPPORT],
    };
  }
  if (cert.outside === 'after' || cert.nameMismatch) {
    return {
      code: 'cert-server',
      tone: 'attention',
      title: 'Certificado do servidor com problema',
      what: cert.nameMismatch && !cert.outside ? `O certificado que o servidor entregou não vale para ${f.host}.` : 'O certificado do servidor venceu. O relógio do aparelho está certo.',
      todo: ['Não é o aparelho nem a rede: o conserto é no servidor.', SUPPORT],
    };
  }
  const store = f.tls?.store;
  const knows = store && (store.isrgRootX1 || store.isrgRootX2 || store.rootYE);
  const issuer = cert.leaf ? issuerText(cert.leaf) : '';
  return {
    code: 'root-unknown',
    tone: 'attention',
    title: 'O aparelho não reconhece a autoridade do certificado',
    what: ours
      ? `O certificado é o do nosso servidor (emitido por ${issuer || "Let's Encrypt"}), mas o Android não reconhece a autoridade que o assina${knows === false ? ": a lista do aparelho não tem as raízes da Let's Encrypt" : ''}.`
      : `O certificado de ${f.host}${issuer ? ` foi emitido por ${issuer}, e` : ','} o Android não reconhece a autoridade que o assina.`,
    todo: ours ? ['Atualize o sistema do aparelho (Configurações › Sobre o aparelho › Atualização).', SUPPORT] : ['Em Ajustes, confira o endereço do servidor.', SUPPORT],
  };
}

/** As regras: dos resultados crus ao que dizer à pessoa. A ordem importa: da causa mais básica para a mais específica. */
export function verdict(f: Facts): Verdict {
  const net = f.network && f.network.ok !== false ? f.network : undefined;
  const nativeOk = answered(f.nativeHttp) && f.nativeHttp.status < 500;
  const appCalls = [f.app?.plugin, f.app?.fetch].filter((c): c is AppCall => !!c);
  const appOk = appCalls.length > 0 && appCalls.every((c) => reached(c));
  const appFailed = appCalls.some((c) => !reached(c));
  const anyReached = nativeOk || appCalls.some((c) => reached(c));
  const https = f.internet?.https;
  const plain = f.internet?.plain;
  const neutralAnswered = answered(https) || answered(plain);
  const portal = !!net?.active?.captivePortal || (answered(plain) && plain.status !== 204) || (answered(https) && https.status !== 204);
  const dns = readDns(f);
  const tcpOk = !!f.tcp?.some((t) => t.ok);
  const split = tcpSplit(f.tcp);
  const literalOk = !!f.literal?.some((t) => t.ok);
  /** A internet sai do aparelho para este aplicativo: o endereço de teste respondeu ou um endereço numérico abriu. */
  const internetOk = neutralAnswered || literalOk;
  const validated = net?.active?.validated === true;
  const other = deviceOnline(net);
  const probes: (Failed | undefined)[] = [https, plain, ...(f.literal ?? []), f.dns, ...(f.tcp ?? []), f.tls, f.nativeHttp];
  const sawDenied = probes.some(denied);
  const pdns = privateDns(net);
  const kind = transportText(net?.active);

  // 1. Tudo responde (ou, sem as verificações do Android, o aplicativo responde).
  if (!appFailed && (nativeOk || appOk)) {
    // A conexão está boa, mas o servidor não aceita o tamanho de um abastecimento com fotos: é a
    // causa de registro parado na fila com o selo "Online". O conserto não é no aparelho.
    const up = readUpload(f);
    if (up.refused) {
      const bad = up.refused;
      return {
        code: 'upload-refused',
        tone: 'attention',
        title: 'O servidor recusa envios grandes',
        what: `A conexão funciona: o aparelho alcança o servidor${up.okMax ? `, e um envio de ${fmtSize(up.okMax)} passa` : ''}. Mas um envio de ${fmtSize(bad.bytes)} é recusado (${refusedHow(bad)}). Um abastecimento com fotos pode passar desse tamanho: por isso fica na fila.`,
        todo: ['Não mexa no Wi-Fi nem no aparelho: o ajuste é no servidor.', SUPPORT, 'Os abastecimentos ficam guardados no aparelho e são enviados sozinhos depois do ajuste.'],
      };
    }
    // A conexão foi cortada num envio de teste, mas sem prova de que foi o tamanho: não acusa o servidor.
    if (up.unstable) {
      const bad = up.unstable;
      return {
        code: 'upload-unstable',
        tone: 'attention',
        title: 'Conexão instável no envio grande',
        what: `A conexão funciona para as chamadas pequenas${up.okMax && up.okMax !== bad.bytes ? `, e um envio de ${fmtSize(up.okMax)} passa` : ''}. Mas o envio de teste de ${fmtSize(bad.bytes)} teve a conexão cortada no meio${up.recovered ? ' e só passou na segunda tentativa' : ', nas duas tentativas, sem nenhum envio menor ter passado'}. Pode ser a rede oscilando ou o servidor recusando o tamanho: este teste não separa os dois.`,
        todo: ['Chegue mais perto do roteador, ou troque de rede, e rode o diagnóstico de novo.', 'Se repetir em outra rede, envie este relatório ao PCM da garagem: pode ser ajuste no servidor.', 'Os abastecimentos ficam guardados no aparelho e são enviados sozinhos.'],
      };
    }
    const late = f.clock && Math.abs(f.clock.skewMs) > CLOCK_FAIL_MS;
    const clockTodo = late ? [`Acerte a data e a hora do aparelho: o relógio está ${skewText(f.clock!.skewMs)}.`] : [];
    const last = f.appView?.last;
    const lastFail = last && !last.ok ? ` A última chamada do aplicativo antes deste teste falhou em ${stampShort(last.at)}${last.reason ? ` (${last.reason})` : ''}.` : '';
    // O aplicativo só se considera com rede quando o Android confirmou a internet (VALIDATED): sem isso, o selo diz "Sem internet".
    const unconfirmed = net?.hasActive !== false && (net?.active?.validated === false || (f.appView?.connected === false && !!net?.active));
    if (unconfirmed) {
      return {
        code: 'net-unconfirmed',
        tone: 'attention',
        title: 'O Android não confirma a internet desta rede',
        what: `O servidor responde normalmente. Mas o Android não confirmou a internet desta rede (${kind}), e o aplicativo confia nesse sinal: por isso mostra "Sem internet".${lastFail}`,
        todo: [...clockTodo, 'Desligue e ligue o Wi-Fi, para o Android testar a rede de novo.', 'Se houver VPN, antivírus ou DNS privado ligado, desligue e rode o diagnóstico de novo.', SUPPORT],
      };
    }
    const slowest = Math.max(f.nativeHttp?.ms ?? 0, ...appCalls.map((c) => c.ms ?? 0));
    const retried = !!(f.app?.first?.plugin || f.app?.first?.fetch);
    const extras = [
      retried ? ' A primeira tentativa do aplicativo falhou e a segunda passou: a conexão está instável.' : '',
      slowest > 0.8 * APP_PATIENCE_MS ? ` A resposta demorou ${fmtMs(slowest)}: o aplicativo espera ${fmtMs(APP_PATIENCE_MS)} e, numa rede assim, pode mostrar "Sem resposta do servidor".` : '',
      split.mixed ? ` Um dos endereços do servidor não abre (${split.bad}); o outro (${split.good}) funciona.` : '',
      up.other?.outcome === 'slow' ? ` O envio de teste de ${fmtSize(up.other.bytes)} não terminou a tempo: nesta rede, registro com fotos demora a ser enviado.` : '',
      f.upload?.held ? ` Falta o teste de envio grande: em ${meteredText(f)} ele espera a sua confirmação.` : '',
      lastFail,
    ].join('');
    return {
      code: 'ok',
      tone: 'ok',
      title: f.upload?.held ? 'Conexão funcionando, falta um teste' : 'Conexão funcionando',
      what:
        (nativeOk
          ? 'O aparelho alcança o servidor pelo Android e pelo aplicativo.'
          : f.nativeHttp
            ? 'O aplicativo alcança o servidor. Só a chamada de teste feita pelo Android falhou, e o aplicativo não depende dela.'
            : 'O aplicativo alcança o servidor. As verificações do Android não rodaram neste aparelho.') + (extras || (nativeOk ? ' Não há nada a consertar na conexão.' : '')),
      todo: [
        ...(f.upload?.held ? [`Toque em Testar envio grande: é o teste que mostra se um abastecimento com fotos é enviado. Usa ${UPLOAD_DATA_TEXT} de dados.`] : []),
        ...clockTodo,
        'Se o aplicativo ainda mostrar falta de sinal, feche e abra de novo.',
        'Se continuar, envie este relatório ao PCM da garagem.',
      ],
    };
  }

  // 2. O Android alcança o servidor; o caminho do aplicativo, não.
  if (nativeOk && appFailed) {
    const failedCalls = appCalls.filter((c) => !reached(c));
    const timedOut = failedCalls.every((c) => !c.ok && TIMEOUT.test(c.error ?? ''));
    const nativeMs = f.nativeHttp?.ms ?? 0;
    // Demora não é defeito do aplicativo: rede lenta, ou um dos endereços do servidor que não responde.
    if (timedOut && (split.mixed || nativeMs > APP_PATIENCE_MS / 2)) {
      return {
        code: 'slow-link',
        tone: 'attention',
        title: split.mixed ? 'Um dos endereços do servidor não responde' : 'Conexão lenta demais',
        what: split.mixed
          ? `O servidor tem mais de um endereço, e nesta rede só o ${split.good} abre; o ${split.bad} não responde. O Android tenta um de cada vez e chega (em ${fmtMs(nativeMs)}); o aplicativo desiste antes.`
          : `O servidor respondeu ao Android, mas só depois de ${fmtMs(nativeMs)}. O aplicativo espera ${fmtMs(APP_PATIENCE_MS)} e desiste antes.`,
        todo: [OTHER_NETWORK, 'Reinicie o roteador, ou chegue mais perto dele.', SUPPORT],
      };
    }
    return {
      code: 'app-fault',
      tone: 'attention',
      title: 'Defeito no aplicativo',
      what: `O Android alcança o servidor normalmente, mas a chamada feita pelo aplicativo falha${f.app?.first ? ', nas duas tentativas' : ''}. A rede e o aparelho estão certos: o defeito é do aplicativo.`,
      todo: [SUPPORT, 'Enquanto isso, os abastecimentos ficam guardados no aparelho e são enviados depois.'],
    };
  }

  // 3. O servidor respondeu, com erro.
  if (answered(f.nativeHttp) && f.nativeHttp.status >= 500) {
    return {
      code: 'server-error',
      tone: 'attention',
      title: 'Servidor com erro',
      what: `O aparelho chegou ao servidor, e ele respondeu com erro (HTTP ${f.nativeHttp.status}). Está fora do ar ou reiniciando.`,
      todo: ['Tente novamente em alguns minutos.', 'Se continuar, envie este relatório ao PCM da garagem.'],
    };
  }

  // 4. O sistema cortou a rede deste aplicativo, e disse isso.
  if (net && !anyReached) {
    const blockedState = net.activeInfo?.detailedState === 'BLOCKED';
    if (blockedState || (net.hasActive === false && other) || sawDenied) {
      return {
        code: 'app-blocked',
        tone: 'attention',
        title: 'O sistema bloqueia a rede deste aplicativo',
        what: `O aparelho tem internet${other ? ` (${transportText(other)})` : ''}, mas o Android não deixa o Abastecimento usar essa rede.`,
        todo: [...UNBLOCK, 'Reinicie o aparelho e rode o diagnóstico de novo.'],
      };
    }
  }

  // 5. Sem rede nenhuma.
  if (net && net.hasActive === false && !anyReached) {
    return {
      code: 'no-network',
      tone: 'neutral',
      title: 'Aparelho sem rede',
      what: net.airplaneMode ? 'O modo avião está ligado: o aparelho não tem Wi-Fi nem dados móveis.' : 'O aparelho não está ligado a nenhuma rede: nem Wi-Fi, nem dados móveis.',
      todo: [net.airplaneMode ? 'Desligue o modo avião.' : 'Ligue o Wi-Fi ou os dados móveis.', 'Os abastecimentos ficam guardados no aparelho e são enviados quando a rede voltar.'],
    };
  }

  // 6. A rede pede login.
  if (portal) {
    return {
      code: 'captive-portal',
      tone: 'attention',
      title: 'A rede pede login antes de liberar a internet',
      what: `A rede (${kind}) está ligada, mas responde com uma página própria no lugar da internet (portal de login).`,
      todo: ['Abra o navegador do aparelho e conclua o login da rede.', 'Ou use outra rede (dados móveis ou outro Wi-Fi).'],
    };
  }

  // 7. A internet sai (um endereço numérico abre), mas nenhum nome é traduzido: o defeito é o DNS do aparelho.
  const noNames = !!f.dns && !dns.ok && !dns.filtered && !neutralAnswered && f.neutralDns?.ok !== true;
  if (literalOk && noNames) {
    const direct = f.direct?.tcp?.ok ? ` Pelo número do servidor (${f.direct.ip}), a conexão abre.` : '';
    return {
      code: 'dns-broken',
      tone: 'attention',
      title: 'O aparelho não consegue traduzir nomes de endereço',
      what: `A internet funciona, mas o aparelho não encontra nenhum nome: nem ${f.host}, nem o endereço de teste. O defeito está no DNS que o aparelho usa${pdns.on ? `: o DNS privado${pdns.name ? ` ${pdns.name}` : ''} está ligado` : ''}.${direct}`,
      todo: [
        pdns.on ? `Desligue o DNS privado${pdns.name ? ` (${pdns.name})` : ''} em ${PRIVATE_DNS_PATH}.` : `Em ${PRIVATE_DNS_PATH}, escolha Desativado ou Automático.`,
        'Desligue VPN, antivírus ou aplicativo de filtro, se houver.',
        'Reinicie o roteador, ou teste em outra rede.',
      ],
    };
  }

  // 8. Nada sai do aparelho para este aplicativo: nem endereço de teste, nem número, nem a porta do servidor.
  //    Só daqui para baixo se culpa "o nosso servidor": antes, é preciso provar que a internet sai.
  if (!internetOk && !tcpOk) {
    if (validated || other) {
      return {
        code: 'app-blocked',
        tone: 'attention',
        title: 'O sistema bloqueia a rede deste aplicativo',
        what: `O Android diz que a rede (${transportText(validated ? net?.active : other)}) tem internet, mas nenhuma chamada deste aplicativo sai, nem para endereços de teste.${dns.ok ? ' O endereço do servidor é encontrado; as conexões é que são cortadas.' : ''}`,
        todo: [...UNBLOCK, 'Se houver VPN, antivírus ou DNS privado ligado, desligue e rode o diagnóstico de novo.'],
      };
    }
    if (net || https || plain || f.dns) {
      return {
        code: 'no-internet',
        tone: 'attention',
        title: 'Rede ligada, mas sem internet',
        what: `O aparelho está ligado a uma rede (${kind}), mas ela não sai para a internet: nenhum endereço responde.`,
        todo: ['Desligue e ligue o Wi-Fi, ou reinicie o roteador.', OTHER_NETWORK, ...(pdns.on ? [`Se continuar, desligue o DNS privado${pdns.name ? ` (${pdns.name})` : ''} em ${PRIVATE_DNS_PATH}.`] : [])],
      };
    }
  }

  // 9. Do nome do servidor até a conexão segura.
  if (f.dns && !dns.ok) {
    const off = pdns.on ? [`Desligue o DNS privado${pdns.name ? ` (${pdns.name})` : ''} em ${PRIVATE_DNS_PATH}.`] : [];
    if (dns.filtered) {
      return {
        code: 'dns-ours',
        tone: 'attention',
        title: 'Um filtro de DNS bloqueia o endereço do servidor',
        what: `A internet funciona, mas, para ${f.host}, a rede devolve um endereço falso (${dns.bad.join(', ')}), que não leva a servidor nenhum. É o que um filtro de DNS faz com endereço bloqueado.`,
        todo: [...off, 'Desligue VPN, antivírus ou aplicativo de filtro, se houver.', OTHER_NETWORK, `Peça a quem cuida da rede para liberar ${f.host}.`],
      };
    }
    return {
      code: 'dns-ours',
      tone: 'attention',
      title: 'A rede não encontra o endereço do servidor',
      what: `A internet funciona, mas a rede não sabe onde fica ${f.host}: o endereço não foi encontrado.${f.direct?.tcp?.ok ? ` Pelo número do servidor (${f.direct.ip}), a conexão abre: só o nome falha.` : ''}`,
      todo: [...off, OTHER_NETWORK, `Peça a quem cuida da rede para liberar ${f.host}.`, ...(f.ours === false ? ['Em Ajustes, confira se o endereço do servidor está escrito certo.'] : [])],
    };
  }
  if (f.tcp?.length && !tcpOk) {
    if (f.tcp.every((t) => REFUSED.test(failText(t)))) {
      return {
        code: 'server-down',
        tone: 'attention',
        title: 'Servidor fora do ar',
        what: `A internet funciona e o aparelho chega até a máquina do servidor, mas ela recusa a conexão na porta ${f.port}.`,
        todo: ['Tente novamente em alguns minutos.', 'Se continuar, envie este relatório ao PCM da garagem.'],
      };
    }
    return {
      code: 'port-blocked',
      tone: 'attention',
      title: 'A rede bloqueia o caminho até o servidor',
      what: `A internet funciona e o endereço de ${f.host} foi encontrado, mas a conexão na porta ${f.port} não abre.`,
      todo: ['Teste em outra rede (dados móveis ou outro Wi-Fi): se funcionar, é bloqueio desta rede.', `Peça a quem cuida da rede para liberar ${f.host}, porta ${f.port}.`, SUPPORT],
    };
  }
  if (f.tls) {
    const hasChain = (f.tls.chain?.length ?? 0) > 0;
    if (hasChain && (f.tls.trusted === false || f.tls.hostnameOk === false)) return certVerdict(f);
    if (!hasChain && f.tls.ok === false) {
      return {
        code: 'tls-blocked',
        tone: 'attention',
        title: 'A rede corta a conexão segura',
        what: `A porta ${f.port} abre, mas a conexão segura com ${f.host} é cortada antes de o certificado chegar. É sinal de filtro na rede.`,
        todo: [OTHER_NETWORK, `Peça a quem cuida da rede para liberar ${f.host}.`, SUPPORT],
      };
    }
  }
  // Sem o passo da conexão segura, o erro da chamada ainda pode falar de certificado.
  if (f.nativeHttp?.ok === false && CERT_ERROR.test(errorText(f.nativeHttp))) return certVerdict(f);

  // 10. Chegou perto, e o servidor não respondeu.
  if (f.nativeHttp?.ok === false) {
    if (split.mixed && TIMEOUT.test(failText(f.nativeHttp))) {
      return {
        code: 'slow-link',
        tone: 'attention',
        title: 'Um dos endereços do servidor não responde',
        what: `O servidor tem mais de um endereço, e nesta rede só o ${split.good} abre; o ${split.bad} não responde. A chamada fica esperando o endereço que não responde e desiste.`,
        todo: [OTHER_NETWORK, 'Reinicie o roteador.', SUPPORT],
      };
    }
    return {
      code: 'server-unreachable',
      tone: 'attention',
      title: 'Servidor sem resposta',
      what: 'O aparelho abre a conexão com o servidor, mas a chamada não volta.',
      todo: ['Tente novamente em alguns minutos.', OTHER_NETWORK, SUPPORT],
    };
  }

  return inconclusive();
}

const inconclusive = (): Verdict => ({
  code: 'inconclusive',
  tone: 'neutral',
  title: 'Não deu para concluir',
  what: 'As verificações não apontaram uma causa única.',
  todo: [SUPPORT, 'Rode de novo em outra rede (dados móveis ou outro Wi-Fi) e envie os dois relatórios.'],
});

// ---------------------------------------------------------------------------
// Os passos

type Built = Pick<Step, 'status' | 'summary' | 'detail'> & { ms?: number };

const push = (out: string[], key: string, value: unknown): void => {
  if (value === undefined || value === null || value === '') return;
  out.push(`${key}: ${Array.isArray(value) ? value.join(', ') || '(nenhum)' : typeof value === 'boolean' ? (value ? 'sim' : 'não') : String(value)}`);
};
const timeOf = (f: Failed): string => (f.ms != null ? ` (${fmtMs(f.ms)})` : '');

const unavailable = (why: string): Built => ({ status: 'unknown', summary: 'Verificação indisponível neste aparelho.', detail: [`erro: ${why}`] });
const skipped = (summary: string): Built => ({ status: 'unknown', summary, detail: [] });

function deviceStep(d: DeviceInfo, appVersion: string): Built {
  const detail: string[] = [];
  push(detail, 'fabricante', d.manufacturer);
  push(detail, 'marca', d.brand);
  push(detail, 'modelo', d.model);
  push(detail, 'código', d.device);
  push(detail, 'Android', d.androidRelease != null ? `${d.androidRelease} (API ${d.sdkInt ?? '?'})` : undefined);
  push(detail, 'sistema do fabricante', [d.vendorOs, d.vendorBuild].filter(Boolean).join(' ') || undefined);
  push(detail, 'compilação', d.buildDisplay);
  push(detail, 'correção de segurança', d.securityPatch);
  push(detail, 'WebView', d.webViewVersion ? `${d.webViewVersion} (${d.webViewPackage ?? '?'})` : d.webViewError);
  push(detail, 'aplicativo', `${d.appVersion ?? appVersion}${d.appVersionCode != null ? ` (código ${d.appVersionCode})` : ''}${d.appVersion && d.appVersion !== appVersion ? `; tela ${appVersion}` : ''}`);
  push(detail, 'pacote', d.appPackage);
  if (d.nowMs != null) push(detail, 'data e hora', stamp(d.nowMs));
  push(detail, 'fuso', d.timeZone != null ? `${d.timeZone}${d.utcOffsetMinutes != null ? ` (${utcOffset(d.utcOffsetMinutes)})` : ''}` : undefined);
  push(detail, 'hora automática', d.autoTime === 1 ? 'ligada' : d.autoTime === 0 ? 'desligada' : 'o aparelho não informou');
  push(detail, 'fuso automático', d.autoTimeZone === 1 ? 'ligado' : d.autoTimeZone === 0 ? 'desligado' : 'o aparelho não informou');
  if (d.ok === false) return { status: 'unknown', summary: 'O aparelho não informou os dados.', detail: [`erro: ${errorText(d)}`, ...detail] };
  const who = [d.manufacturer, d.model].filter(Boolean).join(' ') || 'Aparelho';
  const base = `${who} · Android ${d.androidRelease ?? '?'} · aplicativo ${d.appVersion ?? appVersion}`;
  if (d.autoTime === 0) return { status: 'warn', summary: `${base}. Data e hora automáticas desligadas.`, detail };
  return { status: 'ok', summary: `${base}.`, detail };
}

function describeNetwork(out: string[], label: string, n: NetworkDesc): void {
  const flags = [
    n.internet ? 'INTERNET' : 'sem INTERNET',
    n.validated ? 'VALIDATED' : 'sem VALIDATED',
    n.captivePortal ? 'CAPTIVE_PORTAL' : '',
    n.metered ? 'medida' : 'não medida',
    n.vpn ? 'VPN' : '',
    n.restricted ? 'restrita' : '',
    n.suspended ? 'suspensa' : '',
    n.foreground === false ? 'em segundo plano' : '',
  ].filter(Boolean);
  out.push(`${label}: ${transportText(n)}${n.interface ? ` (${n.interface})` : ''} · ${flags.join(', ')}`);
  push(out, `${label} · DNS`, n.dns);
  push(out, `${label} · endereços`, n.addresses);
  if (n.privateDnsActive != null) push(out, `${label} · DNS privado`, n.privateDnsActive ? `ativo${n.privateDnsServer ? ` (${n.privateDnsServer})` : ''}` : 'inativo');
  push(out, `${label} · proxy`, n.proxy);
  push(out, `${label} · MTU`, n.mtu || undefined);
}

/** O que o aplicativo vê: o sinal de rede que acende o selo e a última chamada dele ao servidor. */
function appViewLines(v: AppView | undefined): string[] {
  if (!v) return [];
  const out: string[] = [];
  if (v.connected != null) push(out, 'o aplicativo vê a rede', v.connected ? `ligada${v.type ? ` (${v.type})` : ''}` : `SEM INTERNET${v.type ? ` (${v.type})` : ''}: é o que acende o selo "Sem internet"`);
  const last = v.last;
  if (last) {
    push(out, 'última chamada do aplicativo', `${stamp(last.at)} · ${last.ok ? `respondeu${last.status != null ? ` HTTP ${last.status}` : ''}` : `FALHOU${last.reason ? ` (${last.reason})` : ''}`}${last.ms != null ? ` · ${fmtMs(last.ms)}` : ''} · ${cleanUrl(last.url)}`);
    if (!last.ok) push(out, 'erro da última chamada', last.raw);
  } else if (last === null) {
    push(out, 'última chamada do aplicativo', 'nenhuma guardada');
  }
  return out.map(scrub);
}

const capital = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

function networkStep(n: NetworkInfo, view: AppView | undefined): Built {
  const seen = appViewLines(view);
  if (n.ok === false) return { status: 'unknown', summary: 'O Android não informou a rede.', detail: [`erro: ${errorText(n)}`, ...seen] };
  const detail: string[] = [];
  push(detail, 'rede ativa para o aplicativo', n.hasActive);
  if (n.active) describeNetwork(detail, 'ativa', n.active);
  if (n.activeInfo) push(detail, 'estado para o aplicativo', `${n.activeInfo.type ?? '?'} ${n.activeInfo.state ?? '?'}/${n.activeInfo.detailedState ?? '?'}`);
  push(detail, 'erro do estado', n.activeInfoError);
  (n.all ?? []).forEach((x, i) => describeNetwork(detail, `rede ${i + 1}`, x));
  push(detail, 'erro da lista de redes', n.allError);
  push(detail, 'rede medida', n.activeMetered);
  push(detail, 'dados em segundo plano', n.restrictBackground === 'enabled' ? 'RESTRITOS para este aplicativo' : n.restrictBackground === 'whitelisted' ? 'economia de dados ligada; aplicativo liberado' : n.restrictBackground === 'disabled' ? 'sem restrição' : undefined);
  push(detail, 'economia de dados', n.dataSaver);
  push(detail, 'proxy', n.defaultProxy ?? n.systemProxy ?? 'nenhum');
  push(detail, 'DNS privado', n.privateDnsMode ? `${n.privateDnsMode}${n.privateDnsSpecifier ? ` (${n.privateDnsSpecifier})` : ''}` : 'o aparelho não informou');
  push(detail, 'modo avião', n.airplaneMode);
  push(detail, 'economia de bateria', n.powerSave);
  push(detail, 'sem otimização de bateria', n.ignoringBatteryOptimizations);
  push(detail, 'aparelho em repouso', n.deviceIdle);
  push(detail, 'segundo plano restrito', n.backgroundRestricted);
  detail.push(...seen);

  const other = deviceOnline(n);
  if (n.activeInfo?.detailedState === 'BLOCKED' || (!n.hasActive && other)) {
    return { status: 'fail', summary: `O aparelho tem internet${other ? ` (${transportText(other)})` : ''}, mas o Android bloqueia a rede para este aplicativo.`, detail };
  }
  if (!n.hasActive) return { status: 'fail', summary: n.airplaneMode ? 'Modo avião ligado: sem rede.' : 'Nenhuma rede ligada.', detail };
  const a = n.active;
  const kind = transportText(a);
  if (a?.captivePortal) return { status: 'warn', summary: `Rede ligada (${kind}), mas ela pede login (portal).`, detail };
  if (a && a.validated === false) return { status: 'warn', summary: `Rede ligada (${kind}), mas o Android não confirmou a internet por ela.`, detail };
  const dnsName = privateDns(n);
  const notes = [
    a?.vpn ? 'VPN ativa' : '',
    n.defaultProxy || n.systemProxy || a?.proxy ? 'proxy configurado' : '',
    dnsName.on ? `DNS privado ligado${dnsName.name ? ` (${dnsName.name})` : ''}` : '',
    n.restrictBackground === 'enabled' ? 'dados em segundo plano restritos para o aplicativo' : '',
    n.backgroundRestricted ? 'segundo plano restrito' : '',
    n.powerSave ? 'economia de bateria ligada' : '',
  ].filter(Boolean);
  if (notes.length) return { status: 'warn', summary: `${capital(kind)} com internet. ${capital(notes.join('; '))}.`, detail };
  return { status: 'ok', summary: `${capital(kind)} com internet, confirmada pelo Android.`, detail };
}

function httpLines(out: string[], label: string, r: HttpResult | undefined): void {
  if (!r) return;
  push(out, label, r.url);
  if (r.ok) {
    push(out, `${label} · resposta`, `HTTP ${r.status ?? '?'} em ${fmtMs(r.ms)}`);
    push(out, `${label} · Date`, r.date);
    push(out, `${label} · Server`, r.server);
    push(out, `${label} · Via`, r.via);
    push(out, `${label} · Location`, r.location);
    if (r.usingProxy) push(out, `${label} · por proxy`, true);
  } else {
    push(out, `${label} · erro`, `${errorText(r)}${timeOf(r)}`);
  }
}

const tcpLine = (t: TcpResult, port: number): string => `${family(t.ip)} ${t.ip}:${t.port ?? port}: ${t.ok ? `abriu em ${fmtMs(t.ms)}${t.local ? ` (saída por ${t.local})` : ''}` : `${errorText(t)}${timeOf(t)}`}`;

function internetStep(https: HttpResult | undefined, plain: HttpResult | undefined, literal: TcpResult[] | undefined): Built {
  const detail: string[] = [];
  httpLines(detail, 'seguro', https);
  httpLines(detail, 'simples', plain);
  for (const t of literal ?? []) detail.push(`número · ${tcpLine(t, 443)}`);
  if (answered(https) && https.status === 204) return { status: 'ok', summary: 'A internet responde.', ms: https.ms, detail };
  if (answered(https)) return { status: 'warn', summary: `Resposta diferente da esperada (HTTP ${https.status}): a rede pode estar pedindo login.`, ms: https.ms, detail };
  if (answered(plain) && plain.status === 204) return { status: 'warn', summary: 'A internet responde, mas a conexão segura com o endereço de teste falhou.', ms: plain.ms, detail };
  if (answered(plain)) return { status: 'warn', summary: `A rede devolveu uma página própria (HTTP ${plain.status}): parece portal de login.`, ms: plain.ms, detail };
  const open = literal?.find((t) => t.ok);
  if (open) {
    const names = NO_NAME.test(failText(https));
    return { status: 'warn', summary: names ? 'A internet responde por número, mas o endereço de teste não foi encontrado pelo nome.' : 'A internet responde por número, mas o endereço de teste não respondeu.', ms: open.ms, detail };
  }
  return { status: 'fail', summary: 'Nenhum endereço de teste respondeu: sem internet para o aplicativo.', ms: https?.ms, detail };
}

function dnsStep(host: string, f: Facts): Built {
  const r = f.dns!;
  const neutral = f.neutralDns;
  const detail: string[] = [];
  push(detail, 'nome', host);
  const read = readDns(f);
  const ips = (r.addresses ?? []).map((a) => a.ip);
  if (r.ok && ips.length) {
    push(detail, 'endereços', ips);
    push(detail, 'tempo', fmtMs(r.ms));
    if (read.filtered) {
      push(detail, 'endereço falso', read.bad);
      return { status: 'fail', summary: `A rede devolveu um endereço falso para ${host} (${read.bad.join(', ')}): um filtro de DNS está bloqueando o servidor.`, ms: r.ms, detail };
    }
    if (read.bad.length) push(detail, 'endereço falso, ignorado', read.bad);
    return { status: read.bad.length ? 'warn' : 'ok', summary: `${host} fica em ${read.good.join(', ')}.`, ms: r.ms, detail };
  }
  push(detail, 'erro', `${errorText(r)}${timeOf(r)}`);
  if (neutral) {
    const other = (neutral.addresses ?? []).map((a) => a.ip);
    push(detail, `comparação · ${neutral.host ?? NEUTRAL_HOST}`, neutral.ok && other.length ? other : `erro: ${errorText(neutral)}`);
  }
  let direct = '';
  if (f.direct) {
    const d = f.direct;
    if (d.tcp) detail.push(`pelo número · ${tcpLine(d.tcp, f.port)}`);
    if (d.tls) {
      const leaf = d.tls.chain?.[0];
      push(detail, 'pelo número · certificado', leaf ? `emitido por ${commonName(leaf.issuer)}; o Android ${d.tls.trusted ? 'confiou' : 'NÃO confiou'}` : `erro: ${errorText(d.tls)}`);
    }
    if (d.tcp?.ok) direct = ' Pelo número do servidor, a conexão abre: só o nome falha.';
  }
  const compare = !neutral ? '' : neutral.ok ? ' Outros endereços são encontrados normalmente.' : ' Nenhum outro nome é encontrado.';
  return { status: 'fail', summary: `A rede não encontrou ${host}.${compare}${direct}`, ms: r.ms, detail };
}

function tcpStep(port: number, results: TcpResult[]): Built {
  const detail = results.map((t) => tcpLine(t, port));
  const good = results.filter((t) => t.ok);
  const best = good.length ? Math.min(...good.map((t) => t.ms ?? 0)) : undefined;
  if (good.length === results.length) return { status: 'ok', summary: `A porta ${port} abre.`, ms: best, detail };
  if (good.length) {
    const split = tcpSplit(results);
    const byFamily = split.good !== split.bad && !split.good.includes(' e ') && !split.bad.includes(' e ');
    return { status: 'warn', summary: byFamily ? `A porta ${port} abre por ${split.good} e não abre por ${split.bad}.` : `A porta ${port} abre em ${good.length} de ${results.length} endereços.`, ms: best, detail };
  }
  const refused = results.every((t) => REFUSED.test(failText(t)));
  const timedOut = results.every((t) => TIMEOUT.test(failText(t)));
  return { status: 'fail', summary: `A porta ${port} não abre: ${refused ? 'conexão recusada' : timedOut ? 'tempo esgotado' : 'sem caminho até o servidor'}.`, ms: results[0]?.ms, detail };
}

function tlsStep(host: string, r: TlsResult, skewMs: number | undefined, ours: boolean): Built {
  const detail: string[] = [];
  push(detail, 'servidor', `${host}${r.ip ? ` (${r.ip})` : ''}:${r.port ?? 443}`);
  if (r.ok) {
    push(detail, 'protocolo', r.protocol);
    push(detail, 'cifra', r.cipher);
    push(detail, 'tempo', fmtMs(r.ms));
  } else {
    push(detail, 'erro do aperto de mãos', `${errorText(r)}${timeOf(r)}`);
  }
  (r.chain ?? []).forEach((c, i) => {
    const label = i === 0 ? 'certificado' : `cadeia ${i}`;
    push(detail, `${label} · titular`, c.subject);
    push(detail, `${label} · emissor`, c.issuer);
    push(detail, `${label} · validade`, `${stampUtc(c.notBeforeMs)} até ${stampUtc(c.notAfterMs)}`);
    if (i === 0) push(detail, `${label} · nomes`, c.names);
    push(detail, `${label} · chave`, [c.key, c.signature].filter(Boolean).join(', ') || undefined);
    push(detail, `${label} · SHA-256`, c.sha256);
  });
  if (r.chain?.length) {
    push(detail, 'o Android confiou', r.trusted);
    push(detail, 'caminho de confiança', r.trustedPath?.map(commonName));
    if (r.trusted === false) push(detail, 'erro da confiança', errorText({ errorClass: r.trustErrorClass, error: r.trustError, causes: r.trustCauses }));
    push(detail, 'nome confere', r.hostnameOk);
    push(detail, 'erro do nome', r.hostnameError);
  }
  if (r.deviceNowMs != null) push(detail, 'hora do aparelho', stamp(r.deviceNowMs));
  if (r.store) {
    push(detail, 'autoridades do aparelho', r.store.error ?? `${r.store.system ?? '?'} do sistema, ${r.store.user ?? 0} instaladas`);
    push(detail, 'autoridades instaladas', r.store.userCas?.length ? r.store.userCas.map(commonName) : undefined);
    if (!r.store.error) push(detail, "raízes da Let's Encrypt", `ISRG Root X1 ${r.store.isrgRootX1 ? 'sim' : 'não'}, ISRG Root X2 ${r.store.isrgRootX2 ? 'sim' : 'não'}, Root YE ${r.store.rootYE ? 'sim' : 'não'}`);
  }

  const cert = readCert(r);
  if (!cert.leaf) return { status: 'fail', summary: 'A conexão segura foi cortada antes de o certificado chegar.', ms: r.ms, detail };
  const issuer = commonName(cert.leaf.issuer);
  // Primeiro o relógio: com a data errada, qualquer certificado é recusado.
  if (r.trusted === false && clockCause(cert, skewMs)) {
    return { status: 'fail', summary: `Certificado recusado pelo Android: pela data do aparelho, ele ${cert.outside === 'before' ? 'ainda não vale' : 'já venceu'}.`, ms: r.ms, detail };
  }
  const who = cert.leaf.selfSigned ? 'sem autoridade (assinado por ele mesmo)' : `emitido por ${issuer}`;
  if (ours && !cert.letsEncrypt) {
    // No servidor de produção, quem assina é a Let's Encrypt.
    if (r.trusted === false) return { status: 'fail', summary: `Certificado ${who}, NÃO pela Let's Encrypt: a rede está abrindo o tráfego.`, ms: r.ms, detail };
    return { status: 'warn', summary: `Certificado ${who}, NÃO pela Let's Encrypt, e o aparelho aceita essa autoridade. Se o servidor não mudou de autoridade, é a rede abrindo o tráfego.`, ms: r.ms, detail };
  }
  if (r.trusted === false) {
    const why = cert.outside === 'after' ? 'ele venceu' : 'o aparelho não reconhece a autoridade que o assina';
    return { status: 'fail', summary: `Certificado do servidor (${who}) recusado pelo Android: ${why}.`, ms: r.ms, detail };
  }
  if (r.hostnameOk === false) return { status: 'fail', summary: `O certificado não vale para ${host}.`, ms: r.ms, detail };
  if (!r.ok) return { status: 'warn', summary: 'O certificado é o certo, mas o aperto de mãos não terminou.', ms: r.ms, detail };
  return { status: 'ok', summary: `${r.protocol ?? 'Conexão segura'}, certificado ${cert.letsEncrypt ? `da Let's Encrypt (${issuer})` : who} aceito pelo Android.`, ms: r.ms, detail };
}

/** "HTTP 401, o esperado sem login": a rota de teste exige login, e o diagnóstico não faz login. */
const statusText = (status: number | undefined): string => (status === 401 ? 'HTTP 401, o esperado sem login' : `HTTP ${status ?? '?'}`);

function serverStep(r: HttpResult): Built {
  const detail: string[] = [];
  httpLines(detail, 'chamada', r);
  if (!answered(r)) return { status: 'fail', summary: TIMEOUT.test(failText(r)) ? 'O servidor não respondeu a tempo à chamada do Android.' : 'A chamada do Android ao servidor falhou.', ms: r.ms, detail };
  if (r.status >= 500) return { status: 'fail', summary: `O servidor respondeu com erro (HTTP ${r.status}).`, ms: r.ms, detail };
  const slow = (r.ms ?? 0) > APP_PATIENCE_MS / 2;
  return { status: slow ? 'warn' : 'ok', summary: `O servidor respondeu (${statusText(r.status)})${slow ? `, mas demorou ${fmtMs(r.ms)}` : ''}.`, ms: r.ms, detail };
}

const callText = (c: AppCall | null | undefined): string =>
  c == null ? 'não rodou' : c.ok ? `${c.opaque ? 'respondeu (o WebView não deixa ler o código)' : `HTTP ${c.status ?? '?'}`} em ${fmtMs(c.ms)}` : `${c.error ?? 'falhou'} (${fmtMs(c.ms)})`;

function appStep(app: NonNullable<Facts['app']>): Built {
  const detail: string[] = [];
  if (app.first?.plugin) push(detail, 'plugin do aplicativo · 1ª tentativa', callText(app.first.plugin));
  push(detail, `plugin do aplicativo (CapacitorHttp)${app.first?.plugin ? ' · 2ª tentativa' : ''}`, callText(app.plugin));
  if (app.first?.fetch) push(detail, 'fetch do aplicativo · 1ª tentativa', callText(app.first.fetch));
  push(detail, `fetch do aplicativo${app.first?.fetch ? ' · 2ª tentativa' : ''}`, callText(app.fetch));
  push(detail, 'fetch do WebView', app.web === null ? 'indisponível neste aparelho' : callText(app.web));
  const used = [app.plugin, app.fetch].filter((c): c is AppCall => !!c);
  if (!used.length) return { status: 'unknown', summary: 'O caminho do aplicativo não pôde ser testado.', detail };
  const bad = used.filter((c) => !reached(c));
  const ms = used.find((c) => c.ok)?.ms ?? used[0]?.ms;
  const twice = app.first ? ', nas duas tentativas' : '';
  if (bad.length === used.length) {
    const first = bad[0]!;
    return { status: 'fail', summary: first.ok ? `O servidor respondeu com erro ao aplicativo (HTTP ${first.status}).` : `A chamada do aplicativo falhou${twice}.`, ms, detail };
  }
  if (bad.length) return { status: 'fail', summary: `Um dos dois caminhos do aplicativo falhou${twice}.`, ms, detail };
  if (app.first) return { status: 'warn', summary: 'O aplicativo alcança o servidor, mas só na segunda tentativa.', ms, detail };
  if (app.web && !app.web.ok) return { status: 'ok', summary: 'O aplicativo alcança o servidor. Só o fetch do WebView falha, e o aplicativo não usa esse caminho.', ms, detail };
  return { status: 'ok', summary: 'O aplicativo alcança o servidor.', ms, detail };
}

/** "HTTP 422 em 1,6 s" ou o erro cru com o tempo. */
const uploadLine = (t: UploadTry, refused: boolean): string => {
  const what: Record<UploadOutcome, string> = {
    reached: 'chegou à API',
    refused: 'RECUSADO pelo tamanho',
    cut: refused ? 'conexão cortada no meio do envio: RECUSADO pelo tamanho' : 'conexão cortada no meio do envio',
    slow: 'não terminou a tempo',
    error: 'o servidor respondeu com erro',
    failed: 'falhou',
  };
  return `${fmtSize(t.bytes)}${t.again ? ', 2ª tentativa' : ''}: ${t.call.ok ? `HTTP ${t.call.status ?? '?'} em ${fmtMs(t.call.ms)}` : `${t.call.error ?? 'falhou'} (${fmtMs(t.call.ms)})`} · ${what[t.outcome]}`;
};

function uploadStep(tries: UploadTry[], url: string): Built {
  const up = readUpload({ upload: { tries } });
  const detail = [`rota: POST ${url}`, 'corpo: só enchimento, sem login e sem dado de abastecimento; a API responde HTTP 422 e nada é gravado', ...tries.map((t) => uploadLine(t, t === up.refused))];
  for (const bytes of UPLOAD_SIZES.filter((b) => !tries.some((t) => t.bytes === b))) detail.push(`${fmtSize(bytes)}: não enviado (o tamanho anterior não passou)`);
  const ms = tries.reduce((sum, t) => sum + (t.call.ms ?? 0), 0);
  const passed = up.okMax ? `Envio de até ${fmtSize(up.okMax)} passa` : '';
  if (up.refused) {
    const bad = up.refused;
    return { status: 'fail', summary: passed ? `${passed}; o de ${fmtSize(bad.bytes)} é recusado pelo servidor (${refusedHow(bad)}).` : `O servidor recusa o envio de ${fmtSize(bad.bytes)} (${refusedHow(bad)}).`, ms, detail };
  }
  if (up.unstable) {
    const bad = up.unstable;
    // Sem prova de que foi o tamanho: ressalva, e não "o servidor recusa".
    if (up.recovered && !up.other) return { status: 'warn', summary: `O envio de ${fmtSize(bad.bytes)} teve a conexão cortada uma vez e passou na segunda tentativa: conexão instável.`, ms, detail };
    if (!up.recovered) return { status: 'warn', summary: `O envio de ${fmtSize(bad.bytes)} teve a conexão cortada nas duas tentativas, sem nenhum menor ter passado: rede instável ou servidor recusando.`, ms, detail };
  }
  if (up.other) {
    const t = up.other;
    const why = t.outcome === 'slow' ? 'não terminou a tempo: a rede é lenta para envio grande' : t.outcome === 'error' ? `teve erro do servidor (HTTP ${t.call.status ?? '?'})` : 'falhou';
    return { status: 'warn', summary: `${passed ? `${passed}; o` : 'O envio'} de ${fmtSize(t.bytes)} ${why}.`, ms, detail };
  }
  if (!tries.length) return { status: 'unknown', summary: 'Nenhum envio de teste rodou.', detail };
  return { status: 'ok', summary: `O servidor recebe envio grande: até ${fmtSize(up.okMax ?? 0)} passou.`, ms, detail };
}

function findClock(f: Facts): Facts['clock'] {
  const sources: [string, { dateMs?: number; deviceNowMs?: number } | null | undefined][] = [
    ['servidor, pelo Android', f.nativeHttp],
    ['servidor, pelo aplicativo', f.app?.plugin],
    ['servidor, pelo fetch do aplicativo', f.app?.fetch],
    ['endereço de teste', f.internet?.https],
    ['endereço de teste, sem conexão segura', f.internet?.plain],
  ];
  for (const [source, r] of sources) {
    if (r?.dateMs && r.deviceNowMs) return { skewMs: r.deviceNowMs - r.dateMs, source };
  }
  return undefined;
}

function clockStep(clock: Facts['clock'], deviceNowMs: number | undefined): Built {
  if (!clock) return skipped('Nenhuma resposta trouxe a hora de fora para comparar.');
  const abs = Math.abs(clock.skewMs);
  const detail = [`diferença: ${clock.skewMs > 0 ? '+' : clock.skewMs < 0 ? '-' : ''}${Math.round(abs / 1000).toLocaleString('pt-BR')} s (aparelho menos servidor)`, `hora de fora: ${clock.source}`];
  if (deviceNowMs != null) detail.push(`o aparelho marca: ${stamp(deviceNowMs)}`);
  const how = skewText(clock.skewMs);
  if (abs > CLOCK_FAIL_MS) return { status: 'fail', summary: `Relógio ${how}: isso faz o certificado de segurança ser recusado.`, detail };
  if (abs > CLOCK_WARN_MS) return { status: 'warn', summary: `Relógio ${how}.`, detail };
  return { status: 'ok', summary: 'Relógio certo.', detail };
}

// ---------------------------------------------------------------------------
// Causa e consequência

/** Os passos que são a causa de cada veredito, e como dizer a causa aos outros que falharam por tabela. */
function causeOf(v: VerdictCode, steps: Step[]): { ids: StepId[]; because: string; refused?: boolean } | null {
  const n = (id: StepId) => steps.find((s) => s.id === id)!.n;
  const failing = (id: StepId) => steps.find((s) => s.id === id)?.status === 'fail';
  switch (v) {
    case 'no-network':
      return { ids: ['network'], because: `o aparelho está sem rede (passo ${n('network')})` };
    case 'app-blocked': {
      if (failing('network')) return { ids: ['network'], because: `o Android bloqueia a rede deste aplicativo (passo ${n('network')})` };
      const first = steps.find((s) => s.status === 'fail');
      return first ? { ids: [first.id], because: `o Android bloqueia as chamadas deste aplicativo (passo ${first.n})` } : null;
    }
    case 'captive-portal':
      return { ids: ['network', 'internet'], because: `a rede pede login (passo ${n('internet')})` };
    case 'no-internet':
      return { ids: ['network', 'internet'], because: `a rede está sem internet (passo ${n('internet')})` };
    case 'dns-broken':
      return { ids: ['dns'], because: `o aparelho não traduz nomes de endereço (passo ${n('dns')})` };
    case 'dns-ours':
      return { ids: ['dns'], because: `o endereço do servidor não foi encontrado (passo ${n('dns')})` };
    case 'server-down':
    case 'port-blocked':
      return { ids: ['tcp'], because: `a porta do servidor não abre (passo ${n('tcp')})` };
    case 'tls-blocked':
      return { ids: ['tls'], because: `a conexão segura foi cortada (passo ${n('tls')})` };
    case 'cert-clock':
      return failing('tls') ? { ids: ['tls', 'clock'], because: `o certificado foi recusado pela data do aparelho (passo ${n('tls')})`, refused: true } : null;
    case 'cert-replaced':
    case 'cert-server':
    case 'root-unknown':
      return failing('tls') ? { ids: ['tls', 'clock'], because: `o certificado foi recusado (passo ${n('tls')})`, refused: true } : null;
    default:
      return null;
  }
}

const EFFECT_LEAD: Partial<Record<StepId, string>> = {
  internet: 'Sem resposta',
  dns: 'Não foi possível consultar',
  tcp: 'Não abriu',
  tls: 'Não foi possível negociar',
  server: 'A chamada do Android não chegou ao servidor',
  app: 'A chamada do aplicativo não chegou ao servidor',
};
const EFFECT_REFUSED: Partial<Record<StepId, string>> = {
  server: 'A chamada do Android foi recusada no próprio aparelho',
  app: 'A chamada do aplicativo foi recusada no próprio aparelho',
};

/**
 * Só a causa fica como "Falhou". O passo que falhou por causa de outro vira "Consequência" e diz
 * de qual: quatro linhas de "Falhou" para uma causa só não dizem à pessoa qual vale. O detalhe
 * técnico de cada passo continua inteiro.
 */
export function settle(steps: Step[], v: Verdict): void {
  const cause = causeOf(v.code, steps);
  if (!cause) return;
  if (!cause.ids.some((id) => ['fail', 'warn'].includes(steps.find((s) => s.id === id)!.status))) return;
  for (const s of steps) {
    if (s.status !== 'fail' || cause.ids.includes(s.id)) continue;
    const lead = (cause.refused ? EFFECT_REFUSED[s.id] : undefined) ?? EFFECT_LEAD[s.id];
    if (!lead) continue;
    s.status = 'effect';
    // No portal de login, quem apresenta certificado é a página da rede: não é inspeção de tráfego.
    s.summary = v.code === 'captive-portal' && s.id === 'tls' ? `Quem respondeu foi a página de login da rede, não o nosso servidor (passo ${steps.find((x) => x.id === 'internet')!.n}).` : `${lead}: ${cause.because}.`;
  }
}

// ---------------------------------------------------------------------------
// A sequência

/** Os passos antes de rodar. */
export const blankSteps = (): Step[] => STEP_ORDER.map((id, i) => ({ id, n: i + 1, title: STEP_TITLES[id], status: 'pending', summary: '', detail: [] }));

const reason = (err: unknown): string => {
  const e = err as { code?: unknown; message?: unknown } | null;
  const text = [typeof e?.code === 'string' ? e.code : '', typeof e?.message === 'string' ? e.message : ''].filter(Boolean).join(': ');
  return (text || String(err)).slice(0, 300);
};

class NoAnswer extends Error {}

/** Espera a verificação até o prazo; a que não volta é abandonada (a tela nunca fica presa numa sonda). */
function within<T>(ms: number, work: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new NoAnswer(`o aparelho não respondeu em ${Math.round(ms / 1000)} s`)), ms);
    let job: Promise<T>;
    try {
      job = work();
    } catch (err) {
      clearTimeout(timer);
      reject(err);
      return;
    }
    job.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/** Folga, além do prazo do próprio Android, antes de a tela desistir de uma sonda. */
const GRACE_MS = 3000;

/** Uma sonda do Android com prazo também do lado da tela: a que não volta vira falha "sem resposta do aparelho". */
async function probe<T extends Failed>(budgetMs: number, work: () => Promise<T>): Promise<T> {
  try {
    return await within(budgetMs + GRACE_MS, work);
  } catch (err) {
    if (err instanceof NoAnswer) return { ok: false, errorClass: 'SemResposta', error: err.message, ms: budgetMs + GRACE_MS } as T;
    throw err;
  }
}

/**
 * Os envios de teste, do menor para o maior. Para no primeiro que não chega à API: o maior não
 * diria nada de novo, e em rede medida cada MB conta. Conexão cortada no meio repete o mesmo
 * tamanho uma vez: uma amostra só não separa "o servidor recusa o tamanho" de "a rede oscilou".
 */
async function uploadTries(p: Probes, now: () => number, onTry?: (tries: UploadTry[]) => void): Promise<UploadTry[]> {
  const tries: UploadTry[] = [];
  for (const bytes of UPLOAD_SIZES) {
    const t0 = now();
    let call: AppCall;
    try {
      call = await within(2 * UPLOAD_TIMEOUT_MS + 5000 + GRACE_MS, () => p.upload!(bytes, UPLOAD_TIMEOUT_MS));
    } catch (err) {
      call = { ok: false, ms: now() - t0, error: reason(err) };
    }
    let outcome = uploadOutcome(call);
    tries.push({ bytes, outcome, call });
    onTry?.(tries);
    if (outcome === 'cut') {
      const t1 = now();
      try {
        call = await within(2 * UPLOAD_TIMEOUT_MS + 5000 + GRACE_MS, () => p.upload!(bytes, UPLOAD_TIMEOUT_MS));
      } catch (err) {
        call = { ok: false, ms: now() - t1, error: reason(err) };
      }
      outcome = uploadOutcome(call);
      tries.push({ bytes, outcome, call, again: true });
      onTry?.(tries);
    }
    if (outcome !== 'reached') break;
  }
  return tries;
}

const uploadUrl = (o: Options): string => `${cleanUrl(o.server)}${o.uploadPath ?? '/fuel/sync/records'}`;

/** O passo "Envio grande": roda, espera a confirmação (rede medida) ou é pulado (sem caminho até o servidor). */
async function uploadBuilt(p: Probes, o: Options, facts: Facts, n: (id: StepId) => number, force: boolean): Promise<Built> {
  if (!p.upload || o.upload === 'never') return skipped('O envio de teste não está disponível neste aparelho.');
  // Sem o servidor responder ao aplicativo, mandar megabytes não diz nada (e gasta dados).
  if (!reached(facts.app?.plugin) && !reached(facts.app?.fetch)) {
    // O servidor pode ter respondido, só que com erro (HTTP 5xx): aí não é "sem resposta".
    const answeredBad = [facts.app?.plugin, facts.app?.fetch].some((c) => !!c && c.ok === true && (c.status ?? 0) >= 500);
    return skipped(answeredBad ? `Não rodou: o servidor respondeu com erro ao aplicativo (passo ${n('app')}).` : `Não rodou: sem resposta do servidor ao aplicativo (passo ${n('app')}).`);
  }
  if (!force && o.upload !== 'always' && meteredNetwork(facts)) {
    facts.upload = { tries: [], held: true };
    return { status: 'held', summary: `Em ${meteredText(facts)}, este teste só roda com a sua confirmação: usa ${UPLOAD_DATA_TEXT} de dados.`, detail: [] };
  }
  const tries = await uploadTries(p, o.now ?? Date.now);
  facts.upload = { tries };
  return uploadStep(tries, uploadUrl(o));
}

/**
 * Roda só o passo "Envio grande" de um diagnóstico pronto (a pessoa confirmou o uso de dados) e
 * refaz o veredito e o relatório com o resultado. Os outros passos ficam como estavam.
 */
export async function runUploadStep(d: Diagnosis, p: Probes, o: Options, onProgress?: (steps: Step[]) => void): Promise<Diagnosis> {
  const steps = d.steps.map((s) => ({ ...s, detail: [...s.detail] }));
  const facts: Facts = { ...d.facts };
  const s = steps.find((x) => x.id === 'upload');
  if (!s) return d;
  const emit = () => {
    try {
      onProgress?.(steps.map((x) => ({ ...x, detail: [...x.detail] })));
    } catch {
      // a tela não derruba o diagnóstico
    }
  };
  Object.assign(s, { status: 'running', summary: '', detail: [], ms: undefined });
  emit();
  let built: Built;
  try {
    built = await uploadBuilt(p, o, facts, (id) => steps.find((x) => x.id === id)!.n, true);
  } catch (err) {
    built = unavailable(reason(err));
  }
  Object.assign(s, built);
  const result: Diagnosis = { ...d, finishedAt: (o.now ?? Date.now)(), steps, facts, verdict: verdict(facts), report: '' };
  settle(steps, result.verdict);
  emit();
  result.report = buildReport(result);
  return result;
}

/** O veredito e o relatório de uma rodada que quebrou no meio: o que já rodou não se perde. */
export function crashed(o: Options, steps: Step[], err: unknown, startedAt: number, facts?: Facts): Diagnosis {
  const t = target(o.server, o.pingPath);
  const done = steps.map((s) => (s.status === 'pending' || s.status === 'running' ? { ...s, status: 'unknown' as const, summary: 'Não chegou a rodar.' } : s));
  const result: Diagnosis = {
    startedAt,
    finishedAt: (o.now ?? Date.now)(),
    appVersion: o.appVersion,
    server: cleanUrl(o.server),
    steps: done,
    facts: facts ?? { host: t?.host ?? '', port: t?.port ?? 443, secure: t?.secure ?? true },
    verdict: { ...inconclusive(), what: 'O diagnóstico parou no meio e não chegou a uma conclusão.', todo: ['Toque em Rodar de novo.', SUPPORT] },
    report: '',
  };
  try {
    result.report = `${buildReport(result)}\nErro do diagnóstico: ${scrub(reason(err))}`;
  } catch {
    result.report = `DIAGNÓSTICO DE CONEXÃO · Abastecimento Transppass\nAplicativo ${o.appVersion}\nO diagnóstico parou no meio: ${scrub(reason(err))}`;
  }
  return result;
}

const hostOf = (server: string | undefined, pingPath: string): string => (server ? (target(server, pingPath)?.host ?? '') : '');

export async function runDiagnosis(p: Probes, o: Options, onProgress?: (steps: Step[]) => void): Promise<Diagnosis> {
  const now = o.now ?? Date.now;
  const startedAt = now();
  const steps = blankSteps();
  const t = target(o.server, o.pingPath);
  const ours = !o.defaultServer || (!!t && t.host.toLowerCase() === hostOf(o.defaultServer, o.pingPath).toLowerCase());
  const facts: Facts = { host: t?.host ?? '', port: t?.port ?? 443, secure: t?.secure ?? true, ours };
  const emit = () => {
    try {
      onProgress?.(steps.map((s) => ({ ...s, detail: [...s.detail] })));
    } catch {
      // a tela não derruba o diagnóstico
    }
  };

  /** Roda um passo: marca "Verificando", espera, grava o resultado. Sonda que não existe vira "não conclusivo". */
  const step = async (id: StepId, work: () => Promise<Built>): Promise<void> => {
    const s = steps.find((x) => x.id === id)!;
    s.status = 'running';
    emit();
    let built: Built;
    try {
      built = await work();
    } catch (err) {
      built = unavailable(reason(err));
    }
    Object.assign(s, built);
    emit();
  };
  const noServer = skipped('O endereço do servidor em Ajustes não é válido.');

  try {
    await step('device', async () => {
      facts.device = await probe(4000, () => p.device());
      return deviceStep(facts.device, o.appVersion);
    });

    await step('network', async () => {
      // O que o aplicativo vê é lido antes de tudo: as chamadas do diagnóstico não passam por ele.
      if (p.appView) {
        try {
          facts.appView = await within(4000, () => p.appView!());
        } catch {
          // sem a visão do aplicativo
        }
      }
      try {
        facts.network = await probe(5000, () => p.network());
      } catch (err) {
        const lines = appViewLines(facts.appView);
        return { ...unavailable(reason(err)), detail: [`erro: ${reason(err)}`, ...lines] };
      }
      return networkStep(facts.network, facts.appView);
    });

    await step('internet', async () => {
      const internet: NonNullable<Facts['internet']> = {};
      facts.internet = internet;
      internet.https = await probe(2 * 6000 + 3000, () => p.http(`https://${NEUTRAL_HOST}${NEUTRAL_PATH}`, 6000));
      if (!(answered(internet.https) && internet.https.status === 204)) {
        // Sem o 204 pelo caminho seguro, tenta sem conexão segura: separa "sem internet" de "conexão segura barrada".
        internet.plain = await probe(2 * 5000 + 3000, () => p.plainHttp(NEUTRAL_HOST, NEUTRAL_PATH, 5000));
        // E, sem resposta nenhuma por nome, direto por número: separa "sem internet" de "o aparelho não traduz nomes".
        if (!answered(internet.plain)) facts.literal = await Promise.all(LITERAL_IPS.map((ip) => probe(4000 + 2000, () => p.tcp(ip, 443, 4000))));
      }
      return internetStep(internet.https, internet.plain, facts.literal);
    });

    await step('dns', async () => {
      if (!t) return noServer;
      facts.dns = await probe(8000, () => p.resolve(t.host, 8000));
      if (!readDns(facts).ok) {
        try {
          if (!(facts.dns.ok && facts.dns.addresses?.length)) facts.neutralDns = await probe(5000, () => p.resolve(NEUTRAL_HOST, 5000));
        } catch {
          // sem a comparação
        }
        // O servidor de produção pelo número conhecido: prova se, fora o nome, o caminho está livre.
        if (o.knownIp && ours) {
          const direct: NonNullable<Facts['direct']> = { ip: o.knownIp };
          facts.direct = direct;
          try {
            direct.tcp = await probe(4000 + 2000, () => p.tcp(o.knownIp!, t.port, 4000));
            if (direct.tcp.ok && t.secure) direct.tls = await probe(3 * 6000 + 3000, () => p.tls(t.host, o.knownIp, t.port, 6000));
          } catch {
            // sem a prova pelo número
          }
        }
      }
      return dnsStep(t.host, facts);
    });

    const ips = readDns(facts).good.slice(0, 4);
    await step('tcp', async () => {
      if (!t) return noServer;
      if (!ips.length) return skipped('Sem endereço para testar: depende do passo 4.');
      facts.tcp = await Promise.all(ips.map((ip) => probe(5000 + 2000, () => p.tcp(ip, t.port, 5000))));
      return tcpStep(t.port, facts.tcp);
    });

    const openIp = facts.tcp?.find((x) => x.ok)?.ip;
    let tlsBuilt: ((skew: number | undefined) => Built) | null = null;
    await step('tls', async () => {
      if (!t) return noServer;
      if (!t.secure) return skipped('O servidor em Ajustes está sem conexão segura (http).');
      if (!ips.length) return skipped('Sem endereço para testar: depende do passo 4.');
      if (!openIp) return skipped('Sem porta aberta para negociar: depende do passo 5.');
      const tls = await probe(3 * 7000 + 3000, () => p.tls(t.host, openIp, t.port, 7000));
      facts.tls = tls;
      tlsBuilt = (skew) => tlsStep(t.host, tls, skew, ours);
      return tlsBuilt(undefined);
    });

    // O Android e o aplicativo recebem o mesmo prazo: a diferença entre os dois tem de ser de caminho, não de paciência.
    const CALL_MS = 8000;
    const CALL_BUDGET = 2 * CALL_MS + 3000;
    await step('server', async () => {
      if (!t) return noServer;
      facts.nativeHttp = await probe(CALL_BUDGET, () => p.http(t.url, CALL_MS));
      return serverStep(facts.nativeHttp);
    });

    await step('app', async () => {
      if (!t) return noServer;
      const app: NonNullable<Facts['app']> = {};
      facts.app = app;
      const attempt = async <T extends AppCall | null>(call: () => Promise<T>): Promise<T | AppCall> => {
        const t0 = now();
        try {
          return await within(CALL_BUDGET + GRACE_MS, call);
        } catch (err) {
          return { ok: false, ms: now() - t0, error: reason(err) };
        }
      };
      app.plugin = (await attempt(() => p.appPlugin(t.url, CALL_MS))) as AppCall;
      app.fetch = (await attempt(() => p.appFetch(t.url, CALL_MS))) as AppCall;
      // O Android chegou e o aplicativo não: antes de culpar o aplicativo, uma segunda tentativa (falha passageira não é defeito).
      if (reached(facts.nativeHttp)) {
        const first: NonNullable<NonNullable<Facts['app']>['first']> = {};
        if (!reached(app.plugin)) {
          first.plugin = app.plugin;
          app.plugin = (await attempt(() => p.appPlugin(t.url, CALL_MS))) as AppCall;
        }
        if (!reached(app.fetch)) {
          first.fetch = app.fetch;
          app.fetch = (await attempt(() => p.appFetch(t.url, CALL_MS))) as AppCall;
        }
        if (first.plugin || first.fetch) app.first = first;
      }
      app.web = (await attempt(() => p.webFetch(t.url, CALL_MS))) as AppCall | null;
      return appStep(app);
    });

    await step('upload', () => uploadBuilt(p, o, facts, (id) => steps.find((x) => x.id === id)!.n, false));

    await step('clock', async () => {
      facts.clock = findClock(facts);
      return clockStep(facts.clock, facts.tls?.deviceNowMs ?? facts.device?.nowMs);
    });

    // Com a hora de fora em mãos, o passo da conexão segura sabe dizer se a recusa é do relógio.
    if (tlsBuilt && facts.clock) Object.assign(steps.find((x) => x.id === 'tls')!, (tlsBuilt as (skew: number | undefined) => Built)(facts.clock.skewMs));

    const result: Diagnosis = { startedAt, finishedAt: now(), appVersion: o.appVersion, server: cleanUrl(o.server), steps, facts, verdict: verdict(facts), report: '' };
    settle(steps, result.verdict);
    emit();
    result.report = buildReport(result);
    return result;
  } catch (err) {
    // Nenhum erro das regras ou do relatório deixa a pessoa sem resultado.
    return crashed(o, steps, err, startedAt, facts);
  }
}

// ---------------------------------------------------------------------------
// O relatório

/** Texto puro: o veredito no topo, cada passo com os valores crus embaixo. */
export function buildReport(d: Diagnosis): string {
  const dev = d.facts.device;
  const view = d.facts.appView;
  const last = view?.last;
  const seen = [
    view?.connected != null ? (view.connected ? 'rede ligada' : 'SEM INTERNET') : '',
    last ? `última chamada em ${stampShort(last.at)}: ${last.ok ? 'respondeu' : `falhou${last.reason ? ` (${last.reason})` : ''}`}` : '',
  ].filter(Boolean);
  const lines: string[] = [
    'DIAGNÓSTICO DE CONEXÃO · Abastecimento Transppass',
    `Aplicativo ${d.appVersion} · ${stamp(d.startedAt)}${dev?.utcOffsetMinutes != null ? ` (${utcOffset(dev.utcOffsetMinutes)})` : ''}`,
    ...(dev && dev.ok !== false ? [`Aparelho: ${[dev.manufacturer, dev.model].filter(Boolean).join(' ')} · Android ${dev.androidRelease ?? '?'} (API ${dev.sdkInt ?? '?'})${dev.vendorOs ? ` · ${dev.vendorOs}` : ''}`] : []),
    `Servidor: ${d.server}`,
    ...(seen.length ? [`O aplicativo vê: ${seen.join(' · ')}`] : []),
    '',
    `VEREDITO: ${d.verdict.title} [${d.verdict.code}]`,
    d.verdict.what,
    'O que fazer:',
    ...d.verdict.todo.map((x) => `- ${x}`),
    '',
    'RESUMO',
    ...d.steps.map((s) => `${s.n}. ${s.title}: ${STATUS_TEXT[s.status].toUpperCase()}${s.ms != null ? ` (${fmtMs(s.ms)})` : ''}`),
    '',
    'PASSOS',
  ];
  for (const s of d.steps) {
    lines.push(`${s.n}. ${s.title} · ${STATUS_TEXT[s.status].toUpperCase()}${s.ms != null ? ` · ${fmtMs(s.ms)}` : ''}`);
    if (s.summary) lines.push(`   ${s.summary}`);
    for (const x of s.detail) lines.push(`   ${x}`);
    lines.push('');
  }
  lines.push(`Duração: ${fmtMs(d.finishedAt - d.startedAt)}. Este relatório não leva senha, PIN nem dados de quem usa o aparelho.`);
  return lines.map(scrub).join('\n');
}
