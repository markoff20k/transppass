import { useEffect, useState } from 'react';
import { chooseStatusVariant, rememberStatusVariant, type StatusVariant } from '@/lib/status-variant';

/**
 * O desenho desta tela: sorteado uma vez, na montagem, e fixo enquanto ela
 * estiver aberta (não troca ao redesenhar, redimensionar ou mudar o tema).
 * O registro do que foi mostrado acontece depois de a tela aparecer, para a
 * montagem dupla do modo estrito não gastar um sorteio.
 * "Abertura" é cada montagem do StatusScreen; a 404 usa o endereço como chave
 * (pages/not-found-page.tsx), então ir de uma 404 a outra também sorteia.
 */
export function useStatusVariant(): StatusVariant {
  const [variant] = useState(() => chooseStatusVariant(window.location.search));

  useEffect(() => {
    rememberStatusVariant(variant);
  }, [variant]);

  return variant;
}
