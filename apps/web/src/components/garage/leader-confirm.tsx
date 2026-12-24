import { Fragment, useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Eye, EyeOff, LockKeyhole } from 'lucide-react';
import { PIN_MAX_LENGTH, UserRole } from '@app/shared';
import type { ConfirmLeaderResponse, GarageLeader } from '@app/shared';
import { ApiError, api } from '@/lib/api-client';
import { useAuth } from '@/features/auth/use-auth';
import type { RequiredField } from '@/lib/required';
import { CONFIRM_TOO_MANY_ATTEMPTS, GARAGE_INVALIDATES, garagePost, isConfirmError } from './garage-api';

const PASS_ID = 'gp-pass';

interface Options<R> {
  /** Os outros obrigatórios do painel (o PIN entra sozinho, por último). */
  fields?: RequiredField[];
  /** A ação, já com o token de confirmação do Líder. */
  run: (confirmToken: string) => Promise<R>;
  /** Texto do aviso de sucesso (em geral, a `message` devolvida pela API). */
  success: (result: R) => string | null;
  onDone: (result: R) => void;
}

export interface LeaderConfirm {
  leader: GarageLeader | null;
  leaders: GarageLeader[];
  pickLeader: (id: string) => void;
  password: string;
  setPassword: (v: string) => void;
  /** Erro do PIN (incorreto, muitas tentativas, confirmação expirada): um aviso só, no campo. */
  passError: string | null;
  /** Erro da ação em si (regra de negócio), mostrado acima do rodapé. */
  actionError: string | null;
  /** O que falta, para o rodapé; vazio até a primeira tentativa ou a saída do campo do PIN. */
  missing: RequiredField[];
  /** Atributo do bloco obrigatório: só marca depois da primeira tentativa. */
  mark: (id: string) => { 'data-missing'?: 'true' };
  touch: () => void;
  complete: boolean;
  pending: boolean;
  submit: () => void;
}

/**
 * Confirmação com o PIN do Líder (no lugar da senha desde 19/12/2026): POST /auth/confirm
 * devolve um token curto e, com ele, a ação é enviada. Quem assina é o Líder escolhido, não
 * quem está com a sessão aberta. PIN incorreto não desfaz nada do que foi marcado: o campo é
 * limpo e volta a ter o foco. O estado ainda se chama `password` para não mexer nos painéis.
 */
