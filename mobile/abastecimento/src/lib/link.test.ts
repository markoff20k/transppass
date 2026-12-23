import { describe, expect, it } from 'vitest';
import { classifyError, explain, failureLine, linkOf, rawError, serverFailure, serverHost } from './link';

/** O erro como o Android devolve pelo plugin nativo: `code` é a classe da exceção Java. */
const native = (code: string, message: string) => Object.assign(new Error(message), { code });
const SERVER = 'https://transppass.online/api';

describe('texto cru do erro', () => {
  it('erro do Android: a classe da exceção e o texto dela', () => {
    expect(rawError(native('UnknownHostException', 'Unable to resolve host "transppass.online": No address associated with hostname'))).toBe(
      'UnknownHostException: Unable to resolve host "transppass.online": No address associated with hostname',
    );
  });

  it('erro do navegador (GET pelo WebView): o nome e o texto', () => {
    expect(rawError(new TypeError('Failed to fetch'))).toBe('TypeError: Failed to fetch');
  });

  it('erro sem texto, texto solto e nada: nunca fica vazio', () => {
    expect(rawError(native('SocketTimeoutException', ''))).toBe('SocketTimeoutException');
    expect(rawError('falhou')).toBe('falhou');
    expect(rawError(undefined)).toBe('erro desconhecido');
  });
});

describe('classificação da falha, com rede no aparelho', () => {
  const kind = (code: string, message: string) => classifyError(native(code, message), true).kind;

  it('tempo esgotado', () => {
    expect(kind('SocketTimeoutException', 'failed to connect to transppass.online/147.182.211.163 (port 443) from /192.168.0.12 (port 41234) after 10000ms')).toBe('timeout');
    expect(kind('SocketTimeoutException', 'Read timed out')).toBe('timeout');
    expect(kind('ConnectException', 'failed to connect to transppass.online/147.182.211.163 (port 443): connect failed: ETIMEDOUT (Connection timed out)')).toBe('timeout');
    expect(classifyError(new DOMException('The user aborted a request.', 'AbortError'), true).kind).toBe('timeout');
  });

  it('o aplicativo desistiu de esperar: tempo esgotado, diga o erro o que disser', () => {
    expect(classifyError(new Error('sem resposta em 20 s'), true, true).kind).toBe('timeout');
  });

  it('endereço não encontrado (DNS)', () => {
    expect(kind('UnknownHostException', 'Unable to resolve host "transppass.online": No address associated with hostname')).toBe('dns');
  });

  it('conexão recusada ou bloqueada pela rede', () => {
    expect(kind('ConnectException', 'Failed to connect to transppass.online/147.182.211.163:443')).toBe('refused');
    expect(kind('ConnectException', 'failed to connect to /147.182.211.163 (port 443): connect failed: ECONNREFUSED (Connection refused)')).toBe('refused');
    expect(kind('SocketException', 'socket failed: EPERM (Operation not permitted)')).toBe('refused');
    expect(kind('SocketException', 'Connection reset')).toBe('refused');
    // A rede corta a negociação segura no meio: é bloqueio, não certificado.
    expect(kind('SSLHandshakeException', 'Connection closed by peer')).toBe('refused');
    expect(kind('SSLException', 'Read error: ssl=0x7b: I/O error during system call, Connection reset by peer')).toBe('refused');
    // O texto real do Android quando o Wi-Fi ou o firewall corta o endereço: "aborted" não é tempo esgotado.
    expect(kind('SSLHandshakeException', 'SSL handshake aborted: ssl=0x7c5e3a8f08: I/O error during system call, Connection reset by peer')).toBe('refused');
  });

  it('conexão segura recusada sem falar de certificado: não acusa o certificado', () => {
    expect(kind('SSLHandshakeException', 'SSL handshake aborted: ssl=0x7c5e3a8f08: Failure in SSL library, usually a protocol error')).toBe('handshake');
    expect(kind('SSLHandshakeException', 'Handshake failed')).toBe('handshake');
    const { reason, advice } = explain({ kind: 'handshake', raw: '' }, 'https://transppass.online/api');
    expect(reason).toBe('conexão segura recusada');
    expect(advice[0]).toContain('Abra transppass.online no navegador');
    expect(advice).toContain('Confira a data e a hora do aparelho.');
  });

  it('certificado de segurança recusado', () => {
    expect(kind('SSLHandshakeException', 'java.security.cert.CertPathValidatorException: Trust anchor for certification path not found.')).toBe('certificate');
    expect(kind('SSLHandshakeException', 'Chain validation failed')).toBe('certificate');
    expect(kind('SSLHandshakeException', 'java.security.cert.CertificateNotYetValidException: Certificate not valid until Tue Nov 10 2026')).toBe('certificate');
    expect(kind('SSLPeerUnverifiedException', 'Hostname transppass.online not verified')).toBe('certificate');
  });

  it('falha sem motivo no texto (GET pelo WebView)', () => {
    expect(classifyError(new TypeError('Failed to fetch'), true).kind).toBe('unreachable');
  });

  it('guarda o texto cru junto do motivo', () => {
    expect(classifyError(native('UnknownHostException', 'Unable to resolve host "transppass.online"'), true)).toEqual({
      kind: 'dns',
      raw: 'UnknownHostException: Unable to resolve host "transppass.online"',
    });
  });
});

