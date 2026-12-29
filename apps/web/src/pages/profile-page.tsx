import { useEffect, useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import {
  Activity,
  Bell,
  Clock,
  Camera,
  LogIn,
  LogOut,
  MessageSquare,
  Moon,
  Shield,
  SlidersHorizontal,
  Smartphone,
  Trash2,
  UserRound,
  Volume2,
} from 'lucide-react';
import {
  ACCOUNT_ACTIVITY_CATEGORIES,
  PENDING_KINDS,
  PENDING_KINDS_LOCKED,
  PENDING_KIND_LABELS,
  PENDING_KIND_TEAMS,
  TOAST_POSITIONS,
  USER_ROLE_LABELS,
  changePasswordSchema,
  PIN_MAX_LENGTH,
  PIN_MIN_LENGTH,
  setPinSchema,
  updateProfileSchema,
  UserRole,
  canSeeOtherAccounts,
  type AccountActivity,
  type AccountActivityOwner,
  type AccountActivityCategory,
  type AccountSummary,
  type PendingKind,
  type PublicUser,
  type ToastPosition,
  type UpdatePreferencesInput,
  type SetPinInput,
  type UpdateProfileInput,
} from '@app/shared';
import { disablePush, enablePush, pushState, type PushState } from '@/features/alerts/push';
import { toast } from '@/lib/toast';
import { Theme } from '@app/design-kit';
import { ApiError, api } from '@/lib/api-client';
import { formatDate, formatDateTime, formatMonthYear, formatRelative } from '@/lib/format';
import { useAuth } from '@/features/auth/use-auth';
import { useTheme } from '@/features/theme/use-theme';
import { useI18n } from '@/i18n/i18n.context';
import { usePageHeader } from '@/components/shell/page-header.context';
import { CollapsibleCard } from '@/components/ui/collapsible-card';
import { EmptyState } from '@/components/ui/empty-state';
import { Kpi, KpiRow } from '@/components/ui/kpi-console';
import { MissingHint } from '@/components/ui/missing-hint';
import { Pager } from '@/components/ui/pager';
import { usePager } from '@/lib/pager';
import { useRequired } from '@/lib/required';
import { SecretInput } from '@/components/ui/secret-input';
import { QueryError } from '@/components/ui/query-error';
import { SearchSelect, type SearchOption } from '@/components/ui/search-select';

/**
 * Minha conta — tudo que a própria pessoa administra: perfil e
 * foto, resumo da atividade, preferências (tema, notificações, posição dos
 * avisos), senha e a trilha do que aconteceu na conta. E-mail, matrícula e
 * perfil de acesso são do administrador (RF-36) e aparecem só para leitura.
 *
 * Mesmo modelo das outras telas: KPIs no topo e uma seção recolhível por
 * assunto (CollapsibleCard), com título e dica no cabeçalho do cartão.
 *
 * A foto é redimensionada no navegador (256 px, JPEG) antes de subir, para
 * caber num campo de texto sem trafegar megabytes.
 */
export function ProfilePage() {
  const { t } = useI18n();
  const { user, updateUser } = useAuth();

  usePageHeader({ eyebrow: t.profile.eyebrow, title: t.profile.title, description: t.profile.subtitle });

  if (!user) return null;
  return (
    <>
      <SummaryKpis />
      <ProfileCard user={user} onSaved={updateUser} />
      {/* Quem tem PIN: Preferências na largura toda e Senha e PIN lado a lado, com os botões na mesma altura.
          Sem PIN, Preferências e Senha dividem a fileira. */}
      {PIN_ROLES.includes(user.role) ? (
        <>
          <PreferencesCard user={user} onSaved={updateUser} wide />
          <div className="tp-grid-2 account__security">
            <PasswordCard />
            <PinCard user={user} onSaved={updateUser} />
          </div>
        </>
      ) : (
        <div className="tp-grid-2">
          <PreferencesCard user={user} onSaved={updateUser} />
          <PasswordCard />
        </div>
      )}
      <AlertsCard user={user} onSaved={updateUser} />
      <ActivityCard user={user} />
    </>
  );
}

// ---------------------------------------------------------------------------

function initials(name: string): string {
  return name.split(/\s+/).filter(Boolean).slice(0, 2).map((p) => p[0]?.toUpperCase() ?? '').join('');
}

/** Lê o arquivo, desenha num canvas de 256×256 (recorte central) e devolve JPEG. */
async function resizeAvatar(file: File): Promise<string> {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Não foi possível ler a imagem'));
      el.src = url;
    });
    const size = 256;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Não foi possível preparar a foto neste navegador. Tente outra imagem ou outro navegador.');
    const side = Math.min(img.width, img.height);
    const sx = (img.width - side) / 2;
    const sy = (img.height - side) / 2;
    ctx.drawImage(img, sx, sy, side, side, 0, 0, size, size);
    return canvas.toDataURL('image/jpeg', 0.86);
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Cabeçalho de seção igual ao das outras telas: título curto e a dica em cinza embaixo. */
function CardHead({ title, hint }: { title: string; hint: string }) {
  return (
    <div>
      <h3>{title}</h3>
      <span className="chart__hint">{hint}</span>
    </div>
  );
}