export function useLeaderConfirm<R>({ fields = [], run, success, onDone }: Options<R>): LeaderConfirm {
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const list = useQuery({
    queryKey: ['garage', 'leaders'],
    queryFn: () => api.get<GarageLeader[]>('/garage/leaders'),
    staleTime: 5 * 60_000,
  });
  const leaders = list.data ?? [];

  const [leaderId, setLeaderId] = useState<string | null>(null);
  const [password, setPasswordValue] = useState('');
  const [passError, setPassError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [touched, setTouched] = useState(false);

  // Quem está logado, se for Líder; senão o primeiro da lista.
  const self: GarageLeader | null =
    user && (user.role === UserRole.MANUTENCAO || user.role === UserRole.ADMIN) ? { id: user.id, name: user.name, hasPin: user.hasPin } : null;
  const leader = leaders.find((l) => l.id === leaderId) ?? (leaderId === null ? self ?? leaders[0] ?? null : null);

  // Depois de uma ação de quem usa (último campo preenchido, troca de Líder, erro), o foco leva o PIN para a vista.
  // Ao abrir, o corpo do painel não rola (o painel B abria já rolado até o rodapé): o PIN só pega o foco se já estiver à vista.
  // Dois quadros: o aviso de erro e o rodapé já entraram na tela quando a rolagem é calculada.
  const focusPassword = (scroll = true) =>
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        if (scroll) return focusField(PASS_ID);
        const el = document.getElementById(PASS_ID);
        if (el && inView(el)) el.focus({ preventScroll: true });
      }),
    );
  // Quem usa já mexeu no painel (toque ou tecla): daí em diante o foco no PIN vem de uma ação, não da abertura.
  // A carga dos dados do painel (que também completa campos) não conta.
  const interacted = useRef(false);
  useEffect(() => {
    const mark = () => {
      interacted.current = true;
    };
    const kinds = ['pointerdown', 'click', 'keydown'] as const;
    for (const k of kinds) document.addEventListener(k, mark, true);
    return () => {
      for (const k of kinds) document.removeEventListener(k, mark, true);
    };
  }, []);

  const mutation = useMutation({
    meta: { success: (data: unknown) => success(data as R), silentError: true },
    mutationFn: async () => {
      const confirmed = await garagePost<ConfirmLeaderResponse>('/auth/confirm', { userId: leader?.id, pin: password }).catch((err: unknown) => {
        // O limite geral de requisições responde sem o código da confirmação: vale o mesmo aviso, no campo.
        const body = err instanceof ApiError ? err.body : null;
        if (body && body.statusCode === 429 && !String(body.code).startsWith('CONFIRM_')) {
          throw new ApiError({ ...body, code: CONFIRM_TOO_MANY_ATTEMPTS, message: 'Muitas tentativas. Aguarde alguns minutos.' });
        }
        throw err;
      });
      return run(confirmed.token);
    },
    onSuccess: (result) => {
      // As consultas do próprio painel (conferência do L, sugestões de peça) não são refeitas:
      // ele fecha em seguida, e a ficha já liberada recusaria a conferência.
      for (const key of GARAGE_INVALIDATES)
        void queryClient.invalidateQueries({
          queryKey: [key],
          predicate: (q) => q.queryKey[1] !== 'release-check' && q.queryKey[1] !== 'part-suggestions',
        });
      onDone(result);
    },
    onError: (err) => {
      const message = err instanceof ApiError ? err.message : 'Não foi possível concluir a ação. Tente novamente.';
      setPasswordValue('');
      if (isConfirmError(err)) {
        setPassError(message);
        setActionError(null);
      } else {
        setActionError(message);
        // A ação pode ter mudado a ficha pela metade (ou outra pessoa mudou antes): a tela relê.
        for (const key of GARAGE_INVALIDATES) void queryClient.invalidateQueries({ queryKey: [key] });
      }
      focusPassword();
    },
  });

  const others = fields.filter((f) => !f.ok);
  const all: RequiredField[] = [
    ...fields,
    ...(leader ? [] : [{ id: 'gp-leader', label: 'Líder', ok: false }]),
    { id: PASS_ID, label: 'PIN do Líder', ok: password.length > 0 },
  ];
  const complete = all.every((f) => f.ok);

  // Foco na senha quando só ela falta: ao abrir e quando o último campo é preenchido.
  const othersOk = others.length === 0 && !!leader;
  useEffect(() => {
    if (othersOk) focusPassword(interacted.current);
  }, [othersOk]);

  // Com o erro do PIN no campo, o rodapé não repete "Falta preencher: PIN do Líder".
  const missing = touched ? all.filter((f) => !f.ok && !(f.id === PASS_ID && passError)) : [];

  return {
    leader,
    leaders,
    pickLeader: (id) => {
      setLeaderId(id);
      setPassError(null);
      setPasswordValue('');
      focusPassword();
    },
    password,
    setPassword: (v) => {
      // Só números, no máximo o tamanho do PIN.
      v = v.replace(/\D/g, '').slice(0, PIN_MAX_LENGTH);
      setPasswordValue(v);
      if (v) {
        setPassError(null);
        setActionError(null);
      }
    },
    passError,
    actionError,
    missing,
    mark: (id) => (touched && all.some((f) => f.id === id && !f.ok) && !(id === PASS_ID && passError) ? { 'data-missing': 'true' } : {}),
    touch: () => setTouched(true),
    complete,
    pending: mutation.isPending,
    submit: () => {
      setTouched(true);
      if (!complete || mutation.isPending) {
        const first = all.find((f) => !f.ok);
        if (first) focusField(first.id);
        return;
      }
      setPassError(null);
      setActionError(null);
      mutation.mutate();
    },
  };
}

/** O campo inteiro dentro da parte visível do corpo do painel (que rola) e da janela. */
function inView(el: HTMLElement) {
  const r = el.getBoundingClientRect();
  const body = el.closest('.tp-modal__body')?.getBoundingClientRect();
  const top = Math.max(0, body?.top ?? 0);
  const bottom = Math.min(window.innerHeight, body?.bottom ?? window.innerHeight);
  return r.top >= top && r.bottom <= bottom;
}

function focusField(id: string) {
  const el = document.getElementById(id);
  if (!el) return;
  el.scrollIntoView({ block: 'center', behavior: 'smooth' });
  el.focus({ preventScroll: true });
}

