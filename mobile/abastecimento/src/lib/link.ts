/**
 * A ligação com o servidor, em palavras. Duas situações que o aplicativo não confunde:
 *
 *   Sem internet               o aparelho está sem rede (o Android diz que não há conexão).
 *   Sem resposta do servidor   há rede, mas a chamada falhou (tempo esgotado, endereço não
 *                              encontrado, conexão recusada ou bloqueada, certificado recusado)
 *                              ou o servidor respondeu com erro (HTTP 5xx).
 *
 * Aqui ficam só as regras e os textos, sem tocar em rede nem em armazenamento: o que cada
 * erro quer dizer e o que a pessoa faz com ele. Quem chama o servidor é o api.ts.
 */

export type Link = 'online' | 'no-network' | 'no-server';

export type FailKind =
  /** O aparelho está sem rede. */
  | 'no-network'
  /** O servidor não respondeu a tempo. */
  | 'timeout'
  /** A rede não achou o endereço (DNS). */
  | 'dns'
  /** Conexão recusada, cortada ou bloqueada no caminho. */
  | 'refused'
  /** O Android recusou o certificado de segurança (data e hora erradas causam isso). */
  | 'certificate'
  /** A conexão segura não se formou, e o texto não fala de certificado: bloqueio da rede ou data e hora erradas. */
  | 'handshake'
  /** O servidor respondeu, mas com erro (HTTP 5xx). */
  | 'server'
  /** Falhou, e o texto do erro não diz por quê. */
  | 'unreachable';

export interface Failure {
  kind: FailKind;
  /** O texto técnico cru do erro, como o Android (ou o navegador) devolveu. */
  raw: string;
  /** Código HTTP, quando o servidor chegou a responder. */
  status?: number;
}

/** O resultado da última chamada ao servidor: quando, para onde e o que deu. */
export interface LastCall {
  at: number;
  url: string;
  ok: boolean;
  /** Código HTTP da resposta, quando houve resposta. */
  status?: number;
  /** Quanto demorou, em milissegundos. */
  ms?: number;
  failure?: Failure;
}

/**
 * O texto cru de um erro de chamada.
 *
 * No Android, com o CapacitorHttp ligado, POST e PATCH saem pelo plugin nativo, e a falha
 * chega como um Error com `code` = a classe da exceção Java ("UnknownHostException",
 * "SocketTimeoutException", "SSLHandshakeException"...) e `message` = o texto dela. GET passa
 * pelo WebView e, quando falha, chega só como "TypeError: Failed to fetch".
 */
export function rawError(err: unknown): string {
  if (err == null) return 'erro desconhecido';
  if (typeof err === 'string') return err;
  const e = err as { name?: unknown; code?: unknown; message?: unknown; errorMessage?: unknown };
  const message = typeof e.message === 'string' && e.message ? e.message : typeof e.errorMessage === 'string' ? e.errorMessage : '';
  const head = typeof e.code === 'string' && e.code ? e.code : typeof e.name === 'string' && e.name && e.name !== 'Error' ? e.name : '';
  const text = [head, message].filter(Boolean).join(': ');
  return (text || String(err)).slice(0, 400);
}

const CERTIFICATE = /certpath|certificate|trust anchor|chain validation|peerunverified|not verified|err_cert/i;
const DNS = /unknownhost|unable to resolve host|no address associated|name_not_resolved|eai_|enotfound/i;
const TIMEOUT = /sockettimeout|timed? ?out|timeout|aborterror|etimedout/i;
const REFUSED = /connectexception|econnrefused|econnreset|epipe|eperm|eacces|enetunreach|ehostunreach|noroutetohost|connection (reset|refused|closed)|closed by peer|unexpected end of stream|cleartext|socketexception|sslexception|protocolexception/i;

/**
 * Classifica a falha de uma chamada que não teve resposta. A ordem importa: o Android escreve
 * "SSL handshake aborted: ... Connection reset by peer" quando a rede corta a negociação, e isso
 * é bloqueio (não tempo esgotado, nem certificado).
 * `connected` é o que o Android diz da rede do aparelho; `timedOut`, se foi o aplicativo que desistiu de esperar.
 */
export function classifyError(err: unknown, connected: boolean, timedOut = false): Failure {
  const raw = rawError(err);
  if (!connected) return { kind: 'no-network', raw };
  if (timedOut) return { kind: 'timeout', raw };
  if (CERTIFICATE.test(raw)) return { kind: 'certificate', raw };
  if (DNS.test(raw)) return { kind: 'dns', raw };
  if (TIMEOUT.test(raw)) return { kind: 'timeout', raw };
  if (REFUSED.test(raw)) return { kind: 'refused', raw };
  // Negociação segura que falhou sem falar de certificado nem de conexão cortada: quase sempre é a
  // rede interceptando ou bloqueando; data e hora erradas também dão nisso. A tela diz as duas saídas.
  if (/sslhandshake|handshake (failed|aborted|terminated)|ssl library/i.test(raw)) return { kind: 'handshake', raw };
  return { kind: 'unreachable', raw };
}

/** O servidor respondeu com erro. */
export const serverFailure = (status: number): Failure => ({ kind: 'server', raw: `HTTP ${status}`, status });

/** Em qual das duas situações a falha deixa o aplicativo. */
export const linkOf = (f: Failure | null | undefined, connected = true): Link => (f ? (f.kind === 'no-network' ? 'no-network' : 'no-server') : connected ? 'no-server' : 'no-network');

