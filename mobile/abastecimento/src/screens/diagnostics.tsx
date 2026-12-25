import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import { AlertTriangle, Check, ChevronDown, CircleHelp, CloudUpload, Copy, LoaderCircle, RotateCw, Share2, WifiOff } from 'lucide-react';
import { STATUS_TEXT, UPLOAD_DATA_TEXT, blankSteps, crashed, fmtMs, runDiagnosis, runUploadStep, stamp, type Diagnosis, type Options, type Probes, type Step, type StepId, type StepStatus, type Verdict } from '../lib/diagnosis';
import { copyReport, diagnosisOptions, diagnosisProbes, shareReport } from '../lib/netdiag';
import { Button, Led, MainAction, Panel, Screen, Sphere, State, TopBar, type Tone } from '../ui';
import './diagnostics.css';

/**
 * Diagnóstico de conexão: roda dez verificações, do aparelho até o servidor, mostra cada uma
 * com o resultado, o tempo e o detalhe técnico (aberto no toque), e termina com o veredito em
 * português simples e um relatório em texto para copiar ou compartilhar.
 *
 * Funciona sem login e não grava nada: chamadas de leitura e, no passo "Envio grande", um corpo
 * de teste que a API rejeita sem gravar (cerca de 6 MB de dados; em rede medida, só depois de a
 * pessoa confirmar na própria linha do passo). As regras ficam em
 * src/lib/diagnosis.ts; as verificações do Android, em NetDiagPlugin.java (src/lib/netdiag.ts).
 * A tela é autossuficiente: recebe só `onClose`. `probes` e `options` existem para os testes.
 */

/**
 * Luz de cada resultado: certo verde, atenção âmbar, falhou roxo (a causa), consequência, não
 * conclusivo e não rodou cinza. Nunca vermelho. Só a causa fica em roxo: o passo que falha por causa de outro
 * não disputa a atenção com ela.
 */
const STATUS_TONE: Record<StepStatus, Tone> = { pending: 'wait', running: 'run', ok: 'ok', warn: 'part', fail: 'late', effect: 'wait', unknown: 'wait', held: 'wait' };
const VERDICT_TONE: Record<Verdict['tone'], Tone> = { ok: 'ok', attention: 'part', neutral: 'wait' };

