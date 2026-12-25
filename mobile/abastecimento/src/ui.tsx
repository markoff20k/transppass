/*
 * Peças do aplicativo, no material do tema (src/styles.css). O que cada uma faz:
 *
 *  Screen      moldura da tela: cabeçalho, corpo que rola e rodapé preso, com a área segura.
 *  TopBar      cabeçalho: símbolo da Transppass na placa afundada, sobretítulo, título, voltar (tecla de 56 px) e o lado direito.
 *  StatusPill  indicador de sinal do cabeçalho: Online (verde), Enviando ou N na fila (azul), Sem internet (cinza),
 *              Sem resposta do servidor (âmbar). Servidor recusou o envio (registro grande demais): N na fila, cinza de espera.
 *  Panel       painel afundado: um por tela, recebe as peças.
 *  Piece       peça em relevo dentro do painel (vira botão quando recebe onClick).
 *  Lens        número em mostrador com vidro (litros, km).
 *  Sphere      esfera com brilho: contagem, iniciais, número do passo.
 *  StepRail    os três passos das fotos ligados pelo canal que acende; o terceiro aceita parte 1 de 2 e 2 de 2.
 *  Field       campo de texto ou de número; só fica vermelho depois da tentativa (tried). `editLabel` põe a tecla de corrigir ao lado.
 *              O texto encolhe até caber: número e e-mail nunca terminam em reticências.
 *  SecretInput campo de senha, sempre com o olho.
 *  MainAction  botão de ação do rodapé (66 px, laranja): apagado até completar, com "Falta preencher" ou "Falta corrigir".
 *  Button      botão secundário: sempre tecla em relevo. O encaixe afundado é só do botão apagado.
 *  IconButton  botão só de ícone, com 56 px de toque.
 *  EditKey     tecla de corrigir (lápis, 56 px de largura): a mesma no carro, no hodômetro, na bomba e na conferência.
 *  Notice      aviso dentro da tela: informação, atenção (âmbar), crítico (vermelho discreto), pronto. `inset` é o aviso dentro de uma peça.
 *  State, Led  estado em texto com ponto de luz, ponto de luz.
 *  Segmented   opção exclusiva num trilho afundado (Ajustes › Tema): a ativa é a placa em relevo com o ponto de luz.
 *  PinSheet    folha do PIN: mostrador de 6 pontos com o olho e teclado 3 x 4 de teclas com curso.
 *  Flash       faixa de aviso no topo do corpo da tela (Registrado, erro): empurra o conteúdo, não cobre nada, e some sozinha.
 *  CarName     prefixo do carro com o lote em negrito.
 */
