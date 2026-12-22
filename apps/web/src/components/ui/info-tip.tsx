import { cloneElement, useEffect, useId, useRef, useState, type CSSProperties, type ReactElement, type ReactNode } from 'react';
import { Info } from 'lucide-react';

interface Props {
  /** Rótulo acessível do gatilho, ex.: "O que é Triagem". */
  label: string;
  /** Para onde o painel cresce em relação ao gatilho. */
  align?: 'start' | 'center' | 'end';
  className?: string;
  /** Gatilho em texto (ex.: "4 passos · ~2h30"), no lugar do "i". */
  trigger?: ReactNode;
  /** Painel largo, para listas (os passos da preventiva). */
  wide?: boolean;
  /** Avisado ao abrir: quem mostra dado buscado só pede quando alguém quer ver. */
  onOpen?: () => void;
  children: ReactNode;
}

/**
 * Gatilho "i" com painel explicativo. Abre no hover e no foco de teclado;
 * no toque (sem hover) o clique fixa e solta. Esc fecha. O painel é um
 * `role="tooltip"` ligado ao gatilho por aria-describedby. Ao abrir, o painel
 * se desloca para caber na tela (a seta segue apontando para o "i"): o
 * alinhamento escolhido vale até onde a borda da tela deixa.
 */
export function InfoTip({ label, align = 'center', className, trigger, wide, onOpen, children }: Props) {
  const id = useId();
  const [pinned, setPinned] = useState(false);
  const [shift, setShift] = useState(0);
  // Painel largo (lista): fica aberto um instante depois que o mouse sai, para dar tempo de chegar nele e rolar.
  const [lingering, setLingering] = useState(false);
  // Esc fecha mesmo com o foco ainda no "i" (o CSS abre o painel por :focus-within e :hover);
  // volta a valer ao sair do foco, num novo hover ou num novo clique.
  const [dismissed, setDismissed] = useState(false);
  const leaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (leaveTimer.current) clearTimeout(leaveTimer.current);
  }, []);
  const ref = useRef<HTMLSpanElement>(null);
  // Onde o painel cairia pelo alinhamento, a partir do "i"; o que passar da tela (com 8 px de folga) vira deslocamento.
  const place = () => {
    onOpen?.();
    const anchor = ref.current?.querySelector('.tp-tip__trigger')?.getBoundingClientRect();
    const panel = ref.current?.querySelector<HTMLElement>('.tp-tip__panel');
    if (!anchor || !panel) return;
    // Aberto (hover, foco), vale a posição real do painel, sem o deslocamento já aplicado: o CSS
    // de alguma tela pode trocar o alinhamento. Fechado (toque antes de abrir), a conta pelo `align`.
    const rect = panel.getBoundingClientRect();
    const width = rect.width || parseFloat(getComputedStyle(panel).width) || 248;
    // Gatilho em texto: a seta aponta para o começo do texto, não para o meio dele.
    const center = trigger ? anchor.left + 10 : anchor.left + anchor.width / 2;
    const left = rect.width
      ? rect.left - shift
      : align === 'start' ? center - 20 : align === 'end' ? center + 20 - width : center - width / 2;
    const room = document.documentElement.clientWidth - 8;
    setShift(left < 8 ? 8 - left : left + width > room ? room - (left + width) : 0);
  };
  return (
    <span
      ref={ref}
      style={{ '--tip-shift': `${Math.round(shift)}px` } as CSSProperties}
      onMouseEnter={() => {
        if (leaveTimer.current) clearTimeout(leaveTimer.current);
        if (wide) setLingering(true);
        setDismissed(false);
        place();
      }}
      onMouseLeave={() => {
        if (!wide) return;
        if (leaveTimer.current) clearTimeout(leaveTimer.current);
        leaveTimer.current = setTimeout(() => setLingering(false), 350);
      }}
      onFocus={place}
      className={`tp-tip tp-tip--${align}${(pinned || lingering) && !dismissed ? ' is-open' : ''}${dismissed ? ' is-dismissed' : ''}${className ? ` ${className}` : ''}`}
      onKeyDown={(e) => {
        if (e.key !== 'Escape') return;
        setPinned(false);
        setLingering(false);
        setDismissed(true);
      }}
    >
      <button
        type="button"
        className={`tp-tip__trigger${trigger ? ' tp-tip__trigger--text' : ''}`}
        aria-label={label}
        aria-describedby={id}
        aria-expanded={pinned}
        // No toque o botão nem sempre ganha foco (Safari): o clique também calcula a posição.
        onClick={() => {
          place();
          setDismissed(false);
          setPinned((p) => !p);
        }}
        onBlur={() => {
          setPinned(false);
          setDismissed(false);
        }}
      >
        {trigger ?? <Info size={11} strokeWidth={2.25} aria-hidden />}
      </button>
      <span role="tooltip" id={id} className={`tp-tip__panel${wide ? ' tp-tip__panel--wide' : ''}`}>
        {children}
      </span>
    </span>
  );
}

/**
 * Dica de um botão de ação: o mesmo painel do InfoTip, que abre no hover e no foco do
 * próprio botão (sem "i" ao lado) e diz o que o clique faz antes de a pessoa clicar.
 * O botão continua sendo o botão: o clique segue para ele, e o painel fica ligado a ele
 * por aria-describedby.
 */
export function ActionTip({ align = 'end', className, children, tip }: {
  align?: 'start' | 'center' | 'end';
  className?: string;
  children: ReactElement<{ 'aria-describedby'?: string }>;
  tip: ReactNode;
}) {
  const id = useId();
  return (
    <span className={`tp-tip tp-tip--${align} tp-action-tip${className ? ` ${className}` : ''}`}>
      {cloneElement(children, { 'aria-describedby': id })}
      <span role="tooltip" id={id} className="tp-tip__panel">
        {tip}
      </span>
    </span>
  );
}
