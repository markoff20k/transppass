import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { ArrowLeft, Maximize, Minimize, ShieldAlert, WifiOff } from 'lucide-react';
import type { GarageCarRow, QueueEntryRow, QueueTaskRow } from '@app/shared';
import { api } from '@/lib/api-client';
import { useLiveUpdates } from '@/lib/live';
import { useAuth } from '@/features/auth/use-auth';
import { useNow, waitLabel } from '@/features/alerts/alert-time';
import { TransppassMark } from '@/components/brand/transppass-logo';
import { BrandLoader } from '@/components/brand/brand-loader';
import { CarCode } from '@/components/ui/car-code';
import { Forecast, KindBadge, OldestOpen, carInfo, clock, forecastOf, queueAge, recurrenceText, shortFailure, stageOwner, useGarageBoard } from '@/components/queue/garage-board';
import { SituationPlate, byExitForecast, isLate } from '@/components/queue/situation';

const TZ = 'America/Sao_Paulo';
const MIN_MS = 60_000;
/** Menor redução para caber, e a menor letra (em pixels) que ainda se lê de longe: abaixo disso o bloco rola. */
const MIN_FIT = 0.6;
const MIN_TEXT_PX = 12;
/** Rolagem do bloco que não coube nem reduzido: pixels por segundo e a pausa nas pontas. */
const SCROLL_PX_S = 24;
const SCROLL_PAUSE_MS = 4_000;

/**
 * Faz a lista caber no bloco: reduz tudo junto (zoom) enquanto a menor letra à vista não passa
 * de MIN_TEXT_PX. O bloco largo pode dividir a lista em duas colunas, quando isso deixa a letra
 * maior do que numa coluna só e a linha cabe na largura da coluna. Se ainda não couber, o bloco
 * rola devagar sozinho, sem esconder nenhum carro.
 */
