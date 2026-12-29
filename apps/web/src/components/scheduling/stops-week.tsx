import { useLayoutEffect, useRef, useState } from 'react';
import { SCHEDULE_STATUS_LABELS, ScheduleStatus } from '@app/shared';
import { EmptyState } from '@/components/ui/empty-state';
import { CarCode } from '@/components/ui/car-code';
import { AGENDA_DAYS, MISSED_STOP, addDays, dayMonth, daysBetween, stopsText, weekdayOf, type StopGroups, type StopView } from './stops';
import type { StopActions } from './stops-agenda';

/** A partir desta largura do quadro cabem os 7 dias; abaixo, 5 dias e a coluna "Depois". */
const FULL_WEEK_MIN = 1060;
/** Com 5 ou mais paradas num dia, a coluna mostra as 4 primeiras e o caminho para a lista. */
const DAY_MAX = 4;

/** No lugar da hora, quando a parada ainda não tem dia marcado: o dia da coluna é a previsão pelo km. */
const FORECAST = 'previsão';

/** Iguala a altura dos cartões do quadro pela do mais alto. */
function level(root: HTMLElement) {
  root.style.removeProperty('--pvw-card-h');
  let max = 0;
  for (const el of root.querySelectorAll<HTMLElement>('.pvw-stop')) max = Math.max(max, el.offsetHeight);
  if (max > 0) root.style.setProperty('--pvw-card-h', `${max}px`);
}

const Ok = () => (
  <svg className="pvw-ic" viewBox="0 0 16 16" width="14" height="14" aria-hidden>
    <circle cx="8" cy="8" r="7" fill="var(--color-success)" />
    <path d="M4.9 8.2l2.1 2.1 4.1-4.4" fill="none" stroke="#fff" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);
const Ring = ({ wait = false }: { wait?: boolean }) => (
  <svg className="pvw-ic" viewBox="0 0 16 16" width="14" height="14" aria-hidden>
    <circle cx="8" cy="8" r="5.9" fill="none" stroke={wait ? 'var(--color-border-strong)' : 'var(--color-warning)'} strokeWidth="2.2" />
  </svg>
);

export interface NoStopSummary {
  /** Carros com a preventiva vencida ou próxima do limite e ainda sem parada programada. */
  total: number;
  overdue: number;
  limit: number;
}

/** "Revisão A — 15.000 km" em duas linhas que não se partem: o nome e o km. */
function splitPackage(name: string): [string, string | null] {
  const m = name.match(/^(.*?)\s+[—–·-]\s+(.*)$/);
  return m ? [m[1]!, m[2]!] : [name, null];
}

/**
 * Visão Semana das paradas: uma coluna por dia (a primeira, em roxo, com as que não pararam), cada
 * parada num cartão compacto com a situação, o carro, a hora, o pacote e os dois sinais (kit e
 * equipe). Embaixo, os carros que ainda não têm data. Clicar no cartão abre o detalhe da parada.
 */
