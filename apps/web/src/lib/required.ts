import { useState } from 'react';

export interface RequiredField {
  /** O id do campo na tela: é para onde o clique leva. */
  id: string;
  label: string;
  ok: boolean;
}

export interface Required {
  missing: RequiredField[];
  /** Já tentou salvar com falta: os campos que faltam ficam em vermelho. */
  tried: boolean;
  /** true quando está tudo preenchido; senão marca os campos e leva ao primeiro. */
  check: () => boolean;
  focus: (id: string) => void;
  /** Atributo do .tp-field que acende o campo em vermelho depois da tentativa. */
  mark: (id: string) => { 'data-missing'?: 'true' };
  isMissing: (id: string) => boolean;
  reset: () => void;
}

/**
 * Campos obrigatórios de um formulário. O botão de salvar fica clicável: com
 * falta, o clique leva ao primeiro campo vazio e os que faltam ficam em
 * vermelho, em vez de um botão apagado sem dizer por quê.
 */
export function useRequired(fields: RequiredField[]): Required {
  const [tried, setTried] = useState(false);
  const missing = fields.filter((f) => !f.ok);
  const focus = (id: string) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    el.focus({ preventScroll: true });
  };
  const isMissing = (id: string) => tried && missing.some((f) => f.id === id);
  return {
    missing,
    tried,
    check: () => {
      const first = missing.at(0);
      if (!first) return true;
      setTried(true);
      focus(first.id);
      return false;
    },
    focus,
    mark: (id) => (isMissing(id) ? { 'data-missing': 'true' } : {}),
    isMissing,
    reset: () => setTried(false),
  };
}
