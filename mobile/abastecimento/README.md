# Aplicativo de abastecimento (Android)

Aplicativo do celular da bomba de diesel. O abastecedor:

1. abre o turno com o encerrante da bomba;
2. registra cada carro com três fotos: ônibus, hodômetro e visor da bomba;
3. fecha o turno com o encerrante de novo.

O celular lê o número em cada foto, e a pessoa só confere ou corrige. Cada registro é confirmado com o **PIN** de quem abasteceu.

O registro do aplicativo é o **dado oficial de consumo**: a soma do dia de cada carro vira o consumo daquele dia, e a remessa de dados não sobrescreve mais esse dia. No fechamento, o encerrante é comparado com a soma dos carros. Acima de **0,5%**, o PCM recebe o aviso no sininho e confere o turno, com as fotos, em **Consumo › Turnos da bomba**.

## Como funciona sem sinal

- **Fila de envio.** Tudo entra primeiro numa fila no celular (IndexedDB, com as fotos) e sobe na ordem em que foi feito: abertura, abastecimentos e fechamento. Sem sinal, a fila espera e tenta de novo quando a rede volta e a cada 20 segundos. O servidor não duplica nada, porque cada envio tem o seu id.
- **PIN no celular.** Na primeira vez em que a pessoa entra no celular, com e-mail, senha e internet, o servidor confere o PIN e entrega uma chave deste aparelho. A chave fica guardada cifrada com o PIN (PBKDF2 → AES-GCM). Daí em diante:
  - cada envio vai assinado com essa chave (HMAC), e o servidor confere a assinatura;
  - quem registrou fica provado mesmo que a sessão tenha expirado ou que outra pessoa esteja no celular;
  - 5 PINs errados seguidos tiram a pessoa do celular, que volta a entrar com a senha;
  - trocar ou zerar o PIN no sistema revoga as chaves; o que foi assinado antes continua valendo.
- **Lista de carros.** Carros diesel, bombas e últimos encerrantes ficam guardados no celular e se renovam a cada meia hora quando há sinal.
- **Celular compartilhado.** Na tela "Quem vai abastecer?", cada pessoa toca o próprio nome. O PIN é pedido na hora de confirmar.

## Leitura das fotos

Quem lê o texto é o ML Kit do Google, com o modelo dentro do APK: funciona sem internet. O plugin nativo está em `android/app/src/main/java/online/transppass/abastecimento/TextReaderPlugin.java`.

As regras que escolhem o número certo ficam em `src/lib/ocr.ts`, com testes em `src/lib/ocr.test.ts`:
- **Carro:** procura o prefixo do CCO (81759) ou o número da frota.
- **Hodômetro:** pega o número logo acima do último km conhecido do carro.
- **Visor da bomba:** prefere a linha dos litros à do total em reais; se o visor perdeu o ponto decimal, tenta dividir por 10 e por 100.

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
npm test           # regras de leitura das fotos
npm run typecheck
```

## Gerar o APK

Requisitos:
- **JDK 21**: o do Android Studio (`C:\Program Files\Android\Android Studio\jbr`) é o padrão; outro, via `FUEL_JAVA_HOME`.
- **Android SDK 35.**
- A **chave de assinatura** em `keystore/`, fora do git.

```bash
npm run apk        # build do app, cap sync e Gradle; o APK sai em release/Transppass-Abastecimento-<versão>.apk
```

- O endereço da API vem de `VITE_FUEL_API` no build. O padrão é `https://transppass.online/api`, e dá para trocar em **Ajustes**, no próprio app, quando a fila está vazia e não há turno aberto.
- A cada versão nova, suba `version` no `package.json`, e `versionCode` e `versionName` em `android/app/build.gradle`.

**A chave de assinatura (`keystore/abastecimento.jks` e `keystore/abastecimento.properties`) precisa ser guardada num lugar seguro, fora deste computador.** Sem ela, não é possível atualizar o app nos celulares: o Android só aceita a atualização assinada pela mesma chave. Perdida a chave, é preciso desinstalar o app (a fila do celular é perdida junto) e instalar de novo.

## Instalar nos celulares

1. Copie o APK para o celular (cabo, e-mail ou link).
2. Abra o arquivo e permita "instalar apps desta fonte" quando o Android perguntar.
3. Na primeira abertura, permita a câmera.
4. Cada abastecedor entra uma vez com e-mail e senha, e cria ou digita o PIN.

Antes de começar a usar, confira o número de bombas da garagem. A API lê a lista em `FUEL_PUMPS` (padrão `1,2,3`).
