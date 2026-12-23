/**
 * Sondas simuladas do diagnóstico de conexão, para o navegador e para os testes: no navegador
 * o plugin nativo não existe, e cada cenário devolve o que um aparelho devolveria naquela situação.
 * Puro: não toca em rede. O cenário padrão do navegador é "ok"; a página escolhe outro com
 * `?diag=<cenário>` (ver src/lib/netdiag.ts).
 */
import { LITERAL_IPS } from './diagnosis';
import type { AppCall, AppView, CertInfo, DeviceInfo, HttpResult, NetworkDesc, NetworkInfo, Probes, ResolveResult, TcpResult, TlsResult } from './diagnosis';

export const SIM_SCENARIOS = {
  ok: 'Tudo certo',
  'sem-rede': 'Aparelho sem rede',
  bloqueado: 'Dados bloqueados para o aplicativo',
  'bloqueado-nome': 'Bloqueio do sistema, com o nome do servidor resolvendo',
  portal: 'Rede com portal de login',
  'sem-internet': 'Rede sem internet',
  'sem-validar': 'Servidor responde, Android não confirma a rede',
  'dns-geral': 'Nenhum nome resolve (DNS privado fora do ar)',
  dns: 'DNS não resolve só o nosso',
  'filtro-dns': 'Filtro de DNS devolve endereço falso',
  porta: 'Porta 443 bloqueada só para o nosso',
  inspecao: 'Certificado trocado pela rede',
  relogio: 'Certificado recusado por relógio',
  raiz: 'Raiz não reconhecida pelo aparelho',
  servidor: 'Servidor com erro 502',
  'fora-do-ar': 'Servidor recusa a conexão',
  aplicativo: 'Nativo certo, caminho do aplicativo falha',
  ipv6: 'Um dos endereços do servidor não responde',
  'envio-grande': 'Servidor recusa envio grande (HTTP 413)',
  'envio-cortado': 'Servidor corta a conexão no envio grande',
  'envio-instavel': 'Rede oscila: envio grande cortado uma vez, passa na segunda',
  'dados-moveis': 'Tudo certo, em dados móveis (envio grande sob confirmação)',
} as const;
export type SimScenario = keyof typeof SIM_SCENARIOS;

export const isSimScenario = (name: string | null | undefined): name is SimScenario => !!name && Object.prototype.hasOwnProperty.call(SIM_SCENARIOS, name);

const HOST = 'transppass.online';
const IP = '147.182.211.163';
const IP6 = '2604:a880:400:d1::9c2:f001';
const DAY = 86_400_000;
const HTTP_DATE = (ms: number) => new Date(ms).toUTCString();

const wifi = (over: Partial<NetworkDesc> = {}): NetworkDesc => ({
  id: '104',
  transports: ['wifi'],
  internet: true,
  validated: true,
  captivePortal: false,
  metered: false,
  restricted: false,
  vpn: false,
  suspended: false,
  foreground: true,
  downKbps: 86_000,
  upKbps: 43_000,
  interface: 'wlan0',
  dns: ['192.168.0.1'],
  addresses: ['192.168.0.37/24'],
  privateDnsActive: false,
  mtu: 1500,
  ...over,
});

/** Dados móveis: rede medida. */
const cellular = (): NetworkDesc => ({
  id: '108',
  transports: ['cellular'],
  internet: true,
  validated: true,
  captivePortal: false,
  metered: true,
  restricted: false,
  vpn: false,
  suspended: false,
  foreground: true,
  downKbps: 18_000,
  upKbps: 6_000,
  interface: 'rmnet_data0',
  dns: ['10.221.0.1'],
  addresses: ['10.221.44.19/30'],
  privateDnsActive: false,
  mtu: 1420,
});

const refusedBy = (cls: string, error: string, extra: Partial<TcpResult> = {}) => ({ ok: false, errorClass: cls, error, causes: [] as string[], ...extra });
const NO_HOST = (host: string) => refusedBy('UnknownHostException', `Unable to resolve host "${host}": No address associated with hostname`, { causes: ['GaiException: android_getaddrinfo failed: EAI_NODATA (No address associated with hostname)'] });
const REFUSED = (to: string) => refusedBy('ConnectException', `failed to connect to ${to} (port 443) from /192.168.0.37 (port 40112) after 6000ms: connect failed: ECONNREFUSED (Connection refused)`, { errno: 'ECONNREFUSED', causes: ['ErrnoException: connect failed: ECONNREFUSED (Connection refused)'] });
const APP_NO_HOST = `UnknownHostException: Unable to resolve host "${HOST}": No address associated with hostname`;

