import { useState } from 'react';
import { Capacitor } from '@capacitor/core';
import { ChevronRight, Fuel, UserPlus } from 'lucide-react';
import { isWeakPin, PIN_MAX_LENGTH, PIN_MIN_LENGTH, type AuthResponse, type FuelDeviceKey, type PublicUser } from '@app/shared';
import { ApiError, call, currentServer, type Tokens } from '../lib/api';
import { sealSecret } from '../lib/pin-crypto';
import type { DeviceUser } from '../lib/device';
import { Field, MainAction, Screen, TopBar } from '../ui';

const ALLOWED = ['ABASTECEDOR', 'ADMIN'];
const errText = (err: unknown, fallback: string) => (err instanceof ApiError ? (err.offline ? 'Sem sinal. Para entrar pela primeira vez, o celular precisa de internet.' : err.message) : fallback);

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
}: {
  hasUsers: boolean;
  onCancel: () => void;
  onReady: (u: DeviceUser) => void;
  onSettings: () => void;
}) {
  const [step, setStep] = useState<'login' | 'password' | 'newpin' | 'pin'>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [newPassword2, setNewPassword2] = useState('');
  const [pin, setPin] = useState('');
  const [pin2, setPin2] = useState('');
  const [session, setSession] = useState<{ user: PublicUser; tokens: Tokens } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const login = async (pass: string) => {
    const res = await call<AuthResponse>('/auth/login', { body: { email: email.trim().toLowerCase(), password: pass } });
    if (!ALLOWED.includes(res.user.role)) throw new ApiError('Esta conta não é de abastecedor. Peça ao administrador o perfil Abastecedor.', 403);
    const s = { user: res.user, tokens: { accessToken: res.tokens.accessToken, refreshToken: res.tokens.refreshToken } };
    setSession(s);
    return s;
  };

  const run = async (fn: () => Promise<void>, fallback: string) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError(errText(err, fallback));
    } finally {
      setBusy(false);
    }
  };

  const afterLogin = (s: { user: PublicUser }) => {
    if (s.user.mustChangePassword) setStep('password');
    else if (!s.user.hasPin) setStep('newpin');
    else setStep('pin');
  };

  const finish = async (s: { user: PublicUser; tokens: Tokens }, thePin: string) => {
    const key = await call<FuelDeviceKey>('/fuel/device-keys', {
      body: { pin: thePin, deviceLabel: 'Celular da bomba' },
      token: s.tokens.accessToken,
    });
    const sealed = await sealSecret(key.secret, thePin);
    onReady({ userId: key.userId, name: key.name, email: s.user.email, keyId: key.keyId, sealed, tries: 0, tokens: s.tokens });
  };

  if (step === 'password') {
    const mismatch = newPassword2 && newPassword !== newPassword2 ? 'As duas senhas não são iguais.' : null;
    return (
      <Screen
        top={<TopBar eyebrow="Primeiro acesso" title="Crie a sua senha" onBack={() => setStep('login')} />}
        footer={
          <MainAction
            label="Salvar a senha"
            busy={busy}
            missing={[newPassword.length < 8 && 'senha nova', !newPassword2 && 'repetir a senha'].filter(Boolean) as string[]}
            onClick={() =>
              run(async () => {
                if (mismatch) throw new ApiError(mismatch, 400);
                await call('/users/me/password', { body: { currentPassword: password, newPassword }, token: session!.tokens.accessToken });
                setPassword(newPassword);
                const s = await login(newPassword);
                afterLogin({ user: { ...s.user, mustChangePassword: false } });
              }, 'Não foi possível salvar a senha.')
            }
          />
        }
      >
        <p className="lead">A senha que você recebeu é provisória. Crie a sua, com pelo menos 8 caracteres.</p>
        <Field label="Senha nova" type="password" inputMode="text" big={false} value={newPassword} onChange={setNewPassword} required autoFocus />
        <Field label="Repita a senha nova" type="password" inputMode="text" big={false} value={newPassword2} onChange={setNewPassword2} required error={mismatch} />
        {error && <p className="alert">{error}</p>}
      </Screen>
    );
  }

  if (step === 'newpin' || step === 'pin') {
    const creating = step === 'newpin';
    const pinOk = new RegExp(`^\\d{${PIN_MIN_LENGTH},${PIN_MAX_LENGTH}}$`).test(pin);
    const weak = creating && pinOk && isWeakPin(pin) ? 'Esse PIN é fácil de adivinhar (repetido ou em sequência). Escolha outro.' : null;
    const mismatch = creating && pin2 && pin !== pin2 ? 'Os dois PINs não são iguais.' : null;
    return (
      <Screen
        top={<TopBar eyebrow={session?.user.name ?? ''} title={creating ? 'Crie o seu PIN' : 'Digite o seu PIN'} onBack={() => setStep('login')} />}
        footer={
          <MainAction
            label={creating ? 'Cadastrar o PIN' : 'Entrar'}
            busy={busy}
            missing={[!pinOk && 'PIN', creating && !pin2 && 'repetir o PIN'].filter(Boolean) as string[]}
            onClick={() =>
              run(async () => {
                if (weak || mismatch) throw new ApiError((weak ?? mismatch)!, 400);
                if (creating) {
                  await call('/users/me/pin', { body: { currentPassword: password, pin, confirmPin: pin2 }, token: session!.tokens.accessToken });
                }
                await finish(session!, pin);
              }, 'Não foi possível conferir o PIN.')
            }
          />
        }
      >
        <p className="lead">
          {creating
            ? `O PIN confirma cada abastecimento no seu nome, mesmo sem sinal. De ${PIN_MIN_LENGTH} a ${PIN_MAX_LENGTH} números, só você sabe.`
            : 'O mesmo PIN que você usa para confirmar os abastecimentos.'}
        </p>
        <Field label={creating ? 'PIN novo' : 'PIN'} type="password" inputMode="numeric" value={pin} onChange={(v) => setPin(v.replace(/\D/g, '').slice(0, PIN_MAX_LENGTH))} required autoFocus error={weak} />
        {creating && (
          <Field label="Repita o PIN" type="password" inputMode="numeric" value={pin2} onChange={(v) => setPin2(v.replace(/\D/g, '').slice(0, PIN_MAX_LENGTH))} required error={mismatch} />
        )}
        {error && <p className="alert">{error}</p>}
      </Screen>
    );
  }

  return (
    <Screen
      top={<TopBar eyebrow="Transppass" title="Abastecimento" onBack={hasUsers ? onCancel : undefined} />}
      footer={
        <MainAction
          label="Entrar"
          busy={busy}
          missing={[!email.trim() && 'e-mail', !password && 'senha'].filter(Boolean) as string[]}
          onClick={() => run(async () => afterLogin(await login(password)), 'Não foi possível entrar.')}
        />
      }
    >
      <div className="brand">
        <span className="brand__mark"><Fuel size={30} aria-hidden /></span>
        <p className="lead">Entre com o seu e-mail e a sua senha do sistema. Só na primeira vez neste celular: depois, basta o PIN.</p>
      </div>
      <Field label="E-mail" type="email" inputMode="email" big={false} value={email} onChange={setEmail} required autoComplete="username" />
      <Field label="Senha" type="password" inputMode="text" big={false} value={password} onChange={setPassword} required autoComplete="current-password" />
      {error && <p className="alert">{error}</p>}
      {Capacitor.isNativePlatform() && (
        <button type="button" className="link" onClick={onSettings}>
          Servidor: {currentServer().replace(/^https?:\/\//, '').replace(/\/api$/, '')}
        </button>
      )}
    </Screen>
  );
}

/** Celular compartilhado: quem vai abastecer agora. O PIN é pedido na hora de confirmar. */
export function WhoScreen({ users, onPick, onNew }: { users: DeviceUser[]; onPick: (u: DeviceUser) => void; onNew: () => void }) {
  return (
    <Screen top={<TopBar eyebrow="Abastecimento" title="Quem vai abastecer?" />}>
      <div className="list">
        {users.map((u) => (
          <button key={u.userId} type="button" className="row row--big" onClick={() => onPick(u)}>
            <span className="avatar" aria-hidden>{u.name.split(/\s+/).slice(0, 2).map((p) => p[0]).join('')}</span>
            <span className="row__main"><strong>{u.name}</strong><span>{u.email}</span></span>
            <ChevronRight size={22} aria-hidden />
          </button>
        ))}
        <button type="button" className="row row--ghost" onClick={onNew}>
          <span className="avatar avatar--ghost" aria-hidden><UserPlus size={20} /></span>
          <span className="row__main"><strong>Outra pessoa</strong><span>Entrar com e-mail e senha</span></span>
        </button>
      </div>
    </Screen>
  );
}
