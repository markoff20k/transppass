import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { ArrowDownRight, ArrowUpRight, Minus } from 'lucide-react';
import type { TopFailureItem, TopFailures, TopFailuresBy } from '@app/shared';
import { api } from '@/lib/api-client';
import { formatNumber } from '@/lib/format';
import { formatDelta } from '@/lib/figures';
import { rangeLabel } from '@/lib/period';
import { useI18n } from '@/i18n/i18n.context';
import { useUiState } from '@/features/auth/use-ui-pref';
import { RefreshVeil } from '@/components/ui/refresh-veil';
import { CardError, ChartLoading, NoSeries, useQueryFailed } from './chart-cards';

const pct = (v: number) => `${(v * 100).toLocaleString('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 1 })}%`;
/** Frase com {c} ou {n}: a primeira forma para 1, a segunda para o resto ("em {c} carro|em {c} carros"). */
const pick = (n: number, forms: string, key = '{c}') => {
  const [one, many] = forms.split('|');
  return (n === 1 ? one! : (many ?? one!)).replace(key, formatNumber(n));
};

/**
 * Corpo do cartão "Maiores falhas": as falhas que mais derrubaram carro no
 * período (retornos não programados), num ranking de barras — a maior em
 * destaque, as outras discretas —, com a fatia do total, os carros distintos
 * e a variação contra o período anterior de mesmo tamanho. Pelo defeito
 * apontado pelo CCO ou pelo código composto; a visão fica salva na conta.
 * Clicar numa falha abre Eventos já filtrado por ela e pelo período. O
 * período vem do cartão, como em todo indicador.
 *
 * No cartão a lista tem a altura dos gráficos vizinhos e rola por dentro.
 * Nenhuma lista esconde item sem avisar: enquanto houver falha fora da
 * vista, a linha de cima diz quais aparecem e quantas são ("1–3 de 10 ·
 * role para ver todas") e a borda da lista esmaece do lado em que há mais.
 */
