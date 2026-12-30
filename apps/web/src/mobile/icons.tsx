import type { CSSProperties } from 'react';
import type { NavItem, NavKey } from '@/components/shell/nav';
import { IaOrb } from '@/features/ia/ia-orb';

/**
 * Ícones Duotom do casco mobile (referência aprovada em 30/12/2026): contorno + massa.
 * Uma entrada por chave do nav.ts. Caixa 24 x 24, área viva de 2 a 22, traço de 2.
 *
 * Usados só no rodapé e na folha do Menu do celular e do tablet em pé; o menu lateral do
 * computador continua com os ícones dele. A cor da massa vem do CSS (mobile/shell.css):
 * inativo, a cor do traço a 26%; ativo, a cor da marca; no botão do Dashboard, grafite a 20%
 * (peça clara) ou branco a 60% (peça laranja).
 *
 * Escolhas do cliente entre as alternativas: Quilometragem = pista com faixa (B);
 * Catálogo de falhas = livro com alerta; Frota (cadastro) = ônibus com lista; Plantão = escudo
 * com relógio. Fila da garagem e Preventiva têm desenho simplificado (`small`) para 22 px ou menos.
 *
 * Arquivo gerado a partir de casco-final/src/icons-duotom.js; os caminhos não são editados à mão.
 */
interface Glyph {
  /** Formas fechadas, preenchidas (fill-rule evenodd). */
  mass: string;
  /** Traços. */
  line: string;
  /** A massa vai por cima do traço (Indicadores). */
  massOnTop?: boolean;
  /** Desenho simplificado para 22 px ou menos. */
  small?: { mass: string; line: string };
}

export type DuotomKey = NavKey | 'menu';

