# DeltaChat

Chat em tempo real com canais, contas com senha e transmissão de tela. Os dados ficam no MySQL.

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
| `INVITE_CODE` | Opcional. Se tiver valor, só cria conta quem informar esse código |
| `PORT` | Opcional. Porta do servidor (padrão 3000) |

Na Hostinger, cadastre essas variáveis no painel do app Node.js em vez de subir o `.env`.

Para rodar no seu computador usando o MySQL da Hostinger, libere o seu IP em "MySQL remoto" no hPanel e use como `DB_HOST` o host que o painel mostra.

## O que fica onde

- **MySQL:** usuários (senha com hash scrypt), sessões, canais e mensagens.
- **Memória:** quem está online e quem está transmitindo. Isso some ao reiniciar, de propósito.

Tabelas: `users`, `sessions`, `channels`, `messages`.

## Como funciona

- `server.js`: servidor Node. Envia as novidades por SSE e recebe ações por POST.
- `db.js`: conexão com o MySQL, criação das tabelas e consultas.
- `index.html`: a interface inteira, no visual do Discord. Os ícones vêm do Font Awesome, carregado de um CDN.
- O login cria uma sessão de 30 dias, guardada num cookie `HttpOnly`.
- A tela vai direto entre os navegadores por WebRTC. O servidor só faz a apresentação entre eles.

## Limitações

- Fora do `localhost`, transmitir a tela exige HTTPS.
- Precisa de um único processo Node sempre ligado. Não funciona bem em funções serverless.
