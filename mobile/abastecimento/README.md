# Aplicativo de abastecimento (Android)

Aplicativo do celular da bomba de diesel. O abastecedor:

1. entra uma vez no celular e, a cada dia, toca o próprio nome em "Quem vai abastecer?";
2. registra cada carro em três passos: foto do ônibus, foto do hodômetro e duas fotos do visor da bomba, uma **antes** e outra **depois** de abastecer;
3. confere as leituras e confirma com o PIN.

Cada abastecimento vale sozinho: não há abertura nem fechamento, nem escolha de bomba (decisão do cliente em 22/12/2026, versão 1.2.0).

O celular lê o número em cada foto, e a pessoa só confere ou corrige. Cada registro é confirmado com o **PIN** de quem abasteceu.

Os litros do carro são a **leitura do fim menos a do início**. Isso serve aos dois tipos de bomba: se o visor zera a cada abastecimento, o início é 0 e os litros são a leitura do fim; se o visor acumula, vale a diferença. Fim menor que o início não avança. As duas leituras e as duas fotos ficam guardadas no registro.

Entre a foto do início e a do fim o carro fica alguns minutos na bomba. O abastecimento em andamento fica guardado no celular (com as fotos): se o Android fechar o aplicativo nesse meio, ele volta no passo em que parou, desde que não tenham passado 2 horas.

O registro do aplicativo é o **dado oficial de consumo**: a soma do dia de cada carro vira o consumo daquele dia, e a remessa de dados não sobrescreve mais esse dia. O PCM confere os registros, com as fotos, no sistema web, em **Consumo**.

## Como funciona sem sinal

- **Fila de envio.** Tudo entra primeiro numa fila no celular (IndexedDB, com as fotos) e sobe na ordem em que foi feito. Sem sinal, a fila espera e tenta de novo quando a rede volta e a cada 20 segundos. O servidor não duplica nada, porque cada envio tem o seu id.
- **PIN no celular.** Na primeira vez em que a pessoa entra no celular, com e-mail, senha e internet, o servidor confere o PIN e entrega uma chave deste aparelho. A chave fica guardada cifrada com o PIN (PBKDF2 → AES-GCM). Daí em diante:
  - cada envio vai assinado com essa chave (HMAC), e o servidor confere a assinatura;
  - quem registrou fica provado mesmo que a sessão tenha expirado ou que outra pessoa esteja no celular;
  - 5 PINs errados seguidos tiram a pessoa do celular, que volta a entrar com a senha;
  - trocar ou zerar o PIN no sistema revoga as chaves; o que foi assinado antes continua valendo.
- **Lista de carros.** Os carros diesel ficam guardados no celular e se renovam a cada meia hora quando há sinal.
- **Tela inicial do dia.** Mostra os abastecimentos de hoje feitos neste celular (soma dos litros, quantidade de carros diferentes e a lista com "na fila", "enviado" ou "recusado"). A lista fica guardada no celular (`src/lib/today.ts`) e zera quando vira o dia. O registro que o servidor recusou fica marcado na própria lista: continua "recusado" e fora da soma mesmo depois de sair da fila em Ajustes › Tirar da lista (a tecla pede confirmação no próprio aplicativo e diz o que se perde: o registro, as fotos e as leituras, que não serão enviados). A hora do registro é a da confirmação com o PIN.
- **Celular compartilhado.** Na tela "Quem vai abastecer?", cada pessoa toca o próprio nome. O PIN é pedido na hora de confirmar.

## Leitura das fotos

Quem lê o texto é o ML Kit do Google, com o modelo dentro do APK: funciona sem internet. O plugin nativo está em `android/app/src/main/java/online/transppass/abastecimento/TextReaderPlugin.java`.

As regras que escolhem o número certo ficam em `src/lib/ocr.ts`, com testes em `src/lib/ocr.test.ts`:
- **Carro:** procura o prefixo do CCO (81759) ou o número da frota.
- **Hodômetro:** pega o número logo acima do último km conhecido do carro.
- **Visor da bomba (início e fim):** prefere a linha dos litros à do total em reais; se o visor perdeu o ponto decimal, tenta dividir por 10 e por 100. Zero é leitura válida (visor zerado). No início, a pista é o fim do último abastecimento de hoje neste celular; no fim, o início mais os litros típicos do carro, e um número menor que o início perde.

