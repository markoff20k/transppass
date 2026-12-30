import { useEffect, useState } from 'react';
import { Check } from 'lucide-react';
import { MAX_SHORTCUTS } from '@app/shared';
import { toast } from '@/lib/toast';
import { useAuth } from '@/features/auth/use-auth';
import { useI18n } from '@/i18n/i18n.context';
import { navItemsFor } from '@/components/shell/nav';
import { MobileSheet } from './mobile-sheet';
import { MobileNavIcon } from './icons';
import { useMobileUiState } from './use-mobile-ui-state';

/**
 * Os atalhos do começo da folha do Menu. A lista é do celular e do tablet, salva na conta em
 * `m.shortcuts`: enquanto a pessoa não escolhe nada aqui, vale a lista do cabeçalho do computador
 * (só leitura); o que ela escolher aqui nunca muda os atalhos do computador.
 */
export function useMobilePicks(): [string[], (keys: string[]) => void] {
  const { user } = useAuth();
  const [own, setOwn] = useMobileUiState<string[] | null>('shortcuts', null);
  const allowed = navItemsFor(user?.role);
  const keys = (own ?? user?.preferences.shortcuts ?? []).filter((k) => allowed.some((i) => i.key === k));
  return [keys, setOwn];
}

/**
 * "Personalizar atalhos" no celular: até quatro telas, que abrem a folha do Menu logo depois do
 * Dashboard e da Mesa de análise.
 */
export function MobileShortcutsSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { user } = useAuth();
  const { t } = useI18n();
  const allowed = navItemsFor(user?.role);
  const [saved, setSaved] = useMobilePicks();
  const [keys, setKeys] = useState<string[]>(saved);

  // Cada abertura parte do que está salvo.
  useEffect(() => {
    if (open) setKeys(saved);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const save = () => {
    setSaved(keys);
    toast.success(t.header.shortcutsSaved);
    onClose();
  };

  const full = keys.length >= MAX_SHORTCUTS;
  const dirty = keys.join('|') !== saved.join('|');
  const toggle = (key: string) => setKeys((prev) => (prev.includes(key) ? prev.filter((k) => k !== key) : prev.length >= MAX_SHORTCUTS ? prev : [...prev, key]));

  return (
    <MobileSheet
      open={open}
      onClose={onClose}
      title={t.header.shortcuts}
      className="m-picks"
      footer={
        <>
          <button type="button" className="tp-btn tp-btn--ghost m-btn--block m-btn--side" onClick={onClose}>
            {t.header.back}
          </button>
          <button type="button" className="tp-btn tp-btn--primary m-btn--block" disabled={!dirty} onClick={save}>
            {t.header.save}
          </button>
        </>
      }
    >
      <p className="m-picks__help">
        {t.mobile.shortcutsHelp.replace('{n}', String(MAX_SHORTCUTS))}{' '}
        <b>{t.header.shortcutsCount.replace('{n}', String(keys.length)).replace('{max}', String(MAX_SHORTCUTS))}</b>
      </p>
      {full && <p className="m-picks__full" role="status">{t.header.shortcutsFull.replace('{n}', String(MAX_SHORTCUTS))}</p>}
      <div className="m-checks" role="group" aria-label={t.header.shortcuts}>
        {allowed.map((item) => {
          const on = keys.includes(item.key);
          return (
            <button key={item.key} type="button" className="m-check" aria-pressed={on} disabled={!on && full} onClick={() => toggle(item.key)}>
              <i aria-hidden>
                <Check size={14} strokeWidth={3} />
              </i>
              <MobileNavIcon item={item} size={20} />
              <span>{t.nav[item.key]}</span>
            </button>
          );
        })}
      </div>
    </MobileSheet>
  );
}