// ---------------------------------------------------------------------------

function ProfileCard({ user, onSaved }: { user: PublicUser; onSaved: (u: PublicUser) => void }) {
  const { t } = useI18n();
  const [name, setName] = useState(user.name);
  const [phone, setPhone] = useState(user.phone ?? '');
  const [avatarUrl, setAvatarUrl] = useState<string | null>(user.avatarUrl);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const mutation = useMutation({
    meta: { success: 'Perfil atualizado' },
    mutationFn: (input: UpdateProfileInput) => api.patch<PublicUser>('/users/me', input),
    onSuccess: (u) => {
      onSaved(u);
      setSaved(true);
      setError(null);
    },
    onError: (err) => setError(err instanceof ApiError ? err.message : t.profile.saveError),
  });

  async function onPickFile(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (!file.type.startsWith('image/')) {
      setError(t.profile.notImage);
      return;
    }
    try {
      setAvatarUrl(await resizeAvatar(file));
      setSaved(false);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : t.profile.notImage);
    }
  }

  function submit(e: FormEvent) {
    e.preventDefault();
    const parsed = updateProfileSchema.safeParse({ name, phone: phone || undefined, avatarUrl });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? t.profile.saveError);
      return;
    }
    setSaved(false);
    mutation.mutate(parsed.data);
  }

  const dirty = name !== user.name || (phone || '') !== (user.phone ?? '') || avatarUrl !== user.avatarUrl;

  return (
    <CollapsibleCard
      id="perfil.dados"
      className="tp-card"
      headClassName="tp-card__head"
      label={t.profile.infoTitle}
      head={<CardHead title={t.profile.infoTitle} hint={t.profile.adminOnly} />}
    >
      <form className="account__form" onSubmit={submit}>
        <div className="account__profile">
          <div className="account__photo">
            <button
              type="button"
              className="account__avatar"
              onClick={() => fileRef.current?.click()}
              aria-label={t.profile.changePhoto}
              title={t.profile.changePhoto}
            >
              {avatarUrl ? <img src={avatarUrl} alt="" /> : <span>{initials(name || user.name)}</span>}
              <span className="account__avatar-badge" aria-hidden><Camera size={13} /></span>
            </button>
            <input ref={fileRef} type="file" accept="image/*" hidden onChange={(e) => void onPickFile(e)} />
            <span className="tp-help">{t.profile.photoHint}</span>
            {avatarUrl && (
              <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" onClick={() => { setAvatarUrl(null); setSaved(false); }}>
                <Trash2 size={14} aria-hidden /> {t.profile.removePhoto}
              </button>
            )}
          </div>

          <div className="account__fields">
            <div className="tp-field">
              <label className="tp-label" htmlFor="pf-name">{t.profile.fullName}</label>
              <input id="pf-name" className="tp-input" value={name} onChange={(e) => { setName(e.target.value); setSaved(false); }} maxLength={120} required />
            </div>
            <div className="tp-field">
              <label className="tp-label" htmlFor="pf-phone">{t.profile.phone}</label>
              <input id="pf-phone" className="tp-input" value={phone} onChange={(e) => { setPhone(e.target.value); setSaved(false); }} placeholder="(11) 9 0000-0000" maxLength={32} />
            </div>
            <div className="tp-field">
              <label className="tp-label" htmlFor="pf-email">{t.profile.email}</label>
              <input id="pf-email" className="tp-input" value={user.email} readOnly />
            </div>
            <div className="tp-field">
              <label className="tp-label" htmlFor="pf-registration">{t.profile.registration}</label>
              <input id="pf-registration" className="tp-input" value={user.registration ?? '—'} readOnly />
            </div>
            <div className="tp-field">
              <label className="tp-label" htmlFor="pf-role">{t.profile.role}</label>
              <input id="pf-role" className="tp-input" value={USER_ROLE_LABELS[user.role]} readOnly />
            </div>
            <div className="tp-field">
              <label className="tp-label" htmlFor="pf-status">{t.profile.status}</label>
              <input
                id="pf-status"
                className="tp-input"
                value={`${user.isActive ? t.profile.active : t.profile.inactive} · ${t.profile.memberSince.toLowerCase()} ${formatMonthYear(user.createdAt)}`}
                readOnly
              />
            </div>
          </div>
        </div>

        {error && <p className="tp-error">{error}</p>}

        <div className="account__foot">
          {saved && !dirty && <span className="account__saved">{t.profile.saved}</span>}
          <button type="submit" className="tp-btn tp-btn--primary" disabled={!dirty || mutation.isPending}>
            {mutation.isPending ? t.profile.saving : t.profile.save}
          </button>
        </div>
      </form>
    </CollapsibleCard>
  );
}