describe('sem internet x sem resposta do servidor', () => {
  it('aparelho sem rede: sem internet, seja qual for o erro', () => {
    const f = classifyError(native('UnknownHostException', 'Unable to resolve host "transppass.online"'), false);
    expect(f.kind).toBe('no-network');
    expect(f.raw).toContain('UnknownHostException');
    expect(linkOf(f)).toBe('no-network');
    expect(failureLine(f, SERVER)).toBe('Sem internet.');
  });

  it('com rede, toda falha é sem resposta do servidor, com o motivo', () => {
    const f = classifyError(native('SocketTimeoutException', 'timeout'), true);
    expect(linkOf(f)).toBe('no-server');
    expect(failureLine(f, SERVER)).toBe('Sem resposta do servidor: tempo esgotado.');
  });

  it('servidor com erro (HTTP 5xx): sem resposta do servidor, com o código', () => {
    const f = serverFailure(503);
    expect(f).toEqual({ kind: 'server', raw: 'HTTP 503', status: 503 });
    expect(linkOf(f)).toBe('no-server');
    expect(failureLine(f, SERVER)).toBe('Sem resposta do servidor: servidor com erro (HTTP 503).');
  });

  it('falha sem motivo guardado: vale o que o Android diz da rede', () => {
    expect(linkOf(null, true)).toBe('no-server');
    expect(linkOf(null, false)).toBe('no-network');
  });
});

describe('o que fazer com cada motivo', () => {
  const advice = (f: Parameters<typeof explain>[0]) => explain(f, SERVER).advice.join(' ');

  it('certificado: data e hora do aparelho', () => {
    expect(advice({ kind: 'certificate', raw: '' })).toMatch(/data e a hora do aparelho/);
  });

  it('bloqueio, DNS e tempo esgotado: abrir o endereço no navegador; no Xiaomi, liberar a rede do aplicativo', () => {
    for (const kind of ['refused', 'dns', 'timeout', 'unreachable'] as const) {
      expect(advice({ kind, raw: '' })).toMatch(/Abra transppass\.online no navegador do aparelho; se não abrir, é a rede\./);
      expect(advice({ kind, raw: '' })).toMatch(/Xiaomi/);
    }
  });

  it('sem internet: ligar o Wi-Fi ou os dados', () => {
    expect(advice({ kind: 'no-network', raw: '' })).toMatch(/Ligue o Wi-Fi ou os dados\./);
  });

  it('o endereço do navegador sai do servidor gravado em Ajustes', () => {
    expect(serverHost('https://transppass.online/api')).toBe('transppass.online');
    expect(serverHost('http://192.168.0.10:3100/api')).toBe('192.168.0.10');
    expect(explain({ kind: 'dns', raw: '' }, 'https://teste.exemplo.com/api').advice[0]).toContain('teste.exemplo.com');
  });
});