function useFit(signature: string, maxCols = 1) {
  const box = useRef<HTMLDivElement>(null);
  const [overflow, setOverflow] = useState(false);
  useLayoutEffect(() => {
    const el = box.current;
    const inner = el?.firstElementChild as HTMLElement | null;
    if (!el || !inner) return;
    const room = () => el.clientHeight;
    // Com `cols` colunas: o maior tamanho que cabe. A altura não acompanha o zoom em
    // proporção (reduzida, a linha quebra menos), então procura por bisseção.
    const fits = (scale: number) => {
      inner.style.setProperty('zoom', String(scale));
      return inner.getBoundingClientRect().height <= room() + 1;
    };
    // Até onde `cols` colunas podem reduzir sem a menor letra à vista ficar abaixo de MIN_TEXT_PX.
    const floorFor = (cols: number) => {
      inner.dataset.cols = String(cols);
      inner.style.setProperty('zoom', '1');
      let smallest = Infinity;
      for (const node of inner.querySelectorAll<HTMLElement>('*')) {
        if (!node.getClientRects().length) continue;
        if (![...node.childNodes].some((n) => n.nodeType === Node.TEXT_NODE && n.textContent?.trim())) continue;
        smallest = Math.min(smallest, parseFloat(getComputedStyle(node).fontSize));
      }
      return Math.max(MIN_FIT, Math.min(1, MIN_TEXT_PX / smallest));
    };
    const scaleFor = (cols: number, floor: number) => {
      inner.dataset.cols = String(cols);
      if (fits(1)) return 1;
      if (!fits(floor)) return floor;
      let lo = floor;
      let hi = 1;
      for (let i = 0; i < 7; i++) {
        const mid = (lo + hi) / 2;
        if (fits(mid)) lo = mid;
        else hi = mid;
      }
      fits(lo);
      return lo;
    };
    // Quanto a lista precisaria reduzir com `cols` colunas, sem o limite mínimo (para comparar).
    const needFor = (cols: number) => {
      inner.dataset.cols = String(cols);
      inner.style.setProperty('zoom', '1');
      return Math.min(1, room() / Math.max(1, inner.getBoundingClientRect().height));
    };
    // Alguma linha não cabe na largura da coluna (a previsão com o dia, por exemplo): o último
    // item passa da margem interna da linha, que é igual dos dois lados.
    const tooNarrow = () => [...inner.querySelectorAll<HTMLElement>('.tv-row')].some((row) => {
      const first = row.firstElementChild?.getBoundingClientRect();
      const last = row.lastElementChild?.getBoundingClientRect();
      if (!first || !last) return false;
      const edge = row.getBoundingClientRect();
      return row.scrollWidth > row.clientWidth + 1 || last.right > edge.right - (first.left - edge.left) + 0.5;
    });
    // O maior tamanho, de `floor` a `start`, em que nenhuma linha passa da largura da coluna
    // (reduzida, a coluna ganha largura na medida da letra); 0 quando nem no menor tamanho cabe.
    const widthCap = (start: number, floor: number) => {
      if (!tooNarrow()) return start;
      inner.style.setProperty('zoom', String(floor));
      if (tooNarrow()) return 0;
      let lo = floor;
      let hi = start;
      for (let i = 0; i < 7; i++) {
        const mid = (lo + hi) / 2;
        inner.style.setProperty('zoom', String(mid));
        if (tooNarrow()) hi = mid;
        else lo = mid;
      }
      return lo;
    };
    // O problema de algum carro ficou com reticências.
    const cut = () => [...inner.querySelectorAll<HTMLElement>('.tv-failure__text')].some((t) => t.scrollWidth > t.clientWidth + 1);
    const fit = () => {
      delete inner.dataset.wrap;
      // Duas colunas só quando uma coluna precisaria reduzir a letra para menos de 85%, ou abaixo do que se lê.
      let cols = 1;
      let floor = floorFor(1);
      // A altura que a lista pede no menor tamanho que se lê: o bloco parte dela e só a sobra da coluna
      // se reparte entre os blocos (CSS). Repartir pela contagem deixava a lista de linhas mais altas
      // (os selos de duas linhas da valeta) sem espaço, rolando e cortando a primeira linha.
      const panel = el.parentElement;
      if (panel) {
        inner.style.setProperty('zoom', String(floor));
        const need = Math.ceil(inner.getBoundingClientRect().height + panel.getBoundingClientRect().height - el.clientHeight);
        if (Math.abs(need - (parseFloat(panel.style.getPropertyValue('--tv-need')) || 0)) > 1) panel.style.setProperty('--tv-need', `${need}px`);
      }
      // Uma coluna cabe inteira no menor tamanho que se lê? Se não, ela teria de rolar.
      const oneFits = fits(floor);
      let best = needFor(1);
      let cap = 1;
      for (let c = 2; c <= maxCols && best < Math.max(0.85, floor); c++) {
        const colsFloor = floorFor(c);
        const need = needFor(c);
        if (oneFits && need <= best + 0.05) continue;
        // A altura pode pedir um tamanho em que a linha não cabe na coluna: vale o maior em que cabe.
        const colsCap = widthCap(scaleFor(c, colsFloor), colsFloor);
        // Com uma coluna rolando, as colunas que cabem inteiras ficam, mesmo sem deixar a letra maior.
        const rescue = !oneFits && colsCap > 0 && fits(colsCap);
        if (Math.min(need, colsCap) <= best + 0.05 && !rescue) continue;
        best = Math.min(need, colsCap);
        cols = c;
        floor = colsFloor;
        cap = colsCap;
      }
      // O tamanho em que a lista cabe, ou 0 se nem no menor coube. Sobra de poucos pixels corta
      // só a margem da última linha: não vale pôr o bloco para rolar.
      const place = () => {
        const scale = Math.min(scaleFor(cols, floor), cap);
        inner.style.setProperty('zoom', String(scale));
        return inner.getBoundingClientRect().height <= room() + 4 ? scale : 0;
      };
      // Sobrando altura, nada é cortado: quem está com o carro ganha a segunda linha e os avisos
      // descem para a de baixo ('all'), ou só os avisos ('flags'). Só quando isso não custa mais
      // de 15% do tamanho da letra; senão, tudo numa linha, para caber mais carro.
      const arrange = () => {
        delete inner.dataset.wrap;
        const plain = place();
        for (const wrap of plain ? ['all', 'flags'] : []) {
          inner.dataset.wrap = wrap;
          if (place() >= plain * 0.85) return plain;
        }
        delete inner.dataset.wrap;
        place();
        return plain;
      };
      let plain = arrange();
      // Uma coluna com altura de sobra, mas o problema de algum carro cortado: em duas colunas a
      // linha pode quebrar sem perder carro. Fica assim só se lá nada é cortado.
      if (plain && cols === 1 && maxCols >= 2 && cut()) {
        const one = { floor, cap };
        cols = 2;
        floor = floorFor(2);
        cap = widthCap(scaleFor(2, floor), floor);
        const two = cap ? arrange() : 0;
        if (two && !cut()) plain = two;
        else {
          cols = 1;
          ({ floor, cap } = one);
          plain = arrange();
        }
      }
      setOverflow(!plain);
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    // O texto de uma linha muda sem mudar a lista (etapa, quem está com o carro, o tempo): a altura
    // muda junto, então refaz o ajuste. O ajuste só mexe nos atributos do bloco, que não entram aqui.
    const mo = new MutationObserver(fit);
    mo.observe(inner, { childList: true, subtree: true, characterData: true });
    return () => {
      ro.disconnect();
      mo.disconnect();
    };
  }, [signature, maxCols]);

  useEffect(() => {
    const el = box.current;
    if (!el || !overflow) return;
    let frame = 0;
    let last = performance.now();
    let holdUntil = last + SCROLL_PAUSE_MS;
    let pos = 0;
    let back = 0;
    // Qual lado tem linhas escondidas: o CSS apaga esse lado num degradê.
    const mark = () => {
      const end = el.scrollHeight - el.clientHeight;
      const top = el.scrollTop > 1;
      const bottom = el.scrollTop < end - 1;
      if (top || bottom) el.dataset.more = top && bottom ? 'both' : top ? 'top' : 'bottom';
      else delete el.dataset.more;
    };
    el.addEventListener('scroll', mark);
    mark();
    const step = (t: number) => {
      const dt = t - last;
      last = t;
      if (t >= holdUntil) {
        const end = el.scrollHeight - el.clientHeight;
        if (pos >= end) {
          // No fim: espera e volta ao topo, e espera de novo antes de descer.
          holdUntil = t + 2 * SCROLL_PAUSE_MS;
          back = window.setTimeout(() => {
            pos = 0;
            el.scrollTop = 0;
          }, SCROLL_PAUSE_MS);
        } else {
          pos = Math.min(end, pos + (SCROLL_PX_S * dt) / 1000);
          el.scrollTop = pos;
        }
      }
      frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return () => {
      cancelAnimationFrame(frame);
      window.clearTimeout(back);
      el.removeEventListener('scroll', mark);
      el.scrollTop = 0;
      delete el.dataset.more;
    };
  }, [overflow]);
  return box;
}

/** Bloco do painel: título com a contagem e a lista, que se ajusta para caber. */
function Panel({ tag, title, count, hint, grow, signature, empty, maxCols, children }: {
  /** Nome do bloco para a página achá-lo (data-panel). */
  tag?: string;
  title: string;
  count: number;
  hint: string;
  grow: number;
  signature: string;
  empty: string;
  /** Até quantas colunas a lista pode se dividir para caber com a letra maior. */
  maxCols?: number;
  children: ReactNode;
}) {
  const box = useFit(signature, maxCols);
  return (
    <section data-panel={tag} className={`tv-panel${count === 0 ? ' is-empty' : ''}`} style={{ flexGrow: grow === 0 ? 0 : count === 0 ? 1 : grow * 2 }}>
      <header className="tv-panel__head">
        <h2>{title}</h2>
        <strong className="tv-panel__count">{count}</strong>
        <span className="tv-panel__hint">{hint}</span>
      </header>
      <div className="tv-panel__body" ref={box}>
        <div className="tv-panel__fit">{count === 0 ? <p className="tv-panel__empty">{empty}</p> : children}</div>
      </div>
    </section>
  );
}

/**
 * O que muda a altura ou a largura de uma lista: quando muda, o bloco refaz o ajuste. Com `now`
 * (Em atendimento), entra o tamanho do texto da previsão, que decide se a linha cabe na coluna.
 */
const signatureOf = (list: { id?: string; workOrderId?: string | null; tasks?: QueueTaskRow[]; estimatedCompletionAt?: string | null }[], now?: number) =>
  list
    .map((r) => {
      const f = now !== undefined && r.estimatedCompletionAt ? forecastOf(r.estimatedCompletionAt, now) : null;
      return `${r.id ?? r.workOrderId}:${r.tasks?.length ?? 0}:${f ? `${f.time.length}.${f.rel.length}` : 0}`;
    })
    .join(',');

/**
 * Garagem / Fila no modo TV: a tela que fica ligada na oficina, tudo numa página só.
 * Em cima, o placar e a pendência mais antiga. Embaixo, à esquerda, quem está em
 * atendimento (com a placa da situação, quem está com o carro e a previsão de saída); à direita, a fila
 * da valeta, o Bacalhau, o que aguarda atuação e as OS liberadas hoje. Cada bloco se
 * ajusta para caber; atualiza ao vivo, sem ninguém tocar.
 */
export function GarageTvPage() {
  const { user } = useAuth();
  useLiveUpdates(user?.id);
  const now = useNow(15_000);
  const queue = useQuery({
    queryKey: ['queue'],
    queryFn: () => api.get<QueueEntryRow[]>('/queue'),
    refetchInterval: 20_000,
  });
  const board = useGarageBoard();

  const rows = queue.data ?? [];
  const waiting = rows.filter((r) => r.status === 'WAITING').sort((a, b) => a.position - b.position);
  // A mesma ordem da Garagem / Fila: pela previsão de saída, a estourada em cima.
  const inService = rows.filter((r) => r.status === 'IN_SERVICE').sort(byExitForecast);
  const b = board.data;
  const since = (r: GarageCarRow) => `há ${waitLabel((now - new Date(r.at).getTime()) / MIN_MS)}`;

  const [full, setFull] = useState(() => !!document.fullscreenElement);
  useEffect(() => {
    const onChange = () => setFull(!!document.fullscreenElement);
    document.addEventListener('fullscreenchange', onChange);
    return () => document.removeEventListener('fullscreenchange', onChange);
  }, []);
  const toggleFull = () => {
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
    else void document.documentElement.requestFullscreen?.().catch(() => undefined);
  };

  // "Terça-feira, 08 de dezembro": só a primeira letra em maiúscula.
  const longDay = new Date(now).toLocaleDateString('pt-BR', { timeZone: TZ, weekday: 'long', day: '2-digit', month: 'long' });
  const today = longDay.charAt(0).toUpperCase() + longDay.slice(1);
  // Sem conexão: a tela avisa e segue com os últimos números, em vez de mostrar zeros como se fossem verdade.
  const stamps = [queue.dataUpdatedAt, board.dataUpdatedAt].filter(Boolean);
  const updated = stamps.length ? Math.min(...stamps) : 0;
  const offline = queue.isError || board.isError;
  const hasData = !!queue.data && !!board.data;
  const safety = waiting.filter((r) => r.isSafety).length;

  const numbers: { label: string; value: number | undefined; tone?: string }[] = [
    { label: 'Aguardando valeta', value: queue.data && waiting.length },
    { label: 'Em atendimento', value: queue.data && inService.length, tone: 'is-info' },
    { label: 'Bacalhau', value: b?.bacalhau.length, tone: b?.bacalhau.length ? 'is-warn' : '' },
    { label: 'Aguarda atuação', value: b?.awaitingEntry.length },
    { label: 'Liberadas hoje', value: b?.releasedToday.length, tone: 'is-good' },
    { label: 'Falhas de segurança', value: queue.data && safety, tone: safety ? 'is-danger' : '' },
  ];

  const boardList = (list: GarageCarRow[], side: (r: GarageCarRow) => string, tone = '') => (
    <ol className="tv-list">
      {list.map((r) => (
        <li key={r.workOrderId} className={`tv-row tv-row--board ${tone}`}>
          <b className="tv-car"><CarCode code={r.vehicleCode} /></b>
          <span className="tv-main">
            <span className="tv-line">{r.reason ?? '—'}</span>
            <small className="tv-muted">{r.workOrderCode}</small>
          </span>
          <span className="tv-side">{side(r)}</span>
        </li>
      ))}
    </ol>
  );
  const bacalhau = b?.bacalhau ?? [];
  const awaiting = b?.awaitingEntry ?? [];
  const released = b?.releasedToday ?? [];

  // Quando os quatro blocos da direita não cabem nem no menor tamanho que se lê e Em atendimento
  // tem sobra, Liberadas hoje desce para baixo de Em atendimento: nenhum bloco precisa rolar.
  const grid = useRef<HTMLDivElement>(null);
  const [releasedLeft, setReleasedLeft] = useState(false);
  useLayoutEffect(() => {
    const el = grid.current;
    if (!el) return;
    const decide = () => {
      const [left, right] = [...el.children] as HTMLElement[];
      const lib = el.querySelector<HTMLElement>('[data-panel="released"]');
      if (!left || !right || !lib || !window.matchMedia('(min-width: 1151px)').matches) return setReleasedLeft(false);
      const need = (p: Element) => parseFloat((p as HTMLElement).style.getPropertyValue('--tv-need')) || (p as HTMLElement).offsetHeight;
      const gap = parseFloat(getComputedStyle(right).rowGap) || 0;
      const others = [...right.children].filter((p) => p !== lib);
      const rightNeed = others.reduce((s, p) => s + need(p), 0) + others.length * gap + need(lib);
      const leftNeed = [...left.children].filter((p) => p !== lib).reduce((s, p) => s + need(p) + gap, 0) + need(lib);
      // Folga de alguns pixels para não ficar trocando de lado por causa de arredondamento.
      const isLeft = lib.parentElement === left;
      setReleasedLeft(rightNeed > right.clientHeight + (isLeft ? -8 : 1) && leftNeed <= left.clientHeight);
    };
    decide();
    const ro = new ResizeObserver(decide);
    ro.observe(el);
    // A altura que cada bloco pede (--tv-need) muda com a lista: refaz a conta.
    const mo = new MutationObserver(decide);
    mo.observe(el, { attributes: true, attributeFilter: ['style'], subtree: true });
    return () => {
      ro.disconnect();
      mo.disconnect();
    };
  }, [hasData]);
  const releasedPanel = (
    <Panel tag="released" title="Liberadas hoje" count={released.length} hint="OS liberadas desde a meia-noite" grow={releasedLeft ? 0 : Math.max(1, released.length)} signature={signatureOf(released)} empty="Nenhuma OS liberada hoje.">
      {boardList(released, (r) => clock(new Date(r.at)), 'is-good')}
    </Panel>
  );

  return (
    <div className="garage-tv">
      <header className="garage-tv__head">
        <TransppassMark size={40} />
        <div className="garage-tv__title">
          <h1>Garagem</h1>
          <span>{today}</span>
        </div>
        <div className="garage-tv__clock">
          <strong>{clock(new Date(now))}</strong>
          <span>{updated ? `atualizado às ${clock(new Date(updated))}` : 'carregando'}</span>
        </div>
        <nav className="garage-tv__tools" aria-label="Controles da tela">
          <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" onClick={toggleFull}>
            {full ? <Minimize size={14} /> : <Maximize size={14} />} {full ? 'Sair da tela cheia' : 'Tela cheia'}
          </button>
          <Link to="/fila" className="tp-btn tp-btn--ghost tp-btn--sm">
            <ArrowLeft size={14} /> Voltar à Fila
          </Link>
        </nav>
      </header>

      {offline && (
        <p className="garage-tv__offline" role="alert">
          <WifiOff size={20} />
          {hasData
            ? `Sem conexão com o sistema. Os números são de ${updated ? clock(new Date(updated)) : 'antes da queda'} e voltam a atualizar sozinhos.`
            : 'Sem conexão com o sistema. A tela volta a mostrar a garagem assim que a conexão voltar.'}
        </p>
      )}

      <div className="garage-tv__numbers">
        {numbers.map((n) => (
          <div key={n.label} className={`garage-tv__number ${n.tone ?? ''}`}>
            <span>{n.label}</span>
            <strong>{n.value ?? '—'}</strong>
          </div>
        ))}
      </div>
      <OldestOpen board={b} now={now} linked={false} />

      {!hasData && (queue.isPending || board.isPending) ? (
        <BrandLoader size={64} label="Carregando a garagem" />
      ) : hasData ? (
        <div className="garage-tv__grid" ref={grid}>
          <div className="garage-tv__col">
            <Panel title="Em atendimento" count={inService.length} hint="a cor mostra a situação · em ordem de previsão de saída" grow={1} maxCols={2} signature={signatureOf(inService, now)} empty="Nenhum carro em atendimento.">
              <ol className="tv-list">
                {inService.map((r) => {
                  const owner = stageOwner(r, now);
                  const recurrence = recurrenceText(r, true);
                  return (
                    <li key={r.id} className="tv-row tv-row--service">
                      <span className="tv-vehicle" title={carInfo(r)}>
                        <b className="tv-car">
                          <CarCode code={r.vehicleCode} />
                          {r.isSafety && (
                            <span className="tv-car__safety" role="img" aria-label="Falha de segurança" title="Falha de segurança">
                              <ShieldAlert aria-hidden />
                            </span>
                          )}
                        </b>
                        <small className="tv-muted">{carInfo(r)}</small>
                      </span>
                      <SituationPlate stage={r.stage} />
                      <span className="tv-main">
                        {/* O problema encolhe; a falha de segurança e a reincidência ficam sempre inteiras. */}
                        <span className="tv-line tv-failure">
                          <span className="tv-failure__text">{shortFailure(r.failureDescription)}</span>
                          {recurrence && <span className="tv-flag">{recurrence}</span>}
                          {r.isSafety && <span className="tv-flag tv-flag--safety">Falha de segurança</span>}
                        </span>
                        <span className="tv-line tv-who">
                          <b>{owner.who}</b>
                          {owner.what && <span>{owner.what}</span>}
                          {r.stage?.detail && <span>{r.stage.detail}</span>}
                        </span>
                      </span>
                      <span className={`tv-eta${isLate(r, now) ? ' is-late' : ''}`}>
                        <small className="tv-label">Previsão de saída</small>
                        <Forecast iso={r.estimatedCompletionAt} now={now} />
                      </span>
                    </li>
                  );
                })}
              </ol>
            </Panel>
            {releasedLeft && releasedPanel}
          </div>
          <div className="garage-tv__col">
            <Panel title="Aguardando valeta" count={waiting.length} hint="o primeiro é o próximo" grow={Math.max(1, waiting.length)} signature={signatureOf(waiting)} empty="Nenhum carro aguardando valeta.">
              <ol className="tv-list">
                {waiting.map((r) => (
                  <li key={r.id} className="tv-row tv-row--waiting">
                    <span className="tv-pos">{r.position}º</span>
                    <b className="tv-car"><CarCode code={r.vehicleCode} /></b>
                    <span className="tv-main">
                      <span className="tv-line">{shortFailure(r.failureDescription)}</span>
                      <small className="tv-muted">esperando há {queueAge(r, now)}</small>
                    </span>
                    <KindBadge row={r} />
                  </li>
                ))}
              </ol>
            </Panel>
            <Panel title="Bacalhau" count={bacalhau.length} hint="parados à espera de peça" grow={Math.max(1, bacalhau.length)} signature={signatureOf(bacalhau)} empty="Nenhum carro parado à espera de peça.">
              {boardList(bacalhau, since)}
            </Panel>
            <Panel title="Aguarda atuação" count={awaiting.length} hint="o carro segue rodando" grow={Math.max(1, awaiting.length)} signature={signatureOf(awaiting)} empty="Nenhuma OS aguardando atuação.">
              {boardList(awaiting, since)}
            </Panel>
            {!releasedLeft && releasedPanel}
          </div>
        </div>
      ) : null}
    </div>
  );
}