import { createContext, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react';
import { AlertTriangle, ArrowLeft, Check, Delete, Eye, EyeOff, Info, LoaderCircle, Pencil, X } from 'lucide-react';
import { PIN_MAX_LENGTH, PIN_MIN_LENGTH, type FuelVehicle } from '@app/shared';
import { TransppassMark } from './brand/transppass-logo';
import { LINK_TEXT } from './lib/link';
import type { QueueState } from './lib/sync';

/** Cores de estado: execução azul, espera cinza, peça âmbar, atraso roxo, pronto verde, crítico vermelho. */
export type Tone = 'run' | 'wait' | 'part' | 'late' | 'ok' | 'crit';

const cx = (...parts: (string | false | null | undefined)[]) => parts.filter(Boolean).join(' ');

// ---------------------------------------------------------------------------
// Números no jeito da bomba: "1.284.512,4"

export const fmtL = (v: number | null | undefined, digits = 1) =>
  v == null ? '—' : v.toLocaleString('pt-BR', { minimumFractionDigits: digits, maximumFractionDigits: 2 });
export const fmtKm = (v: number | null | undefined) => (v == null ? '—' : v.toLocaleString('pt-BR'));
export const fmtTime = (iso: string) => new Date(iso).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
export const fmtDay = (iso: string) => new Date(iso).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' });

/** "1.284.512,4" → 1284512.4; vazio ou inválido → null. */
export function parseNum(s: string): number | null {
  const t = s.trim().replace(/\s/g, '');
  if (!t) return null;
  const n = Number(t.includes(',') ? t.replace(/\./g, '').replace(',', '.') : t.replace(/\.(?=\d{3}(\D|$))/g, ''));
  return Number.isFinite(n) ? n : null;
}

/** Para o `format` do Field: ao sair do campo, o número digitado fica como o aplicativo o entendeu ("846255,6" → "846.255,6"). */
export const asLiters = (s: string) => {
  const n = parseNum(s);
  return n == null ? s : fmtL(Math.round(n * 100) / 100);
};
export const asKm = (s: string) => {
  const n = parseNum(s);
  return n == null ? s : fmtKm(Math.trunc(n));
};

// ---------------------------------------------------------------------------
// Carro: o prefixo do CCO com o lote em negrito ("81" + "759")

export function CarName({ v, size = 'md' }: { v: Pick<FuelVehicle, 'code' | 'ccoPrefix'>; size?: 'md' | 'lg' }) {
  const label = v.ccoPrefix ?? v.code;
  const lot = v.ccoPrefix && v.ccoPrefix.length > v.code.length ? v.ccoPrefix.slice(0, v.ccoPrefix.length - v.code.length) : '';
  return (
    <span className={`car car--${size}`}>
      {lot && <b>{lot}</b>}
      {label.slice(lot.length)}
    </span>
  );
}

export const carLabel = (v: Pick<FuelVehicle, 'code' | 'ccoPrefix'>) => v.ccoPrefix ?? v.code;

// ---------------------------------------------------------------------------
// Material

/** Painel afundado no chassi: um por tela, com as peças dentro. */
export function Panel({ children, className }: { children: ReactNode; className?: string }) {
  return <section className={cx('panel', className)}>{children}</section>;
}

/** Peça em relevo. Com `onClick` vira botão. `row` deita o conteúdo; `low` é a linha compacta de lista. */
export function Piece({
  children,
  onClick,
  row,
  low,
  tight,
  className,
  ariaLabel,
}: {
  children: ReactNode;
  onClick?: () => void;
  row?: boolean;
  low?: boolean;
  tight?: boolean;
  className?: string;
  ariaLabel?: string;
}) {
  const cls = cx('piece', (row || low) && 'piece--row', low && 'piece--low', tight && 'piece--tight', className);
  return onClick ? (
    <button type="button" className={cls} onClick={onClick} aria-label={ariaLabel}>
      {children}
    </button>
  ) : (
    <div className={cls}>{children}</div>
  );
}

/** Número em mostrador com vidro. `value` já formatado; vazio mostra o traço apagado. */
export function Lens({
  value,
  unit,
  size = 'lg',
  align = 'end',
  label,
  waiting,
  className,
}: {
  value: ReactNode;
  /** A leitura ainda está chegando: o traço do mostrador vazio pulsa. */
  waiting?: boolean;
  unit?: string;
  /** xl 88 px (resultado), lg 74 px, md 58 px, sm 44 px (dentro de linha). */
  size?: 'xl' | 'lg' | 'md' | 'sm';
  align?: 'start' | 'center' | 'end';
  label?: ReactNode;
  className?: string;
}) {
  const empty = value == null || value === '' || value === '—';
  const lens = (
    <div className={cx('lens', size !== 'lg' && `lens--${size}`, align !== 'end' && `lens--${align}`, empty && 'lens--empty', waiting && 'is-waiting', !label && className)}>
      <b className="lens__value">{empty ? '—' : value}</b>
      {unit && <span className="lens__unit">{unit}</span>}
    </div>
  );
  if (!label) return lens;
  return (
    <div className={className}>
      <span className="lens__label">{label}</span>
      {lens}
    </div>
  );
}

/** Esfera com brilho. `tone` dá a cor; "ink" é a neutra (iniciais) e "off", o encaixe vazio. */
export function Sphere({
  children,
  tone = 'ink',
  size = 46,
  className,
}: {
  children?: ReactNode;
  tone?: Tone | 'ink' | 'off';
  size?: number;
  className?: string;
}) {
  return (
    <span className={cx('sphere', `sphere--${tone}`, className)} style={{ '--size': `${size}px` } as CSSProperties} aria-hidden>
      {children}
    </span>
  );
}

/** Iniciais de um nome: "Marcos Vinicius Almeida" → "MA". */
export const initials = (name: string) => {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  return ((parts[0]?.[0] ?? '') + (parts.length > 1 ? (parts[parts.length - 1]?.[0] ?? '') : '')).toUpperCase();
};

export const FUEL_STEPS = ['Ônibus', 'Hodômetro', 'Bomba'];

/**
 * Passos ligados pelo canal. `current` é o passo de agora (0 = primeiro; igual ao total = tudo feito).
 * `part` divide o passo de agora em fotos: `of` fotos, `done` já tiradas (bomba no início e no fim).
 */
export function StepRail({
  current,
  part,
  labels = FUEL_STEPS,
}: {
  current: number;
  part?: { of: number; done: number };
  labels?: string[];
}) {
  const n = labels.length;
  const fill = n > 1 ? (Math.min(current, n - 1) / (n - 1)) * 100 : 100;
  const text = current >= n ? 'Todos os passos feitos' : `Passo ${current + 1} de ${n}: ${labels[current]}${part ? `, foto ${Math.min(part.done + 1, part.of)} de ${part.of}` : ''}`;
  return (
    <div className="rail" style={{ '--rail-n': n, '--fill': `${fill}%`, '--seg': `${100 / Math.max(1, n - 1)}%` } as CSSProperties} role="img" aria-label={text}>
      <span className="rail__channel">
        <i className="rail__fill" />
        {current < n - 1 && <i className="rail__next" />}
      </span>
      {labels.map((label, i) => {
        const done = i < current;
        const now = i === current;
        const split = now && part;
        const halo = split ? ({ '--part-done': `${(part.done / part.of) * 360}deg`, '--part-end': `${(Math.min(part.done + 1, part.of) / part.of) * 360}deg` } as CSSProperties) : undefined;
        return (
          <span key={label} className={cx('rail__step', done && 'is-done', now && 'is-now')}>
            <span className={cx('rail__halo', split && 'rail__halo--part')} style={halo}>
              <Sphere tone={done ? 'ok' : now ? 'run' : 'off'} size={44}>
                {done ? <Check size={22} strokeWidth={3} /> : i + 1}
              </Sphere>
            </span>
            <span className="rail__label">
              {label}
              {split && <small>foto {Math.min(part.done + 1, part.of)} de {part.of}</small>}
            </span>
          </span>
        );
      })}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Indicadores

export function Led({ tone = 'ok', className }: { tone?: Tone; className?: string }) {
  return <i className={cx('led', tone !== 'ok' && `led--${tone}`, className)} aria-hidden />;
}

/** Estado em texto, com o ponto de luz na frente: "enviado", "na fila". */
export function State({ tone = 'wait', children }: { tone?: Tone; children: ReactNode }) {
  return (
    <span className={`state state--${tone}`}>
      <Led tone={tone} />
      {children}
    </span>
  );
}

/** Opção exclusiva: um trilho afundado com as opções lado a lado; a ativa é a placa em relevo com o ponto de luz. */
export function Segmented<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: readonly { value: T; label: string }[]; onChange: (v: T) => void }) {
  return (
    <div className="seg" role="radiogroup" aria-label={label}>
      {options.map((o) => (
        <button key={o.value} type="button" role="radio" aria-checked={o.value === value} className={cx('seg__opt', o.value === value && 'is-on')} onClick={() => o.value !== value && onChange(o.value)}>
          {o.value === value && <Led />}
          {o.label}
        </button>
      ))}
    </div>
  );
}

/** Indicador de sinal do cabeçalho. O toque abre os Ajustes (fila de envio). */
export function StatusPill({ q, onClick }: { q: QueueState; onClick?: () => void }) {
  const offline = q.link !== 'online';
  // Com sinal e fila parada (o servidor devolveu erro e a fila espera a próxima tentativa), não diz "Enviando".
  const waiting = !offline && q.pending > 0 && (!q.syncing || !!q.stuck);
  // Ao abrir, até o servidor responder (ou o Android dizer que não há rede), ninguém disse "Online" ainda.
  const checking = !offline && !q.checked && q.pending === 0;
  const label = offline ? LINK_TEXT[q.link] : checking ? 'Verificando' : waiting ? `${q.pending} na fila` : q.pending ? 'Enviando' : 'Online';
  const count = q.pending > 0 && !waiting;
  // O servidor responde, mas recusou o envio (registro grande demais): não é falta de sinal. A fila parada fica em cinza de espera.
  const stuck = waiting && !!q.stuck;
  return (
    <button
      type="button"
      className={cx('status', count && 'status--count', offline && 'status--off')}
      onClick={onClick}
      aria-label={`${label}${count ? `, ${q.pending} na fila` : ''}${stuck ? ': o servidor recusou o envio' : ''}. Abrir os ajustes`}
    >
      <span>
        {/* Sem internet é cinza (não há o que esperar do servidor); sem resposta do servidor é âmbar. */}
        <Led tone={q.link === 'no-network' || checking || stuck ? 'wait' : q.link === 'no-server' ? 'part' : q.pending ? 'run' : 'ok'} className={waiting && !stuck ? 'led--parked' : undefined} />
        {q.link === 'no-server' ? (
          // Em tela estreita fica "Sem resposta"; o nome inteiro vai para o leitor de tela e para os Ajustes.
          <b>
            Sem resposta<i className="status__tail"> do servidor</i>
          </b>
        ) : (
          <b>{label}</b>
        )}
        {count && (
          <em>
            {q.pending}
            <i> na fila</i>
          </em>
        )}
      </span>
    </button>
  );
}

// ---------------------------------------------------------------------------
// Moldura das telas

/** Voltar: tecla em relevo de 56 px, a mesma em todo cabeçalho. */
export function BackKey({ onClick }: { onClick: () => void }) {
  return (
    <button type="button" className="icon-btn icon-btn--key back-key" onClick={onClick} aria-label="Voltar">
      <ArrowLeft size={26} strokeWidth={2.2} aria-hidden />
    </button>
  );
}

export function TopBar({
  eyebrow,
  title,
  onBack,
  right,
}: {
  /** Sobretítulo. O que precisa saltar aos olhos (o número do carro) vai em <b>. */
  eyebrow: ReactNode;
  title: string;
  onBack?: () => void;
  /** Lado direito. Sem ele, a tela com voltar mostra ali a placa com o símbolo. */
  right?: ReactNode;
}) {
  // O símbolo é sempre o mesmo, na mesma placa afundada: à esquerda nas telas sem voltar, à direita nas outras.
  const plate = (
    <span className="top__plate">
      <TransppassMark size={19} />
    </span>
  );
  return (
    <header className="top">
      <div className={cx('top__row', !!onBack && !right && 'top__row--mark')}>
        {onBack ? <BackKey onClick={onBack} /> : plate}
        <div className="top__titles">
          <span>{eyebrow}</span>
          <strong>{title}</strong>
        </div>
        {right ?? (onBack && plate)}
      </div>
    </header>
  );
}

/** A faixa de aviso da vez, entregue pelo aplicativo a qualquer tela (ver Flash). */
export const FlashContext = createContext<ReactNode>(null);

export function Screen({
  top,
  children,
  footer,
}: {
  top: ReactNode;
  children: ReactNode;
  /** Rodapé preso embaixo, ao alcance do polegar: MainAction e, se houver, os botões secundários. */
  footer?: ReactNode;
}) {
  const flash = useContext(FlashContext);
  return (
    <div className="screen">
      {top}
      <main className="screen__body">
        {flash}
        {children}
      </main>
      {footer && <footer className="screen__foot">{footer}</footer>}
    </div>
  );
}

/**
 * Botão de ação do rodapé. Fica apagado enquanto `missing` tem itens e mostra "Falta preencher: ...".
 * Com `onTry`, o toque no botão apagado avisa a tela, que então acende os campos vazios (tried).
 */
export function MainAction({
  label,
  onClick,
  missing = [],
  fix,
  busy,
  note,
  icon,
  onTry,
}: {
  label: string;
  onClick: () => void;
  missing?: string[];
  /** O que está com erro à vista: o botão não avança e o rodapé diz "Falta corrigir: ...". */
  fix?: string | null;
  busy?: boolean;
  note?: ReactNode;
  icon?: ReactNode;
  onTry?: () => void;
}) {
  const off = missing.length > 0 || !!fix;
  return (
    <>
      <button
        type="button"
        className={cx('action', off && 'is-off', busy && 'is-busy')}
        disabled={busy || (off && !onTry)}
        aria-disabled={off || busy || undefined}
        aria-busy={busy || undefined}
        onClick={off ? onTry : onClick}
      >
        {busy ? <LoaderCircle size={24} className="spin" aria-hidden /> : icon}
        {label}
      </button>
      {missing.length > 0 ? (
        <span className="foot__note foot__note--missing">
          Falta preencher: <b>{missing.join(', ')}</b>
        </span>
      ) : fix ? (
        <span className="foot__note foot__note--missing">
          Falta corrigir: <b>{fix}</b>
        </span>
      ) : (
        note && <span className="foot__note">{note}</span>
      )}
    </>
  );
}

/** Botão secundário: tecla em relevo, sempre. `tall` iguala a altura ao de ação. */
export function Button({
  children,
  onClick,
  icon,
  tall,
  full,
  busy,
  disabled,
  ariaLabel,
  crit,
}: {
  children: ReactNode;
  onClick: () => void;
  icon?: ReactNode;
  tall?: boolean;
  full?: boolean;
  busy?: boolean;
  disabled?: boolean;
  ariaLabel?: string;
  /** Ação que perde dado e não tem volta: sem relevo, com fio e texto em vermelho. Nunca laranja. */
  crit?: boolean;
}) {
  return (
    <button type="button" className={cx('btn', tall && 'btn--tall', full && 'btn--full', crit && 'btn--crit')} onClick={onClick} disabled={disabled || busy} aria-label={ariaLabel}>
      {busy ? <LoaderCircle size={20} className="spin" aria-hidden /> : icon}
      {children}
    </button>
  );
}

/** Botão só de ícone (56 px). `raised` deixa em relevo; sem ele, é plano. `label` é lido pelo leitor de tela. */
export function IconButton({ label, onClick, children, raised, disabled }: { label: string; onClick: () => void; children: ReactNode; raised?: boolean; disabled?: boolean }) {
  return (
    <button type="button" className={cx('icon-btn', raised && 'icon-btn--key')} onClick={onClick} aria-label={label} disabled={disabled}>
      {children}
    </button>
  );
}

/**
 * Tecla de corrigir: o lápis, com 56 px de largura, na altura do mostrador ao lado. É a mesma
 * no carro, no hodômetro, na bomba e na conferência. Sem `onClick` é só o desenho da tecla,
 * para a linha que já é um botão inteiro (`mark`).
 */
export function EditKey({ label, onClick, disabled, mark }: { label?: string; onClick?: () => void; disabled?: boolean; mark?: boolean }) {
  if (mark)
    return (
      <span className="edit-key" aria-hidden>
        <Pencil size={22} />
      </span>
    );
  return (
    <button type="button" className="edit-key" aria-label={label} onClick={onClick} disabled={disabled}>
      <Pencil size={22} aria-hidden />
    </button>
  );
}

// ---------------------------------------------------------------------------
// Campos

/**
 * O texto do campo encolhe, de 1 em 1 px, até caber inteiro (ou até `min`): número de
 * mostrador e e-mail nunca terminam em reticências. Mede de novo quando o campo muda de largura.
 */
function useFitText(ref: RefObject<HTMLInputElement | null>, value: string, min: number, on: boolean) {
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !on) return;
    const fit = () => {
      el.style.fontSize = '';
      let size = parseFloat(getComputedStyle(el).fontSize);
      while (el.scrollWidth > el.clientWidth + 0.5 && size > min) {
        size = Math.max(min, size - 1);
        el.style.fontSize = `${size}px`;
      }
    };
    fit();
    // A fonte do aplicativo pode chegar depois do primeiro desenho; a largura muda com ela.
    let alive = true;
    void document.fonts?.ready.then(() => alive && fit());
    const watch = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(fit);
    watch?.observe(el);
    return () => {
      alive = false;
      watch?.disconnect();
    };
  }, [ref, value, min, on]);
}