/** A cadeia de verdade do nosso servidor: transppass.online ← YE1 ← Root YE ← ISRG Root X2 ← ISRG Root X1. */
function realChain(now: number): CertInfo[] {
  return [
    { subject: `CN=${HOST}`, issuer: "CN=YE1,O=Let's Encrypt,C=US", notBeforeMs: now - 20 * DAY, notAfterMs: now + 70 * DAY, key: 'EC', signature: 'SHA384withECDSA', selfSigned: false, names: [HOST, `www.${HOST}`], sha256: '4F1C9A7E2B6D03A85C11E9D47B3F60A2C8D5E7F19B024A6C3D8E5F7A1B2C4D6E' },
    { subject: "CN=YE1,O=Let's Encrypt,C=US", issuer: 'CN=Root YE,O=ISRG,C=US', notBeforeMs: now - 200 * DAY, notAfterMs: now + 900 * DAY, key: 'EC', signature: 'SHA384withECDSA', selfSigned: false },
    { subject: 'CN=Root YE,O=ISRG,C=US', issuer: 'CN=ISRG Root X2,O=Internet Security Research Group,C=US', notBeforeMs: now - 300 * DAY, notAfterMs: now + 2000 * DAY, key: 'EC', signature: 'SHA384withECDSA', selfSigned: false },
    { subject: 'CN=ISRG Root X2,O=Internet Security Research Group,C=US', issuer: 'CN=ISRG Root X1,O=Internet Security Research Group,C=US', notBeforeMs: now - 2000 * DAY, notAfterMs: now + 600 * DAY, key: 'EC', signature: 'SHA256withRSA', selfSigned: false },
  ];
}

export interface SimOptions {
  /** Espera de cada sonda, para a tela mostrar o progresso. Nos testes, zero. */
  delayMs?: number;
  now?: () => number;
}

