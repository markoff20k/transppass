import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from 'react';

/** Altura mínima da linha na TV, da mais folgada à mais apertada: a primeira em que tudo cabe numa página vale. */
const TV_ROW_STEPS = [50, 46, 42, 38, 34];
const TV_ROW_MAX = TV_ROW_STEPS[0]!;
const TV_PAGE_MS = 15_000;

/** A letra acompanha a altura da linha (17 px na linha de 50). */
const tvText = (rowH: number) => Math.max(13, Math.round((17 * rowH) / TV_ROW_MAX));
const tvVars = (rowH: number) => ({ '--tv-row': `${rowH}px`, '--tv-text': `${tvText(rowH)}px` }) as CSSProperties;

interface TvLayout {
  rowH: number;
  /** Índice da primeira linha de cada página. */
  starts: number[];
}

/**
 * Distribui as linhas em páginas de até `cap` de altura (nunca mais que `room`, a altura da área).
 * O título do grupo conta em toda página que começa dentro dele e na página em que ele abre; o grupo
 * não abre no pé da página só com o título e um carro quando ainda tem mais carros.
 * Devolve o índice da primeira linha de cada página.
 */
function packRows(heights: number[], group: boolean[] | undefined, groupH: number, cap: number, room: number): number[] {
  const starts = [0];
  let used = 0;
  heights.forEach((h, i) => {
    const opensGroup = !!group?.[i] && !group[i - 1];
    const fresh = starts[starts.length - 1] === i;
    let need = h + (group?.[i] && (fresh || opensGroup) ? groupH : 0);
    // Abrindo o grupo no meio da página: o título leva junto pelo menos dois carros.
    const withNext = opensGroup && group?.[i + 1] ? need + (heights[i + 1] ?? 0) : need;
    if (!fresh && (used + need > cap || used + withNext > room)) {
      starts.push(i);
      used = 0;
      need = h + (group?.[i] ? groupH : 0);
    }
    used += need;
  });
  return starts;
}

/**
 * Páginas do Modo TV pela altura REAL das linhas. O texto quebra e a linha cresce, então a página
 * não se calcula mais por "N linhas de altura fixa": uma tabela de medida, escondida e com todas as
 * linhas (`probe`), dá a altura de cada uma, e as linhas são distribuídas em páginas que cabem na
 * área visível (`box`). Toda linha cai em alguma página e nenhuma página passa da altura da área.
 * Refaz a conta a cada render (dados novos), quando a área muda de tamanho e quando a tabela de
 * medida muda de altura (a fonte terminou de carregar, por exemplo).
 *
 * Como antes: as linhas encolhem (50 → 34 px de piso) para caber numa página só; se nem assim
 * couber, as páginas se revezam sozinhas a cada 15 s, com as linhas repartidas por igual entre elas
 * e no maior tamanho de linha que mantém o mesmo número de páginas.
 *
 * Na tabela de medida, `tr.gs-line` é uma linha de dado e `tr.gs-group` é o título de grupo, que se
 * repete no topo de toda página que começa dentro do grupo (`inGroup[i]` diz se a linha i é do grupo).
 */
