# ia.Transppass pelo WhatsApp

Guia de configuração da primeira versão: a pessoa escreve para o número da empresa no WhatsApp e a ia.Transppass responde ali, com os mesmos dados e as mesmas regras do sistema.

Informações da Meta conferidas em 29/12/2026 na documentação oficial (links no fim). Preços e versões mudam: confira de novo antes de contratar.

## 1. O que esta versão faz

- Só perguntas e respostas em texto. Não envia avisos por conta própria e não usa modelos de mensagem.
- Usa a plataforma oficial da Meta (WhatsApp Business Platform, Cloud API).
- É a mesma ia.Transppass do sistema: mesmas consultas, mesmas travas e a conversa fica gravada. A conversa do dia aparece na Mesa de análise, onde a pessoa pode continuar e ver tabelas e gráficos completos.
- Sem as variáveis de ambiente o canal fica desligado e nada muda no sistema.

## 2. O que criar na Meta

1. **Conta empresarial verificada** em business.facebook.com (Configurações do negócio > Central de segurança > verificação da empresa).
2. **Aplicativo** em developers.facebook.com: criar aplicativo do tipo Empresa e adicionar o produto **WhatsApp**. Isso cria a conta do WhatsApp Business (WABA) e um número de teste.
3. **Número dedicado**: em WhatsApp > Configuração da API, adicionar o número da empresa e confirmar por SMS ou ligação. O número não pode estar em uso no aplicativo WhatsApp comum nem no WhatsApp Business do celular. Definir o nome de exibição (passa por aprovação da Meta).
4. **Forma de pagamento**: cadastrar um cartão na conta do WhatsApp Business (Central de cobrança). Sem forma de pagamento, a Meta para de entregar as respostas quando a franquia gratuita do mês acaba.
5. **Token permanente**: em Configurações do negócio > Usuários > Usuários do sistema, criar um usuário do sistema (administrador), atribuir a ele o aplicativo e a conta do WhatsApp com controle total, e gerar um token sem expiração com as permissões `whatsapp_business_messaging` e `whatsapp_business_management`. Esse é o valor de `WHATSAPP_ACCESS_TOKEN`. O token temporário da tela de teste vence em 24 horas e não serve para produção.
6. **Identificador do número**: em WhatsApp > Configuração da API, copiar o "Identificador do número de telefone" (não é o telefone). É o valor de `WHATSAPP_PHONE_NUMBER_ID`.
7. **Segredo do aplicativo**: em Configurações do aplicativo > Básico, copiar a "Chave secreta do aplicativo". É o valor de `WHATSAPP_APP_SECRET`.
8. **Webhook**: em WhatsApp > Configuração > Webhook, informar:
   - URL de retorno: `https://SEU-DOMINIO/api/whatsapp/webhook`
   - Token de verificação: um texto longo escolhido por vocês, o mesmo de `WHATSAPP_VERIFY_TOKEN`.
   - Depois de verificar, assinar o campo **messages**. Nenhum outro campo é necessário.
   O sistema precisa estar no ar, com as variáveis já configuradas, antes de clicar em "Verificar e salvar".
9. **Modo ao vivo**: publicar o aplicativo (chave "Modo do aplicativo" em Ao vivo). Em modo de desenvolvimento só os números de teste cadastrados recebem resposta.

## 3. Variáveis de ambiente

Definir no servidor da API e reiniciar. Nunca colocar esses valores em e-mail, conversa ou repositório.

| Variável | Obrigatória | O que é |
| --- | --- | --- |
| `WHATSAPP_ACCESS_TOKEN` | Sim | Token permanente do usuário do sistema |
| `WHATSAPP_PHONE_NUMBER_ID` | Sim | Identificador do número na Cloud API |
| `WHATSAPP_VERIFY_TOKEN` | Sim | Texto combinado para a verificação do webhook |
| `WHATSAPP_APP_SECRET` | Sim | Chave secreta do aplicativo (confere a assinatura de cada aviso) |
| `WHATSAPP_GRAPH_VERSION` | Não | Versão da Graph API. Padrão: `v27.0` |
| `WHATSAPP_WEB_URL` | Não | Endereço público do sistema para o link da Mesa de análise. Padrão: `APP_URL` |

