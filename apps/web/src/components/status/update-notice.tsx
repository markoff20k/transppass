import { useSyncExternalStore } from 'react';
import { RefreshCw, X } from 'lucide-react';
import { useI18n } from '@/i18n/i18n.context';
import { appVersionOpensAlone, applyAppVersionNow, dismissAppVersionNotice, pendingAppVersion, subscribeAppVersion } from '@/lib/app-version';
import './update-notice.css';

/**
 * "Nova versão disponível" — aviso fixo, no formato do toast, embaixo e ao
 * centro (os toasts ficam nos cantos). Aparece em qualquer tela fora do Modo
 * TV, inclusive no login; a recarga automática fica com lib/app-version.ts.
 */
export function UpdateNotice() {
  const { t } = useI18n();
  const version = useSyncExternalStore(subscribeAppVersion, pendingAppVersion);
  if (!version) return null;
  const s = t.update;

  return (
    <div className="tp-update" role="region" aria-label={s.title}>
      <div className="tp-toast tp-toast--info tp-update__card" role="status">
        <span className="tp-toast__icon" aria-hidden>
          <RefreshCw size={14} strokeWidth={2.4} />
        </span>
        <div className="tp-toast__body">
          <strong className="tp-toast__title">{s.title}</strong>
          <span className="tp-toast__desc">{appVersionOpensAlone() ? s.text : s.textManual}</span>
        </div>
        <button type="button" className="tp-btn tp-btn--primary tp-btn--sm tp-update__action" onClick={applyAppVersionNow}>
          {s.action}
        </button>
        <button type="button" className="tp-toast__close" aria-label={s.close} title={s.close} onClick={dismissAppVersionNotice}>
          <X size={16} strokeWidth={2.2} aria-hidden />
        </button>
      </div>
    </div>
  );
}