const hostOf = (server: string) => server.replace(/^https?:\/\//, '');
/** "23/12 às 11:58" */
const when = (ms: number) => {
  const [day, time] = stamp(ms).split(' ');
  return `${day!.slice(0, 5)} às ${time!.slice(0, 5)}`;
};
/** Palavra com hífen não quebra no meio da linha ("Wi-" numa linha e "Fi" na outra): o hífen vai entre dois unificadores, que não têm desenho. */
const nb = (text: string) => text.replace(/(\p{L})-(\p{L})/gu, '$1\u2060-\u2060$2');

function StepRow({ step, open, onToggle, onConfirm }: { step: Step; open: boolean; onToggle: () => void; onConfirm?: () => void }) {
  const waiting = step.status === 'pending' || step.status === 'running';
  const tone = STATUS_TONE[step.status];
  const canOpen = !waiting && step.detail.length > 0;
  const id = `dg-raw-${step.id}`;
  const body = (
    <>
      <span className="dg-step__light">{step.status === 'running' ? <LoaderCircle size={18} className="spin" aria-hidden /> : <Led tone={tone} />}</span>
      <span className="dg-step__main">
        <span className="dg-step__top">
          <b>
            {step.n}. {step.title}
          </b>
          {step.ms != null && !waiting && <i>{fmtMs(step.ms)}</i>}
        </span>
        <span className="dg-step__sum">
          <em className={`dg-word dg-word--${tone}`}>{STATUS_TEXT[step.status]}{waiting ? '' : '.'}</em>
          {!waiting && ` ${nb(step.summary)}`}
        </span>
      </span>
      {canOpen && <ChevronDown size={22} className="dg-step__chev" aria-hidden />}
    </>
  );
  return (
    <li className={`piece piece--low dg-step dg-step--${step.status}${open ? ' is-open' : ''}`}>
      {canOpen ? (
        <button type="button" className="dg-step__head" onClick={onToggle} aria-expanded={open} aria-controls={id}>
          {body}
        </button>
      ) : (
        <div className="dg-step__head">{body}</div>
      )}
      {step.status === 'held' && onConfirm && (
        // Em rede medida o envio de teste espera a pessoa: o custo em dados está na frase acima e na tecla.
        <div className="dg-step__ask">
          <Button full icon={<CloudUpload size={20} aria-hidden />} onClick={onConfirm}>
            Testar envio grande
          </Button>
        </div>
      )}
      {canOpen && open && (
        <div className="dg-step__raw" id={id} aria-label={`Detalhe técnico: ${step.title}`}>
          {step.detail.map((line, i) => (
            <span key={i}>{line}</span>
          ))}
        </div>
      )}
    </li>
  );
}

function VerdictPiece({ result, onConfirm }: { result: Diagnosis; onConfirm?: () => void }) {
  const v = result.verdict;
  const tone = VERDICT_TONE[v.tone];
  const Icon = v.tone === 'ok' ? Check : v.code === 'no-network' ? WifiOff : v.tone === 'neutral' ? CircleHelp : AlertTriangle;
  return (
    <section className={`piece dg-verdict dg-verdict--${tone}`} aria-live="polite">
      <div className="dg-verdict__head">
        <Sphere tone={tone} size={46}>
          <Icon size={24} strokeWidth={2.6} />
        </Sphere>
        <div className="grow">
          <span className="t-label">Resultado</span>
          <h2 className="dg-verdict__title">{nb(v.title)}</h2>
        </div>
      </div>
      <p className="t-lead">{nb(v.what)}</p>
      <div className="dg-todo">
        <h3 className="t-label">O que fazer</h3>
        <ul className="dg-advice">
          {v.todo.map((x) => (
            <li key={x}>{nb(x)}</li>
          ))}
        </ul>
        {result.facts.upload?.held && onConfirm && (
          // O teste que falta fica à vista no próprio resultado, e não só lá embaixo, no passo 9.
          <Button full icon={<CloudUpload size={20} aria-hidden />} onClick={onConfirm}>
            Testar envio grande
          </Button>
        )}
      </div>
      <p className="dg-verdict__meta">
        {hostOf(result.server)} · {when(result.startedAt)}
      </p>
    </section>
  );
}

function Progress({ steps, server }: { steps: Step[]; server: string }) {
  const done = steps.filter((s) => s.status !== 'pending' && s.status !== 'running').length;
  const now = steps.find((s) => s.status === 'running');
  return (
    <section className="piece dg-verdict" role="status">
      <div className="dg-verdict__head">
        <Sphere tone="run" size={46}>
          <LoaderCircle size={24} strokeWidth={2.6} className="spin" />
        </Sphere>
        <div className="grow">
          <span className="t-label">
            Passo {now?.n ?? Math.min(done + 1, steps.length)} de {steps.length}
          </span>
          <h2 className="dg-verdict__title">{now ? now.title : 'Verificando'}</h2>
        </div>
      </div>
      <span className="channel channel--busy dg-progress" style={{ '--fill': `${(done / steps.length) * 100}%` } as CSSProperties}>
        <i />
      </span>
      <p className="t-lead">Verificando o caminho do aparelho até {hostOf(server)}. Costuma levar menos de um minuto; em rede ruim, até dois. Nada é gravado.</p>
      <p className="dg-verdict__meta">O passo "Envio grande" usa {UPLOAD_DATA_TEXT} de dados. Em dados móveis, só roda se você confirmar.</p>
    </section>
  );
}

export function Diagnostics({ onClose, probes, options }: { onClose: () => void; probes?: Probes; options?: Options }) {
  const [steps, setSteps] = useState<Step[]>(blankSteps);
  const [result, setResult] = useState<Diagnosis | null>(null);
  const [open, setOpen] = useState<ReadonlySet<StepId>>(new Set());
  const [note, setNote] = useState<{ text: string; ok: boolean } | null>(null);
  const [copied, setCopied] = useState(false);
  const [opts] = useState<Options>(() => options ?? diagnosisOptions());
  // Só a rodada mais nova escreve na tela: "Rodar de novo" no meio de uma rodada não mistura resultados.
  const round = useRef(0);
  const head = useRef<HTMLDivElement>(null);
  const timers = useRef<{ note?: ReturnType<typeof setTimeout>; copied?: ReturnType<typeof setTimeout> }>({});

  /** O progresso e o resultado ficam no topo: quem estava lendo os passos lá embaixo é levado até eles. */
  const toTop = () => head.current?.closest('.screen__body')?.scrollTo({ top: 0 });

  /** Aviso do rodapé: aparece a cada toque e some sozinho. */
  const say = (text: string, ok: boolean) => {
    clearTimeout(timers.current.note);
    setNote({ text, ok });
    timers.current.note = setTimeout(() => setNote(null), 6000);
  };

  const run = useCallback(async () => {
    const mine = ++round.current;
    const startedAt = Date.now();
    let latest = blankSteps();
    setResult(null);
    setNote(null);
    setCopied(false);
    setOpen(new Set());
    setSteps(latest);
    toTop();
    let done: Diagnosis;
    try {
      done = await runDiagnosis(probes ?? diagnosisProbes(), opts, (s) => {
        latest = s;
        if (round.current === mine) setSteps(s);
      });
    } catch (err) {
      // Nada deixa a tela presa em "Verificando": o que já rodou vira relatório.
      done = crashed(opts, latest, err, startedAt);
    }
    if (round.current !== mine) return;
    setSteps(done.steps);
    setResult(done);
    toTop();
  }, [probes, opts]);

  /** A pessoa confirmou o uso de dados: roda só o "Envio grande" e refaz o resultado. */
  const runHeld = useCallback(async () => {
    const base = result;
    if (!base) return;
    const mine = ++round.current;
    setResult(null);
    setNote(null);
    setCopied(false);
    toTop();
    let done: Diagnosis;
    try {
      done = await runUploadStep(base, probes ?? diagnosisProbes(), opts, (s) => {
        if (round.current === mine) setSteps(s);
      });
    } catch {
      // O que já estava pronto continua valendo.
      done = base;
    }
    if (round.current !== mine) return;
    setSteps(done.steps);
    setResult(done);
    toTop();
  }, [result, probes, opts]);

  // A pessoa abriu a tela para descobrir o que há: o diagnóstico começa sozinho.
  useEffect(() => {
    void run();
    const pending = timers.current;
    return () => {
      round.current++;
      clearTimeout(pending.note);
      clearTimeout(pending.copied);
    };
  }, [run]);

  const toggle = (id: StepId) =>
    setOpen((was) => {
      const next = new Set(was);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  const running = !result;
  const allOpen = !!result && result.steps.every((s) => !s.detail.length || open.has(s.id));

  return (
    <Screen
      top={<TopBar eyebrow="Abastecimento" title="Diagnóstico de conexão" onBack={onClose} />}
      footer={
        <div className="dg-foot">
          <MainAction
            label={running ? 'Verificando' : 'Compartilhar relatório'}
            busy={running}
            icon={<Share2 size={22} aria-hidden />}
            onClick={async () => {
              if (!result) return;
              if (await shareReport(result.report)) return setNote(null);
              // Sem como compartilhar (ou a pessoa fechou a folha), o relatório fica copiado.
              if (await copyReport(result.report)) say('Relatório copiado. Cole no WhatsApp ou no e-mail.', true);
              else say('Não foi possível compartilhar. Toque em Copiar relatório e cole na mensagem.', false);
            }}
            note={
              note && (
                <span role="status">
                  <State tone={note.ok ? 'ok' : 'part'}>{note.text}</State>
                </span>
              )
            }
          />
          <div className="foot__row">
            <Button
              icon={copied ? <Check size={20} aria-hidden /> : <Copy size={20} aria-hidden />}
              disabled={running}
              onClick={async () => {
                if (!result) return;
                // O retorno vem no próprio botão, a cada toque.
                clearTimeout(timers.current.copied);
                setCopied(false);
                if (await copyReport(result.report)) {
                  setNote(null);
                  setCopied(true);
                  timers.current.copied = setTimeout(() => setCopied(false), 2500);
                } else {
                  say('Não foi possível copiar. Tire uma foto da tela e envie ao PCM da garagem.', false);
                }
              }}
            >
              <span aria-live="polite">{copied ? 'Copiado' : 'Copiar relatório'}</span>
            </Button>
            {/* Fica ligado durante a rodada: se uma verificação demorar, a pessoa recomeça sem sair da tela. */}
            <Button icon={<RotateCw size={20} aria-hidden />} onClick={() => void run()}>
              {running ? 'Recomeçar' : 'Rodar de novo'}
            </Button>
          </div>
        </div>
      }
    >
      <Panel className="dg">
        <div className="dg-head" ref={head}>
          {result ? <VerdictPiece result={result} onConfirm={() => void runHeld()} /> : <Progress steps={steps} server={opts.server} />}
        </div>
        <div className="dg-list">
          <div className="dg-list__head">
            <h2 className="t-label">Verificações</h2>
            {result && (
              <button type="button" className="dg-all" onClick={() => setOpen(allOpen ? new Set() : new Set(result.steps.filter((s) => s.detail.length).map((s) => s.id)))}>
                {allOpen ? 'Recolher detalhes' : 'Abrir detalhes'}
              </button>
            )}
          </div>
          <ol className="dg-steps">
            {steps.map((s) => (
              <StepRow key={s.id} step={s} open={open.has(s.id)} onToggle={() => toggle(s.id)} onConfirm={result ? () => void runHeld() : undefined} />
            ))}
          </ol>
        </div>
      </Panel>
    </Screen>
  );
}
