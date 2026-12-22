import type { GarageFlowChannel, GarageFlowStageKey } from '@app/shared';

/**
 * Canais do cartão "Fluxo da garagem agora": o desenho sai da MEDIDA das peças na tela, não de
 * coordenadas fixas. Cada canal é um sulco em baixo-relevo (filete claro + sulco); o canal aceso
 * ganha o fluido de luz, do tom da etapa de onde sai ao tom da etapa aonde chega. Os rótulos
 * procuram um lugar livre de peças, do anel, dos outros rótulos e dos outros canais.
 *
 * É desenho imperativo de propósito: o SVG e a camada de rótulos são dois elementos vazios para o
 * React, e só esta função escreve neles. Quem chama decide quando (dado novo, tamanho novo do
 * quadro, fontes carregadas); a função não muda o tamanho de nada, então não realimenta o
 * ResizeObserver.
 */

export type FlowNodeId = 'start' | GarageFlowStageKey | 'end';
type Side = 'l' | 'r' | 't' | 'b';
type Point = [number, number];

interface EdgeOptions {
  /** Trecho do caminho que leva o rótulo (o mais longo, se não vier). */
  seg?: number;
  /** Lado preferido do rótulo num trecho vertical. */
  side?: 'l' | 'r';
  /** Altura do laço por cima (px na escala 1). */
  up?: number;
  /** Onde o caminho dobra entre a saída e a chegada (0 a 1). */
  mxr?: number;
  /** Ponto de saída / chegada ao longo do lado (0 a 1). */
  fa?: number;
  fb?: number;
  /** Tronco + barra + ramos da bifurcação (saída) ou da junção (chegada). */
  fork?: boolean;
  join?: boolean;
}

interface EdgeDef {
  id: GarageFlowChannel;
  from: FlowNodeId;
  sa: Side;
  to: FlowNodeId;
  sb: Side;
  o: EdgeOptions;
}

/** O caminho real de um carro fora da rua (o mesmo do comentário do contrato). */
const EDGES: readonly EdgeDef[] = [
  { id: 'failure', from: 'start', sa: 'r', to: 'triage', sb: 'l', o: { mxr: 0.5, seg: 1, side: 'r' } },
  { id: 'field', from: 'triage', sa: 'r', to: 'field', sb: 'l', o: {} },
  { id: 'recall', from: 'triage', sa: 'b', to: 'queue', sb: 'l', o: { seg: 1 } },
  { id: 'deferred', from: 'triage', sa: 't', to: 'start', sb: 't', o: { up: 28, seg: 1, fb: 0.38 } },
  { id: 'towed', from: 'field', sa: 'b', to: 'queue', sb: 't', o: { side: 'r', fa: 0.76, fb: 0.76 } },
  { id: 'solved', from: 'field', sa: 'r', to: 'end', sb: 'l', o: {} },
  { id: 'bay', from: 'queue', sa: 'r', to: 'shop', sb: 'l', o: {} },
  { id: 'noPart', from: 'queue', sa: 'b', to: 'part', sb: 'l', o: { seg: 0, side: 'l' } },
  { id: 'partIn', from: 'part', sa: 'r', to: 'shop', sb: 'b', o: { seg: 1, side: 'r' } },
  { id: 'toInspection', from: 'shop', sa: 'r', to: 'inspection', sb: 'l', o: { fork: true, mxr: 0.45 } },
  { id: 'toCleaning', from: 'shop', sa: 'r', to: 'cleaning', sb: 'l', o: { fork: true, mxr: 0.45 } },
  { id: 'fromInspection', from: 'inspection', sa: 'r', to: 'release', sb: 'l', o: { join: true, mxr: 0.55 } },
  { id: 'fromCleaning', from: 'cleaning', sa: 'r', to: 'release', sb: 'l', o: { join: true, mxr: 0.55 } },
  { id: 'released', from: 'release', sa: 't', to: 'end', sb: 'b', o: { side: 'r' } },
];

