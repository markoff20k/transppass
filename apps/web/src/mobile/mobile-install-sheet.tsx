import { Check, Share, SquarePlus } from 'lucide-react';
import { brand } from '@/brand/brand';
import { useI18n } from '@/i18n/i18n.context';
import { MobileSheet } from './mobile-sheet';

/**
 * Instalar no iPhone e no iPad: o Safari não tem janela de instalação, então a folha mostra o
 * caminho, na ordem em que a pessoa toca: Compartilhar › Adicionar à Tela de Início › Adicionar.
 */
export function MobileInstallSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { t } = useI18n();
  const m = t.mobile;
  const steps = [
    { icon: <Share size={20} aria-hidden />, text: m.installIos1 },
    { icon: <SquarePlus size={20} aria-hidden />, text: m.installIos2 },
    { icon: <Check size={20} aria-hidden />, text: m.installIos3.replace('{s}', brand.system) },
  ];
  return (
    <MobileSheet
      open={open}
      onClose={onClose}
      title={m.installTitle}
      className="m-install"
      footer={
        <button type="button" className="tp-btn tp-btn--primary m-btn--block" onClick={onClose}>
          {m.installOk}
        </button>
      }
    >
      <p className="m-install__lead">{m.installIosLead}</p>
      <ol className="m-install__steps">
        {steps.map((s, i) => (
          <li key={s.text}>
            <span className="m-install__n" aria-hidden>{i + 1}</span>
            <span className="m-install__text">{s.text}</span>
            <span className="m-install__ic">{s.icon}</span>
          </li>
        ))}
      </ol>
      <p className="m-install__note">{m.installIosNote}</p>
    </MobileSheet>
  );
}
