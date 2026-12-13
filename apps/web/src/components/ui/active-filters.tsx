import { X } from 'lucide-react';

const nf = (n: number) => n.toLocaleString('pt-BR');

/**
 * Contagem da lista e "Limpar filtros" na barra de filtros. Os filtros ficam
 * salvos na conta e voltam na próxima visita: com qualquer um ligado, a tela
 * diz quantos itens mostra de quantos e oferece desfazer tudo num clique, para
 * nenhum filtro esquecido esconder o que precisa de atenção.
 *
 * `total` é o total sem filtro, quando a tela o conhece; sem ele, a contagem
 * diz só que a lista está filtrada.
 */
export function ActiveFilters({
  on,
  shown,
  total,
  unit,
  onClear,
  className = 'tp-muted tp-toolbar__count',
}: {
  on: boolean;
  shown: number;
  total?: number | null;
  /** Palavra depois do número: "carros", "OS", "materiais". */
  unit: string;
  onClear: () => void;
  className?: string;
}) {
  return (
    <span className={className}>
      {on ? (
        <>
          <b className="tp-filter-on">
            {total != null && total !== shown ? `${nf(shown)} de ${nf(total)}` : nf(shown)}
          </b>{' '}
          {unit} · filtros ligados
          <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" onClick={onClear}>
            <X size={14} aria-hidden /> Limpar filtros
          </button>
        </>
      ) : (
        `${nf(shown)} ${unit}`
      )}
    </span>
  );
}
