import { useQuery } from '@tanstack/react-query';
import type { IaReading } from '@app/shared';
import { ApiError, api } from '@/lib/api-client';
import { useCallback } from 'react';
import { useI18n } from '@/i18n/i18n.context';
import { tidyIaText } from '@/lib/figures';
import { useCarLabel } from '@/components/ui/car-code';
import { useIa } from '@/features/ia/ia.context';
import { IaBot, IaName } from '@/features/ia/ia-mark';

const fmtTime = (iso: string) => new Date(iso).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });

/**
 * O texto redigido pela ia.Transppass como a tela escreve: tempo em "55h36", variação com "−" e o
 * carro pelo prefixo do CCO ("carro 001" vira "carro 80001"), iguais aos cartões ao lado.
 */
export function useIaText(): (text: string) => string {
  const carLabel = useCarLabel();
  return useCallback(
    (text: string) =>
      tidyIaText(text).replace(/\b(carros?\s+)((?:\d{3,4}(?:,\s|\se\s)?)+)(?![\d.,]*\d)/gi, (_, lead: string, cars: string) => lead + cars.replace(/\d{3,4}/g, (code) => carLabel(code))),
    [carLabel],
  );
}

/**
 * A frase que abre a seção "Agora": a ia.Transppass lê a mesma foto da
 * garagem que a tela mostra e diz, em uma ou duas frases, o que mais importa.
 * A API redige de hora em hora; sem IA ligada, ou sem frase, a linha não
 * aparece e a tela segue igual.
 */
export function DayReading() {
  const { t } = useI18n();
  const { status, setOpen } = useIa();
  const iaText = useIaText();
  const enabled = status?.enabled ?? false;
  const query = useQuery({
    queryKey: ['ia', 'reading', 'day'],
    queryFn: () => api.get<IaReading>('/ia/readings/day/today'),
    enabled,
    retry: (count, err) => !(err instanceof ApiError && err.body.statusCode === 404) && count < 1,
    staleTime: 5 * 60_000,
    refetchInterval: 10 * 60_000,
  });
  if (!enabled) return null;
  if (query.isPending) {
    return (
      <p className="dash-ia is-loading" aria-busy="true">
        <IaBot size={26} live />
        <span className="dash-ia__text"><IaName /> <span className="tp-muted">{t.dash.iaDay.reading}</span></span>
      </p>
    );
  }
  const r = query.data;
  if (!r) return null;
  return (
    <p className="dash-ia">
      <IaBot size={26} />
      <span className="dash-ia__text">
        <IaName /> {iaText(r.summary)}
        <time dateTime={r.generatedAt} title={t.dash.iaDay.atHint}> {t.dash.iaDay.at.replace('{t}', fmtTime(r.generatedAt))}</time>
      </span>
      <button type="button" className="tp-btn tp-btn--secondary tp-btn--sm" onClick={() => setOpen(true)}>
        {t.dash.iaDay.ask}
      </button>
    </p>
  );
}
