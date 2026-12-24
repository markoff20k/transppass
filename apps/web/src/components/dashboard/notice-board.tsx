import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { ArrowRight, List } from 'lucide-react';
import { keepPreviousData, useMutation, useQuery } from '@tanstack/react-query';
import type { DashboardNotice, DashboardNotices, NoticeSeverity, PublicUser, UpdatePreferencesInput } from '@app/shared';
import { api } from '@/lib/api-client';
import { formatRelative } from '@/lib/format';
import { useI18n } from '@/i18n/i18n.context';
import { useAuth } from '@/features/auth/use-auth';
import { Modal } from '@/components/ui/modal';
import { useUiState } from '@/features/auth/use-ui-pref';

/** Velocidade do letreiro, em pixels por segundo. */
const SPEED = 64;

/** Avisos que seguem vermelhos mesmo no crítico: carro quebrado na rua e falha de segurança. */
const RED_KINDS: ReadonlySet<DashboardNotice['kind']> = new Set(['rescue', 'safety']);

type NoticeTone = NoticeSeverity | 'pending';

/**
 * Cor do aviso na tela: o crítico que é só atraso (OS ou peça atrasada, triagem
 * parada, preventiva vencida) vira roxo, "precisa de ação"; o vermelho fica para
 * o que é perigo de fato.
 */
function noticeTone(n: DashboardNotice): NoticeTone {
  return n.severity === 'critical' && !RED_KINDS.has(n.kind) ? 'pending' : n.severity;
}

/** Sem aviso, a fita abre com "Tudo em dia" antes das condições da rua. */
const CLEAR_ITEM = (title: string, text: string): DashboardNotice => ({
  id: 'clear',
  severity: 'good',
  kind: 'garage',
  area: title,
  title: text,
  text,
  to: null,
  at: null,
  vehicleCode: null,
});

// O letreiro é o retrato do agora (PAM a caminho, no local, triagem esperando): busca de 15 em 15 s
// e de novo ao voltar para a aba, em vez de ficar com o "há 0 min" do último minuto.
const noticesQuery = {
  queryKey: ['dashboard', 'notices'],
  queryFn: () => api.get<DashboardNotices>('/dashboard/notices'),
  refetchInterval: 15_000,
  refetchOnWindowFocus: true,
  staleTime: 10_000,
  placeholderData: keepPreviousData,
} as const;

/** O letreiro está ligado para esta pessoa? Preferência da conta, ligada por padrão. */
function useTickerOn(): boolean {
  const { user } = useAuth();
  return user?.preferences.ticker !== false;
}

/**
 * Chave liga/desliga do letreiro, no cabeçalho do Dashboard. A escolha vai
 * para as preferências da conta: desligou, fica desligado em qualquer
 * navegador até ligar de novo. A chave vira na hora e volta se o servidor
 * recusar.
 */
export function TickerSwitch() {
  const { t } = useI18n();
  const { user, updateUser } = useAuth();
  const on = useTickerOn();
  const save = useMutation({
    mutationFn: (input: UpdatePreferencesInput) => api.patch<PublicUser>('/users/me/preferences', input),
    onMutate: (input) => {
      if (user) updateUser({ ...user, preferences: { ...user.preferences, ...input } });
      return user;
    },
    onSuccess: (saved) => updateUser(saved),
    onError: (_e, _input, previous) => {
      if (previous) updateUser(previous);
    },
  });
  if (!user) return null;
  return (
    <label className="ticker-switch" title={t.dash.notices.switchHint}>
      <span>{t.dash.notices.title}</span>
      <button
        type="button"
        role="switch"
        aria-checked={on}
        className={`tp-switch tp-switch--sm${on ? ' is-on' : ''}`}
        disabled={save.isPending}
        onClick={() => save.mutate({ ticker: !on })}
      >
        <i className="tp-switch__knob" />
      </button>
    </label>
  );
}

/**
 * Letreiro de avisos — uma linha só no topo do Dashboard, como o painel de
 * destino de um ônibus. À esquerda, a lanterna na cor do pior aviso e a
 * contagem; no meio, os avisos passando da direita para a esquerda, cada um
 * levando para a tela onde se resolve. Parar o mouse em cima segura o texto.
 * Sem aviso nenhum, o letreiro fica parado em "Tudo em dia". Desligado pela
 * chave do cabeçalho, não aparece.
 */
