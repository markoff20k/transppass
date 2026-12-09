import { ShieldAlert, Zap } from 'lucide-react';

/**
 * Avisos da falha numa linha própria, logo abaixo do texto da falha: sempre no mesmo lugar,
 * com ícone e texto em cor, nunca um selo solto no meio da frase. Mesmo desenho da
 * Garagem / Fila (vermelho só na falha de segurança).
 */
export function FailureFlags({ safety, fastTrack }: { safety?: boolean; fastTrack?: boolean }) {
  if (!safety && !fastTrack) return null;
  return (
    <span className="failure-flags">
      {safety && (
        <span className="failure-flag failure-flag--safety">
          <ShieldAlert size={14} aria-hidden />
          Falha de segurança
        </span>
      )}
      {fastTrack && (
        <span className="failure-flag">
          <Zap size={14} aria-hidden />
          Fast-track
        </span>
      )}
    </span>
  );
}
