import { Fragment } from 'react';
import type { Required } from '@/lib/required';

/** Rodapé do formulário: o que ainda falta, cada nome leva ao campo. */
export function MissingHint({ req }: { req: Required }) {
  if (req.missing.length === 0) return null;
  return (
    <p className={`tp-missing${req.tried ? ' is-tried' : ''}`} role="status">
      <span>Falta preencher:</span>{' '}
      {req.missing.map((f, i) => (
        <Fragment key={f.id}>
          {i > 0 && ', '}
          <button type="button" className="tp-missing__link" onClick={() => req.focus(f.id)}>{f.label}</button>
        </Fragment>
      ))}
    </p>
  );
}