export interface FlowDrawInput {
  /** O quadro: origem de todas as medidas. */
  canvas: HTMLElement;
  /** SVG dos canais (só com o <defs>). */
  svg: SVGSVGElement;
  /** Camada dos rótulos, do tamanho do quadro. */
  tags: HTMLElement;
  /** Prefixo dos ids de degradê (há um cartão por página, mas o id é único mesmo assim). */
  uid: string;
  /** Canais acesos (litGarageFlowChannels). */
  lit: ReadonlySet<GarageFlowChannel>;
  /** Cor do fluido em cada nó: var(--…) do tom da etapa; o gargalo entra em roxo. */
  tone: Record<FlowNodeId, string>;
  /** Rótulo de cada canal; `short` é a forma curta para quando não há lugar. */
  labels: Partial<Record<GarageFlowChannel, { text: string; short?: string }>>;
  /** Redesenha mesmo sem mudança de medida (as fontes chegaram: a largura dos rótulos mudou). */
  force?: boolean;
}

/** O que o último desenho de cada SVG mostrou: medidas, canais acesos, cores e rótulos. */
const drawn = new WeakMap<SVGSVGElement, string>();

const NS = 'http://www.w3.org/2000/svg';
const horizontal = (s: Side) => s === 'l' || s === 'r';
/** Ponto do caminho pelo índice (todo caminho tem ao menos a saída e a chegada). */
const at = (pts: readonly Point[], i: number): Point => pts[i] as Point;

function el<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number>): SVGElementTagNameMap[K] {
  const e = document.createElementNS(NS, tag);
  for (const k in attrs) e.setAttribute(k, String(attrs[k]));
  return e;
}

/** Ponto de ligação. No anel a ponta entra por baixo do tubo e a seta para na borda de fora. */
function anchor(canvas: DOMRect, node: Element, isRing: boolean, side: Side, f = 0.5): { p: Point; tip?: Point } {
  const r = node.getBoundingClientRect();
  const x = r.left - canvas.left;
  const y = r.top - canvas.top;
  const w = r.width;
  const h = r.height;
  if (isRing) {
    const cx = x + w / 2;
    const cy = y + h / 2;
    const rc = w * 0.418;
    const ro = w * 0.459;
    if (side === 'r') return { p: [cx + rc, cy], tip: [cx + ro + 2, cy] };
    if (side === 'l') return { p: [cx - rc, cy], tip: [cx - ro - 2, cy] };
    const dx = w * (f - 0.5);
    const s = side === 't' ? -1 : 1;
    return { p: [cx + dx, cy + s * Math.sqrt(rc * rc - dx * dx)], tip: [cx + dx, cy + s * (Math.sqrt(ro * ro - dx * dx) + 2)] };
  }
  if (side === 'l') return { p: [x, y + h * f] };
  if (side === 'r') return { p: [x + w, y + h * f] };
  if (side === 't') return { p: [x + w * f, y] };
  return { p: [x + w * f, y + h] };
}

/**
 * O selo GARGALO fica no topo da peça. O canal que sai ou chega pelo meio do topo passaria por
 * trás dele: nesse caso a ligação vai para a direita do selo (como o "rebocado" já chega na Fila).
 */
function clearOfBadge(node: Element, side: Side, f: number | undefined, gw: number): number | undefined {
  if (side !== 't' || f != null) return f;
  const badge = node.querySelector('.gfx-neck');
  if (!badge) return f;
  const r = node.getBoundingClientRect();
  const g = badge.getBoundingClientRect();
  const x = r.left + r.width / 2;
  return x > g.left - gw && x < g.right + gw ? 0.76 : f;
}

