import { useEffect, useState, type MutableRefObject, type ReactNode } from 'react';
import { Capacitor } from '@capacitor/core';
import { AlertTriangle, ChevronRight, Plus, ServerOff, Settings as Gear, WifiOff } from 'lucide-react';
import { isWeakPin, PIN_MAX_LENGTH, PIN_MIN_LENGTH, type AuthResponse, type FuelDeviceKey, type PublicUser } from '@app/shared';
import { ApiError, call, currentServer, type Tokens } from '../lib/api';
import { explain, LINK_TEXT, type Failure as LinkFailure, type LastCall } from '../lib/link';
import { sealSecret } from '../lib/pin-crypto';
import type { DeviceUser } from '../lib/device';
import { TransppassLogo } from '../brand/transppass-logo';
import { BackKey, Button, Field, MainAction, Notice, Panel, Piece, PinDisplay, PinPad, Screen, SecretInput, Sphere, TopBar, initials } from '../ui';
import { ConnectionTest, useLastCall } from './connection';
import './auth.css';

const ALLOWED = ['ABASTECEDOR', 'ADMIN'];
const PASSWORD_MIN = 8;
/**
 * O texto da falha. Sem ligação, diz qual das duas foi: sem internet (o aparelho está sem
 * rede) ou sem resposta do servidor (há rede, mas a chamada falhou), esta com o motivo.
 */
function linkText(failure: LinkFailure | null): string {
  if (failure?.kind === 'no-network') return `${LINK_TEXT['no-network']}. Para entrar pela primeira vez, ligue o Wi-Fi ou os dados do aparelho.`;
  const reason = failure ? explain(failure, currentServer()).reason : 'falha de conexão';
  return `${LINK_TEXT['no-server']}. Motivo: ${reason}.`;
}
function errText(err: unknown, fallback: string): string {
  if (!(err instanceof ApiError)) return fallback;
  return err.offline ? linkText(err.failure) : err.message;
}

interface Failure {
  text: string;
  /** Falta de ligação não é erro da pessoa: sai em âmbar, com o ícone da situação. */
  offline: boolean;
  /** O motivo da falta de ligação, quando houve. */
  link: LinkFailure | null;
  /** Quando foi: uma resposta do servidor depois disso desfaz o aviso de falta de ligação. */
  at: number;
}

/**
 * O que deu errado na última tentativa, dentro do painel da tela. Sem ligação, `test` põe o
 * teste de conexão no próprio aviso, com o diagnóstico completo: quem não consegue entrar não chega aos Ajustes.
 */
function FailureNotice({ failure, test, onDiagnose }: { failure: Failure; test?: boolean; onDiagnose?: () => void }) {
  const last = useLastCall();
  /** O teste feito aqui: o motivo do título passa a ser o dele, e fica até o próximo toque. */
  const [tested, setTested] = useState<LastCall | null>(null);
  // O aviso segue a ligação, não só a última tentativa: o servidor respondeu depois da falha
  // (no teste ou na verificação automática), então já dá para tentar de novo.
  const back = failure.offline ? (tested?.ok ? tested : last?.ok && last.at >= failure.at ? last : null) : null;
  if (back) {
    return (
      <Notice tone="ok" title="Servidor alcançado.">
        {back.ms != null && `Respondeu em ${back.ms.toLocaleString('pt-BR')} ms. `}Já pode tentar novamente.
      </Notice>
    );
  }
  const link = tested?.failure ?? failure.link;
  let text = failure.offline ? linkText(link) : failure.text;
  // Sem o teste na tela (PIN, com o teclado), o aviso diz o próximo passo.
  if (failure.offline && !test && link?.kind !== 'no-network') text += ' Volte e toque em Testar conexão.';
  // A primeira frase é o título; o resto, a orientação ("Confira e tente novamente.").
  const cut = text.indexOf('. ');
  const title = cut < 0 ? text : text.slice(0, cut + 1);
  const rest = cut < 0 ? null : text.slice(cut + 2);
  const icon = !failure.offline ? undefined : link?.kind === 'no-network' ? <WifiOff size={22} aria-hidden /> : <ServerOff size={22} aria-hidden />;
  return (
    <Notice tone={failure.offline ? 'warn' : 'crit'} title={title} icon={icon} className={failure.offline && link?.kind === 'no-network' ? 'notice--nonet' : undefined} reveal={test && failure.offline}>
      {rest}
      {test && failure.offline && <ConnectionTest detail pair onResult={setTested} onDiagnose={onDiagnose} />}
    </Notice>
  );
}