/** O nome de cada situação, como aparece na tela. */
export const LINK_TEXT: Record<Link, string> = {
  online: 'Online',
  'no-network': 'Sem internet',
  'no-server': 'Sem resposta do servidor',
};

/** O endereço do servidor como a pessoa digita no navegador ("transppass.online"). */
export const serverHost = (server: string): string => server.replace(/^https?:\/\//, '').replace(/[/:?#].*$/, '') || 'transppass.online';

const XIAOMI = 'Em aparelho Xiaomi, libere o Wi-Fi e os dados para o aplicativo nas configurações do aparelho.';

export interface Explained {
  /** O motivo, em poucas palavras, para completar "Motivo: ...". */
  reason: string;
  /** O que fazer, uma frase por linha. */
  advice: string[];
}

/** O motivo de uma falha e o que fazer com ela. */
export function explain(f: Failure, server: string): Explained {
  const browser = `Abra ${serverHost(server)} no navegador do aparelho; se não abrir, é a rede.`;
  switch (f.kind) {
    case 'no-network':
      return { reason: 'o aparelho está sem rede', advice: ['Ligue o Wi-Fi ou os dados.', XIAOMI] };
    case 'timeout':
      return { reason: 'tempo esgotado', advice: [browser, XIAOMI] };
    case 'dns':
      return { reason: 'endereço não encontrado', advice: [browser, XIAOMI] };
    case 'refused':
      return { reason: 'conexão recusada ou bloqueada pela rede', advice: [browser, XIAOMI] };
    case 'certificate':
      return { reason: 'certificado de segurança recusado', advice: ['Confira a data e a hora do aparelho.', browser] };
    case 'handshake':
      return { reason: 'conexão segura recusada', advice: [browser, 'Confira a data e a hora do aparelho.', XIAOMI] };
    case 'server':
      return { reason: `servidor com erro${f.status ? ` (HTTP ${f.status})` : ''}`, advice: ['O servidor está fora do ar ou reiniciando. Tente novamente em alguns minutos.'] };
    default:
      return { reason: 'falha de conexão', advice: [browser, XIAOMI] };
  }
}

/** A frase curta para a tela: "Sem resposta do servidor: tempo esgotado." */
export function failureLine(f: Failure, server: string): string {
  if (f.kind === 'no-network') return `${LINK_TEXT['no-network']}.`;
  return `${LINK_TEXT['no-server']}: ${explain(f, server).reason}.`;
}

// ---------------------------------------------------------------------------
// O servidor recusou o envio (registro grande demais)

/**
 * Terceira situação, que não é falta de sinal: o servidor responde às chamadas pequenas, mas
 * recusa o ENVIO de um registro com fotos porque o corpo passa do limite dele. Aparece de dois
 * jeitos: HTTP 413, ou a conexão cortada no meio do envio (o servidor fecha a porta sem esperar
 * o corpo inteiro, e o Android só vê "Connection reset"). Não é a rede nem o aparelho: o ajuste é
 * no servidor, e o registro fica guardado até lá.
 */
export const UPLOAD_REFUSED = {
  title: 'O servidor recusou o envio',
  reason: 'registro grande demais para o servidor',
  advice: 'O registro fica guardado e é enviado sozinho quando o servidor for ajustado. Avise o PCM da garagem.',
} as const;

/** A partir deste tamanho o corpo conta como "envio grande" (um registro sem foto tem menos de 1 KB). */
export const LARGE_BODY_BYTES = 256 * 1024;

/** Falha ao ABRIR a conexão (recusada, sem rota, negociação segura cortada): o envio nem começou, então não é o tamanho. */
const CONNECT_STAGE = /econnrefused|connection refused|failed to connect|connectexception|enetunreach|ehostunreach|noroutetohost|eperm|eacces|cleartext|handshake/i;

/**
 * A conexão abriu e foi cortada no meio do envio ("Connection reset", "Broken pipe", "unexpected
 * end of stream"). Tempo esgotado, endereço não encontrado e certificado não entram: esses são da rede.
 */
export function cutDuringSend(f: Failure | null | undefined): boolean {
  if (!f || (f.kind !== 'refused' && f.kind !== 'unreachable')) return false;
  if (CONNECT_STAGE.test(f.raw)) return false;
  return /reset|broken pipe|epipe|closed|unexpected end of stream|socketexception|sslexception|protocolexception/i.test(f.raw);
}

/**
 * A regra que separa "o servidor recusou o envio" de "sem resposta do servidor":
 *
 *   1. o envio terminou em HTTP 413: o servidor disse que o corpo é grande demais; ou
 *   2. o corpo é grande (LARGE_BODY_BYTES ou mais), a conexão foi cortada no meio do envio
 *      (cutDuringSend) E a verificação leve, feita logo em seguida no mesmo servidor, respondeu.
 *
 * Se a verificação leve também falha, é falta de sinal de verdade: continua "Sem resposta do servidor".
 */
export function refusedBySize(o: { status?: number; failure?: Failure | null; bodyBytes: number; lightOk?: boolean }): boolean {
  if (o.status === 413) return true;
  return o.bodyBytes >= LARGE_BODY_BYTES && cutDuringSend(o.failure) && o.lightOk === true;
}

/** "2,9 MB", "300 KB": o tamanho de um envio, para a tela e para o relatório. */
export function fmtBytes(n: number): string {
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toLocaleString('pt-BR', { maximumFractionDigits: 1 })} MB`;
  return `${Math.max(1, Math.round(n / 1024)).toLocaleString('pt-BR')} KB`;
}