/** Os pontos do caminho, só com trechos horizontais e verticais. */
function route(p1: Point, sa: Side, p2: Point, sb: Side, o: EdgeOptions, k: number): Point[] {
  const pts: Point[] = [p1];
  if (horizontal(sa) && horizontal(sb)) {
    if (Math.abs(p1[1] - p2[1]) > 2) {
      const mx = p1[0] + (p2[0] - p1[0]) * (o.mxr ?? 0.5);
      pts.push([mx, p1[1]], [mx, p2[1]]);
    }
  } else if (!horizontal(sa) && horizontal(sb)) pts.push([p1[0], p2[1]]);
  else if (horizontal(sa) && !horizontal(sb)) pts.push([p2[0], p1[1]]);
  else if (Math.abs(p1[0] - p2[0]) > 2) {
    const my = o.up ? Math.min(p1[1], p2[1]) - o.up * k : (p1[1] + p2[1]) / 2;
    pts.push([p1[0], my], [p2[0], my]);
  }
  pts.push(p2);
  return pts;
}

/** Caminho com os cantos arredondados. `rad` fixa o raio por vértice (0 = encontro reto, usado no tronco da bifurcação). */
function rounded(pts: Point[], r: number, rad: (number | null)[] | null): string {
  const first = at(pts, 0);
  let d = `M${first[0]},${first[1]}`;
  for (let i = 1; i < pts.length - 1; i++) {
    const a = at(pts, i - 1);
    const b = at(pts, i);
    const c = at(pts, i + 1);
    const l1 = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const l2 = Math.hypot(c[0] - b[0], c[1] - b[1]);
    const fixed = rad?.[i];
    const k = fixed != null ? fixed : Math.min(r, l1 / 2, l2 / 2);
    if (k < 0.5) {
      d += ` L${b[0]},${b[1]}`;
      continue;
    }
    const q1: Point = [b[0] - ((b[0] - a[0]) / l1) * k, b[1] - ((b[1] - a[1]) / l1) * k];
    const q2: Point = [b[0] + ((c[0] - b[0]) / l2) * k, b[1] + ((c[1] - b[1]) / l2) * k];
    d += ` L${q1[0]},${q1[1]} Q${b[0]},${b[1]} ${q2[0]},${q2[1]}`;
  }
  const e = at(pts, pts.length - 1);
  return `${d} L${e[0]},${e[1]}`;
}

/** O subtítulo da peça nunca quebra: sem espaço para o texto completo, entra o curto (data-short). */
function fitSubs(canvas: HTMLElement): void {
  const pieces = [...canvas.querySelectorAll<HTMLElement>('[data-piece]')];
  for (const n of pieces) n.removeAttribute('data-short');
  // Lê tudo antes de escrever: uma passada de layout só.
  const tight = pieces.filter((n) => {
    const s = n.querySelector<HTMLElement>('.gfx-sb');
    return s ? s.scrollWidth > s.clientWidth + 0.5 : false;
  });
  // A espera mais longa fala igual em todas as peças: se uma precisa do texto curto, todas usam o curto.
  if (tight.some((n) => n.dataset.line === 'oldest')) for (const n of pieces) if (n.dataset.line === 'oldest' && !tight.includes(n)) tight.push(n);
  for (const n of tight) n.setAttribute('data-short', '');
}

interface Routed {
  pts: Point[];
  label?: { text: string; short?: string };
  on: boolean;
  o: EdgeOptions;
}
interface Box {
  l: number;
  t: number;
  r: number;
  b: number;
}
interface Candidate extends Box {
  al: 'left' | 'right' | 'center';
  f: string[];
  c: number;
}

