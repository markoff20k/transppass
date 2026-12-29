import type { KeyboardEvent } from 'react';
import { Package, Users } from 'lucide-react';
import { CarCode } from '@/components/ui/car-code';
import { MISSED_STOP, addDays, dayMonth, stopsText, weekdayDay, type StopGroups, type StopView } from './stops';

/** Acima disso o grupo mostra as primeiras e um caminho para a lista inteira, já filtrada. */
const GROUP_MAX = 5;

export interface StopActions {
  /** Quem programa a parada (ADMIN e PCM): só para ele o próximo passo da que não parou é Reprogramar. */
  canReschedule: boolean;
  onOpen: (id: string) => void;
  onReschedule: (id: string) => void;
  onOpenOrder: (id: string) => void;
  /** Abre "Todas as paradas" filtrada pela situação ou pelo dia (dd/mm/aaaa). */
  onSeeAll: (filter?: { status?: string; date?: string }) => void;
}

/** O próximo passo da parada: um botão só por linha. */
export function nextStep(v: StopView, a: StopActions): { label: string; primary: boolean; run: () => void } {
  if (v.situation === 'missed' && a.canReschedule) return { label: 'Reprogramar', primary: true, run: () => a.onReschedule(v.stop.id) };
  if (v.situation === 'running') return { label: 'Ver a OS', primary: false, run: () => a.onOpenOrder(v.stop.id) };
  return { label: 'Ver a parada', primary: false, run: () => a.onOpen(v.stop.id) };
}

const fullDay = (day: string) => `${dayMonth(day)}/${day.slice(0, 4)}`;

/**
 * Agenda das paradas (visão padrão do cartão): o que não parou, hoje, amanhã e o consolidado dos
 * próximos dias. Cada linha tem a situação num selo e um botão de próximo passo; clicar na linha
 * abre o detalhe da parada.
 */
export function StopsAgenda({ groups, today, actions, onOpenWeek }: { groups: StopGroups; today: string; actions: StopActions; onOpenWeek: () => void }) {
  const tomorrow = groups.tomorrow[0]?.day;
  const weekCount = groups.week.reduce((n, d) => n + d.stops.length, 0);
  const rest = groups.later.length + groups.undated.length;

  const row = (v: StopView, when: string) => {
    const step = nextStep(v, actions);
    const open = () => actions.onOpen(v.stop.id);
    const onKey = (e: KeyboardEvent) => {
      if (e.target !== e.currentTarget) return;
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        open();
      }
    };
    return (
      <div key={v.stop.id} className="pva-row" role="button" tabIndex={0} onClick={open} onKeyDown={onKey} aria-label={`Parada do carro ${v.stop.vehicleCode}, ${v.label}. Abrir o detalhe`}>
        <div className="pva-main">
          <span className="pva-l1">
            <CarCode code={v.stop.vehicleCode} />
            <span className="pva-pk">{v.stop.packageName}</span>
          </span>
          <span className="pva-l2">
            <span className="pva-when">{when}</span>
            <span className={`pva-m is-${v.kit.tone}`}><Package size={13} aria-hidden />{v.kit.label}</span>
            <span className={`pva-m is-${v.team.tone}`}><Users size={13} aria-hidden />{v.team.label}</span>
          </span>
        </div>
        <span className={`tp-badge tp-badge--status ${v.badge}`}>{v.label}</span>
        <button
          type="button"
          className={`tp-btn ${step.primary ? 'tp-btn--primary' : 'tp-btn--secondary'} tp-btn--sm`}
          onClick={(e) => {
            e.stopPropagation();
            step.run();
          }}
        >
          {step.label}
        </button>
      </div>
    );
  };

  const group = (key: string, title: string, hint: string, list: StopView[], when: (v: StopView) => string, empty: string | null, more?: () => void, late = false) => {
    if (list.length === 0 && empty === null) return null;
    const shown = list.length > GROUP_MAX ? list.slice(0, GROUP_MAX) : list;
    const hidden = list.length - shown.length;
    return (
      <section key={key} className="pva-group" aria-label={title}>
        <header className={`pva-g${late ? ' is-late' : ''}`}>
          <b>{title}</b>
          <span>{hint}</span>
        </header>
        {list.length === 0 ? <p className="pva-none">{empty}</p> : shown.map((v) => row(v, when(v)))}
        {hidden > 0 && more && (
          <div className="pva-more">
            <span>Mais {stopsText(hidden)} neste grupo</span>
            <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" onClick={more}>Ver todas</button>
          </div>
        )}
      </section>
    );
  };

  const dayTime = (v: StopView) => (v.time ? `${weekdayDay(v.day)} · ${v.time}` : weekdayDay(v.day));
  // Hoje: a hora marcada; a parada em execução iniciada em outro dia diz desde quando.
  const todayWhen = (v: StopView) => (v.day !== today ? `desde ${weekdayDay(v.day)}` : (v.time ?? 'sem hora marcada'));

  return (
    <div className="pva">
      {group('missed', MISSED_STOP, `${stopsText(groups.missed.length)} com a data vencida`, groups.missed, dayTime, null, () => actions.onSeeAll({ status: MISSED_STOP }), true)}
      {group('today', 'Hoje', weekdayDay(today), groups.today, todayWhen, 'Nenhuma parada hoje.', () => actions.onSeeAll({ date: fullDay(today) }))}
      {group('tomorrow', 'Amanhã', weekdayDay(tomorrow ?? addDays(today, 1)), groups.tomorrow, (v) => v.time ?? 'sem hora marcada', 'Nenhuma parada amanhã.', () => actions.onSeeAll({ date: fullDay(tomorrow ?? addDays(today, 1)) }))}
      {(weekCount > 0 || rest > 0) && (
        <section className="pva-group" aria-label="Esta semana">
          <header className="pva-g">
            <b>Esta semana</b>
            <span>{weekCount > 0 ? `${stopsText(weekCount)} até ${weekdayDay(groups.horizon)}` : `nenhuma parada até ${weekdayDay(groups.horizon)}`}</span>
          </header>
          <div className="pva-week">
            <div className="pva-days">
              {groups.week.map((d) => (
                <div key={d.day} className="pva-day">
                  <b>{weekdayDay(d.day)}</b>
                  <span>{stopsText(d.stops.length)}</span>
                </div>
              ))}
              {groups.later.length > 0 && (
                <div className="pva-day">
                  <b>depois de {dayMonth(groups.horizon)}</b>
                  <span>{stopsText(groups.later.length)}</span>
                </div>
              )}
              {groups.undated.length > 0 && (
                <div className="pva-day">
                  <b>sem data marcada</b>
                  <span>{stopsText(groups.undated.length)}</span>
                </div>
              )}
            </div>
            <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" onClick={onOpenWeek}>Abrir a semana</button>
          </div>
        </section>
      )}
    </div>
  );
}
