# Casco mobile do Transppass PCM

Tudo o que é do celular e do tablet em pé mora nesta pasta. Leia antes de adaptar uma tela.

## A regra que não se negocia

A adaptação para celular e tablet **não muda nada no computador**.

- **Corte único.** "Mobile" é a janela com até 1023 px de largura, na tela:
  `@media screen and (max-width: 1023.98px)`. De 1024 px para cima (computador, tablet deitado, TV) o
  sistema fica exatamente como está. O `screen and` é obrigatório: o papel de impressão (A4 = 794 px)
  é mais estreito que o corte, e sem ele imprimir a partir do computador trocaria o casco no meio da
  impressão. Vale para o CSS e para todo `matchMedia` (use `MOBILE_QUERY`, nunca escreva a consulta à mão).
- **CSS só nesta pasta**, em arquivo novo, com **todas** as regras dentro de
  `@media screen and (max-width: 1023.98px)`. Nenhuma regra de `styles.css`, `components.css`,
  `shell.css` ou `base.css` do design-kit é alterada ou removida. Token novo leva o prefixo `--m-`;
  classe nova, o prefixo `m-`.
- **Componente novo só nesta pasta**, montado por trás de `useMobileShell()`. Em arquivo compartilhado
  entra apenas o ramo `isMobile ? <Novo /> : <existente intacto />` (ou uma linha que monta o
  componente novo). O que o computador desenha tem de continuar igual: mesma árvore, mesmas classes,
  mesmos atributos.
- **Estado de interface** fica na conta, nunca em `localStorage` nem `sessionStorage`, e **o que o
  celular grava vai em chave com o prefixo `m.`**: filtro, tamanho de página, aba, visão, cartão
  recolhido. O computador não lê nem grava chave `m.`; o celular não grava chave do computador. Isso
  vale também para os hooks que a tela já usa (`useTableFilters`, `usePager`, `useUiState`): no ramo
  mobile a chave passa por `mobileKey(isMobile, 'chave')`. Veja "Chaves da conta", abaixo.
- **`index.html` e os manifestos do computador não mudam.** O que a instalação no celular precisa
  (manifesto mobile, ícone de 180 px, `viewport-fit=cover`, cor da barra) é posto no `<head>` por
  código desta pasta, só com a janela até 1023 px, e retirado ao sair dela (`install.ts`,
  `mobile-shell.tsx`).
- **O Abastecedor não tem o casco mobile** (ele não tem menu no navegador). Para ele nada muda em
  nenhuma largura: nem casco, nem a base de toque. Por isso o teste é `useMobileShell()` (largura e
  perfil), não `useIsMobile()` (só largura), e todo seletor de `base.css` leva a guarda
  `:not(:has(.shell:not(.shell--m)))`.
- **Trava.** Antes de entregar, rode a trava de regressão do computador (308 capturas comparadas
  pixel a pixel com a referência) e a conferência de impressão. Qualquer pixel diferente reprova.

Texto visível: português do Brasil com acentos e a versão em inglês no dicionário (`t.mobile`, em
`i18n/dictionaries.ts`). Sem reticências cortando texto: o texto quebra a linha e o cartão cresce.
Sem rolagem lateral da página. Cantos de 8 e 6 px (999 px só em ponto e barra). Laranja só em ação e
no item ativo. Um formato de selo (`tp-badge`).

## O que já está pronto

| Arquivo | O que é |
| --- | --- |
| `use-is-mobile.ts` | `useMobileShell()` (até 1023 px e perfil com casco: é o teste das telas), `useIsMobile()` (só a largura), `useIsPhone()` (até 767 px), `MOBILE_QUERY` |
| `use-mobile-ui-state.ts` | `useMobileUiState(chave, padrão)`: estado salvo na conta em `m.<chave>`; `mobileKey(isMobile, chave)` para os hooks que a tela já usa |
| `mobile-shell.tsx` | `MobileHeader` (cabeçalho compacto) e `MobileChrome` (rodapé e folhas do casco) |
| `mobile-tabbar.tsx` | Rodapé de cinco itens, com o Dashboard elevado e o entalhe |
| `mobile-menu-sheet.tsx` | Folha do Menu: todas as telas do perfil, busca e a conta |
| `mobile-shortcuts-sheet.tsx` | "Personalizar atalhos" do celular (`m.shortcuts`) |
| `mobile-sheet.tsx` | `MobileSheet`: folha de baixo para cima, acessível |
| `sheet-store.ts` | Folhas abertas agora (o rodapé baixa o botão do Dashboard); `useSheetOpen` para o que abre como folha sem ser `MobileSheet` |
| `mobile-list.tsx` | `MobileList` e `MobileCard`: tabela que vira lista de cartões; `breakable` para e-mail |
| `mobile-filter-sheet.tsx` | `MobileFilterButton` e `MobileFilterSheet`: os filtros da tabela numa folha |
| `icons.tsx` | Ícones Duotom por chave do `nav.ts` (`DuotomIcon`, `MobileNavIcon`) |
| `shortcuts.ts` | Os dois atalhos do rodapé por perfil, com a regra de reserva |
| `install.ts`, `mobile-install-sheet.tsx` | "Instalar aplicativo" (Android e iPhone) e o `<head>` da instalação |
| `tokens.css`, `base.css`, `shell.css`, `sheet.css`, `list.css` | O CSS do casco, importado por `index.css` |
| `telas.css` | Remendos de telas ainda não adaptadas (só o que fazia a página rolar de lado). A frente que adaptar a tela apaga a regra dela |
| `telas/` | O que é de uma tela só. Exemplo pronto: `telas/users-mobile-list.tsx` |