// ---------------------------------------------------------------------------

/** O resumo da conta no topo, no mesmo console de indicadores das outras telas. */
function SummaryKpis() {
  const { t } = useI18n();
  const { data } = useQuery({ queryKey: ['me-summary'], queryFn: () => api.get<AccountSummary>('/users/me/summary') });

  const tiles = [
    { value: data?.actionsThisMonth ?? 0, label: t.profile.actionsMonth, note: t.profile.thisMonth },
    { value: data?.eventsThisMonth ?? 0, label: t.profile.eventsMonth, note: t.profile.thisMonth },
    // Momento, não contagem: o ícone vai na lente e o texto inteiro na leitura, como nas outras peças.
    {
      value: 0,
      icon: <Clock aria-hidden />,
      label: t.profile.lastLogin,
      note: data?.lastLoginAt ? `${formatRelative(data.lastLoginAt)} · ${formatDateTime(data.lastLoginAt)}` : t.profile.never,
    },
    { value: data?.activeSessions ?? 0, label: t.profile.sessions, note: 'aparelhos conectados' },
  ];

  return (
    <KpiRow label="Resumo da conta" loading={!data}>
      {tiles.map((tile) => (
        <Kpi key={tile.label} name={tile.label} value={tile.value} icon={'icon' in tile ? tile.icon : undefined} reading={tile.note} />
      ))}
    </KpiRow>
  );
}

// ---------------------------------------------------------------------------

function PreferencesCard({ user, onSaved, wide = false }: { user: PublicUser; onSaved: (u: PublicUser) => void; wide?: boolean }) {
  const { t } = useI18n();
  const { theme, setTheme } = useTheme();
  const resolvedDark =
    theme === Theme.SYSTEM ? window.matchMedia('(prefers-color-scheme: dark)').matches : theme === Theme.DARK;

  const save = useMutation({
    mutationFn: (input: UpdatePreferencesInput) => api.patch<PublicUser>('/users/me/preferences', input),
    meta: { success: t.profile.prefsSaved },
    onSuccess: onSaved,
  });

  const prefs = user.preferences;

  return (
    <CollapsibleCard
      id="perfil.preferencias"
      className={`tp-card${wide ? ' account__prefs--wide' : ''}`}
      headClassName="tp-card__head"
      label={t.profile.prefsTitle}
      head={<CardHead title={t.profile.prefsTitle} hint="tema e posição dos avisos; salvo na hora" />}
    >
      <div className="pref">
        <span className="pref__icon"><Moon size={16} /></span>
        <div className="pref__text">
          <b>{t.profile.darkMode}</b>
          <span>{t.profile.darkModeHint}</span>
        </div>
        <button type="button" role="switch" aria-checked={resolvedDark} className={`tp-switch${resolvedDark ? ' is-on' : ''}`} onClick={() => setTheme(resolvedDark ? Theme.LIGHT : Theme.DARK)}>
          <i className="tp-switch__knob" />
        </button>
      </div>

      <div className="pref pref--block">
        <span className="pref__icon"><MessageSquare size={16} /></span>
        <div className="pref__text">
          <b>{t.profile.toastPosition}</b>
          <span>{t.profile.toastPositionHint}</span>
        </div>
        <div className="pref__positions" role="radiogroup" aria-label={t.profile.toastPosition}>
          {TOAST_POSITIONS.map((pos) => (
            <button
              key={pos}
              type="button"
              role="radio"
              aria-checked={prefs.toastPosition === pos}
              className={`pos-pick pos-pick--${pos}${prefs.toastPosition === pos ? ' is-active' : ''}`}
              disabled={save.isPending}
              onClick={() => save.mutate({ toastPosition: pos as ToastPosition })}
            >
              <span className="pos-pick__screen" aria-hidden><i /></span>
              <span className="pos-pick__label">{t.profile.positions[pos]}</span>
            </button>
          ))}
        </div>
      </div>
    </CollapsibleCard>
  );
}

// ---------------------------------------------------------------------------

