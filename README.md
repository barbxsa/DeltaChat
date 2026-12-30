# DeltaChat

Chat em tempo real no estilo do Discord: canais de texto, calls de voz, transmissão de tela, menções com @, GIFs e perfis com foto e capa. Os dados ficam no MySQL.

## Rodar

1. Copie `.env.example` para `.env` e preencha os dados do MySQL.
2. Instale e inicie:

```
npm install
npm start
```

Abra http://localhost:3000. A porta pode ser trocada pela variável `PORT`.

As tabelas são criadas sozinhas na primeira vez que o servidor sobe, junto com os canais `geral` e `links`.

## Variáveis

| Variável | Para que serve |
|---|---|
| `DATABASE_URL` | Conexão com o MySQL numa URL só (`mysql://usuario:senha@host:porta/banco`). A Hostinger cria esta sozinha ao ligar o banco ao app |
| `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_NAME` | Conexão campo a campo. Se preenchidas, têm prioridade sobre `DATABASE_URL` |
| `TURN_URL`, `TURN_USERNAME`, `TURN_CREDENTIAL` | Opcional. Servidor TURN para calls e tela funcionarem em redes mais fechadas. `TURN_URL` aceita vários endereços separados por vírgula |
| `KLIPY_API_KEY` | Opcional. Chave da KLIPY para a busca de GIFs (botão GIF e reações com GIF). Grátis em https://partner.klipy.com (API Keys). Sem ela, a busca avisa que não foi configurada |
| `INVITE_CODE` | Opcional. Se tiver valor, só cria conta quem informar esse código |
| `PORT` | Opcional. Porta do servidor (padrão 3000) |

Na Hostinger, cadastre essas variáveis no painel do app Node.js em vez de subir o `.env`.

Para rodar no seu computador usando o MySQL da Hostinger, libere o seu IP em "MySQL remoto" no hPanel e use como `DB_HOST` o host que o painel mostra.

## Admin

Admin pode renomear, reordenar e excluir canais (as mensagens vão junto ao excluir). Passe o mouse no canal para ver o lápis (editar) e a lixeira; na janela de edição as setas mudam a posição, e no computador dá para arrastar o canal na lista. Para tornar alguém admin, rode no phpMyAdmin:

```sql
UPDATE users SET is_admin = 1 WHERE name = 'Seu Nome';
```

A pessoa precisa recarregar a página para ver as lixeiras nos canais.

## O que fica onde

- **MySQL:** usuários (senha com hash scrypt, perfil e flag de admin), sessões, canais, mensagens e as imagens: perfil, capa e as enviadas no chat (tabela `media`). Ao apagar uma mensagem ou um canal, as imagens dele são apagadas junto.
- **Memória:** quem está online, quem está em cada call e quem está transmitindo. Isso some ao reiniciar, de propósito.

Tabelas: `users`, `sessions`, `channels`, `messages`, `media`, `reactions`. Colunas novas são criadas sozinhas quando o servidor sobe.

## Como funciona

- `server.js`: servidor Node. Envia as novidades por SSE e recebe ações por POST.
- `db.js`: conexão com o MySQL, criação das tabelas e consultas.
- `index.html`: a interface inteira, no visual do Discord. Os ícones vêm do Font Awesome, carregado de um CDN.
- O login cria uma sessão de 30 dias, guardada num cookie `HttpOnly`.
- Calls de voz e tela vão direto entre os navegadores por WebRTC. O servidor só faz a apresentação entre eles. Na call, cada pessoa conecta com cada outra, o que funciona bem até umas 6 a 8 pessoas.
- Menções ficam gravadas na mensagem como `<@id>` e aparecem como `@Nome`.
- Links do Tenor e do Giphy viram GIF: o servidor abre a página e pega o endereço do GIF (tag `og:image`). Links diretos de imagem `https` aparecem direto.

## Limitações

- Fora do `localhost`, calls e transmissão de tela exigem HTTPS.
- Sem TURN, a call ou a tela podem não conectar entre algumas redes (4G, redes de empresa).
- Precisa de um único processo Node sempre ligado. Não funciona bem em funções serverless.
