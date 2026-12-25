import { useEffect, useState, type MutableRefObject, type ReactNode } from 'react';
import { AlertTriangle, ChevronRight, CloudOff, CloudUpload, Fuel, ServerOff, Trash2, Users } from 'lucide-react';
import { dayTotals, type DayRecord } from '../lib/today';
import { LINK_TEXT, UPLOAD_REFUSED } from '../lib/link';
import type { QueueState } from '../lib/sync';
import { Button, CarName, Led, Lens, MainAction, Notice, Panel, Piece, Screen, Sphere, State, fmtKm, fmtL, fmtTime } from '../ui';
import './home.css';

/**
 * Tela inicial do dia: o que já foi abastecido hoje neste celular, a fila de envio, o carro
 * em andamento (se houver) e o botão de abastecer. Cada abastecimento vale sozinho.
 */

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** Situação da fila de envio: calma quando está tudo certo, à vista quando não. */
function QueueLine({ queue, onQueue }: { queue: QueueState; onQueue?: () => void }) {
  const n = queue.pending;
  const rejected = queue.rejected.length;
  const back = queue.link === 'no-network' ? 'quando a internet voltar' : 'quando o servidor responder';
  return (
    <>
      {rejected > 0 && (
        <Piece row onClick={onQueue} className="hm-queue" ariaLabel={`${plural(rejected, 'registro recusado', 'registros recusados')} pelo servidor. Ver o motivo nos ajustes`}>
          <AlertTriangle size={26} className="hm-queue__crit" aria-hidden />
          <span className="hm-queue__text">
            <strong className="t-crit">{plural(rejected, 'registro recusado', 'registros recusados')}</strong>
            <span>Toque para ver o motivo.</span>
          </span>
          {onQueue && <ChevronRight size={22} aria-hidden />}
        </Piece>
      )}
      {queue.link !== 'online' ? (
        // Sem internet (cinza) ou sem resposta do servidor (âmbar): o trabalho continua igual. O toque leva à Conexão, nos Ajustes.
        <Piece row onClick={onQueue} className="hm-queue" ariaLabel={`${LINK_TEXT[queue.link]}. Pode continuar. Ver a conexão nos ajustes`}>
          <Sphere tone={queue.link === 'no-network' ? 'wait' : 'part'} size={48}>
            {queue.link === 'no-network' ? <CloudOff size={24} /> : <ServerOff size={24} />}
          </Sphere>
          <span className="hm-queue__text" role="status">
            <strong>{LINK_TEXT[queue.link]}</strong>
            <span>
              {n > 0
                ? `Pode continuar. ${plural(n, 'registro guardado', 'registros guardados')} no aparelho: ${n === 1 ? 'é enviado' : 'são enviados'} ${back}.`
                : `Pode continuar. O que você registrar fica guardado no aparelho e é enviado ${back}.`}
            </span>
          </span>
          {onQueue && <ChevronRight size={22} aria-hidden />}
        </Piece>
      ) : n > 0 && queue.stuck ? (
        // O servidor responde, mas recusou o envio (registro grande demais): não é falta de sinal. Cinza de espera; o toque leva aos Ajustes.
        <Piece row onClick={onQueue} className="hm-queue" ariaLabel={`${UPLOAD_REFUSED.title}. ${plural(n, 'registro guardado', 'registros guardados')} no aparelho. Ver nos ajustes`}>
          <Sphere tone="wait" size={48}>
            <CloudUpload size={24} />
          </Sphere>
          <span className="hm-queue__text" role="status">
            <strong>{UPLOAD_REFUSED.title}</strong>
            <span>
              Pode continuar. {plural(n, 'registro guardado', 'registros guardados')} no aparelho: {n === 1 ? 'é enviado sozinho' : 'são enviados sozinhos'} quando o servidor for ajustado. Avise o PCM da garagem.
            </span>
          </span>
          {onQueue && <ChevronRight size={22} aria-hidden />}
        </Piece>
      ) : n > 0 ? (
        <Piece row className="hm-queue">
          <Sphere tone="run" size={48} className={queue.syncing ? undefined : 'sphere--parked'}>
            <CloudUpload size={24} />
          </Sphere>
          <span className="hm-queue__text" role="status">
            <strong>{queue.syncing ? `Enviando ${plural(n, 'registro', 'registros')}` : `${plural(n, 'registro', 'registros')} na fila`}</strong>
            <span>{!queue.syncing && queue.lastError ? `${queue.lastError} Nova tentativa em instantes.` : 'Pode continuar abastecendo.'}</span>
            {queue.syncing && <i className="channel channel--busy" aria-hidden />}
          </span>
        </Piece>
      ) : (
        rejected === 0 && (
          <Piece low className="hm-sent">
            <Led tone="ok" />
            <strong>Fila de envio</strong>
            <span role="status">{queue.lastSyncAt ? `tudo enviado às ${fmtTime(new Date(queue.lastSyncAt).toISOString())}` : 'tudo enviado'}</span>
          </Piece>
        )
      )}
    </>
  );
}

