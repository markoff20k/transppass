import { useIa } from './ia.context';

/**
 * Atalho da ia.Transppass na borda direita (prévia aprovada em 14/12/2026): uma aba grafite,
 * inteira à mostra, com a marca "ia" e o nome na vertical; ao passar o mouse (ou com foco do
 * teclado) ela se abre para a esquerda com "Perguntar à ia.Transppass". O clique abre o painel
 * acoplado; com o painel aberto a aba some. Não aparece com a ia.Transppass desligada, nas telas
 * de TV (fora do shell) nem no celular (lá fica o botão do cabeçalho).
 */
export function IaEdgeTab() {
  const { status, open, setOpen } = useIa();
  if (open || !status?.enabled) return null;
  return (
    <button type="button" className="ia-edge" onClick={() => setOpen(true)} aria-label="Abrir a ia.Transppass">
      <span className="ia-edge__v" aria-hidden>
        <span className="ia-edge__mark">ia</span>
        <span className="ia-edge__name">ia.Transppass</span>
      </span>
      <span className="ia-edge__h" aria-hidden>
        <span className="ia-edge__mark ia-edge__mark--lg">ia</span>
        <span className="ia-edge__text">
          <span className="ia-edge__title">Perguntar à ia.Transppass</span>
          <span className="ia-edge__sub">Respostas com os dados do sistema</span>
        </span>
      </span>
    </button>
  );
}
