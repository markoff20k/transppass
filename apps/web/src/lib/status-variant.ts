/**
 * Revezamento dos desenhos das telas de situação (404, erro inesperado,
 * sistema atualizado).
 *
 * A tela tem três desenhos e sorteia um a cada abertura, sem repetir o mesmo
 * duas vezes seguidas na mesma aba. O conteúdo e os botões são os mesmos nos
 * três (components/status/status-model.ts); muda só a apresentação.
 *
 * Este arquivo não importa nada: as funções de sorteio são puras e a memória
 * da aba fica isolada no fim.
 */

/** Todos os desenhos que existem, na ordem em que foram apresentados ao cliente. */
export const STATUS_VARIANTS = ['rota', 'placa', 'vaga'] as const;

export type StatusVariant = (typeof STATUS_VARIANTS)[number];

/**
 * Os desenhos que entram no sorteio. Para desligar um, tire-o desta lista: o
 * revezamento segue com os demais (com um só, é sempre ele).
 */
export const ACTIVE_STATUS_VARIANTS: readonly StatusVariant[] = ['rota', 'placa', 'vaga'];

/**
 * Parâmetro de endereço só para conferência: `?desenho=rota|placa|vaga` força
 * um desenho (mesmo desligado do sorteio). Nenhum link do sistema usa.
 */
export const STATUS_VARIANT_PARAM = 'desenho';

export function isStatusVariant(value: unknown): value is StatusVariant {
  return typeof value === 'string' && (STATUS_VARIANTS as readonly string[]).includes(value);
}

/** O desenho pedido no endereço (`?desenho=`), ou nulo se não houver ou não existir. */
export function forcedStatusVariant(search: string): StatusVariant | null {
  let value: string | null = null;
  try {
    value = new URLSearchParams(search).get(STATUS_VARIANT_PARAM);
  } catch {
    return null;
  }
  const key = value?.trim().toLowerCase();
  return isStatusVariant(key) ? key : null;
}

/**
 * Sorteia um desenho entre os ativos, fora o último mostrado. Com um só ativo
 * não há como variar; com a lista vazia vale o primeiro que existe, porque a
 * tela de erro não pode ficar sem desenho.
 *
 * @param random número em [0, 1), como `Math.random`
 */
export function drawStatusVariant(active: readonly StatusVariant[], last: StatusVariant | null, random: () => number = Math.random): StatusVariant {
  const known = active.filter((item, index) => isStatusVariant(item) && active.indexOf(item) === index);
  if (known.length === 0) return STATUS_VARIANTS[0];
  const pool = known.length > 1 ? known.filter((item) => item !== last) : known;
  const index = Math.min(pool.length - 1, Math.max(0, Math.floor(random() * pool.length)));
  return pool[index] ?? pool[0] ?? STATUS_VARIANTS[0];
}

interface PickInput {
  /** `window.location.search` */
  search: string;
  active: readonly StatusVariant[];
  /** O último desenho mostrado nesta aba. */
  last: StatusVariant | null;
  random?: () => number;
}

/** O desenho desta abertura: o do endereço, se pedido; senão, o sorteio. */
export function pickStatusVariant({ search, active, last, random }: PickInput): StatusVariant {
  return forcedStatusVariant(search) ?? drawStatusVariant(active, last, random);
}

/* ---- Memória da aba ------------------------------------------------------ */

/**
 * O último desenho mostrado. Fica na memória do módulo e, para sobreviver ao
 * botão "Recarregar a tela", também no sessionStorage: é marca técnica da aba
 * (some ao fechá-la), não estado de interface nem preferência. Sem
 * sessionStorage, o revezamento só não atravessa a recarga.
 */
const MEMORY_KEY = 'pcm.status.variant';

let lastShown: StatusVariant | null = null;

export function lastStatusVariant(): StatusVariant | null {
  if (lastShown) return lastShown;
  try {
    const stored = sessionStorage.getItem(MEMORY_KEY);
    return isStatusVariant(stored) ? stored : null;
  } catch {
    return null;
  }
}

export function rememberStatusVariant(variant: StatusVariant): void {
  lastShown = variant;
  try {
    sessionStorage.setItem(MEMORY_KEY, variant);
  } catch {
    /* armazenamento bloqueado: vale a memória do módulo */
  }
}

/** O desenho da tela que está abrindo agora. Não grava nada: quem mostra é que registra. */
export function chooseStatusVariant(search: string): StatusVariant {
  return pickStatusVariant({ search, active: ACTIVE_STATUS_VARIANTS, last: lastStatusVariant() });
}