interface FieldProps {
  label: string;
  value: string;
  onChange: (v: string) => void;
  unit?: string;
  hint?: ReactNode;
  error?: string | null;
  inputMode?: 'decimal' | 'numeric' | 'email' | 'text';
  type?: 'text' | 'password' | 'email';
  autoFocus?: boolean;
  required?: boolean;
  /** A pessoa já tentou avançar: só então o obrigatório vazio fica vermelho. */
  tried?: boolean;
  /** Mostrador grande para número (padrão). `false` é o campo de texto comum. */
  big?: boolean;
  autoComplete?: string;
  placeholder?: string;
  /** Ícone à esquerda, no campo de texto comum. */
  icon?: ReactNode;
  maxLength?: number;
  /** Tecla de corrigir ao lado do mostrador (o toque leva o cursor ao número). O texto é lido pelo leitor de tela. */
  editLabel?: string;
  /** Aplicado ao sair do campo: mostra o número como foi entendido, com os pontos de milhar. */
  format?: (v: string) => string;
  /** A leitura da foto ainda está chegando: o campo fica no lugar, vazio, com o traço pulsando. */
  waiting?: boolean;
}

export function Field({
  label,
  value,
  onChange,
  unit,
  hint,
  error,
  inputMode = 'decimal',
  type = 'text',
  autoFocus,
  required,
  tried,
  big = true,
  autoComplete,
  placeholder,
  icon,
  maxLength,
  editLabel,
  format,
  waiting,
}: FieldProps) {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const secret = type === 'password';
  const [shown, setShown] = useState(false);
  const missing = !!required && !!tried && !value.trim() && !waiting;
  useFitText(input, value, big ? 24 : 14, !secret);
  return (
    <div className={cx('field', big && 'field--big', secret && 'field--secret', editLabel && 'field--keyed', waiting && 'is-waiting', error ? 'is-error' : missing && 'is-missing')}>
      <label className="field__label" htmlFor={id}>
        {label}
      </label>
      <span className="field__box">
        {!big && icon}
        <input
          ref={input}
          id={id}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onBlur={() => {
            const shown = format && value.trim() ? format(value) : value;
            if (shown !== value) onChange(shown);
          }}
          inputMode={inputMode}
          type={secret ? (shown ? 'text' : 'password') : type}
          autoFocus={autoFocus}
          autoComplete={autoComplete ?? 'off'}
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          placeholder={waiting ? '—' : placeholder}
          disabled={waiting}
          maxLength={maxLength}
          aria-invalid={error || missing ? true : undefined}
          aria-describedby={error || hint || missing ? `${id}-note` : undefined}
        />
        {unit && <span className="field__unit">{unit}</span>}
        {secret && (
          <button type="button" className="field__eye" onClick={() => setShown((s) => !s)} aria-label={shown ? 'Esconder a senha' : 'Mostrar a senha'} aria-pressed={shown}>
            {shown ? <EyeOff size={23} aria-hidden /> : <Eye size={23} aria-hidden />}
          </button>
        )}
      </span>
      {editLabel && (
        <EditKey
          label={editLabel}
          disabled={waiting}
          onClick={() => {
            input.current?.focus();
            input.current?.select();
          }}
        />
      )}
      {error ? (
        <span className="field__error" id={`${id}-note`} role="alert">
          <AlertTriangle size={17} aria-hidden /> {error}
        </span>
      ) : missing ? (
        <span className="field__error" id={`${id}-note`}>
          <AlertTriangle size={17} aria-hidden /> Preencha para continuar.
        </span>
      ) : (
        hint && (
          <span className="field__hint" id={`${id}-note`}>
            {hint}
          </span>
        )
      )}
    </div>
  );
}

