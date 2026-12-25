import { useState, type FormEvent, type ReactNode } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { ArrowLeft, CheckCircle2, Eye, EyeOff, LockKeyhole, Mail, ShieldCheck } from 'lucide-react';
import { forgotPasswordSchema, resetPasswordSchema } from '@app/shared';
import { ApiError, api } from '@/lib/api-client';
import { brand } from '@/brand/brand';
import { BrandMark } from '@/brand/brand-logo';
import { LoginArt } from '@/components/brand/login-art';
import { MissingHint } from '@/components/ui/missing-hint';
import { useRequired } from '@/lib/required';

/**
 * Recuperação de senha no mesmo molde do login: o painel da garagem à esquerda,
 * agora dizendo o caminho daquela tela, e o cartão do login à direita, com o
 * símbolo, o título centrado e "Voltar ao login" como link no lugar de
 * "Esqueci minha senha".
 *
 * "Esqueci" nunca diz se o e-mail existe. Sem SMTP no servidor, o caminho é
 * o administrador gerar o link em Cadastros › Usuários — a tela avisa isso.
 */
export function ForgotPasswordPage() {
  const [email, setEmail] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState(false);
  const [pending, setPending] = useState(false);
  const req = useRequired([{ id: 'forgot-email', label: 'E-mail', ok: email.trim().length > 0 }]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    const parsed = forgotPasswordSchema.safeParse({ email });
    if (!parsed.success) return setError(parsed.error.issues[0]?.message ?? 'E-mail inválido');
    setError(null);
    setPending(true);
    try {
      await api.post('/auth/forgot-password', parsed.data, { skipAuth: true });
      setSent(true);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Não foi possível enviar. Tente novamente.');
    } finally {
      setPending(false);
    }
  }

  return (
    <PasswordShell
      headline="Recupere o acesso pelo seu e-mail."
      copy="Solicite o link aqui, abra o e-mail da sua conta e defina a nova senha. Se o e-mail não chegar, fale com o administrador do sistema."
    >
      {sent ? (
        <div className="login__card">
          <Done title="Verifique seu e-mail">
            <p className="tp-muted">
              Se <b>{email}</b> tiver uma conta ativa, o link para definir uma nova senha chega em instantes e vale por 1 hora.
            </p>
            <p className="tp-muted">Não chegou? O administrador do sistema pode gerar o link para você em <i>Cadastros › Usuários</i>.</p>
          </Done>
          <BackToLogin />
          <Restricted />
        </div>
      ) : (
        <form className="login__card" onSubmit={submit} noValidate>
          <Intro title="Esqueci minha senha" busy={pending}>Informe o e-mail da sua conta. Enviamos um link para definir uma nova senha.</Intro>
          <div className="tp-field" {...req.mark('forgot-email')}>
            <label className="tp-label" htmlFor="forgot-email">E-mail</label>
            <div className="login__control">
              <Mail size={17} className="login__control-icon" aria-hidden />
              <input
                id="forgot-email"
                className="tp-input tp-input--touch"
                type="email"
                autoComplete="email"
                placeholder={brand.emailExample}
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                autoFocus
              />
            </div>
          </div>
          {error && <div className="tp-alert tp-alert--danger">{error}</div>}
          {/* No grid do cartão o order: -1 do aviso o levaria ao topo: o invólucro o segura acima do botão. */}
          {!req.complete && <div><MissingHint req={req} /></div>}
          <button type="submit" className="tp-btn tp-btn--primary tp-btn--touch login__submit" disabled={!req.complete || pending}>{pending ? 'Enviando' : 'Enviar link'}</button>
          <BackToLogin />
          <Restricted />
        </form>
      )}
    </PasswordShell>
  );
}

