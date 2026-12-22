import { useEffect, useReducer, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { ArrowLeft, Maximize, Minimize, WifiOff } from 'lucide-react';
import { useLiveUpdates } from '@/lib/live';
import { useAuth } from '@/features/auth/use-auth';
import { useNow } from '@/features/alerts/alert-time';
import { BrandMark } from '@/brand/brand-logo';
import { clock } from '@/components/queue/garage-board';
import { RequestQueue } from '@/components/stock/request-queue';
import { MATERIAL_QUEUE_KEY } from '@/components/stock/material-queue-key';
import { CleaningLines } from '@/components/cleaning/cleaning-queue';
import { CLEANING_QUERY_KEY } from '@/components/cleaning/use-cleaning-actions';
import { FieldQueue } from '@/components/field-service/field-queue';
import { FIELD_QUEUE_KEY } from '@/components/field-service/field-utils';
import { TriageQueue } from '@/components/triage/triage-queue';
import { TRIAGE_QUEUE_KEY } from '@/components/triage/triage-queue-key';

const TZ = 'America/Sao_Paulo';

const VIEWS = {
  almoxarifado: { title: 'Almoxarifado', back: '/estoque', backLabel: 'Voltar ao Almoxarifado', key: MATERIAL_QUEUE_KEY, what: 'a fila' },
  limpeza: { title: 'Limpeza', back: '/limpeza', backLabel: 'Voltar à Limpeza', key: CLEANING_QUERY_KEY, what: 'a fila' },
  triagem: { title: 'Triagem', back: '/triagem', backLabel: 'Voltar à Triagem', key: TRIAGE_QUEUE_KEY, what: 'a fila' },
  socorro: { title: 'Atendimento na rua', back: '/socorro', backLabel: 'Voltar ao Socorro', key: FIELD_QUEUE_KEY, what: 'os atendimentos' },
} as const;

/**
 * Modo TV do Almoxarifado e da Limpeza: a fila do setor em tela cheia, ao vivo, no mesmo
 * cabeçalho da TV da Garagem (data, hora, última atualização). Diferente da TV da Garagem,
 * aqui a tela é de trabalho: o responsável resolve cada pedido na própria linha, sem sair dela.
 */
export function StationTvPage({ view }: { view: keyof typeof VIEWS }) {
  const { user } = useAuth();
  useLiveUpdates(user?.id);
  const queryClient = useQueryClient();
  const now = useNow(15_000);
  const v = VIEWS[view];
  // A fila é consultada pelo componente; aqui só se lê a hora da última leitura e se ela falhou,
  // acompanhando cada mudança dessa consulta no cache.
  const [, bump] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    const key = JSON.stringify(v.key);
    return queryClient.getQueryCache().subscribe((e) => {
      // Só a mudança de estado da consulta (leitura nova, falha); os avisos de quem a observa
      // saem a cada render e fariam a tela se redesenhar sem parar.
      if (e.type === 'updated' && JSON.stringify(e.query.queryKey) === key) bump();
    });
  }, [queryClient, v.key]);
  const state = queryClient.getQueryState(v.key);
  const updated = state?.dataUpdatedAt ?? 0;
  const offline = state?.status === 'error' || (state?.fetchFailureCount ?? 0) > 0;

  const [full, setFull] = useState(() => !!document.fullscreenElement);
  useEffect(() => {
    const onChange = () => setFull(!!document.fullscreenElement);
    document.addEventListener('fullscreenchange', onChange);
    return () => document.removeEventListener('fullscreenchange', onChange);
  }, []);
  const toggleFull = () => {
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
    else void document.documentElement.requestFullscreen?.().catch(() => undefined);
  };

  const longDay = new Date(now).toLocaleDateString('pt-BR', { timeZone: TZ, weekday: 'long', day: '2-digit', month: 'long' });
  const today = longDay.charAt(0).toUpperCase() + longDay.slice(1);

  return (
    <div className="garage-tv garage-tv--sheet garage-tv--station">
      <header className="garage-tv__head">
        <BrandMark size={40} />
        <div className="garage-tv__title">
          <h1>{v.title}</h1>
          <span>{today}</span>
        </div>
        <div className="garage-tv__clock">
          <strong>{clock(new Date(now))}</strong>
          <span>{updated ? `atualizado às ${clock(new Date(updated))}` : 'carregando'}</span>
        </div>
        <nav className="garage-tv__tools" aria-label="Controles da tela">
          <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" onClick={toggleFull}>
            {full ? <Minimize size={14} /> : <Maximize size={14} />} {full ? 'Sair da tela cheia' : 'Tela cheia'}
          </button>
          <Link to={v.back} className="tp-btn tp-btn--ghost tp-btn--sm">
            <ArrowLeft size={14} /> {v.backLabel}
          </Link>
        </nav>
      </header>

      {offline && (
        <p className="garage-tv__offline" role="alert">
          <WifiOff size={20} />
          {updated
            ? `Sem conexão com o sistema. Os dados são de ${clock(new Date(updated))} e voltam a atualizar sozinhos.`
            : `Sem conexão com o sistema. A tela volta a mostrar ${v.what} assim que a conexão voltar.`}
        </p>
      )}

      {view === 'almoxarifado' && <RequestQueue tv />}
      {view === 'limpeza' && <CleaningLines tv />}
      {view === 'triagem' && <TriageQueue tv />}
      {view === 'socorro' && <FieldQueue tv />}
    </div>
  );
}