export function StopsWeek({
  groups,
  today,
  actions,
  noStop,
  canCreate,
  onSeeNoStop,
  onCreate,
}: {
  groups: StopGroups;
  today: string;
  actions: StopActions;
  noStop: NoStopSummary | null;
  canCreate: boolean;
  onSeeNoStop: () => void;
  onCreate: () => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const el = host.current;
    if (!el) return;
    setWidth(el.clientWidth);
    const ro = new ResizeObserver(() => {
      setWidth(el.clientWidth);
      level(el);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  // Todos os cartões da mesma altura: a do mais alto (nome de pacote que quebra linha), medida a cada desenho.
  useLayoutEffect(() => {
    if (host.current) level(host.current);
  });
  const nDays = width === 0 || width >= FULL_WEEK_MIN ? AGENDA_DAYS : 5;

  // As paradas de cada dia: hoje (com as que estão em execução), amanhã e os dias seguintes.
  const byDay = new Map<string, StopView[]>([[today, groups.today], [addDays(today, 1), groups.tomorrow], ...groups.week.map((d) => [d.day, d.stops] as [string, StopView[]])]);
  const days = Array.from({ length: nDays }, (_, i) => addDays(today, i));
  // O que não coube nos dias à vista: os dias além deles e as de depois do horizonte. As sem data marcada
  // (previsão pelo km já passada) não são "depois": têm a linha própria embaixo.
  const beyond = [...Array.from({ length: AGENDA_DAYS - nDays }, (_, i) => byDay.get(addDays(today, nDays + i)) ?? []).flat(), ...groups.later];
  const undated = groups.undated.length;
  const lastShown = days[days.length - 1]!;

  const card = (v: StopView, when: string) => {
    const [name, km] = splitPackage(v.stop.packageName);
    const ago = v.situation === 'missed' ? daysBetween(v.day, today) : 0;
    const state = v.situation === 'missed' ? (ago === 1 ? 'Ontem' : `Há ${ago} dias`) : SCHEDULE_STATUS_LABELS[v.stop.status];
    // O ponto segue o estado da parada (confirmada é verde mesmo sem kit: o kit tem o próprio sinal).
    const dot = v.situation === 'missed' ? 'missed' : v.stop.status === ScheduleStatus.IN_EXECUTION ? 'running' : v.stop.status === ScheduleStatus.CONFIRMED ? 'confirmed' : 'planned';
    return (
      <button
        key={v.stop.id}
        type="button"
        className={`pvw-stop is-${dot}`}
        onClick={() => actions.onOpen(v.stop.id)}
        aria-label={`Parada do carro ${v.stop.vehicleCode}, ${v.label}, ${when}. Abrir o detalhe`}
      >
        <span className="pvw-st">{state}</span>
        <span className="pvw-top">
          <CarCode code={v.stop.vehicleCode} />
          {when === FORECAST ? <span className="pvw-forecast">{when}</span> : when && <time>{when}</time>}
        </span>
        <span className="pvw-pkg">
          <b>{name}</b>
          {km && <span>{km}</span>}
        </span>
        <span className="pvw-hr" aria-hidden />
        <span className={`pvw-sig is-${v.kit.tone}`}>
          {v.kit.tone === 'ok' ? <Ok /> : <Ring wait={v.kit.tone === 'wait'} />}
          {v.kit.tone === 'miss' ? 'Falta kit' : v.kit.label}
        </span>
        <span className={`pvw-sig is-${v.team.tone}`}>
          {v.team.tone === 'ok' ? <Ok /> : <Ring />}
          {v.team.tone === 'ok' ? 'Equipe pronta' : 'Falta equipe'}
        </span>
      </button>
    );
  };

  const column = (key: string, cls: string, label: string, big: string, list: StopView[], when: (v: StopView) => string, more: () => void) => {
    const shown = list.length > DAY_MAX ? list.slice(0, DAY_MAX) : list;
    const hidden = list.length - shown.length;
    return (
      <div key={key} className={`pvw-col ${cls}`}>
        <div className="pvw-hd">
          <span>{label}</span>
          <b>{big}</b>
        </div>
        {list.length === 0 ? <div className="pvw-empty">Sem parada</div> : shown.map((v) => card(v, when(v)))}
        {hidden > 0 && (
          <button type="button" className="pvw-more" onClick={more}>
            +{hidden} {key === 'missed' ? 'que não pararam' : key === 'later' ? 'depois' : 'neste dia'}
          </button>
        )}
      </div>
    );
  };

  const fullDay = (day: string) => `${dayMonth(day)}/${day.slice(0, 4)}`;
  // A coluna "Depois" só entra quando há parada além dos dias à vista.
  const showLater = nDays < AGENDA_DAYS && beyond.length > 0;
  const dayCols = nDays + (showLater ? 1 : 0);

  return (
    <div className="pvw" ref={host}>
      {groups.total === 0 ? (
        <EmptyState title="Nenhuma parada nos próximos dias" hint="Programe a primeira pela lista de preventivas na tolerância." />
      ) : (
      <div className="pvw-board" style={{ gridTemplateColumns: `${groups.missed.length > 0 ? 'minmax(0, 1fr) 0 ' : ''}repeat(${dayCols}, minmax(0, 1fr))` }}>
        {groups.missed.length > 0 &&
          column('missed', 'is-late', MISSED_STOP, stopsText(groups.missed.length), groups.missed, (v) => dayMonth(v.day), () => actions.onSeeAll({ status: MISSED_STOP }))}
        {/* Um vão a mais separa o que não parou dos dias. */}
        {groups.missed.length > 0 && <span className="pvw-gap" aria-hidden />}
        {days.map((day, i) =>
          column(
            day,
            i === 0 ? 'is-today' : '',
            i === 0 ? 'Hoje' : i === 1 ? 'Amanhã' : weekdayOf(day),
            dayMonth(day),
            byDay.get(day) ?? [],
            // A parada em execução iniciada em outro dia fica em Hoje, com o dia em que começou.
            // Sem data marcada, o dia é só a previsão pelo km; com dia marcado e sem hora, o lugar da hora fica vazio.
            (v) => (v.day !== day ? dayMonth(v.day) : !v.stop.plannedDate ? FORECAST : (v.time ?? '')),
            () => actions.onSeeAll({ date: fullDay(day) }),
          ),
        )}
        {showLater && column('later', 'is-later', 'Depois', stopsText(beyond.length), beyond, (v) => dayMonth(v.day), () => actions.onSeeAll())}
      </div>
      )}
      {nDays === AGENDA_DAYS && beyond.length > 0 && (
        <p className="pvw-beyond">
          Mais {stopsText(beyond.length)} depois de {weekdayOf(lastShown)} {dayMonth(lastShown)}.
          <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" onClick={() => actions.onSeeAll()}>Ver todas</button>
        </p>
      )}
      {undated > 0 && (
        <p className="pvw-beyond">
          {stopsText(undated)} sem data marcada: a previsão pelo km já passou.
          <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" onClick={() => actions.onSeeAll()}>Ver todas</button>
        </p>
      )}
      {noStop && noStop.total > 0 && (
        <div className="pvw-nodate">
          <div className="pvw-nodate__hd">
            <span>Sem data</span>
            <b>{noStop.total.toLocaleString('pt-BR')} {noStop.total === 1 ? 'carro' : 'carros'}</b>
          </div>
          <div className="pvw-nodate__tx">
            <span className="pvw-nodate__l1">Com a preventiva vencida ou próxima do limite e ainda sem parada programada.</span>
            <span className="pvw-nodate__l2">
              {noStop.overdue > 0 && <span><i data-tone="pending" /><b>{noStop.overdue.toLocaleString('pt-BR')}</b> {noStop.overdue === 1 ? 'vencida' : 'vencidas'}</span>}
              {noStop.limit > 0 && <span><i data-tone="warn" /><b>{noStop.limit.toLocaleString('pt-BR')}</b> próximo do limite</span>}
            </span>
          </div>
          <div className="pvw-nodate__act">
            <button type="button" className="tp-btn tp-btn--ghost" onClick={onSeeNoStop}>Ver os carros</button>
            {canCreate && <button type="button" className="tp-btn tp-btn--primary" onClick={onCreate}>Programar parada</button>}
          </div>
        </div>
      )}
    </div>
  );
}
