import { useEffect, useState } from 'react';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { ArrowRight, Eye, EyeOff, LockKeyhole, Mail, ShieldCheck, TimerOff } from 'lucide-react';
import { loginSchema, type LoginInput } from '@app/shared';
import { ApiError } from '@/lib/api-client';
import { useAuth } from '@/features/auth/use-auth';
import { TransppassMark } from '@/components/brand/transppass-logo';
import { LoginArt } from '@/components/brand/login-art';
import { MissingHint } from '@/components/ui/missing-hint';
import { useRequired } from '@/lib/required';

/**
 * Login — a única tela sem o shell.
 *
 * À esquerda, a imagem da marca: a fila de carros da Transppass no pátio ao
 * entardecer, de frente, com o da frente dando farol alto, e o símbolo como
 * marca d'água.
 * À direita, o formulário, sempre. No celular a imagem vira uma faixa curta
 * no topo e o formulário toma a tela.
 */
/** Campo preenchido pelo navegador (senha salva), mesmo antes de a página ler o valor. */
function isAutofilled(el: Element | null): boolean {
  if (!el) return false;
  for (const selector of [':autofill', ':-webkit-autofill']) {
    try {
      if (el.matches(selector)) return true;
    } catch {
      /* navegador sem esse seletor */
    }
  }
  return false;
}

export function LoginPage() {
  const { login } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const state = (location.state ?? {}) as { from?: { pathname?: string; search?: string }; expired?: boolean };
  // Depois de entrar, volta para a tela de onde a sessao caiu.
  const returnTo = state.from?.pathname && state.from.pathname !== '/login' ? `${state.from.pathname}${state.from.search ?? ''}` : '/';
  const [formError, setFormError] = useState<string | null>(null);
  const [showPassword, setShowPassword] = useState(false);

  const {
    register,
    handleSubmit,
    watch,
    formState: { errors, isSubmitting },
  } = useForm<LoginInput>({ resolver: zodResolver(loginSchema) });

  // O navegador preenche e-mail e senha salvos sem avisar a página até a primeira interação:
  // campo preenchido por ele conta como preenchido, para o botão Entrar não ficar apagado.
  const [autofilled, setAutofilled] = useState<Record<string, boolean>>({});
  useEffect(() => {
    const ids = ['login-email', 'login-password'];
    const check = () =>
      setAutofilled((prev) => {
        const next = Object.fromEntries(ids.map((id) => [id, isAutofilled(document.getElementById(id))]));
        return ids.some((id) => next[id] !== Boolean(prev[id])) ? next : prev;
      });
    const timer = setInterval(check, 150);
    const stop = setTimeout(() => clearInterval(timer), 3000);
    return () => {
      clearInterval(timer);
      clearTimeout(stop);
    };
  }, []);

  const req = useRequired([
    { id: 'login-email', label: 'E-mail', ok: !!watch('email')?.trim() || Boolean(autofilled['login-email']) },
    { id: 'login-password', label: 'Senha', ok: !!watch('password')?.trim() || Boolean(autofilled['login-password']) },
  ]);

  const onSubmit = handleSubmit(async (values) => {
    setFormError(null);
    try {
      await login(values);
      navigate(returnTo, { replace: true });
    } catch (err) {
      // Resposta fora do esperado (ex.: a API reiniciando no meio da entrada): diz o que fazer, sem jargão.
      setFormError(err instanceof ApiError ? err.message : 'O servidor não concluiu a entrada. Tente de novo em instantes; se continuar, fale com o administrador do sistema.');
    }
  });

  return (
    <div className="login">
      <LoginArt />

      <section className="login__form-col">
        <form className="login__card" onSubmit={onSubmit} noValidate>
          <div className="login__intro">
            <span className={`login__coin${isSubmitting ? ' is-busy' : ''}`} aria-hidden>
              <TransppassMark size={30} />
            </span>
            <h1 className="login__title">Acessar o Módulo PCM</h1>
            <p className="tp-muted">Entre com o e-mail e a senha da sua conta.</p>
          </div>

          <div className="tp-field" {...req.mark('login-email')}>
            <label className="tp-label" htmlFor="login-email">
              E-mail
            </label>
            <div className="login__control">
              <Mail size={17} className="login__control-icon" aria-hidden />
              <input
                id="login-email"
                className="tp-input tp-input--touch"
                type="email"
                autoComplete="email"
                placeholder="nome@transppass.com.br"
                aria-invalid={errors.email ? 'true' : undefined}
                {...register('email')}
              />
            </div>
            {errors.email && <span className="tp-error">{errors.email.message}</span>}
          </div>

          <div className="tp-field" {...req.mark('login-password')}>
            <label className="tp-label" htmlFor="login-password">
              Senha
            </label>
            <div className="login__control login__control--password">
              <LockKeyhole size={17} className="login__control-icon" aria-hidden />
              <input
                id="login-password"
                className="tp-input tp-input--touch"
                type={showPassword ? 'text' : 'password'}
                autoComplete="current-password"
                placeholder="Digite sua senha"
                aria-invalid={errors.password ? 'true' : undefined}
                {...register('password')}
              />
              <button
                type="button"
                className="login__eye"
                onClick={() => setShowPassword((v) => !v)}
                aria-label={showPassword ? 'Ocultar senha' : 'Mostrar senha'}
                title={showPassword ? 'Ocultar senha' : 'Mostrar senha'}
              >
                {showPassword ? <EyeOff size={18} /> : <Eye size={18} />}
              </button>
            </div>
            {errors.password && <span className="tp-error">{errors.password.message}</span>}
          </div>

          {state.expired && !formError && (
            <div className="tp-alert tp-alert--warning login__notice" role="status">
              <TimerOff size={16} aria-hidden />
              <span>Sua sessão expirou. Entre de novo para continuar de onde parou.</span>
            </div>
          )}
          {formError && <div className="tp-alert tp-alert--danger">{formError}</div>}

          {/* No grid do cartão o order: -1 do aviso o levaria ao topo: o invólucro o segura acima do botão. */}
          {!req.complete && <div><MissingHint req={req} /></div>}
          <button type="submit" className="tp-btn tp-btn--primary tp-btn--touch login__submit" disabled={!req.complete || isSubmitting}>
            {isSubmitting ? 'Entrando…' : 'Entrar'}
            {!isSubmitting && <ArrowRight size={18} aria-hidden />}
          </button>

          <Link to="/esqueci-senha" className="login__forgot">Esqueci minha senha</Link>

          <div className="login__restricted">
            <p className="login__help">
              <ShieldCheck size={15} aria-hidden />
              Acesso restrito a colaboradores autorizados
            </p>
            <small>Precisa de conta? Fale com o administrador do sistema.</small>
          </div>
        </form>

        <p className="login__foot tp-muted">Transppass · Transporte de Passageiros · São Paulo</p>
      </section>
    </div>
  );
}
