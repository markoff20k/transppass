/**
 * Foco ao abrir um diálogo (Modal e Drawer).
 *
 * O foco entra no próprio diálogo (o contêiner, com tabindex -1), sem acender anel em botão
 * nenhum: quem abriu com o mouse não vê contorno, e o primeiro Tab já cai no primeiro controle.
 * Só quando o diálogo é um formulário que começa por um campo de texto simples o foco vai para
 * ele, para a pessoa já sair digitando; `preventScroll` segura o corpo que rola.
 *
 * Seleção com busca (combobox), data, caixa, rádio e campo só de leitura não contam como campo
 * de texto simples: focar um deles abriria lista ou calendário sem ninguém pedir.
 */
const CONTROL = 'input:not([type="hidden"]), select, textarea, button';
const PLAIN_TYPES = new Set(['', 'text', 'search', 'number', 'email', 'tel', 'url', 'password']);

function isPlainTextField(el: Element): el is HTMLElement {
  if (el instanceof HTMLTextAreaElement) return !el.disabled && !el.readOnly;
  if (!(el instanceof HTMLInputElement)) return false;
  if (el.disabled || el.readOnly || el.getAttribute('role') === 'combobox') return false;
  return PLAIN_TYPES.has((el.getAttribute('type') ?? '').toLowerCase());
}

export function focusDialog(box: HTMLElement | null, bodySelector: string): void {
  if (!box) return;
  // Campo que a própria tela já focou ao montar (autoFocus) fica com o foco.
  if (document.activeElement && document.activeElement !== box && box.contains(document.activeElement)) return;
  const body = box.querySelector<HTMLElement>(bodySelector);
  const first = [...(body?.querySelectorAll<HTMLElement>(CONTROL) ?? [])].find(
    (el) => !(el as HTMLInputElement).disabled && el.getClientRects().length > 0,
  );
  const target = first && isPlainTextField(first) ? first : box;
  target.focus({ preventScroll: true });
}