**Segunda leitura (com sinal).** O leitor do celular erra em visor de sete segmentos. Quando há sinal, a mesma foto vai para o servidor (`POST /fuel/read-photo`), que devolve o número lido pela ia.Transppass em até 8 segundos; a foto é usada só para a leitura, não é gravada ali. As duas leituras são comparadas em `src/lib/read-decision.ts` (testes em `read-decision.test.ts`): iguais, confiança alta; só uma leu, vale essa; diferentes, vale a do servidor no visor da bomba, a que faz sentido depois do último km no hodômetro, e a do celular no carro quando ela bate com a lista pelo prefixo inteiro. Sem sinal, com erro ou passado o tempo, vale a leitura do celular. Em todos os casos a pessoa confere o número. As chamadas ficam em `src/lib/remote-read.ts`, e as telas leem as fotos por elas (`readVehiclePhoto`, `readOdometerPhoto` e `readPumpPhoto`); enquanto a leitura não chega, o botão do rodapé fica em "Lendo a foto".

No navegador (desenvolvimento) não há leitura: a foto é escolhida como arquivo e a pessoa digita os números.

## Perfil e contas

- O perfil **Abastecedor** é criado em Cadastros › Usuários.
- No sistema web, o abastecedor vê só **Meu perfil**, onde troca a senha e cadastra o PIN.
- O PIN também pode ser criado no próprio aplicativo, no primeiro acesso.
- O administrador também consegue registrar, para teste.

## Desenvolvimento

O app fica **fora dos workspaces** do monorepo, para que as dependências do Android não entrem no build do servidor. Ele usa `@app/shared` direto do código-fonte, pelo alias do Vite; para o `tsc`, usa o `dist` do pacote: rode `npm run build -w @app/shared` na raiz.

```bash
cd mobile/abastecimento
npm install
npm run dev        # http://localhost:5175, com /api encaminhado para a API em :3100
npm test           # leitura das fotos, fila de envio, lista do dia e atualização vinda da 1.1.0
npm run typecheck
```

## Visual: tema, componentes, abertura e ícone

O aplicativo tem uma estrutura só (painel e peças) em dois temas: o escuro "Bomba" e o claro "Painel de bomba" (chapa clara, faixa grafite no cabeçalho, números em cristal com moldura grafite). A pessoa escolhe em **Ajustes › Tema**: Claro, Escuro ou Automático (segue o aparelho). Quem nunca escolheu fica no Escuro.

- **Estrutura de cada tela.** Cabeçalho, um painel afundado com as peças em relevo dentro, e o rodapé preso com o botão de ação (66 px, ao alcance do polegar). Nos passos das fotos, o painel começa com as três esferas (ônibus, hodômetro, bomba) ligadas pelo canal que acende; a esfera da bomba mostra "foto 1 de 2" e "foto 2 de 2". Os números ficam em mostradores com vidro.
- **Tema** em `src/styles.css`: chassi, painéis afundados, peças em relevo com a luz vindo de cima, teclas com curso (afundam ao toque) e dígitos em Barlow Condensed. Toda cor, sombra, espaçamento, tamanho de letra e raio é variável: o `:root` traz o tema escuro, o bloco `html[data-theme='light']` troca os valores, e um terceiro bloco devolve as tintas claras ao cabeçalho grafite do tema claro. Regra nova não escreve cor solta, e variável nova nasce nos dois temas (`src/lib/theme.test.ts` confere). Laranja só no botão de ação (texto grafite) e no ponto do logotipo. Cores de estado: execução azul, espera cinza, atenção âmbar, atraso roxo, pronto verde, crítico vermelho.
- **Como o tema é aplicado** (`src/lib/theme.ts`). A escolha é do aparelho, não da pessoa, e vale desde a abertura e a tela de entrar. Fica em Preferences (chave `theme`: `light`, `dark` ou `auto`), com uma cópia em `localStorage` que um script curto do `index.html` lê para pôr `data-theme` no `<html>` antes do primeiro quadro. "Automático" segue o aparelho também com o aplicativo aberto (no Android, pelo aviso do `AppFramePlugin`). As barras do Android são pintadas pelas variáveis `--sys-*`: no claro, barra de status grafite (a faixa do cabeçalho sobe até a borda) com ícones claros, barra de navegação clara com ícones escuros, e as duas claras na abertura. No Android 8.0 a barra de navegação fica grafite no tema claro (ele não escurece os ícones dela). A barra de navegação copia a cor que a tela tem de fato na borda de baixo (o rodapé com a textura: `--sys-nav`). Três cuidados da abertura: enquanto ela copia o tom da janela do sistema (Android 8 a 12 com tema claro), as barras ficam nesse tom e só passam para o tema junto com a tela; depois que a janela do sistema sai, as barras são pintadas de novo algumas vezes, porque o Android 12 em diante as repõe pelo tema do manifesto nesse instante; e o modo do aparelho, para o Automático, é pedido também fora da abertura, para o caso de a ponte demorar.
- **Componentes** em `src/ui.tsx` (a lista está no topo do arquivo): `Screen`, `TopBar`, `BackKey`, `StatusPill`, `Panel`, `Piece`, `Lens`, `Sphere`, `StepRail`, `Field`, `SecretInput`, `MainAction`, `Button`, `IconButton`, `EditKey`, `Notice`, `State`, `Segmented`, `PinSheet`, `PinDisplay`, `PinPad`, `Flash` e `CarName`. O que é de uma tela só fica no CSS dela, em `src/screens/*.css` (prefixos `hm-` da tela inicial, `st-` dos ajustes, `fl-` do abastecimento).
- **Regras dos campos.**
  - O obrigatório vazio só fica vermelho depois que a pessoa toca no botão apagado (`tried` no `Field`, `onTry` no `MainAction`).
  - O botão principal fica apagado até completar, e o rodapé diz "Falta preencher: ..." ou, com erro à vista, "Falta corrigir: ..." (`fix`).
  - Senha e PIN têm sempre o olho.
  - Ao sair do campo, o número digitado aparece com os pontos de milhar (`format={asLiters}` ou `format={asKm}`), do jeito que o aplicativo o entendeu.
  - `editLabel` põe a tecla de corrigir ao lado do mostrador (`EditKey`, o lápis de 56 px: a mesma no carro, no hodômetro, na bomba e na conferência).
  - O texto do campo encolhe até caber (`useFitText`): número de mostrador e e-mail nunca terminam em reticências.