/** Senha, sempre com o olho. (O PIN tem o seu mostrador de pontos, também com o olho: PinDisplay.) */
export function SecretInput(props: Omit<FieldProps, 'type' | 'inputMode' | 'big' | 'unit' | 'editLabel' | 'format' | 'waiting'>) {
  return <Field {...props} type="password" inputMode="text" big={false} />;
}

// ---------------------------------------------------------------------------
// Avisos

const NOTICE_ICON = { info: Info, warn: AlertTriangle, crit: AlertTriangle, ok: Check } as const;

/** Aviso dentro da tela. "crit" é discreto: ícone e título em vermelho, sem bloco vermelho. */
export function Notice({
  tone = 'info',
  title,
  children,
  icon,
  inset,
  className,
  reveal,
}: {
  tone?: 'info' | 'warn' | 'crit' | 'ok';
  title?: ReactNode;
  children?: ReactNode;
  icon?: ReactNode;
  /** Dentro de uma peça: o aviso vira um encaixe com o véu da cor, no lugar de relevo sobre relevo. */
  inset?: boolean;
  className?: string;
  /** Ao aparecer, a tela rola até o aviso inteiro ficar à vista (ele traz um botão dentro). */
  reveal?: boolean;
}) {
  const Icon = NOTICE_ICON[tone];
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (reveal) box.current?.scrollIntoView?.({ block: 'nearest' });
  }, [reveal]);
  return (
    <div ref={box} className={cx('notice', `notice--${tone}`, inset && 'notice--inset', className)} role={tone === 'crit' ? 'alert' : undefined}>
      {icon ?? <Icon size={22} aria-hidden />}
      <div className="grow">
        {title && <strong>{title}</strong>}
        {children}
      </div>
    </div>
  );
}