/** Tipos de pendência que chegam a este perfil: os do time e os que escalam para ele. */
function kindsFor(role: UserRole): PendingKind[] {
  if (role === 'ADMIN' || role === 'GESTAO') return [...PENDING_KINDS];
  return PENDING_KINDS.filter((k) => PENDING_KIND_TEAMS[k].teams.includes(role) || PENDING_KIND_TEAMS[k].escalateTo.includes(role));
}

const PUSH_HINT: Record<PushState, string> = {
  unsupported: 'Este navegador não recebe aviso com o sistema fechado. No iPhone, adicione o sistema à tela de início (Compartilhar › Adicionar à Tela de Início) e abra por lá.',
  unavailable: 'O aviso no celular ainda não foi ligado no servidor.',
  denied: 'O navegador bloqueou os avisos deste site. Libere nas configurações do navegador e volte aqui.',
  off: 'Chega como notificação do aparelho mesmo com o sistema fechado. Vale só para este aparelho.',
  on: 'Ligado neste aparelho. Com o sistema aberto na tela, o aviso aparece só na tela.',
};

/**
 * Avisos: o sininho e o toast (liga e desliga tudo), o som do crítico, o aviso no
 * celular (por aparelho) e os tipos de pendência que a pessoa prefere só no sininho.
 * Carro na rua, segurança e linha sem reserva não se silenciam.
 */