- **Botões.** Ação secundária é sempre tecla em relevo (`Button`); o encaixe afundado é só do botão apagado.
- **Avisos de resultado** ("Registrado", erro): faixa no topo do corpo da tela (`Flash`), que empurra o conteúdo e some sozinha; nada flutua por cima do título ou do mostrador.
- **Carro em andamento.** O abastecimento pela metade fica guardado no celular. Se o aplicativo fechar com a leitura do início da bomba já feita, ele reabre no passo em que parou; nos outros casos abre na tela inicial, que oferece "Continuar o ônibus". O carro em andamento vale por até 2 horas. Começar outro carro com a leitura do início guardada pede confirmação.
- **Medidas.** Alvo de toque com 56 px ou mais, texto de leitura com 16 px ou mais. As telas foram conferidas em 360 x 740, 412 x 915 e 320 x 640; em celular estreito (até 350 px) as linhas da conferência encolhem por `@media`, e os dígitos dos mostradores, por medição.
- **Fontes** dentro do aplicativo: Barlow (400 a 800) e Barlow Condensed (500, 600 e 700), pelo `@fontsource`, subconjunto latino. Nada vem de fora em tempo de execução.
- **Abertura.** A janela do Android (`Theme.SplashScreen`, fundo liso e o símbolo) mostra o símbolo no centro. `src/boot.tsx` desenha o mesmo quadro, chama `SplashScreen.hide()` e só então anima: o anel acende, "TRANSPPASS" sobe, "Abastecimento" entra com o canal e a versão aparece embaixo. A abertura fica ao menos 0,9 s e some por cima da primeira tela.
  - O símbolo tem 60 dp de largura nos dois lados: quem mudar um muda o outro (`ic_splash_mark.xml` e `.boot__mark`).
  - `AppFramePlugin.java` informa onde a área do aplicativo começa na janela, para o símbolo não pular na troca (`src/lib/shell.ts`).
  - A cor do chassi de cada tema (`#171817` no escuro, `#dfe2dc` no claro) aparece em `styles.css` (`--chassis-2`), `index.html`, `src/lib/theme.ts`, `capacitor.config.ts` (só a escura) e `res/values/colors.xml`. `src/lib/theme.test.ts` falha se uma cópia ficar para trás.
  - Tom da janela do Android. O padrão do manifesto é a janela grafite (`AppTheme.NoActionBarLaunch`): quem está no Escuro abre como sempre, em qualquer Android. Ao escolher Claro ou Automático, o Android 13 em diante passa a abrir a janela no tom da escolha (`AppFramePlugin.setSplash`, estilos `AppTheme.Launch.Light` e `AppTheme.Launch.Auto`). No Android 8 a 12 a janela continua grafite: a abertura do aplicativo nasce nesse tom (`data-tone`) e passa para o claro em 0,3 s, junto com a animação, sem corte.
  - A textura, o clarão e o disco da abertura clara só entram depois do primeiro quadro, que é cor lisa como a janela do Android.
- **Ícone**: o símbolo da Transppass sobre grafite, adaptativo em vetor (`res/drawable/ic_launcher_background.xml`, `ic_launcher_foreground.xml`, `ic_launcher_monochrome.xml`). Os PNG de reserva saem de `node scripts/make-icons.mjs`.
- **Botão voltar do Android** (`src/app.tsx`): fecha a folha do PIN, volta um passo do abastecimento ou da entrada e, de "Quem vai abastecer?", volta à tela inicial (a mesma tela tem a tecla de voltar no cabeçalho); só na tela inicial sai do aplicativo.