export function useTvPages({
  enabled,
  box,
  probe,
  count,
  inGroup,
}: {
  enabled: boolean;
  box: RefObject<HTMLElement | null>;
  probe: RefObject<HTMLElement | null>;
  count: number;
  inGroup?: boolean[];
}) {
  const [layout, setLayout] = useState<TvLayout>({ rowH: TV_ROW_MAX, starts: [0] });
  const groupRef = useRef(inGroup);
  groupRef.current = inGroup;

  const measure = useCallback(() => {
    const boxEl = box.current;
    const probeEl = probe.current;
    if (!enabled || !boxEl || !probeEl) return;
    const space = boxEl.clientHeight;
    if (!space) return;
    const group = groupRef.current;
    // Uma medida por tamanho de linha, do mais folgado ao mais apertado.
    const sized: { rowH: number; heights: number[]; groupH: number; room: number; starts: number[] }[] = [];
    for (const rowH of TV_ROW_STEPS) {
      probeEl.style.setProperty('--tv-row', `${rowH}px`);
      probeEl.style.setProperty('--tv-text', `${tvText(rowH)}px`);
      const head = probeEl.querySelector('thead')?.getBoundingClientRect().height ?? 0;
      const groupH = probeEl.querySelector('tbody > tr.gs-group')?.getBoundingClientRect().height ?? 0;
      const heights = Array.from(probeEl.querySelectorAll('tbody > tr.gs-line'), (tr) => tr.getBoundingClientRect().height);
      // 1 px de folga para o arredondamento das bordas.
      const room = space - head - 1;
      const starts = packRows(heights, group, groupH, room, room);
      sized.push({ rowH, heights, groupH, room, starts });
      if (starts.length === 1) break;
    }
    // A tabela de medida volta sempre ao mesmo tamanho: o observador só dispara com mudança de verdade.
    probeEl.style.setProperty('--tv-row', `${TV_ROW_MAX}px`);
    probeEl.style.setProperty('--tv-text', `${tvText(TV_ROW_MAX)}px`);
    if (!sized.length) return;
    // Menor número de páginas possível; entre os tamanhos que dão esse número, a linha mais folgada
    // (a letra não fica no piso com meia página vazia).
    const fewest = Math.min(...sized.map((s) => s.starts.length));
    const pick = sized.find((s) => s.starts.length === fewest)!;
    let starts = pick.starts;
    if (fewest > 1) {
      // Páginas equilibradas: a menor altura de página que ainda dá o mesmo número de páginas. Sem isso
      // a última página ficava com um carro só (19+1).
      let lo = Math.max(...pick.heights, 0);
      let hi = pick.room;
      for (let n = 0; n < 16 && hi - lo > 1; n++) {
        const mid = (lo + hi) / 2;
        const trial = packRows(pick.heights, group, pick.groupH, mid, pick.room);
        if (trial.length <= fewest) {
          hi = mid;
          starts = trial;
        } else lo = mid;
      }
    }
    const next: TvLayout = { rowH: pick.rowH, starts };
    setLayout((cur) => (cur.rowH === next.rowH && cur.starts.join() === next.starts.join() ? cur : next));
  }, [enabled, box, probe]);

  // A cada render: os dados (ou o texto de uma célula) podem ter mudado. Roda antes de pintar.
  // Os observadores seguem os elementos da vez (a tabela só monta depois de os dados chegarem).
  const measureRef = useRef(measure);
  measureRef.current = measure;
  const observer = useRef<ResizeObserver | null>(null);
  const watched = useRef<[Element | null, Element | null]>([null, null]);
  useLayoutEffect(() => {
    measure();
    const boxEl = enabled ? box.current : null;
    const table = enabled ? (probe.current?.querySelector('table') ?? null) : null;
    if (watched.current[0] === boxEl && watched.current[1] === table) return;
    observer.current?.disconnect();
    observer.current = null;
    watched.current = [boxEl, table];
    if (!boxEl || !table) return;
    observer.current = new ResizeObserver(() => measureRef.current());
    observer.current.observe(boxEl);
    observer.current.observe(table);
  });
  useEffect(
    () => () => {
      observer.current?.disconnect();
      observer.current = null;
      watched.current = [null, null];
    },
    [],
  );

  // A conta vale para a lista medida: com a lista menor, os começos além do fim somem.
  const starts = layout.starts.filter((s, i) => i === 0 || s < count);
  const pages = starts.length;
  const [turn, setTurn] = useState(0);
  useEffect(() => {
    if (!enabled || pages < 2) return;
    const id = window.setInterval(() => setTurn((p) => (p + 1) % pages), TV_PAGE_MS);
    return () => window.clearInterval(id);
  }, [enabled, pages]);
  const page = Math.min(turn, pages - 1);

  return {
    /** Variáveis de altura e letra da linha, para o cartão. */
    style: tvVars(layout.rowH),
    pages,
    page,
    /** Recorta a lista na página da vez. */
    slice: <T,>(rows: readonly T[]): T[] => rows.slice(starts[page] ?? 0, starts[page + 1] ?? rows.length),
  };
}