function AlertsCard({ user, onSaved }: { user: PublicUser; onSaved: (u: PublicUser) => void }) {
  const { t } = useI18n();
  const prefs = user.preferences;
  const ref = useRef<HTMLDivElement>(null);
  const [push, setPush] = useState<PushState | null>(null);
  const [pushBusy, setPushBusy] = useState(false);
  const save = useMutation({
    mutationFn: (input: UpdatePreferencesInput) => api.patch<PublicUser>('/users/me/preferences', input),
    meta: { success: t.profile.prefsSaved },
    onSuccess: onSaved,
  });

  useEffect(() => {
    let alive = true;
    pushState()
      .then((s) => alive && setPush(s))
      .catch(() => alive && setPush('unavailable'));
    return () => {
      alive = false;
    };
  }, []);
  useEffect(() => {
    if (window.location.hash === '#avisos') ref.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, []);

  const togglePush = async () => {
    setPushBusy(true);
    try {
      const next = push === 'on' ? await disablePush() : await enablePush();
      setPush(next);
      if (next === 'on') toast.success('Aviso no celular ligado neste aparelho');
      else if (push === 'on') toast.success('Aviso no celular desligado neste aparelho');
    } catch {
      toast.error('Não foi possível mudar o aviso neste aparelho');
    } finally {
      setPushBusy(false);
    }
  };

  const muted = new Set(prefs.mutedKinds);
  const toggleKind = (k: PendingKind) => {
    const next = new Set(muted);
    if (next.has(k)) next.delete(k);
    else next.add(k);
    save.mutate({ mutedKinds: [...next] });
  };
  const off = !prefs.notifications;

  return (
    <div ref={ref} id="avisos" className="account__anchor">
    <CollapsibleCard
      id="perfil.avisos"
      className="tp-card"
      headClassName="tp-card__head"
      label="Avisos"
      head={<CardHead title="Avisos" hint="o que chega no sininho, no aviso na tela e no celular; o sininho sempre mostra o que espera o seu time" />}
    >
      <div className="alerts-prefs">
        <div className="pref">
          <span className="pref__icon"><Bell size={16} /></span>
          <div className="pref__text">
            <b>{t.profile.notifications}</b>
            <span>{t.profile.notificationsHint}</span>
          </div>
          <button type="button" role="switch" aria-checked={prefs.notifications} className={`tp-switch${prefs.notifications ? ' is-on' : ''}`} disabled={save.isPending} onClick={() => save.mutate({ notifications: !prefs.notifications })}>
            <i className="tp-switch__knob" />
          </button>
        </div>

        <div className="pref">
          <span className="pref__icon"><Volume2 size={16} /></span>
          <div className="pref__text">
            <b>Som no aviso crítico</b>
            <span>Dois toques curtos quando chega carro na rua, falha de segurança ou prazo vencido.</span>
          </div>
          <button type="button" role="switch" aria-checked={prefs.notificationSound} className={`tp-switch${prefs.notificationSound ? ' is-on' : ''}`} disabled={save.isPending || off} onClick={() => save.mutate({ notificationSound: !prefs.notificationSound })}>
            <i className="tp-switch__knob" />
          </button>
        </div>

        <div className="pref">
          <span className="pref__icon"><Smartphone size={16} /></span>
          <div className="pref__text">
            <b>Avisar neste aparelho com o sistema fechado</b>
            <span>{push ? PUSH_HINT[push] : 'Verificando este aparelho'}</span>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={push === 'on'}
            className={`tp-switch${push === 'on' ? ' is-on' : ''}`}
            disabled={pushBusy || off || push === null || push === 'unsupported' || push === 'unavailable' || push === 'denied'}
            onClick={() => void togglePush()}
          >
            <i className="tp-switch__knob" />
          </button>
        </div>
      </div>

      <div className="alerts-kinds">
        <div className="alerts-kinds__head">
          <b>O que avisa na tela e no celular</b>
          <span>Desligado, o tipo continua no sininho, sem aviso na tela nem notificação. Quando passa do prazo, avisa sempre.</span>
        </div>
        <ul className="alerts-kinds__list">
          {kindsFor(user.role).map((k) => {
            const locked = PENDING_KINDS_LOCKED.includes(k);
            const on = locked || !muted.has(k);
            return (
              <li key={k} className="alerts-kinds__item">
                <span className="alerts-kinds__label">
                  {PENDING_KIND_LABELS[k]}
                  {locked && <small>sempre avisa</small>}
                </span>
                <button type="button" role="switch" aria-checked={on} aria-label={PENDING_KIND_LABELS[k]} className={`tp-switch${on ? ' is-on' : ''}`} disabled={locked || off || save.isPending} onClick={() => toggleKind(k)}>
                  <i className="tp-switch__knob" />
                </button>
              </li>
            );
          })}
        </ul>
      </div>
    </CollapsibleCard>
    </div>
  );
}

// ---------------------------------------------------------------------------

function PasswordCard() {
  const { t } = useI18n();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState<string | null>(null);
  // A confirmação diferente da nova senha é erro do campo, não do formulário: aparece embaixo dele.
  const [mismatch, setMismatch] = useState(false);
  const [done, setDone] = useState(false);
  // Trocar a senha é opcional: o aviso de obrigatório só aparece depois que a pessoa começa a preencher.
  const started = Boolean(current || next || confirm);
  const req = useRequired([
    { id: 'pw-current', label: t.profile.currentPassword, ok: current.trim().length > 0 },
    { id: 'pw-next', label: t.profile.newPassword, ok: next.trim().length > 0 },
    { id: 'pw-confirm', label: t.profile.confirmPassword, ok: confirm.trim().length > 0 },
  ]);

  const mutation = useMutation({
    meta: { success: 'Senha alterada' },
    mutationFn: (input: { currentPassword: string; newPassword: string }) => api.post('/users/me/password', input),
    onSuccess: () => {
      setDone(true);
      setError(null);
      setCurrent('');
      setNext('');
      setConfirm('');
    },
    onError: (err) => setError(err instanceof ApiError ? err.message : t.profile.passwordError),
  });

  function submit(e: FormEvent) {
    e.preventDefault();
    setDone(false);
    if (next !== confirm) {
      setError(null);
      setMismatch(true);
      return;
    }
    const parsed = changePasswordSchema.safeParse({ currentPassword: current, newPassword: next });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? t.profile.passwordError);
      return;
    }
    mutation.mutate(parsed.data);
  }

  const mark = (id: string) => (started ? req.mark(id) : {});

  return (
    <CollapsibleCard
      id="perfil.senha"
      className="tp-card"
      headClassName="tp-card__head"
      label={t.profile.passwordTitle}
      head={<CardHead title={t.profile.passwordTitle} hint={t.profile.passwordHint} />}
    >
      <form className="account__form" onSubmit={submit}>
        <div className="account__fields account__fields--stack">
          <div className="tp-field" {...mark('pw-current')}>
            <label className="tp-label" htmlFor="pw-current">{t.profile.currentPassword}</label>
            <SecretInput id="pw-current" className="tp-input" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} required />
          </div>
          <div className="tp-field" {...mark('pw-next')}>
            <label className="tp-label" htmlFor="pw-next">{t.profile.newPassword}</label>
            <SecretInput id="pw-next" className="tp-input" autoComplete="new-password" value={next} onChange={(e) => { setNext(e.target.value); setMismatch(false); }} minLength={8} required />
          </div>
          <div className="tp-field" {...mark('pw-confirm')}>
            <label className="tp-label" htmlFor="pw-confirm">{t.profile.confirmPassword}</label>
            <SecretInput
              id="pw-confirm"
              className="tp-input"
              autoComplete="new-password"
              value={confirm}
              onChange={(e) => { setConfirm(e.target.value); setMismatch(false); }}
              minLength={8}
              required
              aria-invalid={mismatch ? 'true' : undefined}
              aria-describedby={mismatch ? 'pw-confirm-error' : undefined}
            />
            {mismatch && <span id="pw-confirm-error" className="tp-error" role="alert">{t.profile.passwordMismatch}</span>}
          </div>
        </div>
        {error && <p className="tp-error">{error}</p>}
        <div className="account__foot">
          {done && <span className="account__saved">{t.profile.passwordChanged}</span>}
          {started && <MissingHint req={req} />}
          <button type="submit" className="tp-btn tp-btn--primary" disabled={!req.complete || mutation.isPending}>
            {mutation.isPending ? t.profile.saving : t.profile.changePassword}
          </button>
        </div>
      </form>
    </CollapsibleCard>
  );
}