O canal só liga com as quatro obrigatórias. Faltando qualquer uma, o webhook responde 404 e o registro de subida da API diz qual falta. A ia.Transppass também precisa estar ligada no sistema.

## 4. Como cada pessoa se prepara

1. **Telefone**: em Meu perfil, preencher o telefone com DDD, o mesmo número do WhatsApp que a pessoa vai usar.
2. **RE**: é a matrícula do cadastro do usuário. Quem cadastra e corrige é o administrador, em Cadastros > Usuários.
3. **PIN**: em Meu perfil, item PIN de confirmação (4 a 6 números). É o mesmo PIN já usado na Garagem e no aplicativo de abastecimento.

Não entram: número que não está em nenhum cadastro, conta inativa, conta que ainda não trocou a senha provisória e o perfil Abastecedor. Esses recebem uma única resposta por dia, sem nenhum dado.

## 5. Como a pessoa usa

1. Envia qualquer mensagem para o número da empresa. Na primeira mensagem do dia, a ia.Transppass pede: "Envie seu RE e seu PIN, separados por espaço."
2. Responde, por exemplo, `12345 2027`. A identificação vale até a meia-noite (horário de São Paulo). Recomendação: apagar a mensagem com o PIN depois de entrar.
3. Se a pessoa já tinha enviado a pergunta antes de se identificar, ela é respondida em seguida (a pergunta fica guardada por 10 minutos).
4. Daí em diante, cada mensagem é uma pergunta. Comandos:
   - `nova conversa`: começa outro assunto.
   - `sair`: encerra a identificação do dia.
5. Tabelas chegam resumidas (até 10 linhas) e gráficos chegam como último valor, menor, maior e meta, com o link da Mesa de análise para ver tudo.

Proteções: 5 tentativas erradas de RE e PIN em 15 minutos travam o número por 15 minutos; uma pergunta por vez; até 20 perguntas por hora por pessoa; pergunta com até 1.500 caracteres; só texto (áudio, foto e arquivo recebem um aviso).

## 6. Como testar com o número de teste da Meta

1. No painel do aplicativo, em WhatsApp > Configuração da API, usar o "Número de teste" e cadastrar até cinco telefones de destino (cada um confirma por código).
2. Configurar as variáveis com o identificador do número de teste e um token (o temporário serve para o teste).
3. Configurar o webhook (passo 8 da seção 2). O painel deve mostrar a verificação concluída.
4. No cadastro de um usuário de teste, preencher telefone, RE e PIN.
5. Do telefone cadastrado, enviar "oi" para o número de teste. Deve chegar o pedido de RE e PIN.
6. Enviar o RE e o PIN, depois uma pergunta (por exemplo, "Como está o MKBF do mês?").
7. Conferir a conversa na Mesa de análise, em Conversas anteriores.
8. Testar também: PIN errado, um telefone que não está no cadastro, `sair` e `nova conversa`.

Se nada chegar: conferir se o campo **messages** está assinado, se a URL do webhook é a pública com `https`, se o aplicativo está em modo Ao vivo (ou o telefone está na lista de teste) e o registro da API (linhas "WhatsApp").

## 7. Custos (conferidos em 29/12/2026)

