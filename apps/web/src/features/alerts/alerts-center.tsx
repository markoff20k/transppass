import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Bell, BellOff, CheckCheck, Settings2 } from 'lucide-react';
import { pendingKindLabel, USER_ROLE_LABELS, type NotificationInbox, type NotificationItem, type PendingInbox, type PendingItem, type UserRole } from '@app/shared';
import { useAuth } from '@/features/auth/use-auth';
import { useUiState } from '@/features/auth/use-ui-pref';
import { api } from '@/lib/api-client';
import { CarCode, useCcoPrefixes } from '@/components/ui/car-code';
import { EmptyState } from '@/components/ui/empty-state';
import { waitLabel, useNow } from './alert-time';
import { withCarPrefix } from './car-text';

type Tab = 'waiting' | 'news';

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
 * O sininho: duas abas. "Aguardando" é o que espera o time agora (some sozinho quando
 * se resolve), com o tempo de espera correndo e o prazo; "Avisos" é o que aconteceu,
 * cada pessoa marca como lido só para si. O número no sino é o que a pessoa ainda não
 * abriu: esperas novas mais avisos não lidos, cada espera uma vez só. Abrir uma espera
 * tira ela do número na hora ("já vi", ponto apagado) e lê os avisos dela, mas ela fica
 * na lista até se resolver; se escalar depois, volta a contar. Fica vermelho quando
 * alguma das novas passou do prazo ou é crítica.
 */
