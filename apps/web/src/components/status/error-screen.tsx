import { useContext, useEffect, useLayoutEffect, useState } from 'react';
import { applyContrast, applyTheme, readStoredContrast, readStoredTheme } from '@app/design-kit';
import { errorModel, type StatusCopyState } from '@/components/status/status-model';
import { StatusScreen } from '@/components/status/status-screen';
import { AuthContext } from '@/features/auth/auth.context';
import { dictionaryFor, I18nContext, readStoredLocale } from '@/i18n/i18n.context';
import { copyText, describeError, isChunkError, makeErrorRef } from '@/lib/status-screen';

/**
 * Erro inesperado — a mesma tela da 404, com outro conteúdo.
 *
 * Não depende de nada que possa ter sido a causa do erro: lê sessão e idioma
 * direto dos contextos (sem eles, segue em português e sem atalhos), não usa o
 * roteador e sai do erro com links comuns, que recarregam o sistema. A mensagem
 * técnica não aparece para o usuário: vai no "Copiar detalhes" e no console.
 * Aqui fica o conteúdo; o desenho é sorteado pelo StatusScreen.
 */
export function ErrorScreen({ error }: { error: unknown }) {
  const t = useContext(I18nContext)?.t ?? dictionaryFor(readStoredLocale());
  const user = useContext(AuthContext)?.user ?? null;
  // Código e hora nascem com a tela e não mudam enquanto ela estiver aberta.
  const [report] = useState(() => {
    const at = new Date();
    return { at, ref: makeErrorRef(at), path: `${window.location.pathname}${window.location.search}` };
  });
  const [copyState, setCopyState] = useState<StatusCopyState>('idle');

  // O tema e o contraste escolhidos são aplicados pelo provedor de tema; se a árvore caiu antes de ele
  // agir (erro fora dos provedores), esta tela os aplica, para não abrir clara para quem escolheu o escuro.
  useLayoutEffect(() => {
    try {
      applyTheme(readStoredTheme());
      applyContrast(readStoredContrast());
    } catch {
      /* sem acesso à preferência: vale o tema do sistema operacional */
    }
  }, []);

  useEffect(() => {
    if (copyState === 'idle') return;
    const timer = setTimeout(() => setCopyState('idle'), 2500);
    return () => clearTimeout(timer);
  }, [copyState]);

  const technical = describeError(error);
  const s = t.errorScreen;

  async function copyDetails() {
    const lines = [
      `${s.code}: ${report.ref}`,
      `${s.screen}: ${report.path}`,
      `${s.when}: ${report.at.toLocaleString(readStoredLocale())}`,
      `${s.message}: ${technical}`,
    ];
    setCopyState((await copyText(lines.join('\n'))) ? 'copied' : 'failed');
  }

  const model = errorModel({
    t,
    role: user?.role,
    updated: isChunkError(error),
    code: report.ref,
    screen: report.path,
    copyState,
    copy: () => void copyDetails(),
    reload: () => window.location.reload(),
    technical: import.meta.env.DEV ? technical : null,
  });

  return <StatusScreen model={model} />;
}