/**
 * Mostrador do PIN da entrada. Com `label` é uma das duas linhas de "criar o PIN": o toque
 * na linha escolhe qual delas recebe o teclado, e a escolhida fica com a borda acesa.
 */
function PinEntry({
  value,
  label,
  active,
  error,
  onActivate,
}: {
  value: string;
  label?: string;
  active?: boolean;
  error?: boolean;
  onActivate?: () => void;
}) {
  return (
    <div className={`entry ${label ? 'entry--row' : 'entry--solo'}${active ? ' is-now' : ''}`}>
      <PinDisplay value={value} error={error} />
      {label && (
        <button type="button" className="entry__pick" onClick={onActivate} aria-pressed={!!active} aria-label={`${label}: digitar aqui`}>
          {label}
        </button>
      )}
    </div>
  );
}

/**
 * Entrada de uma pessoa no celular: senha (primeira vez, com internet) → senha nova, se a
 * conta é provisória → PIN (cadastra, se ainda não tem) → o servidor confere o PIN e entrega
 * a chave do celular, que fica guardada cifrada com o PIN. Daí em diante, só o PIN.
 */
export function LoginFlow({
  hasUsers,
  onCancel,
  onReady,
  onSettings,
  onDiagnose,
  backRef,
}: {
  hasUsers: boolean;
  onCancel: () => void;
  onReady: (u: DeviceUser) => void;
  onSettings: () => void;
  /** Abre o diagnóstico de conexão (funciona sem login). */
  onDiagnose: () => void;
  /** Botão voltar do Android: a entrada diz se voltou um passo dela (true) ou se já está no começo. */
  backRef?: MutableRefObject<(() => boolean) | null>;
}) {
  const [step, setStep] = useState<'login' | 'password' | 'newpin' | 'pin'>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [newPassword2, setNewPassword2] = useState('');
  const [pin, setPin] = useState('');
  const [pin2, setPin2] = useState('');
  /** Em "criar o PIN": qual das duas linhas recebe o teclado. */
  const [repeating, setRepeating] = useState(false);
  const [session, setSession] = useState<{ user: PublicUser; tokens: Tokens } | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);
  /** A pessoa tocou no botão apagado: só então o que falta fica vermelho. */
  const [tried, setTried] = useState(false);

  /** `keep`: voltar do PIN sem ligação leva o aviso junto, e com ele o teste de conexão. */
  const go = (next: typeof step, keep = false) => {
    if (!(keep && failure?.offline)) setFailure(null);
    setTried(false);
    setRepeating(false);
    setStep(next);
  };

  useEffect(() => {
    if (!backRef) return;
    backRef.current = () => {
      if (step === 'login') return false;
      if (!busy) go('login', true);
      return true;
    };
    return () => {
      backRef.current = null;
    };
  });

  const login = async (pass: string) => {
    const res = await call<AuthResponse>('/auth/login', { body: { email: email.trim().toLowerCase(), password: pass } });
    if (!ALLOWED.includes(res.user.role)) throw new ApiError('Esta conta não é de abastecedor. Peça ao administrador o perfil Abastecedor.', 403);
    const s = { user: res.user, tokens: { accessToken: res.tokens.accessToken, refreshToken: res.tokens.refreshToken } };
    setSession(s);
    return s;
  };

  const run = async (fn: () => Promise<void>, fallback: string, onFail?: (err: unknown) => void) => {
    setBusy(true);
    setFailure(null);
    try {
      await fn();
    } catch (err) {
      setFailure({ text: errText(err, fallback), offline: err instanceof ApiError && err.offline, link: err instanceof ApiError ? err.failure : null, at: Date.now() });
      onFail?.(err);
    } finally {
      setBusy(false);
    }
  };

  const afterLogin = (s: { user: PublicUser }) => {
    if (s.user.mustChangePassword) go('password');
    else if (!s.user.hasPin) go('newpin');
    else go('pin');
  };

  const finish = async (s: { user: PublicUser; tokens: Tokens }, thePin: string) => {
    const key = await call<FuelDeviceKey>('/fuel/device-keys', {
      body: { pin: thePin, deviceLabel: 'Celular da bomba' },
      token: s.tokens.accessToken,
    });
    const sealed = await sealSecret(key.secret, thePin);
    onReady({ userId: key.userId, name: key.name, email: s.user.email, keyId: key.keyId, sealed, tries: 0, tokens: s.tokens });
  };

  // ---------------------------------------------------------------------------
  // Criar a senha (conta com senha provisória)

  if (step === 'password') {
    const mismatch = newPassword2 && newPassword !== newPassword2 ? 'As duas senhas não são iguais.' : null;
    // Enquanto a pessoa ainda está digitando a repetição certa, o campo não acusa diferença.
    const mismatchShown = mismatch && !newPassword.startsWith(newPassword2) ? mismatch : null;
    const short = tried && newPassword.length > 0 && newPassword.length < PASSWORD_MIN ? `A senha precisa de pelo menos ${PASSWORD_MIN} caracteres.` : null;
    return (
      <Screen
        top={<TopBar eyebrow="Primeiro acesso" title="Crie a sua senha" onBack={() => go('login')} />}
        footer={
          <MainAction
            label="Salvar a senha"
            busy={busy}
            missing={[newPassword.length < PASSWORD_MIN && 'senha nova', (!newPassword2 || (newPassword2 !== newPassword && newPassword.startsWith(newPassword2))) && 'repetir a senha'].filter(Boolean) as string[]}
            fix={short ? 'senha nova' : mismatchShown ? 'repetição da senha' : null}
            onTry={() => setTried(true)}
            note="Em seguida, o seu PIN."
            onClick={() =>
              run(async () => {
                if (mismatch) throw new ApiError(mismatch, 400);
                await call('/users/me/password', { body: { currentPassword: password, newPassword }, token: session!.tokens.accessToken });
                setPassword(newPassword);
                const s = await login(newPassword);
                afterLogin({ user: { ...s.user, mustChangePassword: false } });
              }, 'Não foi possível salvar a senha. Tente novamente.')
            }
          />
        }
      >
        <Panel className="auth">
          <Piece>
            <p className="t-lead auth-lead">A senha que você recebeu é provisória. Crie a sua, com pelo menos {PASSWORD_MIN} caracteres.</p>
            <SecretInput label="Senha nova" value={newPassword} onChange={setNewPassword} required tried={tried} error={short} autoFocus autoComplete="new-password" />
            <SecretInput label="Repita a senha nova" value={newPassword2} onChange={setNewPassword2} required tried={tried} error={mismatchShown} autoComplete="new-password" />
          </Piece>
          {failure && <FailureNotice failure={failure} test onDiagnose={onDiagnose} />}
        </Panel>
      </Screen>
    );
  }

  // ---------------------------------------------------------------------------
  // PIN: cadastrar (duas linhas) ou digitar (uma)

  if (step === 'newpin' || step === 'pin') {
    const creating = step === 'newpin';
    const pinOk = new RegExp(`^\\d{${PIN_MIN_LENGTH},${PIN_MAX_LENGTH}}$`).test(pin);
    const weak = creating && pinOk && isWeakPin(pin) ? 'Repetido ou em sequência. Escolha outro.' : null;
    const mismatch = creating && pin2 && pin !== pin2 ? 'Os dois PINs não são iguais.' : null;
    // Enquanto a repetição ainda confere com o começo do PIN, não há diferença a acusar.
    const mismatchShown = mismatch && !pin.startsWith(pin2) ? mismatch : null;
    // A repetição ainda está no meio (vazia ou só o começo do PIN): o botão espera por ela.
    const repeatPending = !pin2 || (pin2 !== pin && pin.startsWith(pin2));
    const onSecond = creating && repeating;
    const type = (v: string) => {
      setTried(false);
      if (onSecond) return setPin2(v);
      setPin(v);
      // Seis números é o máximo: o teclado passa sozinho para a repetição.
      if (creating && v.length === PIN_MAX_LENGTH && !isWeakPin(v)) setRepeating(true);
    };
    // PIN novo válido (4 ou 5 números não passam sozinhos) e repetição ainda vazia: o botão do
    // rodapé acende como "Repetir o PIN" e leva o teclado para a segunda linha.
    const toRepeat = creating && !onSecond && pinOk && !weak && !pin2;
    const tryAgain = () => {
      // Chegar à repetição não é erro: a linha só fica vermelha se a pessoa insistir com ela incompleta.
      if (creating && pinOk && !weak && !onSecond) return setRepeating(true);
      setTried(true);
    };
    const submit = () =>
      run(
        async () => {
          if (weak || mismatch) throw new ApiError((weak ?? mismatch)!, 400);
          if (creating) {
            await call('/users/me/pin', { body: { currentPassword: password, pin, confirmPin: pin2 }, token: session!.tokens.accessToken });
          }
          await finish(session!, pin);
        },
        'Não foi possível conferir o PIN. Tente novamente.',
        // Só o PIN recusado esvazia o mostrador. Sem sinal ou com o servidor parado, o PIN
        // digitado fica: a pessoa tenta de novo sem redigitar.
        (err) => {
          const refused = err instanceof ApiError && !err.offline && err.status >= 400 && err.status < 500;
          if (!creating && refused) setPin('');
        },
      );
    return (
      <Screen
        top={<TopBar eyebrow={session?.user.name ?? ''} title={creating ? 'Crie o seu PIN' : 'Digite o seu PIN'} onBack={() => go('login', true)} />}
        footer={
          toRepeat ? (
            <MainAction label="Repetir o PIN" onClick={() => setRepeating(true)} note="Repita o mesmo PIN para confirmar." />
          ) : (
            <MainAction
              label={creating ? 'Criar o PIN' : 'Entrar'}
              busy={busy}
              missing={[!pinOk && (creating ? 'PIN novo' : `PIN, de ${PIN_MIN_LENGTH} a ${PIN_MAX_LENGTH} números`), creating && repeatPending && 'repetir o PIN'].filter(Boolean) as string[]}
              fix={weak ? 'PIN novo' : mismatchShown ? 'repetição do PIN' : null}
              onTry={tryAgain}
              note={creating ? 'Confirma cada registro no seu nome.' : 'Depois, basta o PIN neste celular.'}
              onClick={submit}
            />
          )
        }
      >
        <div className="entry-screen">
          {weak || mismatchShown ? (
            <p className="entry-screen__error" role="alert">
              <AlertTriangle size={18} aria-hidden /> {weak ?? mismatchShown}
            </p>
          ) : failure ? (
            <FailureNotice failure={failure} />
          ) : (
            <p className="t-lead center entry-screen__lead">
              {creating ? `De ${PIN_MIN_LENGTH} a ${PIN_MAX_LENGTH} números. Só você sabe.` : 'O mesmo PIN que você usa para confirmar os abastecimentos.'}
            </p>
          )}
          {creating ? (
            <div className="entry-screen__rows">
              <PinEntry label="PIN novo" value={pin} active={!onSecond} error={!!weak || (tried && !pinOk)} onActivate={() => setRepeating(false)} />
              <PinEntry label="Repita" value={pin2} active={onSecond} error={!!mismatchShown || (tried && pinOk && !weak && repeatPending)} onActivate={() => setRepeating(true)} />
            </div>
          ) : (
            <PinEntry value={pin} error={(!!failure && !failure.offline && !pin) || (tried && !pinOk)} />
          )}
          <PinPad value={onSecond ? pin2 : pin} onChange={type} disabled={busy} />
        </div>
      </Screen>
    );
  }

  // ---------------------------------------------------------------------------
  // Entrar: e-mail e senha do sistema, só na primeira vez neste celular

  const server = currentServer().replace(/^https?:\/\//, '').replace(/\/api$/, '');
  return (
    <Screen
      top={<Hero onBack={hasUsers ? onCancel : undefined} />}
      footer={
        <MainAction
          label="Entrar"
          busy={busy}
          missing={[!email.trim() && 'e-mail', !password && 'senha'].filter(Boolean) as string[]}
          onTry={() => setTried(true)}
          note="Só na primeira vez. Depois, basta o PIN."
          onClick={() => run(async () => afterLogin(await login(password)), 'Não foi possível entrar. Tente novamente.')}
        />
      }
    >
      <Panel className="auth">
        <Piece>
          <p className="t-lead auth-lead">Entre com o seu e-mail e a sua senha do sistema.</p>
          <Field label="E-mail" type="email" inputMode="email" big={false} value={email} onChange={setEmail} required tried={tried} autoComplete="username" />
          <SecretInput label="Senha" value={password} onChange={setPassword} required tried={tried} autoComplete="current-password" />
        </Piece>
        {failure && <FailureNotice failure={failure} test onDiagnose={onDiagnose} />}
      </Panel>
      {Capacitor.isNativePlatform() && (
        <button type="button" className="server" onClick={onSettings} aria-label={`Servidor: ${server}. Abrir os ajustes`}>
          <Gear size={20} aria-hidden />
          <span className="clip">
            Servidor: <b>{server}</b>
          </span>
          <ChevronRight size={20} aria-hidden />
        </button>
      )}
    </Screen>
  );
}

