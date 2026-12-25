import { useEffect, useRef, useState } from 'react';
import { Activity, ListChecks } from 'lucide-react';
import { currentServer, deviceNetwork, lastCall, onLastCall, type DeviceNetwork } from '../lib/api';
import { LINK_TEXT, UPLOAD_REFUSED, explain, failureLine, fmtBytes, type LastCall, type Link } from '../lib/link';
import { checkLink, type QueueStuck } from '../lib/sync';
import { Button, State } from '../ui';
import './connection.css';

/**
 * A ligação com o servidor, para quem precisa descobrir por que ela não funciona: o estado
 * da rede do aparelho, o resultado da última chamada com o texto técnico (para fotografar) e
 * o teste de conexão. Em Ajustes aparece inteira; na tela de entrar, só o teste. Nos dois
 * lugares, "Diagnóstico completo" abre a tela das dez verificações (src/screens/diagnostics.tsx).
 */

/** O resultado da última chamada ao servidor, sempre atual. */
export function useLastCall(): LastCall | null {
  const [call, setCall] = useState<LastCall | null>(lastCall());
  useEffect(() => {
    setCall(lastCall());
    return onLastCall(setCall);
  }, []);
  return call;
}

const two = (n: number) => String(n).padStart(2, '0');
/** "23/12 às 10:42" */
const when = (at: number) => {
  const d = new Date(at);
  return `${two(d.getDate())}/${two(d.getMonth() + 1)} às ${two(d.getHours())}:${two(d.getMinutes())}`;
};
/** "23/12/2026 10:42:07", para o texto técnico. */
const stamp = (at: number) => {
  const d = new Date(at);
  return `${two(d.getDate())}/${two(d.getMonth() + 1)}/${d.getFullYear()} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
};
const ms = (n: number | undefined) => (n == null ? '' : `${n.toLocaleString('pt-BR')} ms`);

const networkText = (n: DeviceNetwork | null) =>
  !n ? 'Verificando' : !n.connected ? 'Sem rede' : n.type === 'wifi' ? 'Wi-Fi ligado' : n.type === 'cellular' ? 'Dados móveis ligados' : 'Ligada';

/**
 * O que fazer com a falha e o texto técnico dela, em letra menor. `lean` é para dentro de um
 * aviso que já mandou ligar o Wi-Fi ou os dados: a orientação não se repete.
 */
export function FailureDetail({ call, lean }: { call: LastCall; lean?: boolean }) {
  if (!call.failure) return null;
  const all = explain(call.failure, currentServer()).advice;
  const advice = lean && call.failure.kind === 'no-network' ? all.slice(1) : all;
  return (
    <div className={call.failure.kind === 'no-network' ? 'cx-why cx-why--nonet' : 'cx-why'}>
      <ul className="cx-advice">
        {advice.map((a) => (
          <li key={a}>{a}</li>
        ))}
      </ul>
      <p className="cx-raw" aria-label="Detalhe técnico">
        <span>{call.failure.raw}</span>
        <span>
          {call.url} · {stamp(call.at)}
          {call.ms != null && ` · ${ms(call.ms)}`}
        </span>
      </p>
    </div>
  );
}

/**
 * A frase do resultado de um teste: "Servidor alcançado em 312 ms." Na falha diz só o que o
 * teste acrescenta (o tempo): o motivo já está no título do bloco ou do aviso, logo acima.
 */
function TestResult({ result, lean }: { result: LastCall; lean?: boolean }) {
  const offline = result.failure?.kind === 'no-network';
  return (
    <p className="st-line" role="status">
      {result.ok ? (
        <State tone="ok">Servidor alcançado em {ms(result.ms)}.</State>
      ) : (
        <State tone={offline ? 'wait' : 'part'}>
          {offline ? (lean ? 'Teste sem internet.' : 'Teste sem internet: o aparelho está sem rede.') : `Teste sem resposta${result.ms != null ? ` em ${ms(result.ms)}` : ''}.`}
        </State>
      )}
    </p>
  );
}

/**
 * O servidor recusou o envio (registro grande demais): o que fazer e o detalhe técnico. Não é
 * falta de sinal, então nada de "confira o Wi-Fi": o ajuste é no servidor.
 */
export function UploadRefused({ stuck }: { stuck: QueueStuck }) {
  return (
    <div className="cx-why cx-why--wait">
      <ul className="cx-advice">
        <li>Motivo: {UPLOAD_REFUSED.reason}.</li>
        <li>{UPLOAD_REFUSED.advice}</li>
      </ul>
      <p className="cx-raw" aria-label="Detalhe técnico">
        <span>{stuck.raw}</span>
        <span>
          {stuck.label} · envio de {fmtBytes(stuck.bytes)} · {stamp(stuck.at)}
        </span>
      </p>
    </div>
  );
}

/** O toque no botão tem resposta visível: "Testando" fica pelo menos isto, mesmo com a falha na hora. */
const MIN_TEST_MS = 450;

/**
 * Botão "Testar conexão": uma chamada de leitura, sem login, que não grava nada, com o
 * resultado na hora. `detail` mostra, na falha, o que fazer e o texto técnico logo abaixo.
 * Com `onDiagnose`, traz embaixo a tecla "Diagnóstico completo". `pair` (o aviso da tela de
 * entrar, onde a altura é curta) põe as duas teclas lado a lado, para o aviso caber sem rolar.
 */
export function ConnectionTest({ detail, pair, onResult, onDiagnose }: { detail?: boolean; pair?: boolean; onResult?: (r: LastCall | null) => void; onDiagnose?: () => void }) {
  const [busy, setBusy] = useState(false);
  // O resultado fica na tela até o próximo toque: dá tempo de ler e de fotografar, mesmo com a
  // verificação automática e a fila fazendo outras chamadas nesse meio-tempo.
  const [result, setResult] = useState<LastCall | null>(null);
  const out = useRef<HTMLDivElement>(null);
  // O resultado nasce abaixo do botão: a tela rola até ele, para o toque nunca ficar sem resposta à vista.
  useEffect(() => {
    if (result) out.current?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
  }, [result]);
  const side = pair && !!onDiagnose;
  const test = (
    <Button
      full
      busy={busy}
      icon={<Activity size={20} aria-hidden />}
      onClick={async () => {
        setBusy(true);
        setResult(null);
        onResult?.(null);
        try {
          const [r] = await Promise.all([checkLink(), new Promise((done) => setTimeout(done, MIN_TEST_MS))]);
          setResult(r);
          onResult?.(r);
        } finally {
          setBusy(false);
        }
      }}
    >
      {busy ? 'Testando' : 'Testar conexão'}
    </Button>
  );
  return (
    <div className="cx-test" ref={out}>
      {side ? (
        <div className="cx-pair">
          {test}
          <Button full icon={<ListChecks size={20} aria-hidden />} onClick={onDiagnose!} ariaLabel="Diagnóstico completo">
            Diagnóstico
          </Button>
        </div>
      ) : (
        test
      )}
      {result && <TestResult result={result} lean={detail} />}
      {detail && result && !result.ok && <FailureDetail call={result} lean />}
      {onDiagnose && !side && (
        <Button full icon={<ListChecks size={20} aria-hidden />} onClick={onDiagnose}>
          Diagnóstico completo
        </Button>
      )}
    </div>
  );
}

/** O bloco "Conexão" dos Ajustes. */
export function ConnectionBlock({ link, checking, stuck, onDiagnose }: { link: Link; checking?: boolean; stuck?: QueueStuck | null; onDiagnose?: () => void }) {
  const call = useLastCall();
  const [network, setNetwork] = useState<DeviceNetwork | null>(null);
  // A rede do aparelho é lida de novo a cada mudança de estado e a cada chamada.
  useEffect(() => {
    let on = true;
    void deviceNetwork().then((n) => on && setNetwork(n));
    return () => {
      on = false;
    };
  }, [link, call]);
  const server = currentServer();
  const failed = call && !call.ok && call.failure ? call : null;
  const refused = link === 'online' && stuck ? stuck : null;
  return (
    <>
      <h2 className="t-head">Conexão</h2>
      <p className="st-line" role="status">
        {checking ? (
          <State tone="wait">Verificando</State>
        ) : refused ? (
          // O servidor responde: a ligação está boa. O que não passa é o envio.
          <State tone="wait">{UPLOAD_REFUSED.title}.</State>
        ) : (
          <State tone={link === 'online' ? 'ok' : link === 'no-network' ? 'wait' : 'part'}>
            {link === 'no-server' && failed ? failureLine(failed.failure!, server) : `${LINK_TEXT[link]}.`}
          </State>
        )}
      </p>
      <dl className="cx-facts">
        <div>
          <dt>Rede do aparelho</dt>
          <dd>{networkText(network)}</dd>
        </div>
        <div>
          <dt>Servidor</dt>
          <dd>{server.replace(/^https?:\/\//, '')}</dd>
        </div>
        <div>
          <dt>Última chamada</dt>
          <dd>
            {!call
              ? 'Nenhuma ainda'
              : `${when(call.at)} · ${call.ok ? `respondeu${call.ms != null ? ` em ${ms(call.ms)}` : ''}` : explain(call.failure!, server).reason}`}
          </dd>
        </div>
      </dl>
      {refused ? <UploadRefused stuck={refused} /> : failed && <FailureDetail call={failed} />}
      <ConnectionTest onDiagnose={onDiagnose} />
    </>
  );
}
