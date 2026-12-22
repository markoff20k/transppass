import type { ReactNode } from 'react';
import { Check, Copy } from 'lucide-react';
import { Link } from 'react-router-dom';
import type { StatusAction, StatusReference } from '@/components/status/status-model';
import { appHref, type StatusShortcut } from '@/lib/status-screen';

/**
 * As peças com comportamento das telas de situação. Os desenhos escolhem a
 * classe e o miolo; para onde o botão leva e como (roteador, link comum com
 * recarga ou ação na tela) fica aqui, igual nos três.
 */

interface ActionProps {
  action: StatusAction;
  className?: string;
  iconSize?: number;
  /** Miolo próprio do desenho; sem ele, ícone e rótulo. */
  children?: ReactNode;
}

/** Um botão do modelo: link do roteador, link comum ou botão, conforme o destino. */
export function StatusActionButton({ action, className, iconSize = 18, children }: ActionProps) {
  const Icon = action.icon;
  const content = children ?? (
    <>
      <Icon size={iconSize} aria-hidden />
      <span>{action.label}</span>
    </>
  );
  const { target } = action;
  if (target.type === 'route') {
    return (
      <Link to={target.to} replace className={className} data-action={action.id}>
        {content}
      </Link>
    );
  }
  if (target.type === 'href') {
    return (
      <a href={target.href} className={className} data-action={action.id}>
        {content}
      </a>
    );
  }
  return (
    <button type="button" className={className} data-action={action.id} onClick={target.run}>
      {content}
    </button>
  );
}

interface ShortcutProps {
  shortcut: StatusShortcut;
  /** `model.shortcuts.hard`: link comum, com recarga (tela de erro). */
  hard: boolean;
  className?: string;
  iconSize?: number;
  children?: ReactNode;
}

/** Um atalho do perfil. */
export function StatusShortcutLink({ shortcut, hard, className, iconSize = 16, children }: ShortcutProps) {
  const Icon = shortcut.icon;
  const content = children ?? (
    <>
      <Icon size={iconSize} aria-hidden />
      <span>{shortcut.label}</span>
    </>
  );
  return hard ? (
    <a href={appHref(shortcut.to)} className={className} data-shortcut={shortcut.key}>
      {content}
    </a>
  ) : (
    <Link to={shortcut.to} replace className={className} data-shortcut={shortcut.key}>
      {content}
    </Link>
  );
}

interface CopyProps {
  copy: StatusReference['copy'];
  className?: string;
  iconSize?: number;
}

/** "Copiar detalhes": o rótulo muda com o resultado e é anunciado ao leitor de tela. */
export function StatusCopyButton({ copy, className, iconSize = 14 }: CopyProps) {
  const Icon = copy.state === 'copied' ? Check : Copy;
  return (
    <button type="button" className={className} data-copy={copy.state} onClick={copy.run}>
      <Icon size={iconSize} aria-hidden />
      <span aria-live="polite">{copy.label}</span>
    </button>
  );
}
