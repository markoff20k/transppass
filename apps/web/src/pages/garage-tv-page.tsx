import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { ArrowLeft, Maximize, Minimize, WifiOff } from 'lucide-react';
import type { GarageSheet, PublicUser } from '@app/shared';
import { api } from '@/lib/api-client';
import { useLiveUpdates } from '@/lib/live';
import { useAuth } from '@/features/auth/use-auth';
import { useNow } from '@/features/alerts/alert-time';
import { TransppassMark } from '@/components/brand/transppass-logo';
import { clock } from '@/components/queue/garage-board';
import { GarageSheetTv } from '@/components/queue/garage-sheet';
import { MechanicsSheet } from '@/components/garage/mechanics-sheet';

const TZ = 'America/Sao_Paulo';

/**
 * Modo TV da Garagem: a Planilha da oficina na tela grande, só para leitura. Sempre a garagem de
 * agora, ao vivo, com as páginas trocando sozinhas quando a lista não cabe. Em cima, a data, a
 * hora e a última atualização; sem conexão, a tela avisa e segue com os últimos dados.
 */
export function GarageTvPage({ view = 'garagem' }: { view?: 'garagem' | 'mecanicos' }) {
  const { user, updateUser } = useAuth();
  useLiveUpdates(user?.id);
  // O recorte (período, filtros, status) vem da Planilha, salvo na conta: relê a conta de tempos em
  // tempos para a TV acompanhar o que o Líder mudou em outra tela, sem recarregar.
  useQuery({
    queryKey: ['tv', 'preferences'],
    queryFn: async () => {
      const me = await api.get<PublicUser>('/auth/me');
      updateUser(me);
      return me.preferences;
    },
    refetchInterval: 20_000,
  });
  const now = useNow(15_000);
  // A mesma consulta da Planilha (mesma chave): aqui só para saber a hora da última leitura.
  const sheet = useQuery({
    queryKey: ['garage', 'sheet'],
    queryFn: () => api.get<GarageSheet>('/garage/sheet'),
    refetchInterval: 20_000,
  });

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

  // "Terça-feira, 08 de dezembro": só a primeira letra em maiúscula.
  const longDay = new Date(now).toLocaleDateString('pt-BR', { timeZone: TZ, weekday: 'long', day: '2-digit', month: 'long' });
  const today = longDay.charAt(0).toUpperCase() + longDay.slice(1);
  const updated = sheet.dataUpdatedAt;

  return (
    <div className="garage-tv garage-tv--sheet">
      <header className="garage-tv__head">
        <TransppassMark size={40} />
        <div className="garage-tv__title">
          <h1>{view === 'mecanicos' ? 'Mecânicos' : 'Garagem'}</h1>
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
          <Link to={`/fila?aba=${view === 'mecanicos' ? 'mecanicos' : 'garagem'}`} className="tp-btn tp-btn--ghost tp-btn--sm">
            <ArrowLeft size={14} /> Voltar à Garagem
          </Link>
        </nav>
      </header>

      {sheet.isError && (
        <p className="garage-tv__offline" role="alert">
          <WifiOff size={20} />
          {sheet.data
            ? `Sem conexão com o sistema. Os dados são de ${updated ? clock(new Date(updated)) : 'antes da queda'} e voltam a atualizar sozinhos.`
            : 'Sem conexão com o sistema. A tela volta a mostrar a garagem assim que a conexão voltar.'}
        </p>
      )}

      {view === 'mecanicos' ? <MechanicsSheet tv /> : <GarageSheetTv />}
    </div>
  );
}