export function NoticeBoard() {
  const { t } = useI18n();
  const on = useTickerOn();
  const query = useQuery({ ...noticesQuery, enabled: on });
  const [all, setAll] = useState(false);

  if (!on) return null;
  if (query.isPending && !query.data) return <TickerSkeleton />;
  if (!query.data) return null;

  const all_ = query.data.items;
  // Chuva e trânsito correm na fita, mas não contam como aviso nem mudam a cor da lanterna.
  const items = all_.filter((i) => i.kind !== 'street');
  const street = all_.filter((i) => i.kind === 'street');
  const tone: NoticeTone | 'clear' = items.some((i) => noticeTone(i) === 'critical')
    ? 'critical'
    : items.some((i) => noticeTone(i) === 'pending')
      ? 'pending'
    : items.some((i) => i.severity === 'warning')
      ? 'warning'
      : items.length
        ? 'info'
        : 'clear';
  const meta = t.dash.notices.updated.replace('{t}', formatRelative(query.data.generatedAt));

  return (
    <section className={`ticker ticker--${tone} dash-glass`} aria-label={t.dash.notices.title}>
      <button type="button" className="ticker__cap ticker__cap--btn" onClick={() => setAll(true)} disabled={all_.length === 0} title="Ver todos os avisos">
        <i className="ticker__beacon" aria-hidden />
        <span className="ticker__label">{t.dash.notices.title}</span>
        {items.length > 0 && <b className="ticker__count">{items.length}</b>}
      </button>
      {items.length === 0 && street.length === 0 ? (
        <div className="ticker__view ticker__view--still">
          <span className="ticker__clear">
            <b>{t.dash.notices.clear}</b> {t.dash.notices.clearText}
          </span>
        </div>
      ) : (
        <Reel items={items.length ? [...items, ...street] : [CLEAR_ITEM(t.dash.notices.clear, t.dash.notices.clearText), ...street]} />
      )}
      {all_.length > 0 && (
        <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm ticker__all" onClick={() => setAll(true)}>
          <List size={14} aria-hidden /> Ver todos
        </button>
      )}
      <span className="ticker__meta">{meta}</span>
      <AllNotices open={all} items={all_} meta={meta} onClose={() => setAll(false)} />
    </section>
  );
}

const GROUPS: { severity: NoticeTone; title: string }[] = [
  { severity: 'critical', title: 'Críticos' },
  { severity: 'pending', title: 'Para agir' },
  { severity: 'warning', title: 'Em atenção' },
  { severity: 'info', title: 'Informação' },
  { severity: 'good', title: 'Boas notícias' },
];

/**
 * Todos os avisos de uma vez, parados, do mais grave ao mais leve: o letreiro corre e
 * corta o texto; aqui cada aviso aparece inteiro, com o detalhe e o atalho para resolver.
 */
