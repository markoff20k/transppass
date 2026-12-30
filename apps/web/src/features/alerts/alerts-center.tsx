import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Bell, BellOff, CheckCheck, Settings2, X } from 'lucide-react';
import { pendingKindLabel, USER_ROLE_LABELS, type NotificationInbox, type NotificationItem, type PendingInbox, type PendingItem, type UserRole } from '@app/shared';
import { useAuth } from '@/features/auth/use-auth';
import { useUiState } from '@/features/auth/use-ui-pref';
import { api } from '@/lib/api-client';
import { CarCode, useCcoPrefixes } from '@/components/ui/car-code';
import { EmptyState } from '@/components/ui/empty-state';
import { useI18n } from '@/i18n/i18n.context';
import type { Dictionary } from '@/i18n/dictionaries';
import { waitLabel, useNow } from './alert-time';
import { withCarPrefix } from './car-text';
import { useMobileShell } from '@/mobile/use-is-mobile';
import { useSheetOpen } from '@/mobile/sheet-store';

type Tab = 'waiting' | 'news';

/** Troca {n}, {t}... do texto do dicionário pelos valores. */
function fill(text: string, values: Record<string, string | number>): string {
  return text.replace(/\{(\w+)\}/g, (all, key: string) => (key in values ? String(values[key]) : all));
}

/** Nome do time na língua da tela; sem tradução, o nome cadastrado. */
function roleLabel(h: Dictionary['header'], role: UserRole): string {
  return h.alertsRoles[role] ?? USER_ROLE_LABELS[role];
}

/**
 * "Carro 81123: pronto para liberar" vira "Pronto para liberar": o carro já está em destaque na linha.
 * O título vem com o prefixo do CCO; o aviso gravado antes disso ainda traz o número do carro.
 */
function withoutCar(title: string, car: string | null, prefix?: string): string {
  if (!car) return title;
  const names = [prefix, car].filter((s): s is string => Boolean(s)).map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  // Depois do carro vem ":" e/ou espaço, ou o título acaba ali: "Carro 759" nunca corta "Carro 7590".
  const rest = title.replace(new RegExp(`^Carro (?:${names.join('|')})(?::?\\s+|:?$)`), '');
  return rest.charAt(0).toUpperCase() + rest.slice(1);
}

/**
 * O sininho (Central de avisos): duas abas. "Aguardando" é o que espera o time agora (some sozinho quando
 * se resolve), com o tempo de espera correndo e o prazo; "Novidades" é o que aconteceu,
 * cada pessoa marca como lido só para si. O número no sino é o que a pessoa ainda não
 * abriu: esperas novas mais avisos não lidos, cada espera uma vez só. Abrir uma espera
 * tira ela do número na hora ("já vi", ponto apagado) e lê os avisos dela, mas ela fica
 * na lista até se resolver; se escalar depois, volta a contar. Fica vermelho quando
 * alguma das novas passou do prazo ou é crítica.
 */
