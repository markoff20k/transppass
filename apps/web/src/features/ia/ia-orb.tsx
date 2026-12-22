import { useId, useMemo, type CSSProperties } from 'react';
import { useReducedMotion } from './use-reduced-motion';

/**
 * A marca viva da ia.Transppass (21/12/2026): a forma laranja que muda devagar entre cinco
 * desenhos (flor, quadrado arredondado, círculo, trevo e gota), com uma luz passeando por dentro
 * e a estrela branca na frente. É a mesma do botão flutuante, do cabeçalho e de todo lugar onde a
 * ia.Transppass aparece. `live` (lendo os dados) acelera a forma e a luz; quem pede menos
 * movimento vê a forma parada.
 */

const POINTS = 48;
const CENTER = 32;
const RADIUS = 25;

/** Raio de cada forma em função do ângulo; todas com o mesmo número de pontos, para a troca ser contínua. */
const SHAPES: ((a: number) => number)[] = [
  // flor de cinco pontas, suave
  (a) => 1 + 0.06 * Math.cos(5 * a),
  // quadrado arredondado
  (a) => 0.9 * Math.pow(Math.pow(Math.abs(Math.cos(a)), 4) + Math.pow(Math.abs(Math.sin(a)), 4), -1 / 4),
  // círculo
  () => 0.97,
  // trevo de quatro pontas
  (a) => 0.98 + 0.085 * Math.cos(4 * a),
  // gota irregular
  (a) => 0.99 + 0.065 * Math.cos(3 * a + 0.6) + 0.03 * Math.cos(2 * a - 0.4),
];

/** Curva fechada e lisa (Catmull-Rom → Bézier) pelos pontos da forma. */
function shapePath(radius: (a: number) => number): string {
  const pts = Array.from({ length: POINTS }, (_, i) => {
    const a = (i / POINTS) * Math.PI * 2 - Math.PI / 2;
    const r = RADIUS * radius(a);
    return [CENTER + r * Math.cos(a), CENTER + r * Math.sin(a)] as const;
  });
  const at = (i: number) => pts[(i + POINTS) % POINTS]!;
  const n = (v: number) => v.toFixed(2);
  let d = `M${n(pts[0]![0])},${n(pts[0]![1])}`;
  for (let i = 0; i < POINTS; i++) {
    const p0 = at(i - 1), p1 = at(i), p2 = at(i + 1), p3 = at(i + 2);
    d += ` C${n(p1[0] + (p2[0] - p0[0]) / 6)},${n(p1[1] + (p2[1] - p0[1]) / 6)} ${n(p2[0] - (p3[0] - p1[0]) / 6)},${n(p2[1] - (p3[1] - p1[1]) / 6)} ${n(p2[0])},${n(p2[1])}`;
  }
  return `${d} Z`;
}

/** Parado na forma, troca, parado, troca… e volta à primeira. */
function morphTimeline(paths: string[]) {
  const hold = 0.62; // fração de cada passo em que a forma fica parada
  const values: string[] = [];
  const keyTimes: number[] = [];
  const steps = paths.length;
  paths.forEach((p, i) => {
    values.push(p, p);
    keyTimes.push(i / steps, (i + hold) / steps);
  });
  values.push(paths[0]!);
  keyTimes.push(1);
  // parado = linear; troca = entra e sai devagar
  const splines = keyTimes.slice(1).map((_, i) => (i % 2 === 0 ? '0 0 1 1' : '0.6 0 0.2 1'));
  return { values: values.join(';'), keyTimes: keyTimes.map((k) => k.toFixed(4)).join(';'), keySplines: splines.join(';') };
}

export function IaOrb({ size = 32, live = false, className }: { size?: number; live?: boolean; className?: string }) {
  const uid = useId().replace(/:/g, '');
  const morph = useMemo(() => morphTimeline(SHAPES.map(shapePath)), []);
  const first = useMemo(() => shapePath(SHAPES[0]!), []);
  const still = useReducedMotion();
  const shape = `ia-orb-shape-${uid}`;
  const clip = `ia-orb-clip-${uid}`;
  const fill = `ia-orb-fill-${uid}`;
  const light = `ia-orb-light-${uid}`;
  const hot = `ia-orb-hot-${uid}`;
  return (
    <span className={`ia-orb${live ? ' is-live' : ''}${still ? ' is-still' : ''}${className ? ` ${className}` : ''}`} style={{ '--ia-orb': `${size}px` } as CSSProperties} aria-hidden>
      <svg viewBox="0 0 64 64">
        <defs>
          <path id={shape} d={first}>
            {!still && <animate attributeName="d" dur={live ? '2.6s' : '5.6s'} repeatCount="indefinite" calcMode="spline" values={morph.values} keyTimes={morph.keyTimes} keySplines={morph.keySplines} />}
          </path>
          <clipPath id={clip}>
            <use href={`#${shape}`} />
          </clipPath>
          <linearGradient id={fill} x1="0.15" y1="0.05" x2="0.85" y2="1">
            <stop offset="0" stopColor="var(--tp-orange-400, #fa8d2f)" />
            <stop offset="0.55" stopColor="var(--tp-orange-500, #f87509)" />
            <stop offset="1" stopColor="var(--tp-orange-700, #b44c05)" />
          </linearGradient>
          <radialGradient id={light}>
            <stop offset="0" stopColor="#ffe2b0" stopOpacity="0.95" />
            <stop offset="0.55" stopColor="var(--tp-orange-300, #fbaa5d)" stopOpacity="0.55" />
            <stop offset="1" stopColor="var(--tp-orange-300, #fbaa5d)" stopOpacity="0" />
          </radialGradient>
          <radialGradient id={hot}>
            <stop offset="0" stopColor="#fff6e0" stopOpacity="1" />
            <stop offset="0.5" stopColor="#ffd08a" stopOpacity="0.7" />
            <stop offset="1" stopColor="#ffd08a" stopOpacity="0" />
          </radialGradient>
        </defs>
        <g className="ia-orb__spin">
          <use href={`#${shape}`} fill={`url(#${fill})`} />
          <g clipPath={`url(#${clip})`}>
            <circle className="ia-orb__light ia-orb__light--a" cx="32" cy="32" r="22" fill={`url(#${light})`} />
            <circle className="ia-orb__light ia-orb__light--b" cx="32" cy="32" r="15" fill={`url(#${light})`} />
            <circle className="ia-orb__flash" cx="32" cy="38" r="24" fill={`url(#${hot})`} />
          </g>
        </g>
        {/* estrela de quatro pontas e a estrelinha: ficam paradas, a forma é que se mexe */}
        <path className="ia-orb__star" fill="#fff" d="M30.5 21.5c.9 6.3 3.2 8.6 9.5 9.5-6.3.9-8.600 3.200-9.500 9.500-.9-6.3-3.2-8.6-9.5-9.5 6.3-.9 8.600-3.200 9.500-9.500Z" />
        <path className="ia-orb__star ia-orb__star--sm" fill="#fff" d="M40.5 20c.35 2.45 1.25 3.35 3.7 3.7-2.45.35-3.350 1.250-3.700 3.700-.35-2.45-1.25-3.35-3.7-3.700 2.450-.350 3.350-1.250 3.700-3.700Z" />
      </svg>
    </span>
  );
}
