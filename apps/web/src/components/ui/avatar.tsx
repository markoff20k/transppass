import { useState } from 'react';

/** Iniciais da pessoa: a primeira letra dos dois primeiros nomes ("Marcelo Araujo" vira "MA"). */
function initials(name: string): string {
  return name.split(/\s+/).filter(Boolean).slice(0, 2).map((p) => p[0]?.toUpperCase() ?? '').join('');
}

interface Props {
  name: string | null | undefined;
  /** A foto guardada em Meu perfil (JPEG 256 × 256 em data URI). Sem ela, ou se ela falhar, entram as iniciais. */
  src: string | null | undefined;
}

/**
 * O medalhão da pessoa no cabeçalho: círculo de 32 px com aro usinado claro e sombra interna,
 * que segura foto clara e foto escura sobre o chassi escuro. Sem foto, ou com foto que não
 * carrega, mostra as iniciais no mesmo molde: nunca ícone genérico, nunca ícone de erro,
 * sem salto de tamanho. É só desenho: o nome acessível fica no link que o contém.
 */
export function Avatar({ name, src }: Props) {
  // Guarda QUAL foto falhou: trocar a foto em Meu perfil volta a tentar sozinho.
  const [failed, setFailed] = useState<string | null>(null);
  const photo = src && failed !== src ? src : null;
  return (
    <span className="tp-avatar" aria-hidden>
      <span className="tp-avatar__img">
        {photo ? (
          <img src={photo} alt="" draggable={false} onError={() => setFailed(photo)} />
        ) : (
          <b className="tp-avatar__ini">{initials(name ?? '') || '?'}</b>
        )}
      </span>
    </span>
  );
}