/** Cabeçalho da tela de entrar: o logotipo inteiro, o nome do aplicativo e a versão. */
function Hero({ onBack }: { onBack?: () => void }) {
  return (
    <header className={`hero${onBack ? ' hero--back' : ''}`}>
      <div className="hero__logo">
        {onBack && (
          <BackKey onClick={onBack} />
        )}
        <TransppassLogo height={70} />
      </div>
      <div className="hero__app">
        <strong>Abastecimento</strong>
        <span>Versão {__APP_VERSION__}</span>
      </div>
    </header>
  );
}

/** Celular compartilhado: quem vai abastecer agora. O PIN é pedido na hora de confirmar. */
export function WhoScreen({
  users,
  onPick,
  onNew,
  onBack,
  right,
}: {
  users: DeviceUser[];
  onPick: (u: DeviceUser) => void;
  onNew: () => void;
  /** "Trocar pessoa" com alguém já escolhido: a tecla de voltar leva à tela inicial dela. */
  onBack?: () => void;
  /** Lado direito do cabeçalho: o indicador de sinal. */
  right?: ReactNode;
}) {
  const empty = users.length === 0;
  return (
    <Screen
      top={<TopBar eyebrow="Abastecimento" title="Quem vai abastecer?" onBack={onBack} right={right && <span className="who-status">{right}</span>} />}
      footer={
        empty ? (
          <MainAction label="Entrar" onClick={onNew} note="Com o e-mail e a senha do sistema." />
        ) : (
          <>
            <Button tall full icon={<Plus size={22} aria-hidden />} onClick={onNew}>
              Entrar com outra pessoa
            </Button>
            <span className="foot__note">O PIN confirma cada registro.</span>
          </>
        )
      }
    >
      {empty ? (
        <Panel>
          <Piece>
            <strong className="t-head">Ninguém entrou neste celular ainda</strong>
            <p className="t-lead">Na primeira vez, cada pessoa entra com o e-mail e a senha do sistema. Depois, o nome dela aparece aqui.</p>
          </Piece>
        </Panel>
      ) : (
        // O painel das pessoas fica embaixo, ao alcance do polegar; com até três, as peças são maiores.
        <Panel className={users.length <= 3 ? 'who-list who-list--few' : 'who-list'}>
          {users.map((u) => (
            <Piece key={u.userId} row className="who" onClick={() => onPick(u)}>
              <Sphere size={users.length <= 3 ? 60 : 54}>{initials(u.name)}</Sphere>
              <strong className="grow who__name">{u.name}</strong>
              <ChevronRight size={22} strokeWidth={2.4} aria-hidden />
            </Piece>
          ))}
        </Panel>
      )}
    </Screen>
  );
}