export function AlertsCenter() {
  const { user } = useAuth();
  const { t: tr } = useI18n();
  const h = tr.header;
  const roleName = (r: UserRole) => roleLabel(h, r);
  const queryClient = useQueryClient();
  const location = useLocation();
  const enabled = user?.preferences.notifications !== false;
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useUiState<Tab>('alerts.tab', 'waiting');
  const [team, setTeam] = useUiState<string>('alerts.team', '');
  const ref = useRef<HTMLDivElement>(null);
  const now = useNow(30_000);
  // No casco mobile (até 1023 px) a central abre em tela cheia, ganha o botão de fechar e conta como
  // folha aberta: o botão do Dashboard baixa para dentro do rodapé. No computador é sempre falso.
  const mobile = useMobileShell();
  useSheetOpen(mobile && open, () => setOpen(false));

  const waiting = useQuery({
    queryKey: ['pendencias'],
    queryFn: () => api.get<PendingInbox>('/pendencias'),
    refetchInterval: 60_000,
    enabled: Boolean(user),
  });
  const inbox = useQuery({
    queryKey: ['notifications'],
    queryFn: () => api.get<NotificationInbox>('/notifications'),
    refetchInterval: 120_000,
    enabled: Boolean(user) && enabled,
  });
  const markRead = useMutation({
    mutationFn: (id: string) => api.post(`/notifications/${id}/read`),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['notifications'] }),
  });
  const markSeen = useMutation({
    mutationFn: (id: string) => api.post(`/pendencias/${id}/visto`),
    // O número do sino desce no clique, sem esperar a volta do servidor.
    onMutate: (id: string) => {
      queryClient.setQueryData<PendingInbox>(['pendencias'], (old) =>
        old ? { ...old, items: old.items.map((p) => (p.id === id ? { ...p, seen: true } : p)) } : old,
      );
      queryClient.setQueryData<NotificationInbox>(['notifications'], (old) => {
        if (!old) return old;
        const hit = old.items.filter((n) => n.pendingId === id && !n.read).length;
        return { items: old.items.map((n) => (n.pendingId === id ? { ...n, read: true } : n)), unread: Math.max(0, old.unread - hit) };
      });
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ['pendencias'] });
      void queryClient.invalidateQueries({ queryKey: ['notifications'] });
    },
  });
  const markAllSeen = useMutation({
    mutationFn: () => api.post<{ marked: number }>('/pendencias/visto'),
    onMutate: () => {
      queryClient.setQueryData<PendingInbox>(['pendencias'], (old) => (old ? { ...old, items: old.items.map((p) => ({ ...p, seen: true })) } : old));
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ['pendencias'] });
      void queryClient.invalidateQueries({ queryKey: ['notifications'] });
    },
  });
  const markAll = useMutation({
    mutationFn: () => api.post<{ marked: number }>('/notifications/read-all'),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['notifications'] }),
  });

  useEffect(() => setOpen(false), [location.pathname]);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    const onClick = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onClick);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('mousedown', onClick);
    };
  }, [open]);

  const pending = useMemo(() => waiting.data?.items ?? [], [waiting.data]);
  const teams = waiting.data?.teams ?? [];
  const manyTeams = teams.length > 1;
  const teamCounts = useMemo(() => {
    const m = new Map<UserRole, number>();
    for (const p of pending) m.set(p.teams[0]!, (m.get(p.teams[0]!) ?? 0) + 1);
    return m;
  }, [pending]);
  const shown = manyTeams && team ? pending.filter((p) => p.teams.includes(team as UserRole)) : pending;
  const shownFresh = shown.filter((p) => !p.seen);
  const shownSeen = shown.filter((p) => p.seen);
  const news = enabled ? (inbox.data?.items ?? []) : [];
  const unread = enabled ? (inbox.data?.unread ?? 0) : 0;
  const openIds = useMemo(() => new Set(pending.map((p) => p.id)), [pending]);
  const twice = news.filter((n) => !n.read && n.pendingId && openIds.has(n.pendingId)).length;
  const fresh = pending.filter((p) => !p.seen);
  const total = fresh.length + Math.max(0, unread - twice);
  const hot = fresh.some((p) => p.overdue || p.severity === 'critical') || news.some((n) => !n.read && n.severity === 'critical');
  // Vermelho só para o crítico (segurança, socorro, retrabalho); o resto que acende fica roxo: pede ação.
  const hotCritical = fresh.some((p) => pendingTone(p) === 'critical') || news.some((n) => !n.read && newsTone(n) === 'critical');
  // Cada grupo conta só as próprias atrasadas: o número fica no cabeçalho do grupo que ele conta.
  const overdueFresh = shownFresh.filter((p) => p.overdue).length;
  const overdueSeen = shownSeen.filter((p) => p.overdue).length;
  // Com um time escolhido, o time já está no seletor: o grupo leva só o tipo.
  const groupTeam = manyTeams && !team;

  const openNews = (n: NotificationItem) => {
    if (!n.read) markRead.mutate(n.id);
    setOpen(false);
  };
  const openPending = (p: PendingItem) => {
    if (!p.seen) markSeen.mutate(p.id);
    if (p.href) setOpen(false);
  };

  return (
    <div ref={ref} className="alerts-anchor">
      <button
        type="button"
        className={`header__btn alerts__trigger${hot ? ' is-hot' : ''}${hot && !hotCritical ? ' is-pending' : ''}`}
        aria-label={total ? fill(h.alertsCount, { t: h.alertsCenter, n: total, f: fresh.length, p: pending.length, u: unread }) : h.alertsCenter}
        aria-haspopup="dialog"
        aria-expanded={open}
        title={tr.header.alertsCenter}
        onClick={() => setOpen((v) => !v)}
      >
        {enabled ? <Bell /> : <BellOff />}
        {total > 0 && <span className="alerts__count">{total > 99 ? '99+' : total}</span>}
      </button>
      {open && (
        <div className="menu notif alerts" role="dialog" aria-label={tr.header.alertsCenter}>
          <div className="alerts__head">
            <span className="alerts__title">{tr.header.alertsCenter}</span>
            <div className="tp-segmented alerts__tabs" role="radiogroup" aria-label={h.alertsTabsLabel}>
              <button type="button" role="radio" aria-checked={tab === 'waiting'} className={`tp-segmented__item${tab === 'waiting' ? ' is-active' : ''}`} onClick={() => setTab('waiting')}>
                {tr.header.alertsWaiting} · {pending.length}
              </button>
              <button type="button" role="radio" aria-checked={tab === 'news'} className={`tp-segmented__item${tab === 'news' ? ' is-active' : ''}`} onClick={() => setTab('news')}>
                {tr.header.alertsNews} · {unread}
              </button>
            </div>
            {mobile && (
              <button type="button" className="m-alerts__x" onClick={() => setOpen(false)} aria-label={tr.mobile.closeAlerts}>
                <X size={20} aria-hidden />
              </button>
            )}
          </div>

          {tab === 'waiting' ? (
            <>
              {(manyTeams && pending.length > 0) || (shown.length > 0 && fresh.length > 0) ? (
                <div className="alerts__summary">
                  {/* Os times numa lista de escolher: o topo fica numa linha só e sobra lugar para as pendências. */}
                  {manyTeams && pending.length > 0 ? (
                    <select className="tp-select alerts__team" aria-label={h.alertsTeamsLabel} value={team} onChange={(e) => setTeam(e.target.value)}>
                      <option value="">{h.alertsAllTeams} · {pending.length}</option>
                      {teams
                        .filter((t) => teamCounts.has(t) || team === t)
                        .map((t) => (
                          <option key={t} value={t}>
                            {roleName(t)} · {teamCounts.get(t) ?? 0}
                          </option>
                        ))}
                    </select>
                  ) : (
                    <span />
                  )}
                  {shown.length > 0 && fresh.length > 0 && (
                    <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" onClick={() => markAllSeen.mutate()} disabled={markAllSeen.isPending}>
                      <CheckCheck size={14} /> {h.alertsMarkAllSeen}
                    </button>
                  )}
                </div>
              ) : null}
              {waiting.isPending ? (
                <div className="notif__empty">{h.alertsLoading}</div>
              ) : shown.length === 0 ? (
                <EmptyState
                  icon={<CheckCheck />}
                  title={!manyTeams && user ? fill(h.alertsNoneTeamTitle, { r: roleName(user.role) }) : h.alertsNoneTitle}
                  hint={h.alertsNoneHint}
                />
              ) : (
                /* Novas em cima, destacadas; as já vistas embaixo, apagadas, até se resolverem. Dentro de cada uma, agrupadas por tipo. */
                <div className="alerts__scroll">
                  {shownFresh.length > 0 && (
                    <>
                      <div className="alerts__group is-new">
                        <i aria-hidden /> {h.alertsFresh} · {shownFresh.length}{overdueFresh > 0 && ' ·'}
                        {overdueFresh > 0 && <span className="alerts__group-late">{overdueFresh === 1 ? h.alertsLateOne : fill(h.alertsLateMany, { n: overdueFresh })}</span>}
                      </div>
                      <PendingGroups items={shownFresh} now={now} showTeam={groupTeam} onOpen={openPending} />
                    </>
                  )}
                  {shownSeen.length > 0 && (
                    <>
                      <div className="alerts__group">
                        {h.alertsSeen} · {shownSeen.length}{overdueSeen > 0 && ' ·'}
                        {overdueSeen > 0 && <span className="alerts__group-late">{overdueSeen === 1 ? h.alertsLateOne : fill(h.alertsLateMany, { n: overdueSeen })}</span>}
                        <span>{h.alertsSeenHint}</span>
                      </div>
                      <PendingGroups items={shownSeen} now={now} showTeam={groupTeam} onOpen={openPending} />
                    </>
                  )}
                </div>
              )}
            </>
          ) : !enabled ? (
            <EmptyState
              icon={<BellOff />}
              title={h.alertsOffTitle}
              hint={fill(h.alertsOffHint, { w: h.alertsWaiting })}
              action={<Link to="/perfil#avisos" className="tp-btn tp-btn--secondary tp-btn--sm" onClick={() => setOpen(false)}>{fill(h.alertsTurnOn, { p: h.profile })}</Link>}
            />
          ) : (
            <>
              {unread > 0 && (
                <div className="alerts__tools">
                  <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" onClick={() => markAll.mutate()} disabled={markAll.isPending}>
                    <CheckCheck size={14} /> {h.alertsMarkAllRead}
                  </button>
                </div>
              )}
              {news.length === 0 ? (
                <EmptyState icon={<CheckCheck />} title={h.alertsNoNewsTitle} hint={h.alertsNoNewsHint} />
              ) : (
                <ul className="alerts__list">
                  {news.map((n) => (
                    <NewsRow key={n.id} item={n} now={now} onOpen={() => openNews(n)} onRead={() => markRead.mutate(n.id)} />
                  ))}
                </ul>
              )}
            </>
          )}

          <div className="alerts__foot">
            <Link to="/perfil#avisos" className="menu__link" onClick={() => setOpen(false)}>
              <Settings2 size={14} /> {h.alertsPrefs}
            </Link>
          </div>
        </div>
      )}
    </div>
  );
}