O casco é montado pelo `AppShell` quando `useMobileShell()` é verdadeiro. Com ele a `.shell` ganha a
classe `shell--m`. O título do cabeçalho compacto é o nome da tela no menu (`t.nav`), o mesmo do
rodapé; tela de detalhe (uma OS, um carro) mostra o título que ela declara e, se declarar a trilha
(`crumbs` com `to`), ganha a seta de voltar no lugar da marca. Nesse caso o botão "voltar" que a
tela põe nas ações (link `tp-btn` com a seta para a esquerda) é escondido pelo casco.

## Como adaptar uma tela

1. Na página, leia o corte: `const isMobile = useMobileShell();`
2. Onde a tela desenha a tabela, ponha o ramo: `isMobile ? <MinhaListaMobile ... /> : (<a tabela, intacta>)`.
3. Passe as chaves da conta por `mobileKey` (veja abaixo).
4. Crie `telas/<tela>-mobile-list.tsx` com `MobileList` e `MobileCard`. A página continua dona dos
   dados, dos filtros, da ordenação e da paginação, e passa tudo pronto (veja `users-page.tsx`).
5. CSS próprio da tela: arquivo novo nesta pasta, importado em `index.css`, dentro do `@media` do
   corte e com os seletores sob `.shell--m`. Se a tela tinha regra em `telas.css`, apague-a.
6. Confira em 360, 390, 430, 768 e 1023 px, e com o celular deitado (844 × 390), com toque; rode a
   trava e a conferência de impressão.

### Chaves da conta: o celular grava com `m.`

```tsx
const isMobile = useMobileShell();
const [showInactive, setShowInactive] = useUiState(mobileKey(isMobile, 'cad-usuarios.showInactive'), false);
const filters = useTableFilters(mobileKey(isMobile, 'usuarios'), rows, cols);   // "m.usuarios.filters" no celular
const pager = usePager(mobileKey(isMobile, 'usuarios'), filters.rows.length);   // "m.pageSize.usuarios" no celular
```

No computador `mobileKey` devolve a chave como veio, a de sempre. O que é só do celular usa
`useMobileUiState('frota.view', 'lista')`, que grava `m.frota.view`. Ler uma chave do computador para
servir de valor inicial é permitido (os atalhos do Menu fazem isso); gravar nela, nunca.

Já isolado no casco: o painel da ia.Transppass aberto ou fechado (no celular não é salvo), a conversa
aberta (`m.ia.conversation`) e os atalhos do Menu (`m.shortcuts`). Dado da conta que não é interface
(nome, foto, PIN, preferências de aviso, tema, idioma) é um só para a pessoa, em qualquer aparelho.

### `MobileList` e `MobileCard`

```tsx
<MobileList label="Contas">
  {rows.map((u) => (
    <MobileCard
      key={u.id}
      title={u.name}                 // o que identifica a linha
      subtitle={breakable(u.email)}  // linha de apoio, na largura inteira do cartão
      lead={<CarCode code="759" />}  // opcional: o carro, em destaque, antes do título
      badge={<span className="tp-badge tp-badge--success">Ativa</span>}  // o mesmo selo da tabela
      flag={<FailureFlags ... />}    // opcional: aviso em linha própria
      next="Falta a inspeção"        // opcional: o próximo passo
      meta={[{ label: 'Matrícula', value: u.registration }, { label: 'Prazo', value: '30/12', late: true }]}
      actions={<button className="tp-btn tp-btn--secondary">Liberar</button>}  // opcional
      onOpen={() => edit(u)}         // toque no cartão: o mesmo do clique na linha
      openLabel={`Editar ${u.name}`}
      muted={!u.isActive}
    />
  ))}
</MobileList>
```

Um cartão por linha da tabela. No tablet em pé a lista tem duas colunas. Nada é cortado: o texto
quebra a linha. Texto comprido sem espaço (e-mail) passa por `breakable`, que marca a quebra depois de
`@` e de ponto, para a palavra não ser partida em qualquer letra. A contagem e o paginador usam a
mesma palavra ("6 contas", "1–6 de 6 contas").

