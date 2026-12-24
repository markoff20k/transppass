import { useEffect, useLayoutEffect, useRef, useState } from 'react';

/** Modo TV das filas: sem rolagem; o que não cabe vai para a página seguinte, que troca sozinha. */
const TV_PAGE_MS = 15_000;

interface Layout {
  token: unknown;
  tick: number;
  /** Índice da primeira linha de cada página. */
  starts: number[];
}

/**
 * Paginação da TV das filas (Triagem e Socorro) pela altura real de cada linha. O texto das
 * linhas aparece inteiro e quebra dentro da coluna, então as linhas têm alturas diferentes:
 * a conta por "altura de uma linha" escondia carros no pé da tela.
 *
 * Como funciona: quando os dados, a hora ou o tamanho da área mudam, a tabela é desenhada uma
 * vez com TODAS as linhas (antes de a tela pintar), cada linha é medida e as linhas são
 * distribuídas em páginas que cabem na altura livre (área menos o cabeçalho). Só então a página
 * da vez é desenhada. Nenhuma linha fica de fora: uma linha mais alta que a área ganha uma
 * página só dela.
 *
 * Uso: `ref` vai na área da tabela (a que tem a altura da tela), cada linha da fila leva
 * `data-tv-row`, e `token` é um valor que muda de identidade quando algo que altera o texto das
 * linhas muda (lista, hora, nomes dos carros).
 */
export function useTvRowPages<T>(tv: boolean, rows: readonly T[], token: unknown) {
  const [el, setEl] = useState<HTMLDivElement | null>(null);
  const [tick, setTick] = useState(0);
  const [layout, setLayout] = useState<Layout>({ token: null, tick: -1, starts: [0] });
  const [turn, setTurn] = useState(0);
  const size = useRef('');
  const healed = useRef<{ token: unknown; n: number }>({ token: null, n: 0 });

  const measuring = tv && (layout.token !== token || layout.tick !== tick);
  const starts = layout.starts.filter((s) => s < rows.length);
  if (starts.length === 0) starts.push(0);
  const pages = tv ? starts.length : 1;
  const page = Math.min(turn, pages - 1);

  // Sem lista de dependências de propósito: roda a cada desenho e só age quando há o que medir.
  useLayoutEffect(() => {
    if (!tv || !el) return;
    const table = el.querySelector('table');
    if (!table) return;
    if (measuring) {
      const trs = [...el.querySelectorAll<HTMLTableRowElement>('tbody > tr[data-tv-row]')];
      const head = el.querySelector('thead')?.getBoundingClientRect().height ?? 0;
      const room = el.clientHeight - head;
      const next = [0];
      let used = 0;
      trs.forEach((tr, i) => {
        const h = tr.getBoundingClientRect().height;
        if (i > (next[next.length - 1] ?? 0) && used + h > room + 0.5) {
          next.push(i);
          used = 0;
        }
        used += h;
      });
      size.current = `${el.clientWidth}x${el.clientHeight}`;
      setLayout({ token, tick, starts: next });
      return;
    }
    // Rede de segurança: se a página desenhada passar da área (fonte que chegou depois, por
    // exemplo), mede de novo. Limitado por leitura para nunca virar laço.
    if (healed.current.token !== token) healed.current = { token, n: 0 };
    const shown = el.querySelectorAll('tbody > tr[data-tv-row]').length;
    if (shown > 1 && table.getBoundingClientRect().height > el.clientHeight + 1 && healed.current.n < 3) {
      healed.current.n += 1;
      setTick((t) => t + 1);
    }
  });

  // A área mudou de tamanho (janela, tela cheia, rodapé em duas linhas): mede de novo.
  useEffect(() => {
    if (!tv || !el) return;
    const again = () => {
      const now = `${el.clientWidth}x${el.clientHeight}`;
      if (now !== size.current) setTick((t) => t + 1);
    };
    const ro = new ResizeObserver(again);
    ro.observe(el);
    // A fonte da tela chega depois do primeiro desenho e muda onde o texto quebra.
    let alive = true;
    void document.fonts?.ready.then(() => alive && setTick((t) => t + 1));
    return () => {
      alive = false;
      ro.disconnect();
    };
  }, [tv, el]);

  useEffect(() => {
    if (!tv || pages < 2) return;
    const id = window.setInterval(() => setTurn((p) => (p + 1) % pages), TV_PAGE_MS);
    return () => window.clearInterval(id);
  }, [tv, pages]);

  const slice: readonly T[] = !tv || measuring ? rows : rows.slice(starts[page], starts[page + 1] ?? rows.length);
  return { ref: setEl, rows: slice, page, pages, measuring };
}