export function drawFlow({ canvas, svg, tags, uid, lit, tone, labels, force }: FlowDrawInput): void {
  const c = canvas.getBoundingClientRect();
  if (c.width === 0 || c.height === 0) return;
  const node = (id: FlowNodeId) => canvas.querySelector(`[data-node="${id}"]`);
  if (!node('start') || !node('end')) return;

  fitSubs(canvas);

  // Nada do que o desenho mostra mudou (mesmas medidas, canais, cores e rótulos): fica como está.
  // Trocar o SVG sem motivo reiniciaria o brilho dos canais, um salto à vista a cada atualização.
  const px = (v: number) => Math.round(v * 10) / 10;
  const measure = (e: Element) => {
    const r = e.getBoundingClientRect();
    return [px(r.left - c.left), px(r.top - c.top), px(r.width), px(r.height)];
  };
  const signature = JSON.stringify([
    px(c.width),
    px(c.height),
    [...canvas.querySelectorAll('[data-node], [data-obstacle], .gfx-neck')].map((e) => [e.getAttribute('data-node'), e.hasAttribute('data-short'), ...measure(e)]),
    [...lit].sort(),
    tone,
    labels,
    uid,
  ]);
  if (!force && drawn.get(svg) === signature && svg.childElementCount > 1) return;
  drawn.set(svg, signature);

  const defs = svg.querySelector('defs') ?? svg.appendChild(el('defs', {}));
  defs.replaceChildren();
  for (const child of [...svg.children]) if (child !== defs) child.remove();
  tags.replaceChildren();

  const gw = parseFloat(getComputedStyle(canvas).getPropertyValue('--gw')) || 8;
  const k = gw / 8;
  const R = 18 * k;
  // Camadas: todos os filetes, depois todos os sulcos, depois o fluido; assim um canal nunca risca o outro.
  const layer = { hi: el('g', {}), gr: el('g', {}), halo: el('g', {}), fl: el('g', {}), gl: el('g', {}), ch: el('g', {}) };
  svg.append(layer.hi, layer.gr, layer.halo, layer.fl, layer.gl, layer.ch);

  const routes: Routed[] = [];
  const chevs = new Set<string>();
  EDGES.forEach((edge, i) => {
    const a = node(edge.from);
    const b = node(edge.to);
    if (!a || !b) return;
    const o = edge.o;
    const on = lit.has(edge.id);
    const A = anchor(c, a, edge.from === 'start', edge.sa, clearOfBadge(a, edge.sa, o.fa, gw));
    const B = anchor(c, b, edge.to === 'start', edge.sb, clearOfBadge(b, edge.sb, o.fb, gw));
    const pts = route(A.p, edge.sa, B.p, edge.sb, o, k);
    let rad: (number | null)[] | null = null;
    if (pts.length === 4 && (o.fork || o.join)) {
      // Tronco + barra + ramo: canto arredondado só entre a barra e o ramo.
      const [p0, p1, p2, p3] = [at(pts, 0), at(pts, 1), at(pts, 2), at(pts, 3)];
      const bar = Math.abs(p2[1] - p1[1]);
      const branch = o.fork ? Math.abs(p3[0] - p2[0]) - 13 * k : Math.abs(p1[0] - p0[0]) - 4;
      const kk = Math.max(4, Math.min(R, bar * 0.6, branch));
      rad = o.fork ? [null, 0, kk] : [null, kk, 0];
    }
    const d = rounded(pts, R, rad);
    layer.hi.append(el('path', { d, class: 'gfx-groove-hi' }));
    layer.gr.append(el('path', { d, class: 'gfx-groove' }));
    if (on) {
      const p1 = at(pts, 0);
      const p2 = at(pts, pts.length - 1);
      const id = `${uid}-fg${i}`;
      const g = el('linearGradient', { id, gradientUnits: 'userSpaceOnUse', x1: p1[0], y1: p1[1], x2: p2[0], y2: p2[1] });
      const s1 = el('stop', { offset: '0' });
      const s2 = el('stop', { offset: '1' });
      s1.style.stopColor = tone[edge.from];
      s2.style.stopColor = tone[edge.to];
      g.append(s1, s2);
      defs.append(g);
      layer.halo.append(el('path', { d, class: 'gfx-halo', stroke: `url(#${id})` }));
      layer.fl.append(el('path', { d, class: 'gfx-fluid', stroke: `url(#${id})` }));
      layer.gl.append(el('path', { d, class: 'gfx-glint' }));
    }
    // Seta de chegada; duas chegadas no mesmo ponto (junção) desenham uma só, a acesa por cima.
    const p = at(pts, pts.length - 1);
    const q = at(pts, pts.length - 2);
    const e = B.tip ?? p;
    const ang = (Math.atan2(p[1] - q[1], p[0] - q[0]) * 180) / Math.PI;
    const key = `${Math.round(e[0])},${Math.round(e[1])}`;
    if (!chevs.has(key) || on) {
      chevs.add(key);
      layer.ch.append(el('path', { d: 'M-11,-4 L-5,0 L-11,4', transform: `translate(${e[0]},${e[1]}) rotate(${ang}) scale(${k})`, class: `gfx-chev${on ? ' is-on' : ''}` }));
    }
    routes.push({ pts, label: labels[edge.id], on, o });
  });

  placeTags(canvas, tags, c, routes, gw);
}