### `MobileFilterButton` (e `MobileFilterSheet`)

Recebe o `filters` do `useTableFilters` da página, criado com `mobileKey`: as mesmas colunas da
tabela do computador, gravadas na chave do celular. O botão mostra quantos filtros estão ligados e
abre a folha "Filtrar", com um campo por coluna (texto, número, lista em caixas de toque, período).

```tsx
const filters = useTableFilters(mobileKey(isMobile, 'usuarios'), rows, cols);
...
<div className="m-toolbar">
  <MobileFilterButton filters={filters} />
</div>
```

O filtro vale assim que é escolhido; "Aplicar" fecha a folha e "Limpar" desliga todos. O recorte da
frota (`filters.fleet`) e os controles próprios de coluna (`cells` da `FilterRow`) ainda não têm
campo na folha: a tela que precisar acrescenta.

### `MobileSheet`

```tsx
<MobileSheet open={open} onClose={() => setOpen(false)} title="Filtrar" footer={<>...</>}>
  ...
</MobileSheet>
```

Folha de baixo para cima: `role="dialog"`, `aria-modal`, título ligado, foco preso, Esc fecha, o foco
volta para quem abriu, e arrastar a alça fecha (`dragToClose={false}` desliga). Fecha também pelo X e
pelo véu. Com qualquer `MobileSheet` aberta, o botão do Dashboard baixa para dentro da barra e o
entalhe fecha, sozinho. Props: `top` (parte fixa sob o título), `footer`, `closeLabel`, `className`.
Botões do pé: `tp-btn ... m-btn--block` (e `m-btn--side` no secundário). Com o celular deitado (até
480 px de altura) a folha usa a altura toda e rola inteira, com o pé preso.

Painel que abre como folha sem ser uma `MobileSheet` (a central de avisos faz isso) avisa o rodapé
com `useSheetOpen(aberto, fechar)`.

### Classes prontas

- `.m-toolbar`: linha de ferramentas acima da lista (Filtrar, contagem).
- `.m-actbar`: barra de ação da tela presa acima do rodapé (Nova OS, enviar). O conteúdo ganha o respiro sozinho.
- `.m-empty`: estado vazio de lista ou de folha (`<b>` é o título).
- `.m-checks` e `.m-check`: caixas de marcar de toque, em grade.
- `.m-field`: campo de busca com ícone (o `<input>` leva a classe `tp-field-bare`).

## O que a base (`base.css`) já faz em toda tela, até 1023 px

- Alvo de toque de 44 px: `tp-btn`, `tp-btn--sm`, campos, caixas de marcar, filtros de coluna,
  paginação, segmentado, fechar de painel e de diálogo, recolher de cartão, itens de menu e de lista,
  seletor de período, ferramentas do painel da ia.Transppass. O "i" de dica, a chave liga/desliga e o
  fechar do aviso mantêm o desenho e ganham 44 px de área de toque.
- Campo com fonte de 16 px (o iPhone não amplia a tela ao focar).
- `Drawer` em tela cheia no celular e em folha no tablet; `Modal` em folha; o pé respeita a área segura.
- `tp-grid-2` em uma coluna no celular e em duas no tablet.
- Cabeçalho de cartão recolhível: o título reserva o lugar do botão de recolher e as ações descem.
- Altura de tela nas regras novas: `dvh`, nunca `vh`.

A base só muda **altura** de botão e de segmentado: largura, letra e arranjo de cada tela são da
frente da tela. Tela que ficou apertada com os 44 px se resolve no CSS dela, nesta pasta. Controle
que tem regra própria mais forte que a da base (um `min-height: 32px` com três classes, um `style`
no elemento) continua pequeno até a frente da tela tratar: meça os alvos da sua tela.

Regra nova em `base.css` leva a guarda do Abastecedor no seletor (copie de uma regra vizinha).

## Medidas do casco (`tokens.css`)

`--m-header-h` (52 px mais a área segura de cima), `--m-tabbar-h` (o que o rodapé ocupa agora: 68 px
no celular, 64 no tablet, mais a área segura; 0 sem rodapé ou com o teclado aberto), `--m-touch`
(44 px), `--m-kb` (altura coberta pelo teclado), `--m-safe-*` (área segura do aparelho).
Camadas: esmaecido 108, folha 109, rodapé 110, seletor de período flutuante 111, painel da
ia.Transppass 120; painéis e diálogos seguem em 500.

## O que não é do casco

- O serviço de segundo plano (`public/sw.js`) só cuida dos avisos (Web Push). Guardar telas para uso
  sem sinal é decisão do cliente, ainda em aberto: não acrescente `fetch` nem cache ali.
- As 646 dicas por `title=` e as dicas que só abrem por hover não funcionam no toque. Cada frente
  resolve as da tela dela; não crie novas.
