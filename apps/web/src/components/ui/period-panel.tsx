import { useEffect, useRef, useState } from 'react';
import { Check, ChevronLeft, ChevronRight, X } from 'lucide-react';
import { isoOf, makePeriod, monthShort, periodLabel, rangeLabel, todayIso } from '@/lib/period';
import { useI18n } from '@/i18n/i18n.context';

export interface PeriodPanelPreset {
  id: string;
  label: string;
  from: string;
  to: string;
}

export interface PeriodPanelComparison {
  /** Nome curto do período de comparação: "setembro", "3º tri 2026", "período anterior". */
  name: string;
  /** Datas exatas: "1 set – 30 set 2026". */
  range: string;
}

/**
 * O painel de escolha de período, o mesmo em todo o sistema: atalhos à
 * esquerda, a grade de meses e trimestres de um ano, o ano inteiro, um
 * intervalo livre e o rodapé dizendo o que foi escolhido e com que período
 * será comparado. Quem usa (o seletor das telas de consumo, os cartões do
 * Dashboard) decide os atalhos, a regra de validação e a comparação; o
 * painel só devolve as duas datas.
 */
export function PeriodPanel({
  id,
  from,
  to,
  presets,
  onChoose,
  onClose,
  validate,
  compare,
  className,
  title,
  allOption,
  openEnded,
}: {
  id: string;
  /** Período vigente (AAAA-MM-DD, inclusivo). */
  from: string;
  to: string;
  presets: PeriodPanelPreset[];
  onChoose: (from: string, to: string) => void;
  onClose: () => void;
  /** Mensagem de erro para o intervalo digitado, ou null quando serve. */
  validate: (from: string, to: string) => string | null;
  compare: (from: string, to: string) => PeriodPanelComparison | null;
  className?: string;
  /** Título do painel quando ele não escolhe o período de análise da tela ("Data do registro"). */
  title?: string;
  /**
   * Filtro de data que pode ficar vazio: a opção "sem período" no alto dos atalhos. Enquanto ela
   * vale (`active`), nenhum atalho, mês ou intervalo aparece marcado e o rodapé diz só o nome dela.
   */
  allOption?: { label: string; hint?: string; active: boolean; onChoose: () => void };
  /**
   * Filtro de data que aceita um lado só ("desde 1 dez", "até 24 dez"). `from` e `to` são o que está
   * aplicado, com o lado aberto vazio. No intervalo, uma data só já vale e sai por `onChoose`, também com
   * o outro lado vazio; `label` dá o nome do intervalo aberto para o rodapé. Enquanto o aplicado é
   * aberto, nenhum atalho ou mês aparece marcado.
   */
  openEnded?: { from: string; to: string; label: (from: string, to: string) => string; onChoose: (from: string, to: string) => void };
}) {
  const { t } = useI18n();
  const today = todayIso();
  const thisYear = Number(today.slice(0, 4));
  const [year, setYear] = useState(Number(from.slice(0, 4)));
  // Sem período aplicado: `from` e `to` só situam o calendário; nada vem marcado nem preenchido.
  const unset = allOption?.active ?? false;
  const openApplied = openEnded != null && !unset && Boolean(openEnded.from) !== Boolean(openEnded.to);
  const [draftFrom, setDraftFrom] = useState(unset ? '' : openApplied ? openEnded.from : from);
  const [draftTo, setDraftTo] = useState(unset ? '' : openApplied ? openEnded.to : to);
  const first = useRef<HTMLButtonElement>(null);
  // Foco no primeiro atalho sem rolar a página: o painel ainda pode estar sendo posicionado.
  useEffect(() => first.current?.focus({ preventScroll: true }), []);

  const current = makePeriod(from, to);
  // Os dois campos vazios não pedem nada onde o filtro pode ficar sem data ou com um lado só: sem aviso, botão apagado.
  const blank = (unset || openEnded != null) && !draftFrom && !draftTo;
  // Um lado só, onde o filtro aceita: a data preenchida passa pelas mesmas regras de um dia.
  const oneSided = openEnded != null && Boolean(draftFrom) !== Boolean(draftTo);
  const error = blank ? null : oneSided ? validate(draftFrom || draftTo, draftFrom || draftTo) : validate(draftFrom, draftTo);
  const draft = error || blank || oneSided ? null : makePeriod(draftFrom, draftTo);
  const openDraft = oneSided && !error && !(openApplied && draftFrom === openEnded.from && draftTo === openEnded.to);
  const previewing = openDraft || (draft !== null && (unset || openApplied || draft.from !== current.from || draft.to !== current.to));
  const shown = draft !== null && previewing ? draft : current;
  // O rodapé diz o intervalo aberto pelo nome dele, sem contar dias: ele não tem fim (ou começo).
  const openName = openEnded == null ? null : openDraft ? openEnded.label(draftFrom, draftTo) : openApplied && !previewing ? openEnded.label(openEnded.from, openEnded.to) : null;
  const unmarked = unset || openApplied;
  const cmp = compare(shown.from, shown.to);
  // Rodapé: o nome do atalho quando o período é um deles ("Anteontem"); sem atalho, o nome que o
  // período tiver, e as datas só quando dizem algo além do nome (nunca "12 dez 2026 · 12 dez 2026").
  const shownName = presets.find((p) => p.from === shown.from && p.to === shown.to)?.label ?? periodLabel(shown);
  const shownRange = rangeLabel(shown.from, shown.to);

  // Mês, trimestre e ano chegam como datas cheias; makePeriod recua o fim até hoje quando é a unidade em curso.
  // Atalho da grade que passa do limite de quem usa (o ano numa tela de até 93 dias): as datas
  // vão para o intervalo livre, que mostra o motivo, em vez de pedir o que a tela não aceita.
  const pick = (f: string, tt: string) => {
    const p = makePeriod(f, tt);
    if (validate(p.from, p.to)) {
      setDraftFrom(p.from);
      setDraftTo(p.to);
      return;
    }
    onChoose(p.from, p.to);
  };
  const monthStart = (m0: number) => isoOf(year, m0, 1);
  const quarterStart = (q: number) => isoOf(year, (q - 1) * 3, 1);
  const isMonth = (m0: number) => !unmarked && current.kind === 'month' && current.from === monthStart(m0);
  const isQuarter = (q: number) => !unmarked && current.kind === 'quarter' && current.from === quarterStart(q);
  const isYear = !unmarked && current.kind === 'year' && current.from === isoOf(year, 0, 1);
  const currentM0 = Number(today.slice(5, 7)) - 1;
  const fill = (s: string, vars: Record<string, string | number>) => s.replace(/\{(\w+)\}/g, (_, k: string) => String(vars[k] ?? ''));

  return (
    <div id={id} role="dialog" aria-modal="false" aria-label={t.period.choose} className={`period__panel${className ? ` ${className}` : ''}`}>
      <div className="period__panel-head">
        <span>{title ?? t.period.title}</span>
        <button type="button" className="period__close" aria-label={t.period.close} onClick={onClose}>
          <X size={16} aria-hidden />
        </button>
      </div>

      <div className="period__body">
        <div className="period__presets" role="group" aria-label={t.period.shortcuts}>
          {allOption && (
            <button ref={first} type="button" className={`period__preset${unset ? ' is-active' : ''}`} aria-pressed={unset} onClick={allOption.onChoose}>
              <span>{allOption.label}</span>
              {allOption.hint && <span className="period__preset-range">{allOption.hint}</span>}
              {unset && <Check size={14} aria-hidden className="period__check" />}
            </button>
          )}
          {presets.map((pr, i) => {
            const active = !unmarked && pr.from === current.from && pr.to === current.to;
            return (
              <button key={pr.id} ref={i === 0 && !allOption ? first : undefined} type="button" className={`period__preset${active ? ' is-active' : ''}`} aria-pressed={active} onClick={() => onChoose(pr.from, pr.to)}>
                <span>{pr.label}</span>
                <span className="period__preset-range">{rangeLabel(pr.from, pr.to)}</span>
                {active && <Check size={14} aria-hidden className="period__check" />}
              </button>
            );
          })}
        </div>

        <div className="period__cal">
          <div className="period__year">
            <button type="button" className="tp-btn tp-btn--ghost period__step" aria-label={t.period.prevYear} onClick={() => setYear((y) => y - 1)}>
              <ChevronLeft size={16} aria-hidden />
            </button>
            <button
              type="button"
              className={`period__year-label${isYear ? ' is-active' : ''}`}
              aria-pressed={isYear}
              disabled={isoOf(year, 0, 1) > today}
              onClick={() => pick(isoOf(year, 0, 1), isoOf(year, 11, 31))}
              title={fill(t.period.wholeYear, { y: year })}
            >
              {year}
            </button>
            <button type="button" className="tp-btn tp-btn--ghost period__step" aria-label={t.period.nextYear} disabled={year >= thisYear} onClick={() => setYear((y) => y + 1)}>
              <ChevronRight size={16} aria-hidden />
            </button>
          </div>
          <div className="period__months" role="group" aria-label={fill(t.period.monthsOf, { y: year })}>
            {Array.from({ length: 12 }, (_, m0) => (
              <button
                key={m0}
                type="button"
                className={`period__cell${isMonth(m0) ? ' is-active' : ''}${year === thisYear && m0 === currentM0 ? ' is-now' : ''}`}
                aria-pressed={isMonth(m0)}
                disabled={monthStart(m0) > today}
                onClick={() => pick(monthStart(m0), isoOf(year, m0 + 1, 0))}
              >
                {monthShort(m0)}
              </button>
            ))}
          </div>
          <div className="period__quarters" role="group" aria-label={fill(t.period.quartersOf, { y: year })}>
            {([1, 2, 3, 4] as const).map((q) => (
              <button
                key={q}
                type="button"
                className={`period__cell${isQuarter(q) ? ' is-active' : ''}`}
                aria-pressed={isQuarter(q)}
                disabled={quarterStart(q) > today}
                onClick={() => pick(quarterStart(q), isoOf(year, (q - 1) * 3 + 3, 0))}
              >
                {fill(t.period.quarter, { q })}
              </button>
            ))}
          </div>

          <form
            className="period__custom"
            onSubmit={(e) => {
              e.preventDefault();
              if (openDraft) openEnded?.onChoose(draftFrom, draftTo);
              else if (draft) onChoose(draft.from, draft.to);
            }}
          >
            <span className="period__custom-title">{t.period.customTitle}</span>
            <label className="period__date">
              <span>{t.period.from}</span>
              <input type="date" className="tp-input" value={draftFrom} max={today} onChange={(e) => setDraftFrom(e.target.value)} aria-label={t.period.fromLabel} />
            </label>
            <label className="period__date">
              <span>{t.period.to}</span>
              <input type="date" className="tp-input" value={draftTo} max={today} onChange={(e) => setDraftTo(e.target.value)} aria-label={t.period.toLabel} />
            </label>
            <button type="submit" className="tp-btn tp-btn--primary tp-btn--sm" disabled={!previewing}>
              {t.period.apply}
            </button>
            {error && <span className="period__error" role="alert">{error}</span>}
          </form>
        </div>
      </div>

      <div className={`period__foot${previewing ? ' is-preview' : ''}`}>
        {unset && !previewing ? (
          <span>
            <b>{allOption?.label}</b>
          </span>
        ) : openName ? (
          <span>
            <b>{openName}</b>
          </span>
        ) : (
          <span>
            <b>{shownName}</b>
            {shownName !== shownRange && <> · {shownRange}</>} · {shown.days} {shown.days === 1 ? t.period.day : t.period.days}
          </span>
        )}
        {cmp && !(unset && !previewing) && !openName && <span className="tp-muted">{fill(t.period.comparesWith, { name: cmp.name, range: cmp.range })}</span>}
      </div>
    </div>
  );
}
