import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';
import { useI18n } from '@/i18n/i18n.context';
import { useUiPref } from '@/features/auth/use-ui-pref';
import './collapsible-card.css';

/**
 * Cartão que recolhe e expande pelo botão no canto do cabeçalho. O estado
 * fica salvo na conta (preferences.ui), por isso volta igual depois de
 * refresh, logoff ou em outro navegador. Recolhido, só o cabeçalho fica, com
 * o que ele carrega (título, legenda, filtros); o corpo some com animação de
 * altura e sai da ordem de tabulação.
 */
/**
 * Resumo de uma linha do cartão, para o cabeçalho: só aparece com o cartão recolhido, no lugar da
 * legenda, e diz o que há dentro ("9 paradas · 2 não pararam"). Vai dentro do primeiro bloco do `head`,
 * logo depois do título. Com ele, as ferramentas do cabeçalho (filtros, seletor) somem enquanto o
 * cartão está recolhido: recolhido, o cabeçalho é título, resumo e o botão de abrir.
 */
export function CardSummary({ children }: { children: ReactNode }) {
  return <span className="ccard__sum">{children}</span>;
}

export function CollapsibleCard({
  id,
  className,
  headClassName,
  head,
  grip,
  label,
  defaultCollapsed = false,
  children,
}: {
  /** Chave única da preferência, ex.: "dash.flow". */
  id: string;
  className?: string;
  headClassName?: string;
  head: ReactNode;
  /** Alça de arrastar (vem do SortableCards), antes do título. */
  grip?: ReactNode;
  label?: string;
  /** Como começa para quem nunca mexeu nele (a ia.Transppass começa recolhida). */
  defaultCollapsed?: boolean;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const [collapsed, setCollapsed] = useUiPref<boolean>(`collapsed.${id}`, defaultCollapsed);
  const title = collapsed ? t.dash.expand : t.dash.collapse;
  // Durante a animação de altura o corpo precisa de overflow: hidden; depois,
  // aberto, fica livre, para menus e painéis do conteúdo passarem da borda.
  // Vale também quando é a tela que abre o cartão (um botão que leva a algo dentro dele): o estado
  // mudou, a animação começa no mesmo quadro, sem o conteúdo passar por cima do cartão de baixo.
  const [animating, setAnimating] = useState(false);
  const [seen, setSeen] = useState(collapsed);
  if (seen !== collapsed) {
    setSeen(collapsed);
    setAnimating(true);
  }
  useEffect(() => {
    if (!animating) return;
    const timer = setTimeout(() => setAnimating(false), 360);
    return () => clearTimeout(timer);
  }, [animating, collapsed]);
  const toggle = () => setCollapsed(!collapsed);
  // Altura do cartão sempre em pixel inteiro, aberto, recolhido ou no meio da
  // animação: a fração que sobra (título com linha de 15,6 px, linha de tabela)
  // entra como margem do corpo. Sem isso o vão até o cartão de baixo aparece
  // ora com 15, ora com 16 px.
  const root = useRef<HTMLElement>(null);
  useEffect(() => {
    const el = root.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    let extra = 0;
    let frame = 0;
    const observer = new ResizeObserver((entries) => {
      const height = entries[0]?.borderBoxSize?.[0]?.blockSize;
      if (height == null) return;
      // O navegador guarda medidas em passos de 1/64 de pixel físico e corta a margem pedida para
      // baixo: o cartão raramente chega ao inteiro exato. A conta para quando a altura MEDIDA está a
      // menos de um passo do inteiro. Comparar a margem pedida com a anterior não serve: a diferença
      // de um passo entre o pedido e o aplicado fazia a margem alternar entre dois valores a cada
      // quadro, sem parar (0,906 ↔ 0,922 px), e a tela era refeita a cada quadro.
      const tol = Math.max(0.02, 1.25 / (64 * (window.devicePixelRatio || 1)));
      if (Math.abs(height - Math.round(height)) <= tol) {
        cancelAnimationFrame(frame);
        return;
      }
      const natural = height - extra;
      const rest = Math.ceil(natural - tol) - natural;
      const next = rest > tol ? rest : 0;
      if (Math.abs(next - extra) < 0.001) return;
      // Fora da entrega do observador, para a mudança não voltar no mesmo quadro.
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        extra = next;
        el.style.setProperty('--ccard-round', `${next.toFixed(4)}px`);
      });
    });
    observer.observe(el);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, []);
  return (
    <section
      ref={root}
      className={`ccard${className ? ` ${className}` : ''}${collapsed ? ' is-collapsed' : ''}${animating ? ' is-animating' : ''}`}
      aria-label={label}
    >
      <div className={`ccard__head${headClassName ? ` ${headClassName}` : ''}`}>
        {grip}
        {head}
        <button
          type="button"
          className="tp-btn tp-btn--ghost tp-btn--sm ccard__toggle"
          aria-expanded={!collapsed}
          onClick={toggle}
          title={title}
          aria-label={title}
        >
          <ChevronDown size={16} aria-hidden />
        </button>
      </div>
      <div className="ccard__body" aria-hidden={collapsed}>
        <div className="ccard__inner" inert={collapsed || undefined}>
          {children}
        </div>
      </div>
    </section>
  );
}