// ---------------------------------------------------------------------------

/** Quem confirma ações com o PIN: o Líder da Garagem (Manutenção), o abastecedor e o administrador. */
const PIN_ROLES: string[] = [UserRole.MANUTENCAO, UserRole.ABASTECEDOR, UserRole.ADMIN];

/**
 * PIN de confirmação: 4 a 6 números que assinam as ações da Garagem no nome da pessoa (no lugar
 * da senha, desde 19/12/2026). Cadastrar ou trocar pede a senha atual; o administrador zera.
 */
function PinCard({ user, onSaved }: { user: PublicUser; onSaved: (u: PublicUser) => void }) {
  const [pin, setPin] = useState('');
  const [confirm, setConfirm] = useState('');
  const [current, setCurrent] = useState('');
  const [error, setError] = useState<string | null>(null);
  const fueler = user.role === UserRole.ABASTECEDOR;
  const pinUse = fueler ? 'confirma cada abastecimento no aplicativo' : 'confirma as ações da Garagem no seu nome';
  const pinBlocked = fueler ? 'entra no aplicativo de abastecimento' : 'confirma as ações da Garagem';
  const started = Boolean(pin || confirm || current);
  const req = useRequired([
    { id: 'pin-new', label: 'novo PIN', ok: pin.length >= PIN_MIN_LENGTH },
    { id: 'pin-confirm', label: 'repetir o PIN', ok: confirm.length >= PIN_MIN_LENGTH },
    { id: 'pin-current', label: 'senha atual', ok: current.trim().length > 0 },
  ]);
  const mutation = useMutation({
    meta: { success: user.hasPin ? 'PIN trocado' : 'PIN cadastrado' },
    mutationFn: (input: SetPinInput) => api.post<PublicUser>('/users/me/pin', input),
    onSuccess: (u) => {
      onSaved(u);
      setPin('');
      setConfirm('');
      setCurrent('');
      setError(null);
    },
    onError: (err) => setError(err instanceof ApiError ? err.message : 'Não foi possível salvar o PIN.'),
  });
  const digits = (v: string) => v.replace(/\D/g, '').slice(0, PIN_MAX_LENGTH);

  function submit(e: FormEvent) {
    e.preventDefault();
    const parsed = setPinSchema.safeParse({ currentPassword: current, pin, confirmPin: confirm });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? 'PIN inválido');
      return;
    }
    mutation.mutate(parsed.data);
  }
  const mark = (id: string) => (started ? req.mark(id) : {});

  return (
    <CollapsibleCard
      id="perfil.pin"
      className="tp-card"
      headClassName="tp-card__head"
      label="PIN de confirmação"
      head={<CardHead title="PIN de confirmação" hint={`${pinUse}; de ${PIN_MIN_LENGTH} a ${PIN_MAX_LENGTH} números`} />}
    >
      <form className="account__form" onSubmit={submit}>
        <p className={`account__pin-state${user.hasPin ? ' is-set' : ''}`}>
          {user.hasPin
            ? `PIN cadastrado${user.pinSetAt ? ` em ${formatDate(user.pinSetAt)}` : ''}. Para trocar, preencha abaixo.`
            : `Você ainda não tem PIN: sem ele, não ${pinBlocked}.`}
        </p>
        <div className="account__fields account__fields--stack">
          <div className="tp-field" {...mark('pin-new')}>
            <label className="tp-label" htmlFor="pin-new">{user.hasPin ? 'Novo PIN' : 'PIN'}</label>
            <SecretInput what="PIN" id="pin-new" className="tp-input account__pin" inputMode="numeric" autoComplete="off" maxLength={PIN_MAX_LENGTH} value={pin} onChange={(e) => setPin(digits(e.target.value))} />
          </div>
          <div className="tp-field" {...mark('pin-confirm')}>
            <label className="tp-label" htmlFor="pin-confirm">Repita o PIN</label>
            <SecretInput what="PIN" id="pin-confirm" className="tp-input account__pin" inputMode="numeric" autoComplete="off" maxLength={PIN_MAX_LENGTH} value={confirm} onChange={(e) => setConfirm(digits(e.target.value))} />
          </div>
          <div className="tp-field" {...mark('pin-current')}>
            <label className="tp-label" htmlFor="pin-current">Senha atual</label>
            <SecretInput id="pin-current" className="tp-input" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} />
          </div>
        </div>
        <p className="tp-help">Evite números repetidos ou em sequência (1111, 1234).</p>
        {error && <p className="tp-error">{error}</p>}
        <div className="account__foot">
          {started && <MissingHint req={req} />}
          <button type="submit" className="tp-btn tp-btn--primary" disabled={!req.complete || mutation.isPending}>
            {mutation.isPending ? 'Salvando' : user.hasPin ? 'Trocar PIN' : 'Cadastrar PIN'}
          </button>
        </div>
      </form>
    </CollapsibleCard>
  );
}