/** Tipos que ficam vermelhos: segurança, carro parado na rua (socorro) e serviço reprovado. */
const RED_KINDS: ReadonlySet<string> = new Set(['safety', 'rescue', 'rework']);

/**
 * Tom da pendência: segurança, socorro e retrabalho ficam sempre vermelhos; o que
 * passou do prazo ou chega como crítico fica roxo (precisa de alguém agir); as
 * demais seguem a severidade.
 */
function pendingTone(item: PendingItem): 'critical' | 'pending' | PendingItem['severity'] {
  if (RED_KINDS.has(item.kind)) return 'critical';
  if (item.overdue || item.severity === 'critical') return 'pending';
  return item.severity;
}

/** Tom do aviso: vermelho só para segurança, socorro e retrabalho; o resto do crítico fica roxo. */
function newsTone(n: NotificationItem): 'critical' | 'pending' | NotificationItem['severity'] {
  if (n.severity !== 'critical') return n.severity;
  if (n.kind == null) return 'critical';
  return RED_KINDS.has(n.kind) ? 'critical' : 'pending';
}

/**
 * Pendências agrupadas por tipo (e time, quando a pessoa vê vários): o tipo vira o cabeçalho do grupo,
 * com quantas há, e sai de cada linha. Os grupos seguem a ordem da primeira pendência de cada um,
 * e dentro do grupo a ordem que veio do servidor.
 */