export type FlashTone = 'ok' | 'error' | 'info';

export interface FlashMessage {
  /** "Registrado", "Pronto, Marcos". */
  title: string;
  /** "Carro 81759 · 182,5 L". */
  detail?: string;
  tone: FlashTone;
}

const FLASH_OUT_MS = 240;

/**
 * Faixa de aviso no topo do corpo da tela: entra empurrando o conteúdo (não cobre título nem
 * mostrador) e some sozinha. Erro fica mais tempo e é anunciado na hora pelo leitor de tela.
 * Quem a põe na tela é o Screen, pelo FlashContext.
 */
export function Flash({ message, onDone }: { message: FlashMessage | null; onDone: () => void }) {
  const [leaving, setLeaving] = useState(false);
  useEffect(() => {
    if (!message) return;
    setLeaving(false);
    const life = message.tone === 'error' ? 6000 : 3600;
    const out = setTimeout(() => setLeaving(true), life);
    const done = setTimeout(onDone, life + FLASH_OUT_MS);
    return () => {
      clearTimeout(out);
      clearTimeout(done);
    };
  }, [message, onDone]);
  if (!message) return null;
  const { tone } = message;
  return (
    <div className={cx('flash', `flash--${tone}`, leaving && 'is-leaving')} role={tone === 'error' ? 'alert' : 'status'}>
      <div className="flash__clip">
        <div className="flash__piece">
          <Sphere tone={tone === 'error' ? 'crit' : tone === 'info' ? 'run' : 'ok'} size={40}>
            {tone === 'error' ? <X size={21} strokeWidth={3} /> : tone === 'info' ? <Info size={21} strokeWidth={2.6} /> : <Check size={21} strokeWidth={3} />}
          </Sphere>
          <span className="flash__text">
            <strong>{message.title}</strong>
            {message.detail && <span>{message.detail}</span>}
          </span>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// PIN: teclado grande, no celular, sem depender de sinal

/** Mostrador do PIN: 6 pontos (os 2 últimos, menores, são opcionais) e o olho. */
export function PinDisplay({ value, error }: { value: string; error?: boolean }) {
  const [shown, setShown] = useState(false);
  return (
    <div className={cx('pin', error && 'is-error')}>
      <span className={cx('pin__dots', shown && 'is-shown')} role="img" aria-label={`${value.length} de ${PIN_MAX_LENGTH} números digitados`}>
        {Array.from({ length: PIN_MAX_LENGTH }, (_, i) => (
          <i key={i} className={i < value.length ? 'is-on' : i >= PIN_MIN_LENGTH ? 'is-extra' : undefined}>
            {shown && i < value.length ? value[i] : null}
          </i>
        ))}
      </span>
      <button type="button" className="pin__eye" onClick={() => setShown((s) => !s)} aria-label={shown ? 'Esconder o PIN' : 'Mostrar o PIN'} aria-pressed={shown}>
        {shown ? <EyeOff size={24} aria-hidden /> : <Eye size={24} aria-hidden />}
      </button>
    </div>
  );
}

/** Teclado 3 x 4: teclas com curso, que afundam ao tocar. */
export function PinPad({ value, onChange, disabled }: { value: string; onChange: (v: string) => void; disabled?: boolean }) {
  const press = (d: string) => value.length < PIN_MAX_LENGTH && onChange(value + d);
  return (
    <div className="keys">
      {['1', '2', '3', '4', '5', '6', '7', '8', '9'].map((d) => (
        <button key={d} type="button" className="key" onClick={() => press(d)} disabled={disabled}>
          {d}
        </button>
      ))}
      <button type="button" className="key key--fn" onClick={() => onChange('')} disabled={disabled}>
        Limpar
      </button>
      <button type="button" className="key" onClick={() => press('0')} disabled={disabled}>
        0
      </button>
      <button type="button" className="key key--fn" onClick={() => onChange(value.slice(0, -1))} aria-label="Apagar o último número" disabled={disabled}>
        <Delete size={26} aria-hidden />
      </button>
    </div>
  );
}

/** A frase decidida para o PIN errado, igual à do sistema web e do servidor. */
export const PIN_WRONG = 'PIN incorreto. Confira e tente novamente.';

/**
 * Folha de confirmação com o PIN. `error` vem de quem confere ("PIN incorreto. Confira e tente novamente."),
 * e `errorNote` traz, em linha própria, o que completa a frase sem trocá-la ("Restam 3 tentativas.").
 * A cada tentativa que falha (`attempt` sobe) o mostrador esvazia para a pessoa digitar de novo,
 * mesmo quando o erro é igual ao anterior; a mensagem fica à vista até a próxima confirmação.
 * Ao abrir, o foco vai para a folha; ao fechar, volta para o botão que a abriu. A tela de trás
 * fica inerte por quem usa a folha (app.tsx).
 */
export function PinSheet({
  title,
  detail,
  error,
  errorNote,
  attempt = 0,
  busy,
  onSubmit,
  onCancel,
}: {
  title: string;
  detail?: ReactNode;
  error?: string | null;
  /** Linha abaixo do erro, sem trocar a frase dele (as tentativas que restam). */
  errorNote?: string | null;
  /** Número de tentativas que falharam nesta folha. */
  attempt?: number;
  busy?: boolean;
  onSubmit: (pin: string) => void;
  onCancel: () => void;
}) {
  const [pin, setPin] = useState('');
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (attempt > 0) setPin('');
  }, [attempt]);
  useEffect(() => {
    const from = document.activeElement as HTMLElement | null;
    panel.current?.focus();
    return () => {
      if (from?.isConnected) from.focus();
    };
  }, []);
  const short = pin.length < PIN_MIN_LENGTH;
  return (
    <div className="sheet" role="dialog" aria-modal="true" aria-label={title}>
      <div className="sheet__panel" ref={panel} tabIndex={-1}>
        <i className="sheet__grab" aria-hidden />
        <div className="sheet__head">
          <strong>{title}</strong>
          {detail && <span>{detail}</span>}
        </div>
        <PinDisplay value={pin} error={!!error && !pin} />
        {error ? (
          <p className="pin__msg is-error" role="alert">
            <AlertTriangle size={17} aria-hidden />
            <span className="pin__msg-text">
              <span>{error}</span>
              {errorNote && <span className="pin__msg-note">{errorNote}</span>}
            </span>
          </p>
        ) : (
          <p className="pin__msg">
            Digite o seu PIN, de {PIN_MIN_LENGTH} a {PIN_MAX_LENGTH} números.
          </p>
        )}
        <PinPad value={pin} onChange={setPin} disabled={busy} />
        <div className="sheet__row">
          <button type="button" className="btn btn--tall" onClick={onCancel} disabled={busy}>
            Cancelar
          </button>
          <button type="button" className={cx('action', short && 'is-off', busy && 'is-busy')} disabled={short || busy} aria-busy={busy || undefined} onClick={() => onSubmit(pin)}>
            {busy && <LoaderCircle size={24} className="spin" aria-hidden />}
            Confirmar
          </button>
        </div>
      </div>
    </div>
  );
}
