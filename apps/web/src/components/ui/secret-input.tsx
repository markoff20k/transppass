import { useState, type ComponentProps } from 'react';
import { Eye, EyeOff } from 'lucide-react';

/**
 * Campo de senha ou PIN com o olho para mostrar o que foi digitado. Recebe as mesmas props de
 * um input (inclusive o ref do react-hook-form); o tipo alterna entre password e text.
 * PIN (`what="PIN"`) nunca é campo de senha: texto mascarado pelo CSS, para o navegador não
 * oferecer guardá-lo como a senha da conta.
 */
export function SecretInput({ className, what = 'senha', ...props }: Omit<ComponentProps<'input'>, 'type'> & { what?: string }) {
  const [show, setShow] = useState(false);
  const pin = what === 'PIN';
  const cls = className ?? 'tp-input';
  return (
    <div className="secret-input">
      {pin ? (
        <input {...props} autoComplete="off" data-lpignore="true" data-1p-ignore className={`${cls}${show ? '' : ' is-masked'}`} type="text" />
      ) : (
        <input {...props} className={cls} type={show ? 'text' : 'password'} />
      )}
      <button
        type="button"
        className="secret-input__eye"
        onClick={() => setShow((s) => !s)}
        aria-label={show ? `Ocultar ${what}` : `Mostrar ${what}`}
        aria-pressed={show}
        title={show ? `Ocultar ${what}` : `Mostrar ${what}`}
      >
        {show ? <EyeOff size={18} aria-hidden /> : <Eye size={18} aria-hidden />}
      </button>
    </div>
  );
}