export function TopFailuresBody({
  from,
  to,
  scope = '',
  vehicleId = null,
}: {
  from: string;
  to: string;
  /** Recorte da frota do cartão, já começando com "&" ("&lots=E8&technologies=DIESEL"); vazio é a frota inteira. */
  scope?: string;
  /** Um carro só (aba "Um carro"): o ranking das quebras dele, que vence o recorte. */
  vehicleId?: string | null;
}) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const [by, setBy] = useUiState<TopFailuresBy>('dash.topFailures.by', 'cco');
  // A query é montada à mão: o carro vai como vehicleId, e o recorte só quando não há carro.
  const filter = vehicleId ? `&vehicleId=${encodeURIComponent(vehicleId)}` : scope;
  const query = useQuery({
    queryKey: ['dashboard', 'top-failures', from, to, by, filter],
    queryFn: () => api.get<TopFailures>(`/dashboard/top-failures?from=${from}&to=${to}&by=${by}${filter}`),
    placeholderData: keepPreviousData,
    refetchInterval: 60_000,
  });
  const failed = useQueryFailed(query);
  const d = failed ? undefined : query.data;
  const max = d?.items[0]?.count ?? 0;

  // Quais linhas estão à vista na lista que rola (conta a que aparece pelo menos pela metade).
  const list = useRef<HTMLOListElement>(null);
  const [seen, setSeen] = useState<{ from: number; to: number; total: number; above: boolean; below: boolean } | null>(null);
  useEffect(() => {
    const el = list.current;
    if (!el) {
      setSeen(null);
      return;
    }
    const measure = () => {
      const box = el.getBoundingClientRect();
      const shown = [...el.children].flatMap((li, i) => {
        const r = li.getBoundingClientRect();
        const mid = (r.top + r.bottom) / 2;
        return mid >= box.top && mid <= box.bottom ? [i + 1] : [];
      });
      const scrolls = el.scrollHeight - el.clientHeight > 1;
      const next =
        scrolls && shown.length > 0
          ? { from: shown[0]!, to: shown[shown.length - 1]!, total: el.children.length, above: el.scrollTop > 1, below: el.scrollTop + el.clientHeight < el.scrollHeight - 1 }
          : null;
      setSeen((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
    };
    measure();
    el.addEventListener('scroll', measure, { passive: true });
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => {
      el.removeEventListener('scroll', measure);
      ro.disconnect();
    };
  }, [d]);
  // Trocar de aba (defeito do CCO ou código) volta a lista ao topo: "1–3 de 10", não o fim da anterior.
  useEffect(() => {
    if (list.current) list.current.scrollTop = 0;
  }, [by]);

  const open =(item: TopFailureItem) => {
    if (!d) return;
    const qs = new URLSearchParams({ de: d.used.from, ate: d.used.to });
    if (d.by === 'code') qs.set('codigo', item.key);
    else qs.set('falha', item.key);
    navigate(`/eventos?${qs.toString()}`);
  };

  return (
    <div className="topf topf--body">
      <div className="topf__tools">
        <span className="tp-segmented topf__by" role="radiogroup" aria-label={t.dash.top.byLabel}>
          {(['cco', 'code'] as const).map((k) => (
            <button
              key={k}
              type="button"
              role="radio"
              aria-checked={by === k}
              className={`tp-segmented__item${by === k ? ' is-active' : ''}`}
              onClick={() => setBy(k)}
            >
              {k === 'cco' ? t.dash.top.byCco : t.dash.top.byCode}
            </button>
          ))}
        </span>
        <span className="chart__hint">{t.dash.top.hint.replace('{r}', rangeLabel(d?.used.from ?? from, d?.used.to ?? to))}</span>
        {seen && (
          <span className="topf__more" aria-live="off">
            <b>
              {seen.from}–{seen.to} de {seen.total}
            </b>{' '}
            · role para ver todas
          </span>
        )}
      </div>

      {d ? (
        <RefreshVeil active={query.isPlaceholderData} delay={0}>
          {d.total === 0 ? (
            <NoSeries />
          ) : d.items.length === 0 ? (
            <NoSeries text={t.dash.top.empty} />
          ) : (
            <ol ref={list} className={`topf__list${seen?.above ? ' has-above' : ''}${seen?.below ? ' has-below' : ''}`}>
              {d.items.map((item, i) => (
                <li key={item.key}>
                  <button
                    type="button"
                    className={`topf__row${i === 0 ? ' is-first' : ''}`}
                    onClick={() => open(item)}
                    title={t.dash.top.rowHint
                      .replace('{n}', pick(item.count, t.dash.top.breakdowns, '{n}'))
                      .replace('{v}', pick(item.vehicles, t.dash.top.vehicles))}
                  >
                    <span className="topf__rank">{i + 1}</span>
                    <span className="topf__main">
                      <span className="topf__name">
                        <b>{item.label}</b>
                        {item.code && <code className="tp-code">{item.code}</code>}
                      </span>
                      <span className="topf__bar" aria-hidden>
                        <i style={{ width: `${max ? (item.count / max) * 100 : 0}%` }} />
                      </span>
                      <span className="topf__meta">
                        {item.detail ? `${item.detail} · ` : ''}
                        {pick(item.vehicles, t.dash.top.vehicles)}
                      </span>
                    </span>
                    <span className="topf__num">
                      <b>{formatNumber(item.count)}</b>
                      <em>{pct(item.share)}</em>
                    </span>
                    <Delta current={item.count} previous={item.previous} />
                  </button>
                </li>
              ))}
            </ol>
          )}
          {d.total > 0 && <p className="topf__foot tp-muted">
            {t.dash.top.foot
              .replace('{t}', formatNumber(d.total))
              .replace('{p}', rangeLabel(d.previousRange.from, d.previousRange.to))}
            {d.unclassified > 0 &&
              ` · ${t.dash.top.unclassified.replace('{u}', formatNumber(d.unclassified))}`}
          </p>}
        </RefreshVeil>
      ) : failed ? (
        <CardError onRetry={() => void query.refetch()} busy={query.isFetching} />
      ) : (
        <ChartLoading />
      )}
    </div>
  );
}

/** Variação contra o período anterior: falha que sobe é ruim (vermelho), que cai é bom (verde). */
function Delta({ current, previous }: { current: number; previous: number }) {
  const { t } = useI18n();
  if (previous === 0) {
    return (
      <span className="topf__delta is-new" title={t.dash.top.newHint}>
        {t.dash.top.new}
      </span>
    );
  }
  const change = (current - previous) / previous;
  // Mesmo limite do cabeçalho do cartão: só abaixo de 0,05% a linha diz "estável".
  const flat = Math.abs(change) < 0.0005;
  const up = change > 0;
  const label = formatDelta((up ? 1 : -1) * Math.abs(change) * 100);
  return (
    <span
      className={`topf__delta${flat ? '' : up ? ' is-bad' : ' is-good'}`}
      title={t.dash.top.deltaHint.replace('{p}', formatNumber(previous))}
    >
      {flat ? <Minus size={12} aria-hidden /> : up ? <ArrowUpRight size={12} aria-hidden /> : <ArrowDownRight size={12} aria-hidden />}
      {flat ? t.dash.top.flat : label}
    </span>
  );
}