/** As sondas de um cenário. */
export function simulatedProbes(scenario: SimScenario, o: SimOptions = {}): Probes {
  const now = o.now ?? Date.now;
  const wait = async <T>(value: T): Promise<T> => {
    if (o.delayMs) await new Promise((done) => setTimeout(done, o.delayMs));
    return value;
  };
  const is = (...names: SimScenario[]) => names.includes(scenario);
  /** Nenhuma chamada deste aplicativo sai do aparelho. */
  const cut = is('sem-rede', 'bloqueado', 'sem-internet');
  /** O sistema derruba toda conexão do aplicativo, mas o nome ainda é traduzido. */
  const walled = is('bloqueado-nome');
  /** Nenhum nome é traduzido; por número, a internet sai. */
  const nameless = is('dns-geral');
  /** Relógio do aparelho parado em 2021: 5 anos e pouco atrás. */
  const skew = is('relogio') ? -1826 * DAY : 0;
  const deviceNow = () => now() + skew;

  const device: DeviceInfo = {
    manufacturer: 'Xiaomi',
    brand: 'Xiaomi',
    model: '21051182G',
    device: 'nabu',
    androidRelease: '13',
    sdkInt: 33,
    securityPatch: '2024-06-01',
    buildDisplay: 'TKQ1.221114.001',
    vendorOs: 'OS1.0.6.0.TKXMIXM',
    webViewPackage: 'com.google.android.webview',
    webViewVersion: '131.0.6778.135',
    appPackage: 'online.transppass.abastecimento',
    appVersion: '1.3.0',
    appVersionCode: 6,
    timeZone: 'America/Sao_Paulo',
    utcOffsetMinutes: -180,
    autoTime: is('relogio') ? 0 : 1,
    autoTimeZone: 1,
  };

  const network = (): NetworkInfo => {
    const base: NetworkInfo = {
      hasActive: true,
      active: wifi(),
      activeInfo: { type: 'WIFI', state: 'CONNECTED', detailedState: 'CONNECTED', connected: true },
      all: [wifi()],
      activeMetered: false,
      restrictBackground: 'disabled',
      dataSaver: false,
      privateDnsMode: 'opportunistic',
      privateDnsSpecifier: '',
      airplaneMode: false,
      powerSave: false,
      ignoringBatteryOptimizations: true,
      deviceIdle: false,
      backgroundRestricted: false,
    };
    if (is('sem-rede')) return { ...base, hasActive: false, active: undefined, activeInfo: undefined, all: [] };
    if (is('bloqueado')) return { ...base, hasActive: false, active: undefined, activeInfo: { type: 'WIFI', state: 'DISCONNECTED', detailedState: 'BLOCKED', connected: false } };
    if (is('portal')) return { ...base, active: wifi({ validated: false, captivePortal: true }), all: [wifi({ validated: false, captivePortal: true })] };
    if (is('sem-internet', 'sem-validar')) return { ...base, active: wifi({ validated: false }), all: [wifi({ validated: false })] };
    if (nameless) {
      const net = wifi({ validated: false, privateDnsActive: true, privateDnsServer: 'dns.adguard.com' });
      return { ...base, privateDnsMode: 'hostname', privateDnsSpecifier: 'dns.adguard.com', active: net, all: [net] };
    }
    if (is('dns')) return { ...base, privateDnsMode: 'hostname', privateDnsSpecifier: 'dns.adguard.com', active: wifi({ privateDnsActive: true, privateDnsServer: 'dns.adguard.com' }) };
    if (is('dados-moveis')) return { ...base, active: cellular(), all: [cellular()], activeInfo: { type: 'MOBILE', state: 'CONNECTED', detailedState: 'CONNECTED', connected: true }, activeMetered: true };
    return base;
  };

  const neutral = (url: string): HttpResult => {
    if (cut) return { url, ...(is('bloqueado') ? refusedBy('ConnectException', 'failed to connect to connectivitycheck.gstatic.com/142.250.79.35 (port 443): connect failed: EPERM (Operation not permitted)', { errno: 'EPERM' }) : NO_HOST('connectivitycheck.gstatic.com')), ms: 34 };
    if (nameless) return { url, ...NO_HOST('connectivitycheck.gstatic.com'), ms: 5012 };
    if (walled) return { url, ...REFUSED('connectivitycheck.gstatic.com/142.250.79.35'), ms: 12 };
    if (is('portal')) return { url, ok: false, errorClass: 'SSLHandshakeException', error: 'java.security.cert.CertPathValidatorException: Trust anchor for certification path not found.', causes: [], ms: 210 };
    if (is('relogio')) return { url, ok: false, errorClass: 'SSLHandshakeException', error: 'Chain validation failed', causes: ['CertificateException: Chain validation failed', 'CertPathValidatorException: timestamp check failed', 'CertificateNotYetValidException: Certificate not valid until Tue Oct 06 00:00:00 GMT 2026'], ms: 190 };
    return { url, ok: true, status: 204, date: HTTP_DATE(now()), dateMs: now(), deviceNowMs: deviceNow(), ms: 148, usingProxy: false };
  };

  const server = (url: string): HttpResult => {
    if (cut) return { url, ...NO_HOST(HOST), ms: 21 };
    if (is('portal')) return { url, ok: false, errorClass: 'SSLHandshakeException', error: 'java.security.cert.CertPathValidatorException: Trust anchor for certification path not found.', causes: [], ms: 180 };
    if (is('dns') || nameless) return { url, ...NO_HOST(HOST), ms: 62 };
    if (walled) return { url, ...REFUSED(`${HOST}/${IP}`), ms: 9 };
    if (is('filtro-dns')) return { url, ...REFUSED(`${HOST}/0.0.0.0`), ms: 4 };
    if (is('ipv6')) return { url, ok: true, status: 401, date: HTTP_DATE(now()), dateMs: now(), deviceNowMs: deviceNow(), server: 'nginx', ms: 8240, usingProxy: false };
    if (is('porta')) return { url, ok: false, errorClass: 'SocketTimeoutException', error: `failed to connect to ${HOST}/${IP} (port 443) from /192.168.0.37 (port 41234) after 10000ms`, causes: [], ms: 10_012 };
    if (is('fora-do-ar')) return { url, ok: false, errorClass: 'ConnectException', error: `Failed to connect to ${HOST}/${IP}:443`, causes: ['ConnectException: failed to connect to /147.182.211.163 (port 443): connect failed: ECONNREFUSED (Connection refused)'], errno: 'ECONNREFUSED', ms: 96 };
    if (is('inspecao')) return { url, ok: false, errorClass: 'SSLHandshakeException', error: 'java.security.cert.CertPathValidatorException: Trust anchor for certification path not found.', causes: ['CertificateException: java.security.cert.CertPathValidatorException: Trust anchor for certification path not found.'], ms: 240 };
    if (is('relogio')) return { url, ok: false, errorClass: 'SSLHandshakeException', error: 'Chain validation failed', causes: ['CertificateException: Chain validation failed', 'CertPathValidatorException: timestamp check failed'], ms: 205 };
    if (is('raiz')) return { url, ok: false, errorClass: 'SSLHandshakeException', error: 'java.security.cert.CertPathValidatorException: Trust anchor for certification path not found.', causes: [], ms: 231 };
    if (is('servidor')) return { url, ok: true, status: 502, date: HTTP_DATE(now()), dateMs: now(), deviceNowMs: deviceNow(), server: 'nginx', ms: 173, usingProxy: false };
    return { url, ok: true, status: 401, date: HTTP_DATE(now()), dateMs: now(), deviceNowMs: deviceNow(), server: 'nginx', ms: 212, usingProxy: false };
  };

  const tls = (): TlsResult => {
    const store = { system: 138, user: is('inspecao') ? 1 : 0, userCas: is('inspecao') ? ['CN=FortiGate CA,O=Fortinet,C=US'] : [], isrgRootX1: true, isrgRootX2: !is('raiz'), rootYE: false };
    const base: TlsResult = { host: HOST, port: 443, ip: IP, deviceNowMs: deviceNow(), store, ok: true, protocol: 'TLSv1.3', cipher: 'TLS_AES_256_GCM_SHA384', hostnameOk: true, ms: 187 };
    // Sem a confiança do Android não há aperto de mãos de verdade: o plugin devolve o erro da confiança, sem protocolo nem cifra.
    const untrusted: TlsResult = { host: HOST, port: 443, ip: IP, deviceNowMs: deviceNow(), store, ok: false, errorClass: 'CertificateException', error: 'java.security.cert.CertPathValidatorException: Trust anchor for certification path not found.', causes: [], hostnameOk: true, ms: 164 };
    if (is('inspecao')) {
      const fake: CertInfo[] = [
        { subject: `CN=${HOST}`, issuer: 'CN=FortiGate CA,O=Fortinet,C=US', notBeforeMs: now() - 2 * DAY, notAfterMs: now() + 363 * DAY, key: 'RSA', signature: 'SHA256withRSA', selfSigned: false, names: [HOST], sha256: 'A90B33C1D47E58F2061B7C9D3E4F5A6B7C8D9E0F1A2B3C4D5E6F708192A3B4C5' },
        { subject: 'CN=FortiGate CA,O=Fortinet,C=US', issuer: 'CN=FortiGate CA,O=Fortinet,C=US', notBeforeMs: now() - 700 * DAY, notAfterMs: now() + 2900 * DAY, key: 'RSA', signature: 'SHA256withRSA', selfSigned: true },
      ];
      return { ...untrusted, chain: fake, trusted: false, trustErrorClass: 'CertificateException', trustError: 'java.security.cert.CertPathValidatorException: Trust anchor for certification path not found.', trustCauses: ['CertPathValidatorException: Trust anchor for certification path not found.'] };
    }
    if (is('portal')) {
      const page: CertInfo[] = [{ subject: 'CN=hotspot.rede.local', issuer: 'CN=hotspot.rede.local', notBeforeMs: now() - 400 * DAY, notAfterMs: now() + 3200 * DAY, key: 'RSA', signature: 'SHA256withRSA', selfSigned: true, names: ['hotspot.rede.local'] }];
      return { ...untrusted, hostnameOk: false, chain: page, trusted: false, trustErrorClass: 'CertificateException', trustError: 'java.security.cert.CertPathValidatorException: Trust anchor for certification path not found.', trustCauses: [] };
    }
    const chain = realChain(now());
    if (is('relogio')) return { ...untrusted, error: 'Chain validation failed', chain, trusted: false, trustErrorClass: 'CertificateException', trustError: 'Chain validation failed', trustCauses: ['CertPathValidatorException: timestamp check failed', 'CertificateNotYetValidException: Certificate not valid until Thu Dec 03 00:00:00 GMT 2026'] };
    if (is('raiz')) return { ...untrusted, chain: chain.slice(0, 3), trusted: false, trustErrorClass: 'CertificateException', trustError: 'java.security.cert.CertPathValidatorException: Trust anchor for certification path not found.', trustCauses: ['CertPathValidatorException: Trust anchor for certification path not found.'] };
    return { ...base, chain, trusted: true, trustedPath: chain.map((c) => c.subject).concat('CN=ISRG Root X1,O=Internet Security Research Group,C=US') };
  };

  const app = (path: 'plugin' | 'fetch' | 'web'): AppCall | null => {
    const serverReply = server('');
    if (path === 'web') {
      if (serverReply.ok) return { ok: true, opaque: true, ms: 233 };
      return { ok: false, ms: serverReply.ms ?? 30, error: 'TypeError: Failed to fetch' };
    }
    if (is('ipv6')) return { ok: false, ms: 8003, error: `SocketTimeoutException: failed to connect to ${HOST}/${IP6} (port 443) from /2804:14c:1::37 (port 51834) after 8000ms` };
    if (is('aplicativo')) {
      return path === 'plugin'
        ? { ok: false, ms: 31, error: 'JSONException: Value <html> of type java.lang.String cannot be converted to JSONObject' }
        : { ok: false, ms: 27, error: 'TypeError: Failed to fetch' };
    }
    if (!serverReply.ok) return { ok: false, ms: serverReply.ms ?? 30, error: cut ? APP_NO_HOST : `${serverReply.errorClass}: ${serverReply.error}` };
    return { ok: true, status: serverReply.status, ms: path === 'plugin' ? 198 : 205, date: serverReply.date, dateMs: serverReply.dateMs, deviceNowMs: serverReply.deviceNowMs };
  };

  /** O que o aplicativo via antes do diagnóstico: o sinal de rede do selo e a última chamada. */
  const appView = (): AppView => {
    const at = deviceNow() - 4 * 60_000;
    const url = `https://${HOST}/api/fuel/today`;
    const failed = (reason: string, raw: string, ms = 60): AppView['last'] => ({ at, url, ok: false, ms, reason, raw });
    // O aplicativo só conta a rede como ligada com a internet confirmada pelo Android.
    const connected = !is('sem-rede', 'bloqueado', 'portal', 'sem-internet', 'sem-validar', 'dns-geral');
    const type = is('sem-rede', 'bloqueado') ? 'none' : is('dados-moveis') ? 'cellular' : 'wifi';
    if (!connected) return { connected, type, last: failed('o aparelho está sem rede', APP_NO_HOST, 18) };
    if (is('dns')) return { connected, type, last: failed('endereço não encontrado', APP_NO_HOST) };
    if (is('bloqueado-nome', 'filtro-dns', 'fora-do-ar')) return { connected, type, last: failed('conexão recusada ou bloqueada pela rede', `ConnectException: Failed to connect to ${HOST}/${is('filtro-dns') ? '0.0.0.0' : IP}:443`, 12) };
    if (is('porta', 'ipv6')) return { connected, type, last: failed('tempo esgotado', 'sem resposta em 10 s', 11_502) };
    if (is('inspecao', 'relogio', 'raiz')) return { connected, type, last: failed('certificado de segurança recusado', 'SSLHandshakeException: java.security.cert.CertPathValidatorException: Trust anchor for certification path not found.', 240) };
    if (is('servidor')) return { connected, type, last: failed('servidor com erro (HTTP 502)', 'HTTP 502', 173) };
    if (is('aplicativo')) return { connected, type, last: failed('falha de conexão', 'TypeError: Failed to fetch', 27) };
    // O envio do abastecimento foi recusado, mas a última chamada (a verificação leve) respondeu: o selo fica "Online".
    if (is('envio-grande')) return { connected, type, last: { at, url: `https://${HOST}/api/fuel/sync/records`, ok: true, status: 413, ms: 640 } };
    if (is('envio-cortado')) return { connected, type, last: { at, url: `https://${HOST}/api/auth/me`, ok: true, status: 401, ms: 188 } };
    return { connected, type, last: { at, url, ok: true, status: 200, ms: 214 } };
  };

  /** A rede que oscila já cortou o envio grande nesta rodada. */
  let flaked = false;

  return {
    device: () => wait({ ...device, nowMs: deviceNow() }),
    network: () => wait(network()),
    resolve: (host, _timeoutMs): Promise<ResolveResult> => {
      if (cut || nameless || (is('dns') && host === HOST)) return wait({ host, ...NO_HOST(host), ms: cut ? 18 : 61 });
      if (is('filtro-dns') && host === HOST) return wait({ host, ok: true, addresses: [{ ip: '0.0.0.0', v6: false }], ms: 23 });
      if (is('ipv6') && host === HOST) return wait({ host, ok: true, addresses: [{ ip: IP6, v6: true }, { ip: IP, v6: false }], ms: 47 });
      return wait({ host, ok: true, addresses: [{ ip: host === HOST ? IP : '142.250.79.35', v6: false }], ms: 41 });
    },
    tcp: (ip, port, timeoutMs): Promise<TcpResult> => {
      const timeout = { ip, port, ok: false, errorClass: 'SocketTimeoutException', error: `failed to connect to /${ip} (port ${port}) from /192.168.0.37 (port 0) after ${timeoutMs}ms`, causes: [] as string[], ms: timeoutMs };
      if (LITERAL_IPS.includes(ip)) {
        // Endereços numéricos de teste: só rodam quando o endereço de teste por nome não respondeu.
        if (is('sem-rede') || ip.includes(':')) return wait({ ip, port, ok: false, errorClass: 'ConnectException', error: `failed to connect to /${ip} (port ${port}): connect failed: ENETUNREACH (Network is unreachable)`, causes: [], errno: 'ENETUNREACH', ms: 3 });
        if (is('bloqueado')) return wait({ ip, port, ok: false, errorClass: 'ConnectException', error: `failed to connect to /${ip} (port ${port}): connect failed: EPERM (Operation not permitted)`, causes: [], errno: 'EPERM', ms: 2 });
        if (walled) return wait({ ip, port, ...REFUSED(`/${ip}`), ms: 6 });
        if (is('sem-internet')) return wait(timeout);
        return wait({ ip, port, ok: true, local: '192.168.0.37', ms: 29 });
      }
      if (walled) return wait({ ip, port, ...REFUSED(`/${ip}`), ms: 7 });
      if (is('ipv6') && ip === IP6) return wait(timeout);
      if (is('porta')) return wait({ ip, port, ok: false, errorClass: 'SocketTimeoutException', error: `failed to connect to /${ip} (port ${port}) from /192.168.0.37 (port 0) after ${timeoutMs}ms`, causes: [], ms: timeoutMs });
      if (is('fora-do-ar')) return wait({ ip, port, ok: false, errorClass: 'ConnectException', error: `failed to connect to /${ip} (port ${port}) from /192.168.0.37 (port 38212) after ${timeoutMs}ms: connect failed: ECONNREFUSED (Connection refused)`, causes: ['ErrnoException: connect failed: ECONNREFUSED (Connection refused)'], errno: 'ECONNREFUSED', ms: 44 });
      return wait({ ip, port, ok: true, local: '192.168.0.37', ms: 38 });
    },
    tls: () => wait(tls()),
    http: (url) => wait(url.includes(HOST) ? server(url) : neutral(url)),
    plainHttp: (host, path): Promise<HttpResult> => {
      const url = `http://${host}${path}`;
      if (cut || nameless) return wait({ url, ...NO_HOST(host), ms: 20 });
      if (walled) return wait({ url, ...REFUSED(`${host}/142.250.79.35`), ms: 8 });
      if (is('portal')) return wait({ url, ok: true, status: 302, statusLine: 'HTTP/1.1 302 Found', location: 'http://10.0.0.1/login?dst=http%3A%2F%2Fconnectivitycheck.gstatic.com%2Fgenerate_204', deviceNowMs: deviceNow(), ms: 27 });
      return wait({ url, ok: true, status: 204, statusLine: 'HTTP/1.1 204 No Content', date: HTTP_DATE(now()), dateMs: now(), deviceNowMs: deviceNow(), ms: 121 });
    },
    appPlugin: () => {
      flaked = false;
      return wait(app('plugin') as AppCall);
    },
    appFetch: () => wait(app('fetch') as AppCall),
    webFetch: () => wait(app('web')),
    appView: () => wait(appView()),
    // O envio de teste: a API rejeita o enchimento com 422; o servidor web com limite de 1 MB devolve 413 ou corta a conexão.
    upload: (bytes): Promise<AppCall> => {
      const big = bytes > 1024 * 1024;
      // A rede que oscila corta só a primeira tentativa do envio de 1,5 MB.
      if (big && is('envio-instavel') && !flaked) {
        flaked = true;
        return wait({ ok: false, ms: 2300, error: 'SocketException: Software caused connection abort' });
      }
      if (big && is('envio-grande')) return wait({ ok: true, status: 413, ms: 640 });
      if (big && is('envio-cortado')) return wait({ ok: false, ms: 1050, error: 'SocketException: Connection reset' });
      return wait({ ok: true, status: 422, ms: Math.round(380 + bytes / (is('dados-moveis') ? 600 : 1100)) });
    },
  };
}
