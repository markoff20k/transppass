import { Fragment } from 'react';

/**
 * O nome do pacote ("Revisão P1 · 10.000 km") em pedaços que não se partem: quando a coluna
 * é estreita, a quebra cai no separador, nunca no meio de "10.000 km".
 */
export function PackageName({ name, className }: { name: string; className?: string }) {
  const parts = name.split(' · ');
  return (
    <span className={className}>
      {parts.map((part, i) => (
        <Fragment key={i}>
          {i > 0 && ' '}
          <span>{i < parts.length - 1 ? `${part} ·` : part}</span>
        </Fragment>
      ))}
    </span>
  );
}