## Gerar o APK

Requisitos:
- **JDK 21**: o do Android Studio (`C:\Program Files\Android\Android Studio\jbr`) é o padrão; outro, via `FUEL_JAVA_HOME`.
- **Android SDK 35.**
- A **chave de assinatura** em `keystore/`, fora do git.

```bash
npm run apk        # build do app, cap sync e Gradle; o APK sai em release/Transppass-Abastecimento-<versão>.apk
```

- O endereço da API vem de `VITE_FUEL_API` no build. O padrão é `https://transppass.online/api`, e dá para trocar em **Ajustes**, no próprio app, quando a fila está vazia.
- A cada versão nova, suba `version` no `package.json`, e `versionCode` e `versionName` em `android/app/build.gradle`.
- A versão **1.1.0** (duas fotos da bomba) só deve ir para os celulares **depois** de o servidor estar atualizado: o envio dela leva as duas leituras dentro da assinatura, e um servidor antigo recusaria os registros. O servidor novo continua aceitando o 1.0.0.
- A versão **1.2.0** (sem abertura nem fechamento) manda o abastecimento sem `shiftClientId`, e o texto assinado leva essa posição vazia (`src/lib/record.ts`). Ela também só deve ir para os celulares **depois** de o servidor aceitar o registro sem esse campo.
- A versão **1.2.1** separa "Sem internet" (o aparelho está sem rede) de "Sem resposta do servidor" (há rede, mas a chamada falhou ou o servidor respondeu com erro), guarda o motivo da última falha e traz o bloco **Conexão** em Ajustes, com o botão "Testar conexão" (`GET /auth/me`, sem login, não grava nada; também na tela de entrar). Regras e textos em `src/lib/link.ts`; a ordem, a repetição e a espera da fila não mudaram. Sem ligação e sem nada na fila, o aplicativo verifica a ligação a cada 20 segundos e volta a "Online" sozinho; ao abrir, mostra "Verificando" até a primeira resposta. No Android, POST e PATCH (entrar, PIN, fila) saem direto pelo `CapacitorHttp.request`, com os mesmos dados que o `fetch` mandava e mais o prazo de conexão e de leitura (20 s nas telas, 60 s na fila): pelo `fetch`, o plugin ia sem prazo e não ouvia o cancelamento, e uma chamada podia não voltar nunca.
- A versão **1.3.0** traz o tema claro e a opção **Tema** em Ajustes. É só visual: não muda envio, fila nem servidor. Quem atualiza continua no Escuro até escolher outro.
- A versão **1.3.1** acerta os textos: o veículo é sempre "ônibus"; "enviar" no lugar de "subir"; "Tente novamente"; o PIN errado diz "PIN incorreto. Confira e tente novamente.", com as tentativas que restam na linha de baixo; e o que não é do aparelho manda avisar o PCM da garagem. Em Ajustes, "Tirar da lista" (registro recusado) e "Tirar do celular" (abastecedor) pedem confirmação no próprio aplicativo. Não muda envio, fila nem servidor. `src/lib/texts.test.ts` confere as frases.
- **Celular que já tinha a 1.1.0.** Ao abrir a 1.2.0, o que a versão antiga guardou da bomba é esquecido (`forgetLegacyShift`, em `src/lib/today.ts`); os carros de hoje passam para a lista do dia; o carro em andamento é retomado; e a fila antiga sobe como foi gravada e assinada, sem reescrever nada (`src/lib/sync.ts`). Envio antigo que o servidor não tem mais como aceitar (a abertura dele não está na fila do celular nem no servidor) fica como recusado, com texto próprio, e os abastecimentos novos sobem sem esperar por ele. Nenhuma tela antiga aparece. Testes em `today.test.ts` e `sync.test.ts`.

**A chave de assinatura (`keystore/abastecimento.jks` e `keystore/abastecimento.properties`) precisa ser guardada num lugar seguro, fora deste computador.** Sem ela, não é possível atualizar o app nos celulares: o Android só aceita a atualização assinada pela mesma chave. Perdida a chave, é preciso desinstalar o app (a fila do celular é perdida junto) e instalar de novo.

## Instalar nos celulares

1. Copie o APK para o celular (cabo, e-mail ou link).
2. Abra o arquivo e permita "instalar apps desta fonte" quando o Android perguntar.
3. Na primeira abertura, permita a câmera.
4. Cada abastecedor entra uma vez com e-mail e senha, e cria ou digita o PIN.