function PendingGroups({ items, now, showTeam, onOpen }: { items: PendingItem[]; now: number; showTeam: boolean; onOpen: (p: PendingItem) => void }) {
  const h = useI18n().t.header;
  const groups = useMemo(() => {
    const m = new Map<string, PendingItem[]>();
    for (const p of items) {
      const kind = pendingKindLabel(p);
      const label = (kind.charAt(0).toUpperCase() + kind.slice(1)) + (showTeam ? ` · ${roleLabel(h, p.teams[0]!)}` : '');
      const list = m.get(label);
      if (list) list.push(p);
      else m.set(label, [p]);
    }
    return [...m.entries()];
  }, [items, showTeam, h]);
  return (
    <ul className="alerts__list">
      {groups.map(([label, list]) => (
        <li key={label} className="alerts__type">
          <div className="alerts__type-head">
            <span>{label}</span>
            <b>{list.length}</b>
          </div>
          <ul className="alerts__type-list">
            {list.map((p) => (
              <PendingRow key={p.id} item={p} now={now} onOpen={() => onOpen(p)} />
            ))}
          </ul>
        </li>
      ))}
    </ul>
  );
}

function PendingRow({ item, now, onOpen }: { item: PendingItem; now: number; onOpen: () => void }) {
  const waited = Math.max(0, Math.round((now - new Date(item.since).getTime()) / 60_000));
  const toDue = Math.round((new Date(item.dueAt).getTime() - now) / 60_000);
  const tone = pendingTone(item);
  const h = useI18n().t.header;
  const wait = (m: number) => waitLabel(m, h.alertsDays);
  const due = item.overdue ? fill(h.alertsLate, { t: wait(-toDue) }) : toDue <= 24 * 60 ? fill(h.alertsDueIn, { t: wait(toDue) }) : null;
  const prefixes = useCcoPrefixes();
  const upper = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
  const meta = [!item.seen ? h.alertsNew : null, item.escalatedAt ? upper(h.alertsEscalated) : null].filter((s): s is string => Boolean(s));
  const body = (
    <>
      <i className={`alerts__dot is-${tone}${item.seen ? ' is-read' : ''}`} aria-hidden />
      {item.vehicleCode ? <span className="alerts__car"><CarCode code={item.vehicleCode} /></span> : <span className="alerts__car is-empty" aria-hidden />}
      <span className="alerts__body">
        <b>{withCarPrefix(withoutCar(item.title, item.vehicleCode, prefixes.get(item.vehicleCode ?? '')), prefixes)}</b>
        {item.detail && <span className="alerts__detail">{withCarPrefix(item.detail, prefixes)}</span>}
        {meta.length > 0 && <span className="alerts__meta">{meta.join(' · ')}</span>}
      </span>
      <span className="alerts__time">
        <b className={item.overdue ? 'is-pending' : undefined}>{fill(h.alertsAgo, { t: wait(waited) })}</b>
        {due && <span className={item.overdue ? 'is-pending' : undefined}>{due}</span>}
      </span>
    </>
  );
  return (
    <li className={item.seen ? 'is-seen' : 'is-new'} title={item.seen ? h.alertsSeenTitle : undefined}>
      {item.href ? (
        <Link to={item.href} className={`alerts__row is-${tone}`} onClick={onOpen}>
          {body}
        </Link>
      ) : (
        <button type="button" className={`alerts__row is-${tone}`} onClick={onOpen}>
          {body}
        </button>
      )}
    </li>
  );
}

