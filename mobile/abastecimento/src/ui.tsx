import { useEffect, useState, type ReactNode } from 'react';
import { ArrowLeft, Check, CloudOff, Delete, LoaderCircle, RefreshCw } from 'lucide-react';
import { PIN_MAX_LENGTH, PIN_MIN_LENGTH, type FuelVehicle } from '@app/shared';
import type { QueueState } from './lib/sync';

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
// Moldura das telas

export function StatusPill({ q, onClick }: { q: QueueState; onClick?: () => void }) {
  const offline = !q.online;
  return (
    <button type="button" className={`pill${offline ? ' pill--off' : q.pending ? ' pill--wait' : ''}`} onClick={onClick}>
      {offline ? <CloudOff size={15} aria-hidden /> : q.syncing ? <RefreshCw size={15} className="spin" aria-hidden /> : <Check size={15} aria-hidden />}
      {offline ? 'Sem sinal' : q.pending ? 'Enviando' : 'Online'}
      {q.pending > 0 && <span className="pill__count">{q.pending} na fila</span>}
    </button>
  );
}

export function TopBar({
  eyebrow,
  title,
  onBack,
  right,
  steps,
}: {
  eyebrow: string;
  title: string;
  onBack?: () => void;
  right?: ReactNode;
  steps?: { total: number; done: number };
}) {
  return (
    <header className="top">
      <div className="top__row">
        {onBack && (
          <button type="button" className="top__back" onClick={onBack} aria-label="Voltar">
            <ArrowLeft size={22} aria-hidden />
          </button>
        )}
        <div className="top__titles">
          <span>{eyebrow}</span>
          <strong>{title}</strong>
        </div>
        {right}
      </div>
      {steps && (
        <div className="top__steps" aria-hidden>
          {Array.from({ length: steps.total }, (_, i) => (
            <i key={i} className={i < steps.done ? 'is-done' : i === steps.done ? 'is-now' : undefined} />
          ))}
        </div>
      )}
    </header>
  );
}

export function Screen({ top, children, footer }: { top: ReactNode; children: ReactNode; footer?: ReactNode }) {
  return (
    <div className="screen">
      {top}
      <main className="screen__body">{children}</main>
      {footer && <footer className="screen__foot">{footer}</footer>}
    </div>
  );
}

/** Rodapé do botão principal: apagado até completar, com o que falta à vista. */
export function MainAction({
  label,
  onClick,
  missing = [],
  busy,
  note,
}: {
  label: string;
  onClick: () => void;
  missing?: string[];
  busy?: boolean;
  note?: ReactNode;
}) {
  return (
    <>
      <button type="button" className="btn btn--main" disabled={missing.length > 0 || busy} onClick={onClick}>
        {busy ? <LoaderCircle size={22} className="spin" aria-hidden /> : null}
        {label}
      </button>
      {missing.length > 0 ? <span className="foot__note foot__note--missing">Falta preencher: {missing.join(', ')}</span> : note && <span className="foot__note">{note}</span>}
    </>
  );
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
  big = true,
  autoComplete,
}: {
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
  big?: boolean;
  autoComplete?: string;
}) {
  const empty = required && !value.trim();
  return (
    <label className={`field${big ? ' field--big' : ''}${error ? ' is-error' : empty ? ' is-missing' : ''}`}>
      <span className="field__label">{label}</span>
      <span className="field__box">
        <input
          value={value}
          onChange={(e) => onChange(e.target.value)}
          inputMode={inputMode}
          type={type}
          autoFocus={autoFocus}
          autoComplete={autoComplete ?? 'off'}
          autoCapitalize="off"
          spellCheck={false}
        />
        {unit && <span className="field__unit">{unit}</span>}
      </span>
      {error ? <span className="field__error">{error}</span> : hint && <span className="field__hint">{hint}</span>}
    </label>
  );
}

export function Toast({ text, onDone }: { text: string | null; onDone: () => void }) {
  useEffect(() => {
    if (!text) return;
    const t = setTimeout(onDone, 2600);
    return () => clearTimeout(t);
  }, [text, onDone]);
  if (!text) return null;
  return (
    <div className="toast" role="status">
      <Check size={18} aria-hidden /> {text}
    </div>
  );
}

// ---------------------------------------------------------------------------
// PIN: teclado grande, no celular, sem depender de sinal

export function PinSheet({
  title,
  detail,
  error,
  busy,
  onSubmit,
  onCancel,
}: {
  title: string;
  detail?: ReactNode;
  error?: string | null;
  busy?: boolean;
  onSubmit: (pin: string) => void;
  onCancel: () => void;
}) {
  const [pin, setPin] = useState('');
  useEffect(() => {
    if (error) setPin('');
  }, [error]);
  const press = (d: string) => setPin((p) => (p.length < PIN_MAX_LENGTH ? p + d : p));
  return (
    <div className="sheet" role="dialog" aria-modal="true" aria-label={title}>
      <div className="sheet__panel">
        <div className="sheet__head">
          <strong>{title}</strong>
          {detail && <span>{detail}</span>}
        </div>
        <div className={`pin__dots${error ? ' is-error' : ''}`} aria-label={`${pin.length} números digitados`}>
          {Array.from({ length: PIN_MAX_LENGTH }, (_, i) => (
            <i key={i} className={i < pin.length ? 'is-on' : i >= PIN_MIN_LENGTH ? 'is-extra' : undefined} />
          ))}
        </div>
        <p className={`pin__msg${error ? ' is-error' : ''}`}>{error ?? `Digite o seu PIN (${PIN_MIN_LENGTH} a ${PIN_MAX_LENGTH} números)`}</p>
        <div className="pin__pad">
          {['1', '2', '3', '4', '5', '6', '7', '8', '9'].map((d) => (
            <button key={d} type="button" onClick={() => press(d)} disabled={busy}>
              {d}
            </button>
          ))}
          <button type="button" className="pin__aux" onClick={onCancel} disabled={busy}>
            Cancelar
          </button>
          <button type="button" onClick={() => press('0')} disabled={busy}>
            0
          </button>
          <button type="button" className="pin__aux" onClick={() => setPin((p) => p.slice(0, -1))} aria-label="Apagar" disabled={busy}>
            <Delete size={24} aria-hidden />
          </button>
        </div>
        <button type="button" className="btn btn--main" disabled={pin.length < PIN_MIN_LENGTH || busy} onClick={() => onSubmit(pin)}>
          {busy && <LoaderCircle size={22} className="spin" aria-hidden />}
          Confirmar
        </button>
      </div>
    </div>
  );
}
