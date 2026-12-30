import { USER_ROLE_LABELS, type PublicUser } from '@app/shared';
import type { TableFilters } from '@/lib/table-filters';
import type { PagerModel } from '@/lib/pager';
import { formatDate } from '@/lib/format';
import { Pager } from '@/components/ui/pager';
import { MobileCard, MobileList, breakable } from '../mobile-list';
import { MobileFilterButton } from '../mobile-filter-sheet';

type Tone = 'success' | 'warning' | 'neutral';
const nf = (n: number) => n.toLocaleString('pt-BR');

interface Props {
  /** As linhas da página atual, já filtradas e ordenadas (o mesmo `pager.slice(sorted)` da tabela). */
  rows: readonly PublicUser[];
  /** O modelo de filtros da página (useTableFilters), com a chave do celular ("m.usuarios"). */
  filters: TableFilters<PublicUser>;
  pager: PagerModel;
  stateOf: (u: PublicUser) => string;
  stateTone: Record<string, Tone>;
  /** Explicação de "Senha provisória": no computador é a dica do selo; aqui vira o próximo passo do cartão. */
  passwordHint: string;
  onEdit: (u: PublicUser) => void;
}

/**
 * Cadastros › Usuários no celular e no tablet em pé: a tabela de contas como lista de cartões.
 * É o exemplo de uso das peças desta pasta (MobileList, MobileCard, MobileFilterButton) e o molde
 * para as outras telas: a página segue dona dos dados, dos filtros e da paginação, e passa tudo pronto.
 */
export function UsersMobileList({ rows, filters, pager, stateOf, stateTone, passwordHint, onEdit }: Props) {
  return (
    <div className="m-screen-list">
      <div className="m-toolbar">
        <MobileFilterButton filters={filters} />
        <span className="m-toolbar__count">
          {filters.active ? (
            <>
              <b>{nf(filters.rows.length)} de {nf(filters.total)}</b> · filtros ligados
            </>
          ) : (
            `${nf(filters.total)} ${filters.total === 1 ? 'conta' : 'contas'}`
          )}
        </span>
      </div>
      {rows.length === 0 ? (
        <div className="m-empty" role="status">
          <b>Nenhuma conta com esses filtros.</b>
          Abra Filtrar e toque em Limpar para ver todas.
        </div>
      ) : (
        <MobileList label="Contas">
          {rows.map((u) => {
            const state = stateOf(u);
            const tone = stateTone[state] ?? 'neutral';
            return (
              <MobileCard
                key={u.id}
                title={u.name}
                subtitle={breakable(u.email)}
                badge={<span className={`tp-badge tp-badge--status${tone === 'neutral' ? '' : ` tp-badge--${tone}`}`}>{state}</span>}
                next={state === 'Senha provisória' ? passwordHint : undefined}
                meta={[
                  { label: 'Perfil', value: USER_ROLE_LABELS[u.role] },
                  { label: 'Matrícula', value: u.registration ?? '—' },
                  { label: 'Desde', value: formatDate(u.createdAt) },
                ]}
                onOpen={() => onEdit(u)}
                openLabel={`Editar ${u.name}`}
                muted={!u.isActive}
              />
            );
          })}
        </MobileList>
      )}
      <Pager pager={pager} label={filters.rows.length === 1 ? 'conta' : 'contas'} />
    </div>
  );
}