- A Meta cobra **por mensagem entregue**. A cobrança por conversa foi encerrada em 01/07/2025.
- Mensagens que a pessoa envia para a empresa **não são cobradas**.
- As respostas deste canal são "mensagens de serviço" (texto livre dentro da janela de atendimento de 24 horas, que abre a cada mensagem da pessoa). Elas foram gratuitas de 01/11/2024 a 30/09/2026. **Desde 01/10/2026 a Meta cobra por mensagem de serviço**, com a mesma tarifa das mensagens de utilidade e de autenticação do país.
- **Franquia gratuita**: 1.000 mensagens de serviço entregues por mês, por número da empresa. O que não for usado não acumula. Sem forma de pagamento cadastrada, a Meta entrega só até o fim da franquia.
- **Tarifa no Brasil**: a página de preços cita 0,68 centavo de dólar por mensagem de utilidade ou autenticação (referência de 01/07/2026). A tarifa em reais está na tabela de tarifas da Meta; contas do Brasil são faturadas em reais pela Facebook Brasil. Confirmar o valor em reais na tabela oficial antes de fechar o orçamento.
- **Conta prática**: cada resposta da ia.Transppass é normalmente uma mensagem (resposta muito longa pode sair em duas). O pedido de RE e PIN e a confirmação também contam. Uma pessoa que faz 5 perguntas por dia gera cerca de 7 mensagens por dia. Com 20 pessoas em 22 dias úteis: cerca de 3.000 mensagens por mês, 2.000 acima da franquia, na faixa de 14 dólares por mês pela tarifa citada.
- Este canal não usa modelos de mensagem (marketing, utilidade, autenticação), que são sempre cobrados.
- O uso da ia.Transppass em si (o processamento de cada pergunta) tem o mesmo custo de uma pergunta feita no sistema.

## 8. Limites desta primeira versão

- Só texto, só pergunta e resposta. Sem avisos automáticos, sem áudio, sem imagem, sem botões.
- A ia.Transppass só responde dentro da janela de 24 horas depois da última mensagem da pessoa (regra da Meta). Como ela só responde a quem acabou de escrever, isso não aparece no uso normal.
- Tabela com mais de 10 linhas e gráfico chegam resumidos; o completo fica na Mesa de análise.
- A identificação é por telefone do cadastro + RE + PIN, uma vez por dia. Quem estiver com o celular desbloqueado da pessoa, depois da identificação, consegue perguntar até a meia-noite ou até o `sair`.
- O PIN fica escrito na conversa do WhatsApp da pessoa até ela apagar a mensagem.
- Contas do WhatsApp que escondem o número (nome de usuário) não são atendidas: sem o número não há como conferir o cadastro.
- A pergunta à espera da identificação, a fila "uma por vez" e o limite por hora ficam na memória do servidor: um reinício zera esses controles (a identificação do dia não se perde).
- Vale para uma instância da API. Com mais de uma instância, esses controles de memória precisam ir para um armazenamento comum.

## 9. Fontes (Meta for Developers, consultadas em 29/12/2026)

- Preços da plataforma (modelo por mensagem, franquia, janela de atendimento): https://developers.facebook.com/documentation/business-messaging/whatsapp/pricing
- Mudança de preço das mensagens de serviço ("Upcoming pricing updates for Meta Business Agent, service and utility messages"): https://developers.facebook.com/documentation/business-messaging/whatsapp/pricing/non-template-messages
- Envio de mensagem de texto (formato e limite de 4.096 caracteres): https://developers.facebook.com/documentation/business-messaging/whatsapp/messages/text-messages
- Marcar mensagem como lida: https://developers.facebook.com/documentation/business-messaging/whatsapp/messages/mark-message-as-read
- Webhooks, visão geral (campo messages, reentregas): https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/overview
- Webhook de mensagem de texto (formato do aviso): https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/reference/messages/text
- Webhooks da Graph API (verificação e assinatura): https://developers.facebook.com/docs/graph-api/webhooks/getting-started
- Versões da Graph API: https://developers.facebook.com/docs/graph-api/changelog
- Tarifas por país: https://business.whatsapp.com/products/platform-pricing

Os nomes dos menus do painel da Meta (seção 2) mudam com frequência e não foram conferidos tela a tela: se um item não estiver onde este guia diz, procurar pelo nome do campo.
