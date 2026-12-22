import { ArrowLeft, Home, LogIn, RefreshCw, TriangleAlert, type LucideIcon } from 'lucide-react';
import type { UserRole } from '@app/shared';
import type { Dictionary } from '@/i18n/dictionaries';
import { appHref, statusShortcutsFor, type StatusShortcut } from '@/lib/status-screen';

/**
 * O modelo das telas de situação (404, erro inesperado, sistema atualizado).
 *
 * Conteúdo e comportamento num lugar só: quem monta o modelo são as telas
 * (pages/not-found-page.tsx e components/status/error-screen.tsx), com as
 * funções deste arquivo; os desenhos (components/status/variants) só exibem o
 * que recebem. Nenhum texto mora nos desenhos: tudo vem daqui, do dicionário.
 *
 * Os quatro estados:
 *   - 404 com sessão ......... kind 'notFound', signedIn true
 *   - 404 sem sessão ......... kind 'notFound', signedIn false
 *   - erro inesperado ........ kind 'error'
 *   - sistema atualizado ..... kind 'updated'
 * (o erro e a atualização também podem abrir sem sessão: signedIn false,
 * sem atalhos.)
 */

export type StatusKind = 'notFound' | 'error' | 'updated';

/** A figura da tela: o número do erro ou um ícone. */
export type StatusFigure =
  | {
      type: 'code';
      /** O número, como se lê: "404". */
      text: string;
      /** Palavra curta sob a figura: "Página". */
      caption: string;
      /** Nome acessível da figura: "Erro 404". */
      label: string;
    }
  | {
      type: 'icon';
      /** O que o ícone representa, para o desenho que tem figura própria (cone, seta pintada no piso). */
      glyph: 'alert' | 'update';
      /** O ícone do sistema para a mesma ideia. */
      icon: LucideIcon;
      /** Palavra curta sob a figura: "Erro", "Nova versão". */
      caption: string;
      /** Nome acessível da figura: "Erro inesperado", "Atualização disponível". */
      label: string;
    };

/** O caminho que a pessoa fez até aqui, para o desenho que o mostra como trajeto. */
export interface StatusTrail {
  /** O trecho percorrido: "endereço pedido" | "abrindo a tela" | "versão em uso". */
  leaving: string;
  /** Como terminou: "não existe" | "interrompido" | "disponível". */
  arriving: string;
}

/** O endereço que a pessoa digitou (só na 404). */
export interface StatusAddress {
  /** "Endereço" */
  label: string;
  /** Com o prefixo da marca e os parâmetros; pode ser longo: mostrar com reticências e `title`. */
  value: string;
}

export type StatusCopyState = 'idle' | 'copied' | 'failed';

/** Código de referência do erro, a tela em que aconteceu e o "Copiar detalhes". */
export interface StatusReference {
  /** "Código" */
  codeLabel: string;
  /** Ex.: "261221-1432-K7QF". Não muda enquanto a tela estiver aberta. */
  code: string;
  /** "Tela" */
  screenLabel: string;
  /** O endereço da tela que falhou; pode ser longo: reticências e `title`. */
  screen: string;
  copy: {
    state: StatusCopyState;
    /** "Copiar detalhes" | "Detalhes copiados" | "Não foi possível copiar" — já no texto do estado. */
    label: string;
    run: () => void;
  };
}

/** Para onde o botão leva. O desenho não decide: usa StatusActionButton (status-parts.tsx). */
export type StatusActionTarget =
  /** Navegação dentro do sistema, pelo roteador, sem empilhar o endereço errado no histórico. */
  | { type: 'route'; to: string }
  /** Link comum, com recarga: a tela de erro não depende do roteador. */
  | { type: 'href'; href: string }
  /** Ação na própria tela (voltar, recarregar). */
  | { type: 'run'; run: () => void };

export interface StatusAction {
  id: 'home' | 'login' | 'back' | 'reload';
  label: string;
  icon: LucideIcon;
  /** O próximo passo: botão primário do sistema. Há sempre um, e é o primeiro da lista. */
  primary: boolean;
  target: StatusActionTarget;
}

export interface StatusShortcuts {
  /** "Ou vá direto para" */
  label: string;
  /** As telas do perfil (até 4); vazio sem sessão — aí o bloco de atalhos não aparece. */
  items: StatusShortcut[];
  /** Atalhos como links comuns, com recarga (tela de erro). O desenho usa StatusShortcutLink. */
  hard: boolean;
}