export function AlertsCenter() {
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const location = useLocation();
  const enabled = user?.preferences.notifications !== false;
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useUiState<Tab>('alerts.tab', 'waiting');
  const [team, setTeam] = useUiState<string>('alerts.team', '');
  const ref = useRef<HTMLDivElement>(null);
  const now = useNow(30_000);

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
  const overdue = pending.filter((p) => p.overdue).length;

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
        aria-label={total ? `Avisos: ${total} novos (${fresh.length} de ${pending.length} esperas sem abrir, ${unread} avisos não lidos)` : 'Avisos'}
        aria-haspopup="dialog"
        aria-expanded={open}
        title="Avisos"
        onClick={() => setOpen((v) => !v)}
      >
        {enabled ? <Bell /> : <BellOff />}
        {total > 0 && <span className="alerts__count">{total > 99 ? '99+' : total}</span>}
      </button>
      {open && (
        <div className="menu notif alerts" role="dialog" aria-label="Avisos">
          <div className="alerts__head">
            <span className="alerts__title">Avisos</span>
            <div className="tp-segmented alerts__tabs" role="radiogroup" aria-label="O que ver">
              <button type="button" role="radio" aria-checked={tab === 'waiting'} className={`tp-segmented__item${tab === 'waiting' ? ' is-active' : ''}`} onClick={() => setTab('waiting')}>
                Aguardando · {pending.length}
              </button>
              <button type="button" role="radio" aria-checked={tab === 'news'} className={`tp-segmented__item${tab === 'news' ? ' is-active' : ''}`} onClick={() => setTab('news')}>
                Avisos · {unread}
              </button>
            </div>
          </div>

          {tab === 'waiting' ? (
            <>
              {manyTeams && pending.length > 0 && (
                <div className="tp-segmented alerts__teams" role="radiogroup" aria-label="Filtrar por time">
                  <button type="button" role="radio" aria-checked={team === ''} className={`tp-segmented__item${team === '' ? ' is-active' : ''}`} onClick={() => setTeam('')}>
                    Todos · {pending.length}
                  </button>
                  {teams
                    .filter((t) => teamCounts.has(t))
                    .map((t) => (
                      <button key={t} type="button" role="radio" aria-checked={team === t} className={`tp-segmented__item${team === t ? ' is-active' : ''}`} onClick={() => setTeam(t)}>
                        {USER_ROLE_LABELS[t]} · {teamCounts.get(t)}
                      </button>
                    ))}
                </div>
              )}
              {waiting.isPending ? (
                <div className="notif__empty">Carregando</div>
              ) : shown.length === 0 ? (
                <EmptyState
                  icon={<CheckCheck />}
                  title={`Nenhuma pendência${!manyTeams && user ? ` para ${USER_ROLE_LABELS[user.role]}` : ''} agora`}
                  hint="Quando algo chegar para o time, aparece aqui e no aviso na tela."
                />
              ) : (
                <>
                  <div className="alerts__summary">
                    {overdue > 0 ? (
                      <span className="alerts__summary-late">
                        <i className="alerts__dot is-pending" /> {overdue === 1 ? '1 passou do prazo' : `${overdue} passaram do prazo`}
                      </span>
                    ) : (
                      <span />
                    )}
                    {fresh.length > 0 && (
                      <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" onClick={() => markAllSeen.mutate()} disabled={markAllSeen.isPending}>
                        <CheckCheck size={14} /> Marcar todas como vistas
                      </button>
                    )}
                  </div>
                  {/* Novas em cima, destacadas; as já vistas embaixo, apagadas, até se resolverem. */}
                  <div className="alerts__scroll">
                    {shownFresh.length > 0 && (
                      <>
                        <div className="alerts__group is-new">
                          <i aria-hidden /> Novas · {shownFresh.length}
                        </div>
                        <ul className="alerts__list">
                          {shownFresh.map((p) => (
                            <PendingRow key={p.id} item={p} now={now} showTeam={manyTeams} onOpen={() => openPending(p)} />
                          ))}
                        </ul>
                      </>
                    )}
                    {shownSeen.length > 0 && (
                      <>
                        <div className="alerts__group">Já vistas · {shownSeen.length} <span>ficam aqui até se resolverem</span></div>
                        <ul className="alerts__list">
                          {shownSeen.map((p) => (
                            <PendingRow key={p.id} item={p} now={now} showTeam={manyTeams} onOpen={() => openPending(p)} />
                          ))}
                        </ul>
                      </>
                    )}
                  </div>
                </>
              )}
            </>
          ) : !enabled ? (
            <EmptyState
              icon={<BellOff />}
              title="Os avisos estão desligados"
              hint="O que espera o seu time segue em Aguardando."
              action={<Link to="/perfil#avisos" className="tp-btn tp-btn--secondary tp-btn--sm" onClick={() => setOpen(false)}>Ligar no perfil</Link>}
            />
          ) : (
            <>
              {unread > 0 && (
                <div className="alerts__tools">
                  <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" onClick={() => markAll.mutate()} disabled={markAll.isPending}>
                    <CheckCheck size={14} /> Marcar todos como lidos
                  </button>
                </div>
              )}
              {news.length === 0 ? (
                <EmptyState icon={<CheckCheck />} title="Nenhum aviso nos últimos 7 dias" hint="O que acontecer com o seu time aparece aqui." />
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
              <Settings2 size={14} /> Preferências de aviso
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

function PendingRow({ item, now, showTeam, onOpen }: { item: PendingItem; now: number; showTeam: boolean; onOpen: () => void }) {
  const waited = Math.max(0, Math.round((now - new Date(item.since).getTime()) / 60_000));
  const toDue = Math.round((new Date(item.dueAt).getTime() - now) / 60_000);
  const tone = pendingTone(item);
  const due = item.overdue ? `atrasado ${waitLabel(-toDue)}` : toDue <= 24 * 60 ? `prazo em ${waitLabel(toDue)}` : null;
  const prefixes = useCcoPrefixes();
  const body = (
    <>
      <i className={`alerts__dot is-${tone}${item.seen ? ' is-read' : ''}`} aria-hidden />
      {item.vehicleCode ? <span className="alerts__car"><CarCode code={item.vehicleCode} /></span> : <span className="alerts__car is-empty" aria-hidden />}
      <span className="alerts__body">
        <span className={`alerts__kind is-${tone}`}>
          {!item.seen && <em className="alerts__new">Nova</em>}
          {pendingKindLabel(item)}
          {showTeam && ` · ${USER_ROLE_LABELS[item.teams[0]!]}`}
          {item.escalatedAt && ' · escalado'}
        </span>
        <b>{withCarPrefix(withoutCar(item.title, item.vehicleCode, prefixes.get(item.vehicleCode ?? '')), prefixes)}</b>
        {item.detail && <span className="alerts__detail">{withCarPrefix(item.detail, prefixes)}</span>}
      </span>
      <span className="alerts__time">
        <b className={item.overdue ? 'is-pending' : undefined}>há {waitLabel(waited)}</b>
        {due && <span className={item.overdue ? 'is-pending' : undefined}>{due}</span>}
      </span>
    </>
  );
  return (
    <li className={item.seen ? 'is-seen' : 'is-new'} title={item.seen ? 'Você já abriu; continua aqui até se resolver' : undefined}>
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
  const prefixes = useCcoPrefixes();
  const body = (
    <>
      <i className={`alerts__dot is-${tone}${item.read ? ' is-read' : ''}`} aria-hidden />
      <span className="alerts__body">
        <b>{withCarPrefix(item.title, prefixes)}</b>
        <span className="alerts__detail">{withCarPrefix(item.body, prefixes)}</span>
      </span>
      <span className="alerts__time">
        <span>{ago < 1 ? 'agora' : `há ${waitLabel(ago)}`}</span>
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