export function ResetPasswordPage() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const token = params.get('token') ?? '';
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirm, setShowConfirm] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const [pending, setPending] = useState(false);
  const req = useRequired([
    { id: 'reset-password', label: 'Nova senha', ok: password.trim().length > 0 },
    { id: 'reset-confirm', label: 'Confirmar nova senha', ok: confirm.trim().length > 0 },
  ]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (password !== confirm) return setError('A confirmação não confere com a nova senha.');
    const parsed = resetPasswordSchema.safeParse({ token, newPassword: password });
    if (!parsed.success) return setError(parsed.error.issues[0]?.message ?? 'Confira os campos e tente novamente.');
    setError(null);
    setPending(true);
    try {
      await api.post('/auth/reset-password', parsed.data, { skipAuth: true });
      setDone(true);
      window.setTimeout(() => navigate('/login', { replace: true }), 2500);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Não foi possível redefinir a senha. Tente novamente.');
    } finally {
      setPending(false);
    }
  }

  /** Um olho por campo: o de Nova senha não revela a confirmação, como no Primeiro acesso. */
  const eye = (shown: boolean, toggle: () => void) => (
    <button type="button" className="login__eye" onClick={toggle} aria-label={shown ? 'Ocultar senha' : 'Mostrar senha'} title={shown ? 'Ocultar senha' : 'Mostrar senha'}>
      {shown ? <EyeOff size={18} /> : <Eye size={18} />}
    </button>
  );

  return (
    <PasswordShell
      headline={done ? 'Senha nova salva.' : !token ? 'Solicite um link novo pelo seu e-mail.' : 'Defina a nova senha da sua conta.'}
      copy={
        done
          ? 'Entre pelo login com a nova senha. As outras sessões abertas foram encerradas.'
          : !token
            ? 'O link que chega no e-mail vale por 1 hora e serve uma vez só. Se ele não chegar, fale com o administrador do sistema.'
            : 'Escolha uma senha com pelo menos 8 caracteres. Ao salvar, as outras sessões abertas são encerradas e você entra de novo pelo login.'
      }
    >
      {done ? (
        <div className="login__card">
          <Done title="Senha redefinida">
            <p className="tp-muted">Entre com a nova senha. Suas outras sessões foram encerradas.</p>
          </Done>
          <Link to="/login" className="tp-btn tp-btn--primary tp-btn--touch login__submit">Ir para o login</Link>
        </div>
      ) : !token ? (
        <div className="login__card">
          <Intro title="Link inválido">Este link está sem o código de redefinição. Solicite outro.</Intro>
          <Link to="/esqueci-senha" className="tp-btn tp-btn--primary tp-btn--touch login__submit">Solicitar novo link</Link>
          <BackToLogin />
          <Restricted />
        </div>
      ) : (
        <form className="login__card" onSubmit={submit} noValidate>
          <Intro title="Definir nova senha" busy={pending}>No mínimo 8 caracteres.</Intro>
          <div className="tp-field" {...req.mark('reset-password')}>
            <label className="tp-label" htmlFor="reset-password">Nova senha</label>
            <div className="login__control login__control--password">
              <LockKeyhole size={17} className="login__control-icon" aria-hidden />
              <input
                id="reset-password"
                className="tp-input tp-input--touch"
                type={showPassword ? 'text' : 'password'}
                autoComplete="new-password"
                placeholder="Digite a nova senha"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoFocus
              />
              {eye(showPassword, () => setShowPassword((v) => !v))}
            </div>
          </div>
          <div className="tp-field" {...req.mark('reset-confirm')}>
            <label className="tp-label" htmlFor="reset-confirm">Confirmar nova senha</label>
            <div className="login__control login__control--password">
              <LockKeyhole size={17} className="login__control-icon" aria-hidden />
              <input
                id="reset-confirm"
                className="tp-input tp-input--touch"
                type={showConfirm ? 'text' : 'password'}
                autoComplete="new-password"
                placeholder="Repita a nova senha"
                value={confirm}
                onChange={(e) => setConfirm(e.target.value)}
              />
              {eye(showConfirm, () => setShowConfirm((v) => !v))}
            </div>
          </div>
          {error && <div className="tp-alert tp-alert--danger">{error}</div>}
          {!req.complete && <div><MissingHint req={req} /></div>}
          <button type="submit" className="tp-btn tp-btn--primary tp-btn--touch login__submit" disabled={!req.complete || pending}>{pending ? 'Salvando' : 'Salvar nova senha'}</button>
          <BackToLogin />
          <Restricted />
        </form>
      )}
    </PasswordShell>
  );
}

/** O mesmo chão do login: painel da garagem com o texto da tela e o cartão à direita. */
function PasswordShell({ headline, copy, children }: { headline: string; copy: string; children: ReactNode }) {
  return (
    <div className="login">
      <LoginArt headline={headline} copy={copy} />
      <section className="login__form-col">
        {children}
        <p className="login__foot tp-muted">{brand.footer}</p>
      </section>
    </div>
  );
}

/** Topo do cartão igual ao do login: a moeda da marca, o título e a frase centrados. */
function Intro({ title, busy = false, children }: { title: string; busy?: boolean; children: ReactNode }) {
  return (
    <div className="login__intro">
      <span className={`login__coin${busy ? ' is-busy' : ''}`} aria-hidden>
        <BrandMark size={30} />
      </span>
      <h1 className="login__title">{title}</h1>
      <p className="tp-muted">{children}</p>
    </div>
  );
}

/** Confirmação: o selo verde no lugar da moeda, com o mesmo alinhamento centrado. */
function Done({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="fa__done" role="status">
      <span className="fa__done-icon"><CheckCircle2 size={34} aria-hidden /></span>
      <h1 className="login__title">{title}</h1>
      {children}
    </div>
  );
}

function BackToLogin() {
  return (
    <Link to="/login" className="login__forgot login__back-link">
      <ArrowLeft size={16} aria-hidden />
      <span>Voltar ao login</span>
    </Link>
  );
}

function Restricted() {
  return (
    <div className="login__restricted">
      <p className="login__help">
        <ShieldCheck size={15} aria-hidden />
        Acesso restrito a colaboradores autorizados
      </p>
      <small>Precisa de conta? Fale com o administrador do sistema.</small>
    </div>
  );
}
