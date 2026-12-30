# DeltaChat

Chat em tempo real com salas e transmissão de tela, sem dependências.

## Rodar

```
npm start
```

Abra http://localhost:3000. A porta pode ser trocada pela variável `PORT`.

## Como funciona

- `server.js`: servidor Node. Envia as novidades por SSE e guarda tudo em memória.
- `index.html`: a interface inteira.
- A tela vai direto entre os navegadores por WebRTC. O servidor só faz a apresentação entre eles.

## Limitações

- Não há senha: quem tem o link entra.
- As mensagens somem quando o servidor reinicia.
- Fora do `localhost`, transmitir a tela exige HTTPS.
- Precisa de um processo Node sempre ligado. Não funciona bem em funções serverless.