/**
 * Rótulos: cada um procura um lugar com folga das peças, do anel, dos outros rótulos e dos trechos
 * dos outros canais; tenta o outro lado, depois duas linhas, depois o texto curto. Nenhum rótulo some.
 */
function placeTags(canvas: HTMLElement, tags: HTMLElement, c: DOMRect, routes: Routed[], gw: number): void {
  const W = c.width;
  const H = c.height;
  const box = (e: Element, px: number, py: number): Box => {
    const r = e.getBoundingClientRect();
    return { l: r.left - c.left - px, t: r.top - c.top - py, r: r.right - c.left + px, b: r.bottom - c.top + py };
  };
  const obs: Box[] = [];
  canvas.querySelectorAll('[data-piece]').forEach((n) => {
    const h = n.classList.contains('is-neck') ? 7 : 0;
    const b = box(n, 8 + h, 5 + h);
    if (h) b.t -= 10;
    obs.push(b);
  });
  canvas.querySelectorAll('[data-obstacle]').forEach((e) => obs.push(box(e, 4, 4)));
  const start = canvas.querySelector('[data-node="start"]');
  if (!start) return;
  const rg = start.getBoundingClientRect();
  const ring = { x: rg.left - c.left + rg.width / 2, y: rg.top - c.top + rg.height / 2, r: rg.width * 0.465 + 12 };
  // m: distância do rótulo ao próprio canal; mo: folga dos outros canais.
  const m = gw / 2 + 3;
  const mo = gw / 2 + 7;
  const own = mo - m;
  const segs: (Box & { i: number; k: number })[] = [];
  routes.forEach((e, i) => {
    for (let k = 0; k < e.pts.length - 1; k++) {
      const a = at(e.pts, k);
      const b = at(e.pts, k + 1);
      segs.push({ i, k, l: Math.min(a[0], b[0]) - mo, r: Math.max(a[0], b[0]) + mo, t: Math.min(a[1], b[1]) - mo, b: Math.max(a[1], b[1]) + mo });
    }
  });
  const ov = (a: Box, b: Box) => Math.max(0, Math.min(a.r, b.r) - Math.max(a.l, b.l)) * Math.max(0, Math.min(a.b, b.b) - Math.max(a.t, b.t));
  const placed: Box[] = [];
  const cost = (q: Box, i: number, k: number) => {
    let s = 0;
    for (const o of obs) s += ov(q, o);
    for (const g of segs) {
      if (g.i === i && g.k === k) continue;
      // Os outros trechos do PRÓPRIO canal pedem só a distância do rótulo ao canal (m), não a folga dos alheios (mo).
      s += ov(q, g.i === i ? { l: g.l + own, t: g.t + own, r: g.r - own, b: g.b - own } : g);
    }
    for (const p of placed) s += ov(q, { l: p.l - 4, t: p.t - 2, r: p.r + 4, b: p.b + 2 });
    const dx = Math.max(q.l - ring.x, 0, ring.x - q.r);
    const dy = Math.max(q.t - ring.y, 0, ring.y - q.b);
    if (Math.hypot(dx, dy) < ring.r) s += 300;
    if (q.l < 4 || q.t < 4 || q.r > W - 4 || q.b > H - 4) s += 600;
    return s;
  };
  const two = (s: string): string[] | null => {
    const ix: number[] = [];
    for (let j = 1; j < s.length - 1; j++) if (s[j] === ' ') ix.push(j);
    if (!ix.length) return null;
    const md = ix.reduce<number>((a, b) => (Math.abs(b - s.length / 2) < Math.abs(a - s.length / 2) ? b : a), ix[0] as number);
    return [s.slice(0, md), s.slice(md + 1)];
  };
  const fill = (tag: HTMLElement, lines: string[]) => {
    tag.replaceChildren();
    lines.forEach((s, j) => {
      if (j) tag.append(document.createElement('br'));
      tag.append(s);
    });
  };

  routes.forEach((e, i) => {
    if (!e.label?.text) return;
    const o = e.o;
    const pts = e.pts;
    let si = o.seg;
    if (si == null || si > pts.length - 2) {
      let best = -1;
      si = 0;
      for (let k = 0; k < pts.length - 1; k++) {
        const l = Math.hypot(at(pts, k + 1)[0] - at(pts, k)[0], at(pts, k + 1)[1] - at(pts, k)[1]);
        if (l > best) {
          best = l;
          si = k;
        }
      }
    }
    const A = at(pts, si);
    const B = at(pts, si + 1);
    const hz = Math.abs(A[1] - B[1]) < 2;
    const tag = document.createElement('span');
    tag.className = `gfx-tag${e.on ? ' is-on' : ''}`;
    tags.append(tag);
    const forms: string[][] = [[e.label.text]];
    const tw = two(e.label.text);
    if (tw) forms.push(tw);
    if (e.label.short) forms.push([e.label.short]);
    let pick: Candidate | null = null;
    let last: Candidate | null = null;
    for (const f of forms) {
      fill(tag, f);
      const w = tag.offsetWidth;
      const h = tag.offsetHeight;
      const cands: Omit<Candidate, 'r' | 'b' | 'f' | 'c'>[] = [];
      last = null;
      if (hz) {
        for (const up of [1, 0]) for (const t of [0.5, 0.38, 0.62]) {
          const cx = A[0] + (B[0] - A[0]) * t;
          cands.push({ l: cx - w / 2, t: up ? A[1] - m - h : A[1] + m + 2, al: 'center' });
        }
      } else {
        for (const s of o.side === 'l' ? (['l', 'r'] as const) : (['r', 'l'] as const)) for (const t of [0.5, 0.35, 0.65, 0.2, 0.8]) {
          const cy = A[1] + (B[1] - A[1]) * t;
          cands.push({ l: s === 'r' ? A[0] + gw / 2 + 8 : A[0] - gw / 2 - 8 - w, t: cy - h / 2, al: s === 'r' ? 'left' : 'right' });
        }
      }
      for (const cand of cands) {
        const q: Candidate = { ...cand, r: cand.l + w, b: cand.t + h, f, c: 0 };
        q.c = cost(q, i, si);
        if (!last || q.c < last.c) last = q;
        if (q.c < 1) {
          pick = q;
          break;
        }
      }
      if (pick) break;
    }
    // Sem lugar livre: fica a última forma (a curta), no ponto de menor sobreposição.
    if (!pick) pick = last;
    if (!pick) return;
    fill(tag, pick.f);
    tag.style.left = `${pick.l}px`;
    tag.style.top = `${pick.t}px`;
    tag.style.textAlign = pick.al;
    placed.push(pick);
  });
}