function NewsRow({ item, now, onOpen, onRead }: { item: NotificationItem; now: number; onOpen: () => void; onRead: () => void }) {
  const ago = Math.max(0, Math.round((now - new Date(item.createdAt).getTime()) / 60_000));
  const tone = newsTone(item);
  const h = useI18n().t.header;
  const prefixes = useCcoPrefixes();
  const body = (
    <>
      <i className={`alerts__dot is-${tone}${item.read ? ' is-read' : ''}`} aria-hidden />
      <span className="alerts__body">
        <b>{withCarPrefix(item.title, prefixes)}</b>
        <span className="alerts__detail">{withCarPrefix(item.body, prefixes)}</span>
      </span>
      <span className="alerts__time">
        <span>{ago < 1 ? h.alertsNow : fill(h.alertsAgo, { t: waitLabel(ago, h.alertsDays) })}</span>
      </span>
    </>
  );
  return (
    <li className={item.read ? 'is-read' : 'is-unread'}>
      {item.href ? (
        <Link to={item.href} className="alerts__row alerts__row--news" onClick={onOpen}>
          {body}
        </Link>
      ) : (
        <button type="button" className="alerts__row alerts__row--news" onClick={onRead} disabled={item.read}>
          {body}
        </button>
      )}
    </li>
  );
}
