import { useEffect, type ReactNode } from 'react';
import type { GarageSheetRow } from '@app/shared';
import type { PanelSubject } from './panel-subject';
import { Modal } from '@/components/ui/modal';
import { CarCode } from '@/components/ui/car-code';

export type GarageBoxLetter = 'O' | 'A' | 'B' | 'L';

interface ShellProps {
  row: GarageSheetRow;
  /** A caixinha que abriu o painel; "Iniciar serviço" não tem letra. */
  letter?: GarageBoxLetter;
  title: string;
  footer: ReactNode;
  width?: number;
  /** O painel troca o de "conferindo" no mesmo lugar: entra sem repetir a animação. */
  still?: boolean;
  /** O que a faixa do carro mostra no lugar do defeito alegado: o serviço da preventiva, por exemplo. */
  subject?: PanelSubject;
  onClose: () => void;
  children: ReactNode;
}

/** Moldura comum dos painéis da Garagem: letra da caixinha, título, faixa do carro fixa e rodapé. */
export function PanelShell({ row, letter, title, footer, width = 560, still, subject, onClose, children }: ShellProps) {
  // O Modal põe o foco no primeiro botão, que aqui seria uma opção: com o anel de foco ela
  // parece já marcada. O foco fica no próprio diálogo; a senha o assume quando só ela falta.
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      const box = document.querySelector<HTMLElement>('.gp-modal');
      if (!box) return;
      box.tabIndex = -1;
      box.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, []);

  return (
    <Modal
      open
      onClose={onClose}
      className={still ? 'gp-modal gp-modal--still' : 'gp-modal'}
      width={width}
      lead={letter ? <span className="gp-tile" data-box={letter} aria-hidden>{letter}</span> : undefined}
      title={title}
      description={row.workOrderCode}
      footer={footer}
    >
      <div className="gp-car">
        <CarCode code={row.vehicleCode} />
        <div className="gp-car__txt">
          {subject ? (
            <>
              <p className="gp-car__k">{subject.k}</p>
              <p className="gp-car__v">{subject.v}</p>
            </>
          ) : (
            <>
              <p className="gp-car__k">Defeito alegado</p>
              <p className="gp-car__v">
                {row.failure.title}
                {row.failure.detail && <small> · {row.failure.detail}</small>}
              </p>
            </>
          )}
        </div>
      </div>
      {children}
    </Modal>
  );
}

/** Rodapé dos painéis que só informam. */
export function CloseFooter({ onClose }: { onClose: () => void }) {
  return (
    <button type="button" className="tp-btn tp-btn--ghost tp-btn--touch gp-foot__cancel" onClick={onClose}>
      Fechar
    </button>
  );
}

export interface SegOption<T extends string> {
  value: T;
  label: ReactNode;
  hint?: string;
  /** Cor da opção marcada: verde para aprovar, vermelho fosco para reprovar. Sem tom, grafite. */
  tone?: 'success' | 'danger';
}

interface SegProps<T extends string> {
  /** Id do grupo: é para onde o "Falta preencher" leva. */
  id?: string;
  label: string;
  options: SegOption<T>[];
  value: T | null;
  onChange: (value: T) => void;
  /** grid: colunas iguais; flow: cada opção do seu tamanho; tall: duas opções altas. */
  layout?: 'grid' | 'flow' | 'tall';
}

/** Opção exclusiva dos painéis: segmentado com a marcada em grafite (laranja só no botão principal). */
export function Seg<T extends string>({ id, label, options, value, onChange, layout = 'flow' }: SegProps<T>) {
  return (
    <div id={id} tabIndex={id ? -1 : undefined} className={`tp-segmented tp-segmented--neutral gp-seg gp-seg--${layout}`} role="radiogroup" aria-label={label}>
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          aria-checked={o.value === value}
          className={`tp-segmented__item${o.value === value ? ' is-active' : ''}`}
          data-tone={o.tone}
          onClick={() => onChange(o.value)}
        >
          <span className="gp-seg__label">{o.label}</span>
          {o.hint && <small className="gp-seg__hint">{o.hint}</small>}
        </button>
      ))}
    </div>
  );
}

/** Escolha múltipla dos painéis (mecânicos do serviço): o mesmo desenho do Seg, várias marcadas. */
export function SegMulti<T extends string>({ id, label, options, value, onChange, layout = 'grid' }: Omit<SegProps<T>, 'value' | 'onChange'> & { value: T[]; onChange: (value: T[]) => void }) {
  return (
    <div id={id} tabIndex={id ? -1 : undefined} className={`tp-segmented tp-segmented--neutral gp-seg gp-seg--${layout}`} role="group" aria-label={label}>
      {options.map((o) => {
        const on = value.includes(o.value);
        return (
          <button
            key={o.value}
            type="button"
            role="checkbox"
            aria-checked={on}
            className={`tp-segmented__item${on ? ' is-active' : ''}`}
            onClick={() => onChange(on ? value.filter((v) => v !== o.value) : [...value, o.value])}
          >
            <span className="gp-seg__label">{o.label}</span>
            {o.hint && <small className="gp-seg__hint">{o.hint}</small>}
          </button>
        );
      })}
    </div>
  );
}

/** Linha-resumo "já vem pronto": rótulo, valor e o "Alterar" que abre a escolha. */
export function SummaryRow({ k, v, note, onChange, children }: { k: string; v: ReactNode; note?: ReactNode; onChange?: () => void; children?: ReactNode }) {
  return (
    <div className="gp-row">
      <div className="gp-row__txt">
        <p className="gp-row__k">{k}</p>
        <p className="gp-row__v">{v}</p>
        {note}
      </div>
      {onChange && (
        <button type="button" className="tp-btn tp-btn--ghost gp-alt" onClick={onChange}>
          Alterar
        </button>
      )}
      {children}
    </div>
  );
}

/** "− 2 +": quantidade e horário em passos, com alvos de toque de 48 px. */
export function Stepper({ value, onMinus, onPlus, minusDisabled, label }: { value: ReactNode; onMinus: () => void; onPlus: () => void; minusDisabled?: boolean; label: string }) {
  return (
    <div className="gp-step" role="group" aria-label={label}>
      <button type="button" className="tp-btn tp-btn--ghost gp-step__btn" onClick={onMinus} disabled={minusDisabled} aria-label="Diminuir">
        −
      </button>
      <output className="gp-step__out">{value}</output>
      <button type="button" className="tp-btn tp-btn--ghost gp-step__btn" onClick={onPlus} aria-label="Aumentar">
        +
      </button>
    </div>
  );
}

export function Loading({ text }: { text: string }) {
  return (
    <p className="gp-loading" role="status">
      {text}
    </p>
  );
}