const GLYPHS: Partial<Record<DuotomKey, Glyph>> = {
  dashboard: {
    mass: 'M3 16a9 9 0 0 1 18 0v1a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z',
    line: 'M3 16a9 9 0 0 1 18 0v1a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z M12 15.5l3.5-4.5',
  },
  fleet: {
    mass: 'M5 5h12a4 4 0 0 1 4 4v7a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V7a2 2 0 0 1 2-2Z',
    line: 'M5 5h12a4 4 0 0 1 4 4v7a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V7a2 2 0 0 1 2-2Z M3 11h18 M9 5v6 M15 5v6 M6 18a1.5 1.5 0 1 0 3 0a1.5 1.5 0 1 0-3 0Z M15 18a1.5 1.5 0 1 0 3 0a1.5 1.5 0 1 0-3 0Z',
  },
  events: {
    mass: '',
    line: 'M2 12h4.5L9 5l5 14 2.5-7H22',
  },
  operations: {
    mass: 'M12 2.5l8 3v6.5c0 4.5-3.2 8-8 9.5-4.8-1.5-8-5-8-9.5V5.5Z',
    line: 'M12 2.5l8 3v6.5c0 4.5-3.2 8-8 9.5-4.8-1.5-8-5-8-9.5V5.5Z M12 8v4l2.5 1.5',
  },
  field: {
    mass: 'M7 18v-5a5 5 0 0 1 10 0v5Z',
    line: 'M7 18v-5a5 5 0 0 1 10 0v5Z M12 12v2.5 M5 21h14 M12 2v1.5 M4.5 5.5l1.25 1.25 M19.5 5.5l-1.25 1.25',
  },
  triage: {
    mass: 'M16 12a2 2 0 1 0 4 0a2 2 0 1 0-4 0Z',
    line: 'M16 12a2 2 0 1 0 4 0a2 2 0 1 0-4 0Z M4 3v5a4 4 0 0 0 8 0V3 M8 12v4a5 5 0 0 0 10 0v-1.5',
  },
  queue: {
    mass: 'M9 10h6a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2h-6a2 2 0 0 1-2-2v-4a2 2 0 0 1 2-2Z',
    line: 'M9 10h6a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2h-6a2 2 0 0 1-2-2v-4a2 2 0 0 1 2-2Z M7 14h10 M3 21V8.5L12 3l9 5.5V21 M8.5 20.5v.5 M15.5 20.5v.5',
    small: { mass: 'M7 21v-8a2 2 0 0 1 2-2h6a2 2 0 0 1 2 2v8Z', line: 'M7 21v-8a2 2 0 0 1 2-2h6a2 2 0 0 1 2 2v8Z M7 15.5h10 M3 21V8.5L12 3l9 5.5V21' },
  },
  scheduling: {
    mass: 'M5 5h14a2 2 0 0 1 2 2v2h-3a7 7 0 0 0-7 7v5H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2Z',
    line: 'M5 5h14a2 2 0 0 1 2 2v2h-3a7 7 0 0 0-7 7v5H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2Z M3 10h10.5 M8 3v4 M16 3v4 M21 16a3 3 0 1 1-3-3 M15.9 18.1L14 20',
    small: { mass: 'M5 5h14a2 2 0 0 1 2 2v2h-3a7 7 0 0 0-7 7v5H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2Z', line: 'M5 5h14a2 2 0 0 1 2 2v2h-3a7 7 0 0 0-7 7v5H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2Z M8 3v4 M16 3v4 M21 16a3 3 0 1 1-3-3 M15.9 18.1L14 20' },
  },
  workOrders: {
    mass: 'M6 4h12a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-12a2 2 0 0 1-2-2v-14a2 2 0 0 1 2-2Z M10 2h4a1 1 0 0 1 1 1v2a1 1 0 0 1-1 1h-4a1 1 0 0 1-1-1v-2a1 1 0 0 1 1-1Z',
    line: 'M6 4h12a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-12a2 2 0 0 1-2-2v-14a2 2 0 0 1 2-2Z M10 2h4a1 1 0 0 1 1 1v2a1 1 0 0 1-1 1h-4a1 1 0 0 1-1-1v-2a1 1 0 0 1 1-1Z M15.5 12.5a2.25 2.25 0 1 1-2.25-2.25 M11.65 14.1L8.5 17.25',
  },
  cleaning: {
    mass: 'M11 4c3.2 3.7 5.5 6.3 5.5 9.5a5.5 5.5 0 0 1-11 0C5.5 10.3 7.8 7.7 11 4Z',
    line: 'M11 4c3.2 3.7 5.5 6.3 5.5 9.5a5.5 5.5 0 0 1-11 0C5.5 10.3 7.8 7.7 11 4Z M8.5 14a2.5 2.5 0 0 0 2.5 2.5 M19 3v4 M17 5h4',
  },
  stock: {
    mass: 'M4 4h16a1 1 0 0 1 1 1v3a1 1 0 0 1-1 1h-16a1 1 0 0 1-1-1v-3a1 1 0 0 1 1-1Z M5 9h14v10a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1Z',
    line: 'M4 4h16a1 1 0 0 1 1 1v3a1 1 0 0 1-1 1h-16a1 1 0 0 1-1-1v-3a1 1 0 0 1 1-1Z M5 9h14v10a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1Z M10 13.5h4',
  },
  metrics: {
    mass: 'M5 15h2v5H5Z M11 11h2v9h-2Z M17 6h2v14h-2Z',
    line: 'M5 15h2v5H5Z M11 11h2v9h-2Z M17 6h2v14h-2Z M3 7h9',
    massOnTop: true,
  },
  consumption: {
    mass: 'M6 3h7a1 1 0 0 1 1 1v16H5V4a1 1 0 0 1 1-1Z',
    line: 'M6 3h7a1 1 0 0 1 1 1v16H5V4a1 1 0 0 1 1-1Z M8 8h3 M3 21h13 M14 10h1.5a2 2 0 0 1 2 2v4.5a1.75 1.75 0 0 0 3.5 0V8.5L18.5 6',
  },
  km: {
    mass: 'M9.5 4h5l5.5 16H4Z',
    line: 'M9.5 4h5l5.5 16H4Z M12 6.5v2 M12 11.5v2.5 M12 17v1',
  },
  vehicles: {
    mass: 'M5.5 4h8a2.5 2.5 0 0 1 2.5 2.5v9a2.5 2.5 0 0 1-2.5 2.5h-8a2.5 2.5 0 0 1-2.5-2.5v-9a2.5 2.5 0 0 1 2.5-2.5Z',
    line: 'M5.5 4h8a2.5 2.5 0 0 1 2.5 2.5v9a2.5 2.5 0 0 1-2.5 2.5h-8a2.5 2.5 0 0 1-2.5-2.5v-9a2.5 2.5 0 0 1 2.5-2.5Z M3 10.5h13 M6.5 14.5h.01 M12.5 14.5h.01 M6 19.5v1 M13 19.5v1 M19.75 7h1.25 M19.75 11.5h1.25 M19.75 16h1.25',
  },
  catalog: {
    mass: 'M3 18a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h5a4 4 0 0 1 4 4 4 4 0 0 1 4-4h5a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1h-6a3 3 0 0 0-3 3 3 3 0 0 0-3-3Z',
    line: 'M3 18a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h5a4 4 0 0 1 4 4 4 4 0 0 1 4-4h5a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1h-6a3 3 0 0 0-3 3 3 3 0 0 0-3-3Z M12 7v14 M17 8v3.5 M17 14.2h.01',
  },
  plans: {
    mass: 'M6 4h12a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-12a2 2 0 0 1-2-2v-14a2 2 0 0 1 2-2Z M10 2h4a1 1 0 0 1 1 1v2a1 1 0 0 1-1 1h-4a1 1 0 0 1-1-1v-2a1 1 0 0 1 1-1Z',
    line: 'M6 4h12a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-12a2 2 0 0 1-2-2v-14a2 2 0 0 1 2-2Z M10 2h4a1 1 0 0 1 1 1v2a1 1 0 0 1-1 1h-4a1 1 0 0 1-1-1v-2a1 1 0 0 1 1-1Z M8.5 13.5l2.5 2.5 4.5-5',
  },
  materials: {
    mass: 'M10.25 3h3.5a1.5 1.5 0 0 1 1.5 1.5v3.5a1.5 1.5 0 0 1-1.5 1.5h-3.5a1.5 1.5 0 0 1-1.5-1.5v-3.5a1.5 1.5 0 0 1 1.5-1.5Z M4.5 13.5h3.5a1.5 1.5 0 0 1 1.5 1.5v3.5a1.5 1.5 0 0 1-1.5 1.5h-3.5a1.5 1.5 0 0 1-1.5-1.5v-3.5a1.5 1.5 0 0 1 1.5-1.5Z M16 13.5h3.5a1.5 1.5 0 0 1 1.5 1.5v3.5a1.5 1.5 0 0 1-1.5 1.5h-3.5a1.5 1.5 0 0 1-1.5-1.5v-3.5a1.5 1.5 0 0 1 1.5-1.5Z',
    line: 'M10.25 3h3.5a1.5 1.5 0 0 1 1.5 1.5v3.5a1.5 1.5 0 0 1-1.5 1.5h-3.5a1.5 1.5 0 0 1-1.5-1.5v-3.5a1.5 1.5 0 0 1 1.5-1.5Z M4.5 13.5h3.5a1.5 1.5 0 0 1 1.5 1.5v3.5a1.5 1.5 0 0 1-1.5 1.5h-3.5a1.5 1.5 0 0 1-1.5-1.5v-3.5a1.5 1.5 0 0 1 1.5-1.5Z M16 13.5h3.5a1.5 1.5 0 0 1 1.5 1.5v3.5a1.5 1.5 0 0 1-1.5 1.5h-3.5a1.5 1.5 0 0 1-1.5-1.5v-3.5a1.5 1.5 0 0 1 1.5-1.5Z',
  },
  technicians: {
    mass: 'M4 16v-1a8 8 0 0 1 16 0v1Z',
    line: 'M4 16v-1a8 8 0 0 1 16 0v1Z M12 7v4.5 M2.5 19.5h19',
  },
  suppliers: {
    mass: 'M3.5 6h8a1.5 1.5 0 0 1 1.5 1.5v7a1.5 1.5 0 0 1-1.5 1.5h-8a1.5 1.5 0 0 1-1.5-1.5v-7a1.5 1.5 0 0 1 1.5-1.5Z M13 9.5h4.5l3.5 3.5v3h-8Z',
    line: 'M3.5 6h8a1.5 1.5 0 0 1 1.5 1.5v7a1.5 1.5 0 0 1-1.5 1.5h-8a1.5 1.5 0 0 1-1.5-1.5v-7a1.5 1.5 0 0 1 1.5-1.5Z M13 9.5h4.5l3.5 3.5v3h-8Z M5 17.5a1.5 1.5 0 1 0 3 0a1.5 1.5 0 1 0-3 0Z M15.5 17.5a1.5 1.5 0 1 0 3 0a1.5 1.5 0 1 0-3 0Z',
  },
  users: {
    mass: 'M6 8a3 3 0 1 0 6 0a3 3 0 1 0-6 0Z M3 20a6 6 0 0 1 12 0Z',
    line: 'M6 8a3 3 0 1 0 6 0a3 3 0 1 0-6 0Z M3 20a6 6 0 0 1 12 0Z M16.5 5.3a3 3 0 0 1 0 5.4 M18.5 14.8a6 6 0 0 1 2.5 5.2',
  },
  menu: {
    mass: '',
    line: 'M4 6.5h16 M4 12h16 M4 17.5h16',
  },
  designKit: {
    mass: 'M3 12a9 9 0 1 0 18 0a9 9 0 1 0-18 0Z',
    line: 'M3 12a9 9 0 1 0 18 0a9 9 0 1 0-18 0Z M8 11h.01 M12 7.5h.01 M16 11h.01 M14.5 15.5h.01',
  },
};