export function HomeScreen({
  top,
  records,
  queuedIds,
  queue,
  onQueue,
  resume,
  onFuel,
  onSwitch,
  backRef,
}: {
  top: ReactNode;
  /** Abastecimentos de hoje feitos neste celular, do mais antigo para o mais recente. */
  records: DayRecord[];
  queuedIds: Set<string>;
  /** Estado da fila: mostra sem sinal, envio em andamento e registro recusado. */
  queue: QueueState;
  /** Abre os ajustes, onde fica o motivo de um registro recusado. */
  onQueue?: () => void;
  /**
   * Carro que ficou pela metade (o aplicativo fechou, ou a pessoa voltou até aqui). O botão
   * principal passa a continuar dele; começar outro pede confirmação quando a leitura do
   * início da bomba já foi feita, porque aquele visor não tem como ser fotografado de novo.
   */
  resume?: { car: string; pumpStart: number | null; next: 'car' | 'odo' | 'pumpStart' | 'pumpEnd' | 'review'; onContinue: () => void } | null;
  /** Começa um carro novo (e descarta o que estava em andamento). */
  onFuel: () => void;
  onSwitch: () => void;
  /** Botão voltar do Android: a tela diz se fechou a confirmação de descarte (true) ou se não havia o que fechar. */
  backRef?: MutableRefObject<(() => boolean) | null>;
}) {
  const [dropping, setDropping] = useState(false);
  useEffect(() => {
    if (!backRef) return;
    backRef.current = () => {
      if (!dropping) return false;
      setDropping(false);
      return true;
    };
    return () => {
      backRef.current = null;
    };
  });
  // Registro recusado pelo servidor não entra na soma nem na contagem de carros do dia.
  const totals = dayTotals(records, new Set(queue.rejected.map((r) => r.id)));
  const list = [...records].reverse();
  const count = totals.cars;
  const sum = fmtL(totals.liters);
  return (
    <Screen
      top={top}
      footer={
        <>
          <Button full icon={<Users size={20} aria-hidden />} onClick={onSwitch}>
            Trocar pessoa
          </Button>
          <MainAction
            label={resume ? `Continuar o ônibus ${resume.car}` : 'Abastecer um ônibus'}
            icon={<Fuel size={26} strokeWidth={2.2} aria-hidden />}
            onClick={resume ? resume.onContinue : onFuel}
          />
        </>
      }
    >
      {/* Um painel só: o carro em andamento, a soma de hoje, a fila de envio e os carros são peças dele. */}
      <Panel className="hm">
        {resume && (
          <Piece className="hm-resume">
            <div className="hm-resume__row">
              <Sphere tone="run" size={48}>
                <Fuel size={24} />
              </Sphere>
              <span className="hm-queue__text">
                <strong>Ônibus {resume.car} em andamento</strong>
                <span>
                  {resume.next === 'review'
                    ? 'Leituras prontas. Falta registrar.'
                    : resume.pumpStart != null
                      ? `Início da bomba: ${fmtL(resume.pumpStart)} L. Falta a leitura do fim.`
                      : resume.next === 'pumpStart'
                        ? 'Falta a bomba, antes e depois de abastecer.'
                        : 'Faltam o hodômetro e a bomba.'}
                </span>
              </span>
            </div>
            {dropping ? (
              <>
                <Notice inset tone="warn" title={`Descartar o ônibus ${resume.car}?`}>
                  A leitura do início da bomba se perde, e aquele visor não dá para fotografar de novo.
                </Notice>
                <div className="hm-resume__keys">
                  <Button onClick={() => setDropping(false)}>Manter o ônibus</Button>
                  <Button
                    crit
                    icon={<Trash2 size={20} aria-hidden />}
                    onClick={() => {
                      setDropping(false);
                      onFuel();
                    }}
                  >
                    Descartar
                  </Button>
                </div>
              </>
            ) : (
              <Button full onClick={() => (resume.pumpStart != null ? setDropping(true) : onFuel())}>
                Abastecer outro ônibus
              </Button>
            )}
          </Piece>
        )}
        <div className="hm-stats">
          <Piece tight>
            <Lens label="Abastecido hoje" size={sum.length > 9 ? 'sm' : 'md'} value={sum} unit="L" />
          </Piece>
          <Piece tight className="hm-count">
            <Sphere tone={count ? 'run' : 'off'} size={count > 99 ? 56 : 52}>
              {count}
            </Sphere>
            <span className="t-label">ônibus</span>
          </Piece>
        </div>
        <QueueLine queue={queue} onQueue={onQueue} />
        {list.length > 0 ? (
          <Piece className="hm-cars">
            <span className="t-label">Ônibus de hoje</span>
            <div className="rows">
              {list.map((r) => {
                const tone = totals.refused.has(r.clientId) ? 'crit' : queuedIds.has(r.clientId) ? 'wait' : 'ok';
                return (
                  <div key={r.clientId} className="hm-car">
                    <CarName v={{ code: r.vehicleCode ?? r.vehicleLabel, ccoPrefix: r.vehicleLabel }} />
                    <span className="t-num t-num--md">
                      {fmtL(r.liters)} <span className="hm-car__unit">L</span>
                    </span>
                    {/* Três linhas em todo carro, sempre nos mesmos lugares: prefixo e litros; hora e km; quem abasteceu e o envio. */}
                    <span className="t-muted hm-car__meta">
                      {fmtTime(r.at)}
                      {r.odometerKm != null && ` · ${fmtKm(r.odometerKm)} km`}
                    </span>
                    <span className="t-muted hm-car__by">{r.by}</span>
                    <State tone={tone}>{tone === 'crit' ? 'recusado' : tone === 'wait' ? 'na fila' : 'enviado'}</State>
                  </div>
                );
              })}
            </div>
          </Piece>
        ) : (
          <Piece className="hm-empty">
            <Sphere tone="off" size={52}>
              <Fuel size={24} />
            </Sphere>
            <strong className="t-head">Nenhum ônibus abastecido hoje</strong>
            <span className="t-muted">Os ônibus de hoje aparecem aqui, com o envio de cada um.</span>
          </Piece>
        )}
      </Panel>
    </Screen>
  );
}
