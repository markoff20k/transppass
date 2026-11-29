export interface RequiredField {
  /** O id do campo na tela: é para onde o clique no aviso leva. */
  id: string;
  label: string;
  ok: boolean;
}

export interface Required {
  missing: RequiredField[];
  /** true quando todos os obrigatórios estão preenchidos: só então o botão de salvar acende. */
  complete: boolean;
  focus: (id: string) => void;
  /** Atributo do .tp-field: borda vermelha enquanto o campo estiver vazio. */
  mark: (id: string) => { 'data-missing'?: 'true' };
  isMissing: (id: string) => boolean;
}

/**
 * Campos obrigatórios de um formulário. O botão de salvar fica apagado até
 * todos estarem preenchidos; enquanto isso, cada campo vazio tem a borda
 * vermelha e o rodapé diz o que falta (MissingHint), com um clique até ele.
 */
export function useRequired(fields: RequiredField[]): Required {
  const missing = fields.filter((f) => !f.ok);
  const isMissing = (id: string) => missing.some((f) => f.id === id);
  return {
    missing,
    complete: missing.length === 0,
    focus: (id) => {
      const el = document.getElementById(id);
      if (!el) return;
      el.scrollIntoView({ block: 'center', behavior: 'smooth' });
      el.focus({ preventScroll: true });
    },
    mark: (id) => (isMissing(id) ? { 'data-missing': 'true' } : {}),
    isMissing,
  };
}