// ---------------------------------------------------------------------------

const CATEGORY_ICON: Record<AccountActivityCategory, React.ReactNode> = {
  security: <Shield size={15} />,
  profile: <UserRound size={15} />,
  preferences: <SlidersHorizontal size={15} />,
  system: <Activity size={15} />,
};

function ActivityCard({ user }: { user: PublicUser }) {
  const { t } = useI18n();
  const [category, setCategory] = useState<AccountActivityCategory | 'all'>('all');
  // Só a conta de auditoria escolhe outra conta; o servidor recusa o pedido de qualquer outra.
  const auditor = canSeeOtherAccounts(user.email);
  const [ownerId, setOwnerId] = useState(user.id);
  const other = auditor && ownerId !== user.id;

  const owners = useQuery({
    queryKey: ['me-activity-accounts'],
    queryFn: () => api.get<AccountActivityOwner[]>('/users/me/activity/accounts'),
    enabled: auditor,
    staleTime: 60_000,
  });
  const ownerOptions: SearchOption[] = (owners.data ?? [])
    // A própria conta vem primeiro: é para onde se volta.
    .slice()
    .sort((a, b) => Number(b.id === user.id) - Number(a.id === user.id))
    .map((o) => ({
      id: o.id,
      label: o.id === user.id ? `${o.name} (${t.profile.activityYou})` : o.name,
      hint: [USER_ROLE_LABELS[o.role], o.active ? null : t.profile.activityInactive].filter(Boolean).join(' · '),
      keywords: o.email,
    }));
  const ownerName = owners.data?.find((o) => o.id === ownerId)?.name;

  const { data, isPending, isError, refetch } = useQuery({
    queryKey: ['me-activity', category, ownerId],
    queryFn: () => {
      const params = new URLSearchParams();
      if (category !== 'all') params.set('category', category);
      if (other) params.set('userId', ownerId);
      const qs = params.toString();
      return api.get<AccountActivity[]>(`/users/me/activity${qs ? `?${qs}` : ''}`);
    },
    // Trocar a categoria mantém a lista até a nova chegar; trocar a conta não: a lista de uma
    // pessoa nunca fica na tela sob o nome de outra.
    placeholderData: (prev, prevQuery) => (prevQuery?.queryKey[2] === ownerId ? prev : undefined),
  });

  const rows = data ?? [];
  // Como toda lista do sistema: 20 por página, tamanho à escolha no rodapé.
  const pager = usePager('perfil-atividades', rows.length, `${category}|${ownerId}`);
  const groups = groupByDay(pager.slice(rows), t.profile.today, t.profile.yesterday);

  return (
    <CollapsibleCard
      id="perfil.atividades"
      className="tp-card"
      headClassName="tp-card__head"
      label={t.profile.activityTitle}
      head={<CardHead title={t.profile.activityTitle} hint={other && ownerName ? t.profile.activityHintOther.replace('{name}', ownerName) : t.profile.activityHint} />}
    >
      <div className="activity__tools">
        {auditor && (
          <div className="activity__owner">
            <label htmlFor="perfil-atividades-conta">{t.profile.activityOwner}</label>
            <SearchSelect
              id="perfil-atividades-conta"
              options={ownerOptions}
              value={ownerId}
              onChange={(id) => setOwnerId(id || user.id)}
              placeholder={t.profile.activityOwnerSearch}
              emptyText={t.profile.activityOwnerEmpty}
              clearable={other}
            />
          </div>
        )}
        <div className="tp-segmented activity__filter" role="radiogroup" aria-label={t.profile.activityTitle}>
          {(['all', ...ACCOUNT_ACTIVITY_CATEGORIES] as const).map((c) => (
            <button key={c} type="button" role="radio" aria-checked={category === c} className={`tp-segmented__item${category === c ? ' is-active' : ''}`} onClick={() => setCategory(c)}>
              {c === 'all' ? t.profile.activityAll : t.profile.categories[c]}
            </button>
          ))}
        </div>
      </div>

      {isError ? (
        <QueryError onRetry={() => void refetch()} />
      ) : rows.length === 0 ? (
        isPending ? (
          <p className="tp-muted account__empty">Carregando</p>
        ) : (
          <EmptyState title={t.profile.activityEmpty} hint={category === 'all' ? undefined : t.profile.activityEmptyHint} />
        )
      ) : (
        groups.map((g) => (
          <div key={g.key} className="activity__day">
            <div className="activity__day-title"><span>{g.label}</span><i aria-hidden /></div>
            <ul className="activity__list">
              {g.items.map((a) => (
                <li key={a.id} className={`activity activity--${a.category}`}>
                  <span className="activity__icon">{a.action === 'auth.login' ? <LogIn size={15} /> : a.action === 'auth.logout' ? <LogOut size={15} /> : CATEGORY_ICON[a.category]}</span>
                  <div className="activity__text">
                    <b>{actionLabel(a, t.profile.actions)}</b>
                    <span>{activityDetail(a, t.profile.entities)}</span>
                  </div>
                  <div className="activity__meta">
                    <span className="tp-muted activity__cat-text">{t.profile.categories[a.category]}</span>
                    <span className="activity__time" title={formatDateTime(a.createdAt)}>{formatRelative(a.createdAt)}</span>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        ))
      )}
      {rows.length > 0 && <Pager pager={pager} label="atividades" />}
    </CollapsibleCard>
  );
}

function actionLabel(a: AccountActivity, labels: Record<string, string>): string {
  const known = labels[a.action];
  if (known) return known;
  const [entity, verb] = a.action.split('.');
  return `${entity ?? a.entity}${verb ? ` · ${verb.replace(/-/g, ' ')}` : ''}`;
}

/** Linha de apoio: o registro tocado (OS, carro, evento…) com seu código, e de onde veio a ação quando a trilha guardou IP e navegador. */
function activityDetail(a: AccountActivity, entities: Record<string, string>): string {
  const label = entities[a.entity] ?? a.entity;
  // Código que já começa pelo nome da entidade ("OS-2026-0418") dispensa o rótulo, senão fica "OS OS-2026…".
  const subject = a.category === 'system' ? (a.detail && a.detail.toLowerCase().startsWith(label.toLowerCase()) ? a.detail : [label, a.detail].filter(Boolean).join(' ')) : a.detail;
  const origin = [a.ip ? `IP ${a.ip}` : null, a.userAgent ? shortAgent(a.userAgent) : null].filter(Boolean).join(' · ');
  return [subject, origin].filter(Boolean).join(' · ') || '—';
}

/** "Chrome 130 · Windows" a partir do user agent, sem a sopa de letras inteira. */
function shortAgent(ua: string): string {
  const os = /Windows/.test(ua) ? 'Windows' : /Mac OS X/.test(ua) ? 'macOS' : /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS' : /Linux/.test(ua) ? 'Linux' : null;
  const browser = /Edg\/(\d+)/.exec(ua)
    ? `Edge ${/Edg\/(\d+)/.exec(ua)![1]}`
    : /Chrome\/(\d+)/.exec(ua)
      ? `Chrome ${/Chrome\/(\d+)/.exec(ua)![1]}`
      : /Firefox\/(\d+)/.exec(ua)
        ? `Firefox ${/Firefox\/(\d+)/.exec(ua)![1]}`
        : /Safari\/\d+/.test(ua)
          ? 'Safari'
          : // Navegador que não se reconhece: um nome inteiro, nunca o user agent cortado no meio.
            'Navegador não identificado';
  return [browser, os].filter(Boolean).join(' · ');
}

function groupByDay(rows: AccountActivity[], today: string, yesterday: string) {
  const now = new Date();
  const keyOf = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const todayKey = keyOf(now);
  const yKey = keyOf(new Date(now.getTime() - 86_400_000));
  const map = new Map<string, { key: string; label: string; items: AccountActivity[] }>();
  for (const r of rows) {
    const d = new Date(r.createdAt);
    const key = keyOf(d);
    if (!map.has(key)) {
      map.set(key, { key, label: key === todayKey ? today : key === yKey ? yesterday : formatDate(r.createdAt), items: [] });
    }
    map.get(key)!.items.push(r);
  }
  return [...map.values()];
}