function AllNotices({ open, items, meta, onClose }: { open: boolean; items: DashboardNotice[]; meta: string; onClose: () => void }) {
  const navigate = useNavigate();
  // Filtro por área (CCO, Oficina, Limpeza…), salvo na conta; área que sumiu da lista volta a "Todas".
  const [savedArea, setArea] = useUiState<string>('dash.notices.area', '');
  const areas = [...new Set(items.map((i) => i.area))].sort((a, b) => a.localeCompare(b, 'pt-BR'));
  const area = areas.includes(savedArea) ? savedArea : '';
  const shown = area ? items.filter((i) => i.area === area) : items;
  // A mesma contagem da lanterna: chuva e trânsito aparecem na lista, mas não são aviso.
  const alerts = items.filter((i) => i.kind !== 'street').length;
  // O "Todas" conta a lista inteira: o subtítulo diz quantos são da rua, para as contas fecharem.
  const street = items.length - alerts;
  const go = (to: string) => {
    onClose();
    navigate(to);
  };
  return (
    <Modal open={open} onClose={onClose} title="Avisos" description={`${alerts} ${alerts === 1 ? 'aviso' : 'avisos'}${street ? ` + ${street} da rua` : ''} · ${meta}`} width={760} className="notices-all">
      {areas.length > 1 && (
        <div className="tp-segmented notices-all__filter" role="radiogroup" aria-label="Filtrar por área">
          <button type="button" role="radio" aria-checked={area === ''} className={`tp-segmented__item${area === '' ? ' is-active' : ''}`} onClick={() => setArea('')}>
            Todas · {items.length}
          </button>
          {areas.map((a) => (
            <button key={a} type="button" role="radio" aria-checked={area === a} className={`tp-segmented__item${area === a ? ' is-active' : ''}`} onClick={() => setArea(a)}>
              {a} · {items.filter((i) => i.area === a).length}
            </button>
          ))}
        </div>
      )}
      <div className="notices-all__groups">
        {GROUPS.map((g) => {
          const list = shown.filter((i) => noticeTone(i) === g.severity);
          if (list.length === 0) return null;
          return (
            <section key={g.severity} className={`notices-all__group is-${g.severity}`}>
              <h4 className="notices-all__head">
                <i aria-hidden /> {g.title} <span>{list.length}</span>
              </h4>
              <ul className="notices-all__list">
                {list.map((n) => (
                  <li key={n.id} className="notices-all__item">
                    <div className="notices-all__body">
                      <b>{n.title}</b>
                      <span className="notices-all__text">{n.text}</span>
                      {/* Área e tempo numa linha só de metadado; com o filtro numa área, ela não se repete em cada aviso. */}
                      {(!area || n.at) && (
                        <span className="notices-all__meta">
                          {!area && <span className="notices-all__area">{n.area}</span>}
                          {n.at && <span className="notices-all__time">{formatRelative(n.at)}</span>}
                        </span>
                      )}
                    </div>
                    {n.to && (
                      <button type="button" className="tp-btn tp-btn--secondary tp-btn--sm" onClick={() => go(n.to!)}>
                        Abrir <ArrowRight size={14} aria-hidden />
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            </section>
          );
        })}
      </div>
    </Modal>
  );
}

/**
 * A fita que roda. O conteúdo é duplicado para a volta não ter emenda; a
 * duração sai da largura real do texto, para a velocidade ser a mesma com
 * dois ou vinte avisos. Com "reduzir movimento" no sistema, a fita para e
 * rola com o dedo ou a roda do mouse.
 */
function Reel({ items }: { items: DashboardNotice[] }) {
  const viewRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const [duration, setDuration] = useState(40);
  const [viewWidth, setViewWidth] = useState(0);

  useEffect(() => {
    const view = viewRef.current;
    const list = listRef.current;
    if (!view || !list) return;
    const measure = () => {
      const w = Math.max(list.scrollWidth, view.clientWidth);
      setViewWidth(view.clientWidth);
      setDuration(Math.max(18, Math.round(w / SPEED)));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(view);
    ro.observe(list);
    return () => ro.disconnect();
  }, [items]);

  // Os itens da fita em movimento ficam fora do Tab (o clique segue igual): pelo teclado,
  // a lanterna e "Ver todos" abrem a lista inteira, parada.
  const list = (hidden: boolean) => (
    <ul ref={hidden ? undefined : listRef} className="ticker__list" aria-hidden={hidden || undefined} style={{ minWidth: viewWidth || undefined }}>
      {items.map((n) => (
        <li key={n.id} className={`ticker__item ticker__item--${noticeTone(n)}`}>
          <Link to={n.to ?? '/indicadores'} className="ticker__link" tabIndex={-1} title={n.text}>
            <i className="ticker__dot" aria-hidden />
            <b className="ticker__area">[{n.area}]</b>
            <span className="ticker__text">{n.title}</span>
          </Link>
        </li>
      ))}
    </ul>
  );

  return (
    <div ref={viewRef} className="ticker__view">
      <div className="ticker__track" style={{ animationDuration: `${duration}s` }}>
        {list(false)}
        {list(true)}
      </div>
    </div>
  );
}

function TickerSkeleton() {
  const { t } = useI18n();
  return (
    <section className="ticker ticker--skeleton dash-glass" aria-busy="true" aria-label={t.dash.notices.title}>
      <div className="ticker__cap">
        <i className="ticker__beacon" aria-hidden />
        <span className="ticker__label">{t.dash.notices.title}</span>
      </div>
      <div className="ticker__view ticker__view--still">
        <span className="skeleton ticker__sk" />
      </div>
    </section>
  );
}