export function hasDuotom(key: string): key is DuotomKey {
  return key in GLYPHS;
}

/** O ícone Duotom de uma chave do menu. Sem desenho para a chave, não desenha nada. */
export function DuotomIcon({ name, size = 28, className }: { name: DuotomKey; size?: number; className?: string }) {
  const full = GLYPHS[name];
  if (!full) return null;
  const glyph = size <= 22 && full.small ? full.small : full;
  const mass = glyph.mass ? <path className="m-ico__mass" fillRule="evenodd" d={glyph.mass} /> : null;
  return (
    <svg className={`m-ico${className ? ` ${className}` : ''}`} width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden focusable="false">
      {full.massOnTop ? null : mass}
      <path className="m-ico__line" d={glyph.line} />
      {full.massOnTop ? mass : null}
    </svg>
  );
}

/**
 * O ícone de uma tela do menu no casco mobile: a marca viva da ia.Transppass para a Mesa de análise
 * (26 px no rodapé, 20 px no Menu), o Duotom para as demais e, para tela sem desenho Duotom, o
 * ícone que ela já tem no menu lateral.
 */
export function MobileNavIcon({ item, size = 28 }: { item: Pick<NavItem, 'key' | 'icon' | 'mark'>; size?: number }) {
  if (item.mark === 'ia') {
    const orb = size >= 26 ? 26 : 20;
    return (
      <span className="m-ico-orb" style={{ '--m-orb': `${orb}px` } as CSSProperties} aria-hidden>
        <IaOrb size={orb} />
      </span>
    );
  }
  if (hasDuotom(item.key)) return <DuotomIcon name={item.key} size={size} />;
  const Icon = item.icon;
  return <Icon className="m-ico m-ico--plain" width={size} height={size} strokeWidth={1.75} aria-hidden />;
}