/** Bloco comum dos painéis: "Líder: fulano · Alterar" e o campo "PIN do Líder". */
export function LeaderConfirmBlock({ c }: { c: LeaderConfirm }) {
  const [choosing, setChoosing] = useState(false);
  const [show, setShow] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const canChange = c.leaders.length > 1 || (c.leaders.length === 1 && c.leaders[0]?.id !== c.leader?.id);

  return (
    <div className="gp-confirm">
      {c.actionError && (
        <p className="gp-alert" role="alert">
          {c.actionError}
        </p>
      )}

      <div className="gp-leader" id="gp-leader" tabIndex={-1} {...c.mark('gp-leader')}>
        <div className="gp-row__txt">
          <p className="gp-row__k">Líder</p>
          <p className="gp-row__v">{c.leader?.name ?? 'Escolha quem confirma'}</p>
        </div>
        {canChange && !choosing && (
          <button type="button" className="tp-btn tp-btn--ghost gp-alt" onClick={() => setChoosing(true)}>
            Alterar
          </button>
        )}
        {choosing && (
          <div className="tp-segmented tp-segmented--neutral gp-seg gp-seg--grid" role="radiogroup" aria-label="Líder que confirma">
            {c.leaders.map((l) => (
              <button
                key={l.id}
                type="button"
                role="radio"
                aria-checked={l.id === c.leader?.id}
                className={`tp-segmented__item${l.id === c.leader?.id ? ' is-active' : ''}`}
                onClick={() => {
                  c.pickLeader(l.id);
                  setChoosing(false);
                }}
              >
                {l.name}
              </button>
            ))}
          </div>
        )}
      </div>

      <div className="tp-field gp-pass" data-error={c.passError ? 'true' : undefined} {...c.mark(PASS_ID)}>
        <label className="tp-label gp-label" htmlFor={PASS_ID}>
          PIN do Líder
        </label>
        <div className="gp-pass__control">
          <LockKeyhole size={20} className="gp-pass__icon" aria-hidden />
          <input
            ref={inputRef}
            id={PASS_ID}
            // PIN nunca é campo de senha: o navegador oferecia "Atualizar senha?" e guardava o PIN
            // como a senha da conta. Texto mascarado pelo CSS, sem nada para o gerenciador salvar.
            className={`tp-input tp-input--touch${show ? '' : ' is-masked'}`}
            type="text"
            data-lpignore="true"
            data-1p-ignore
            inputMode="numeric"
            maxLength={PIN_MAX_LENGTH}
            autoComplete="off"
            value={c.password}
            readOnly={c.pending}
            aria-invalid={c.passError ? true : undefined}
            aria-describedby="gp-pass-help"
            onChange={(e) => c.setPassword(e.target.value)}
            onBlur={(e) => {
              // Sair do campo vazio para outro controle conta como tentativa; ir para o olho ou
              // trocar o Líder, não. O foco que o próprio painel move ao abrir (para o diálogo)
              // também não conta: o painel nunca abre já em vermelho.
              const next = e.relatedTarget as HTMLElement | null;
              const moved = !!next && !next.classList.contains('gp-modal') && !next.closest('.gp-confirm');
              if (!c.password && !c.passError && moved) c.touch();
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                c.submit();
              }
            }}
          />
          <button type="button" className="gp-pass__eye" onClick={() => setShow((s) => !s)} aria-label={show ? 'Ocultar PIN' : 'Mostrar PIN'}>
            {show ? <EyeOff size={20} /> : <Eye size={20} />}
          </button>
        </div>
        {c.passError ? (
          <p id="gp-pass-help" className="gp-pass__error" role="alert">
            {c.passError}
          </p>
        ) : c.leader && !c.leader.hasPin ? (
          <p id="gp-pass-help" className="gp-pass__error" role="alert">
            {c.leader.name} ainda não cadastrou o PIN. Ele cadastra em Minha conta, no item PIN de confirmação.
          </p>
        ) : (
          <p id="gp-pass-help" className="gp-hint">
            A ação fica registrada no nome do Líder.
          </p>
        )}
      </div>
    </div>
  );
}

/** Rodapé dos painéis: o que falta (só depois da primeira tentativa), Cancelar e o botão principal. */
export function ConfirmFooter({ c, label, onCancel }: { c: LeaderConfirm; label: string; onCancel: () => void }) {
  return (
    <>
      {c.missing.length > 0 && (
        <p className="tp-missing" role="status">
          <span>Falta preencher:</span>{' '}
          {c.missing.map((f, i) => (
            <Fragment key={f.id}>
              {i > 0 && ', '}
              <button type="button" className="tp-missing__link" onClick={() => focusField(f.id)}>
                {f.label}
              </button>
            </Fragment>
          ))}
        </p>
      )}
      <button type="button" className="tp-btn tp-btn--ghost tp-btn--touch gp-foot__cancel" onClick={onCancel} disabled={c.pending}>
        Cancelar
      </button>
      {/* aria-disabled em vez de disabled: o toque no botão apagado mostra o que falta preencher. */}
      <button
        type="button"
        className="tp-btn tp-btn--primary tp-btn--touch gp-foot__main"
        aria-disabled={!c.complete || c.pending}
        onClick={c.submit}
      >
        {c.pending ? 'Confirmando' : label}
      </button>
    </>
  );
}