export interface StatusModel {
  kind: StatusKind;
  /** Há sessão. Sem ela não há atalhos e, na 404, o botão é "Ir para o login". */
  signedIn: boolean;
  /** Etiqueta curta acima do título: "Erro 404" | "Erro inesperado" | "Nova versão". */
  kicker: string;
  figure: StatusFigure;
  title: string;
  text: string;
  trail: StatusTrail;
  /** Só na 404. */
  address: StatusAddress | null;
  /** Só no erro inesperado. No "sistema atualizado" não há o que informar ao suporte: basta recarregar. */
  reference: StatusReference | null;
  /** Um ou dois botões; o primário vem primeiro. */
  actions: StatusAction[];
  shortcuts: StatusShortcuts;
  /** Mensagem técnica, só em desenvolvimento. Quem mostra é o StatusScreen, não o desenho. */
  tech: { label: string; text: string } | null;
}

/** O que todo desenho recebe — e só isso. */
export interface StatusVariantProps {
  model: StatusModel;
}

type Texts = Pick<Dictionary, 'notFound' | 'errorScreen' | 'statusScreen' | 'nav'>;

function trailFor(t: Texts, kind: StatusKind): StatusTrail {
  const s = t.statusScreen[kind];
  return { leaving: s.leaving, arriving: s.arriving };
}

interface NotFoundInput {
  t: Texts;
  /** Perfil de quem está logado; indefinido sem sessão. */
  role: UserRole | undefined;
  /** O endereço como a pessoa digitou. */
  address: string;
  /** Há uma página do próprio sistema antes desta. */
  canGoBack: boolean;
  goBack: () => void;
}

/** Endereço que não existe. Navega pelo roteador. */
export function notFoundModel({ t, role, address, canGoBack, goBack }: NotFoundInput): StatusModel {
  const signedIn = role !== undefined;
  const s = t.statusScreen.notFound;
  const actions: StatusAction[] = [
    signedIn
      ? { id: 'home', label: t.notFound.home, icon: Home, primary: true, target: { type: 'route', to: '/' } }
      : { id: 'login', label: t.notFound.login, icon: LogIn, primary: true, target: { type: 'route', to: '/login' } },
  ];
  if (canGoBack) actions.push({ id: 'back', label: t.notFound.back, icon: ArrowLeft, primary: false, target: { type: 'run', run: goBack } });

  return {
    kind: 'notFound',
    signedIn,
    kicker: s.kicker,
    figure: { type: 'code', text: '404', caption: s.caption, label: s.figure },
    title: t.notFound.title,
    text: t.notFound.text,
    trail: trailFor(t, 'notFound'),
    address: { label: t.notFound.address, value: address },
    reference: null,
    actions,
    shortcuts: { label: t.notFound.shortcuts, items: statusShortcutsFor(role, t.nav), hard: false },
    tech: null,
  };
}

interface ErrorInput {
  t: Texts;
  role: UserRole | undefined;
  /** Falha ao baixar uma parte do sistema: o sistema foi atualizado com a tela aberta. */
  updated: boolean;
  /** Código de referência desta abertura. */
  code: string;
  /** Endereço da tela que falhou. */
  screen: string;
  copyState: StatusCopyState;
  copy: () => void;
  reload: () => void;
  /** Mensagem técnica; só passa em desenvolvimento. */
  technical: string | null;
}

/** Erro inesperado e sistema atualizado. Sai por links comuns, sem roteador. */
export function errorModel({ t, role, updated, code, screen, copyState, copy, reload, technical }: ErrorInput): StatusModel {
  const kind: StatusKind = updated ? 'updated' : 'error';
  const e = t.errorScreen;
  const s = t.statusScreen[kind];
  return {
    kind,
    signedIn: role !== undefined,
    kicker: s.kicker,
    figure: { type: 'icon', glyph: updated ? 'update' : 'alert', icon: updated ? RefreshCw : TriangleAlert, caption: s.caption, label: s.figure },
    title: updated ? e.updatedTitle : e.title,
    text: updated ? e.updatedText : e.text,
    trail: trailFor(t, kind),
    address: null,
    // Sistema atualizado: sem código nem "Copiar detalhes" — não é falha a relatar, é só recarregar.
    reference: updated
      ? null
      : {
          codeLabel: e.code,
          code,
          screenLabel: e.screen,
          screen,
          copy: { state: copyState, label: copyState === 'copied' ? e.copied : copyState === 'failed' ? e.copyFailed : e.copy, run: copy },
        },
    actions: [
      { id: 'reload', label: e.reload, icon: RefreshCw, primary: true, target: { type: 'run', run: reload } },
      { id: 'home', label: e.home, icon: Home, primary: false, target: { type: 'href', href: appHref('/') } },
    ],
    shortcuts: { label: t.notFound.shortcuts, items: statusShortcutsFor(role, t.nav), hard: true },
    tech: technical ? { label: e.tech, text: technical } : null,
  };
}
