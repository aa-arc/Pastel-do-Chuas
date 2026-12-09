# Configuração do endpoint de pedidos

O cardápio e o painel usam o projeto Firebase já existente `pastel-do-chuas`. O endpoint fica em um Cloudflare Worker Free, sem outro banco. Esta configuração ainda precisa ser feita pelo proprietário; nenhum recurso foi publicado nem recebeu credenciais nesta alteração.

## 1. Conferir os dados e regras atuais

1. No Console Firebase, selecione `pastel-do-chuas` e abra Realtime Database > Regras.
2. Salve uma cópia das regras atuais antes de qualquer mudança. **Não substitua as regras atuais diretamente pelo arquivo `database.rules.json`**: ele cobre os caminhos encontrados neste repositório, mas as regras implantadas não estavam disponíveis para inspeção.
3. O sistema de avaliações encontrado em `index.html` usa `localStorage` (`pastel_do_chuas_avaliacoes`); não foi encontrada leitura ou gravação de avaliações no RTDB. Preserve outras regras/caminhos encontrados no Console ao combinar as regras.
4. No Authentication > Usuários, copie os UIDs reais dos operadores. Em Realtime Database > Dados, cadastre cada um como `/admins/UID_REAL: true`. Não use e-mails, senhas ou UIDs presumidos. Essa allowlist deve ser mantida pelo Console; clientes não podem escrevê-la.

## 2. Publicar as regras de segurança manualmente

Combine `database.rules.json` com as regras que precisem ser preservadas no Console e revise o resultado antes de publicar. As regras propostas:

- negam leitura/escrita pública;
- permitem que um usuário autenticado leia somente sua própria entrada em `/admins`;
- permitem que operadores listados leiam e atualizem pedidos, inclusive registros legados;
- permitem que a credencial do endpoint leia/crie somente o pedido cujo ID está no token, e somente se ainda não existir;
- indexam `pedidos.criadoEm`, usado pelo painel.

A entrada `/admins/UID_REAL: true` pode ser criada pelo Console, que tem acesso administrativo; não conceda escrita nesse caminho aos clientes.

## 3. Preparar o Worker gratuito

1. Crie uma conta Cloudflare Free, instale/execute Wrangler e entre com `npx wrangler login`. Não ative o plano Workers Paid.
2. No projeto Google Cloud vinculado a `pastel-do-chuas`, crie uma conta de serviço dedicada. Não conceda papéis de administrador do Firebase/Realtime Database. Gere uma chave JSON apenas para assinatura de tokens Firebase Custom Auth; use-a para criar o secret do Worker e apague a cópia baixada após confirmar a publicação.
3. Na pasta `order-api`, configure `ALLOWED_ORIGINS` em `wrangler.toml` com a origem exata do site publicado (esquema e domínio, sem caminho; nunca use `*`). Os limites usam bindings do Workers Free: até 10 pedidos/minuto por IP e 5/minuto por telefone. São aproximados por localidade, não uma quota global rígida. Troque `namespace_id` 74001/74002 se já estiverem ocupados na sua conta.
4. Na pasta `order-api`, crie o secret do Worker executando `npx wrangler secret put FIREBASE_SERVICE_ACCOUNT_JSON` e forneça o conteúdo da chave JSON no prompt do Wrangler. Nunca cole a chave em HTML, no terminal compartilhado, no Git ou nesta conversa; revogue a chave se houver suspeita de exposição.
5. Publique com `npx wrangler deploy`. A URL terá o formato `https://pastel-do-chuas-orders.<subdominio-da-sua-conta>.workers.dev/order`.
6. Copie a URL gerada para a constante `ORDER_API_URL` no início do script do `index.html`, sem alterar a configuração Firebase real do painel. Publique os arquivos estáticos e o Worker.

O Worker assina um Firebase Custom Token com o segredo do serviço, troca-o pelo Firebase Auth e usa um token com UID `order-api` e claim `orderId` limitado à leitura e criação atômica de um único pedido ainda inexistente. O token, chave privada e tokens de banco nunca são enviados ao navegador. A conta de serviço não recebe papel IAM de leitura/escrita geral do RTDB; as regras limitam o token a um único caminho e não permitem atualização ou exclusão de pedidos pela credencial do endpoint.

## 4. Validar depois da implantação

Faça um pedido de teste durante o horário comercial e confirme que ele aparece no painel logado como operador. Teste também uma repetição usando a mesma tentativa, uma queda/reconexão de rede, preço adulterado no payload, tentativa de leitura de pedido com sessão de cliente e acesso ao painel por um UID ausente de `/admins`.

Os testes locais verificam cálculo/validação e simulam respostas do Firebase, mas não substituem testes no Console. Os limites do Workers são aproximados e regionais; tráfego distribuído pode ultrapassá-los, e usuários legítimos atrás do mesmo IP/telefone podem compartilhar a cota. Eles reduzem spam e consumo acidental, mas não garantem bloqueio absoluto de bots distribuídos. Limites estritos globais exigiriam coordenação persistente adicional, não incluída nesta solução gratuita.

## Configurações que dependem do proprietário

- Revisar/combinar e publicar regras no Console, preservando regras atuais desconhecidas.
- Cadastrar os UIDs reais dos operadores em `/admins`.
- Criar conta Cloudflare Free, configurar origem, IDs de namespace e secret da conta de serviço, publicar o Worker e copiar a URL final para o cardápio.
- Testar a credencial, as regras ativas e os fluxos reais com o painel e RTDB.

Preços do catálogo e taxa de entrega são conferidos e calculados pelo Worker a partir da lista de produtos e bairros espelhada do cardápio. O endpoint limita cada SKU e o pedido a 99 unidades, limita o troco informado a R$ 1.000,00 e valida o formato do telefone, mas não confirma a posse do telefone por SMS; sem um serviço adicional, não é possível garantir que o número informado seja real. Ao alterar preço, produto, horário ou taxa no futuro, atualize também `order-api/worker.mjs` e republique o Worker.
