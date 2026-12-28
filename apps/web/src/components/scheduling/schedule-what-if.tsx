import { SCHEDULE_TZ, type WhatIfRequest, type WhatIfResponse } from '@app/shared';
import {
  WhatIfBasis,
  WhatIfConsole,
  WhatIfNote,
  dayMonth,
  monthNamePt,
  pullOutAlternative,
  pullOutNote,
  toTiles,
  useWhatIf,
  whatIfBasis,
  whatIfHeading,
  type WhatIfTile,
} from '@/components/simulations';
import { ApiError } from '@/lib/api-client';
import './schedule-what-if.css';

/** Mês corrente em Brasília (AAAA-MM), para o título antes da primeira resposta. */
function currentMonth(): string {
  return new Date().toLocaleDateString('sv-SE', { timeZone: SCHEDULE_TZ }).slice(0, 7);
}

/** Duração da parada pelo pacote (minutos de execução), em meia hora; sem estimativa, 7 h. */
export function stopHours(minutes: number | null | undefined): number {
  if (!minutes || minutes <= 0) return 7;
  return Math.min(72, Math.max(0.5, Math.round((minutes / 60) * 2) / 2));
}

/** As quatro peças enquanto a primeira conta não volta: os rótulos no lugar, sob o véu. */
function waitingTiles(month: string, pullOutDay?: string): WhatIfTile[] {
  return [
    { label: 'Disponibilidade do mês', value: '—', tone: 'neutro' },
    { label: 'Horas disponíveis no mês', value: '—', tone: 'neutro' },
    { label: pullOutDay ? `Prontos na saída de ${dayMonth(pullOutDay)}` : 'Prontos na saída das 4h', value: '—', tone: 'neutro' },
    { label: `MKBF de ${monthNamePt(month)}`, value: '—', tone: 'neutro' },
  ];
}

/** Sem início marcado (a ação começa agora): a frase da saída sem comparação. */
function nowNote(resp: WhatIfResponse, total: number): string | null {
  const hit = [...resp.availability.readyAtPullOut].sort((a, b) => a.carsDelta - b.carsDelta)[0];
  if (!hit || hit.carsDelta >= 0) return null;
  const n = -hit.carsDelta;
  const who = n >= total ? (total === 1 ? 'o carro não fica pronto' : `os ${total} carros não ficam prontos`) : `${n} dos ${total} carros não ${n === 1 ? 'fica pronto' : 'ficam prontos'}`;
  return `Com a preventiva, ${who} para a saída de ${dayMonth(hit.day)}.`;
}

/**
 * O bloco "O que muda em <mês>" das janelas de Programar parada e Encaixar preventiva (prévia C
 * aprovada em 28/12/2026): o console antes × depois do simulador, a linha do relógio quando a hora
 * tira carros da saída das 4h e a base da conta em texto pequeno. O sistema calcula as duas
 * simulações (a hora escolhida e a comparação); aqui só se desenha.
 *
 * `request` nulo: falta o dado para simular, e `idle` diz o que escolher.
 */
export function ScheduleWhatIf({
  request,
  cars,
  pullOutDay,
  recalc,
  idle,
}: {
  request: WhatIfRequest | null;
  /** Quantos carros a ação segura ("o carro", "os 5 carros"). */
  cars: number;
  /** Dia da parada (AAAA-MM-DD), para o rótulo "Prontos na saída de dd/mm". */
  pullOutDay?: string;
  /** Complemento da legenda: "recalcula a cada troca de dia ou hora". */
  recalc?: string;
  idle?: string;
}) {
  const sim = useWhatIf(request, { alternative: pullOutAlternative });
  const month = sim.data?.month ?? request?.month ?? currentMonth();
  const coverage = sim.data?.coverage.replace(/\.$/, '');
  const legend = [coverage, recalc].filter(Boolean).join(' · ') || undefined;
  const heading = whatIfHeading(month);

  if (!request) {
    return idle ? (
      <section className="swi" aria-label={heading}>
        <h3 className="swi__title">{heading}</h3>
        <p className="tp-muted swi__idle">{idle}</p>
      </section>
    ) : null;
  }

  // Recusa do motor (400: início no passado, carro fora da frota) vem com o motivo em português; falha de rede ou do servidor, a frase padrão.
  const error =
    sim.error && !sim.busy
      ? sim.error instanceof ApiError && sim.error.body.statusCode >= 400 && sim.error.body.statusCode < 500 && sim.error.body.statusCode !== 401 && sim.error.body.statusCode !== 403
        ? sim.error.message
        : 'Não foi possível simular. Tente novamente.'
      : null;
  if (error) {
    return (
      <section className="swi" aria-label={heading}>
        <h3 className="swi__title">{heading}</h3>
        <p className="tp-muted swi__idle">{error}</p>
      </section>
    );
  }

  const data = sim.data;
  const start = sim.request?.actions[0]?.kind === 'HOLD' ? sim.request.actions[0].start : undefined;
  const altStart = sim.alternativeRequest?.actions[0]?.kind === 'HOLD' ? sim.alternativeRequest.actions[0].start : undefined;
  const note = data
    ? start
      ? pullOutNote({ resp: data, start }, sim.alternative && altStart ? { resp: sim.alternative, start: altStart } : null, cars)
      : nowNote(data, cars)
    : null;
  const basis = data ? whatIfBasis(data) : '';
  const tiles = data ? toTiles(data, { monthName: true, reference: sim.alternative, pullOutDay }) : waitingTiles(month, pullOutDay);

  return (
    // Enquanto recalcula, a frase do relógio e a base ainda são do pedido anterior: ficam apagadas junto com o console.
    <section className={`swi${sim.busy || sim.loading ? ' is-busy' : ''}`} aria-label={heading} aria-busy={sim.busy || sim.loading}>
      <WhatIfConsole title={heading} legend={legend} tiles={tiles} busy={sim.busy || sim.loading} />
      {note && <WhatIfNote>{note}</WhatIfNote>}
      {basis && <WhatIfBasis>{basis}</WhatIfBasis>}
    </section>
  );
}
