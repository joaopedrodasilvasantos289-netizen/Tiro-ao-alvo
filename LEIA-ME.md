# X1 Online — como colocar no ar

São 3 arquivos: `game.html` (o jogo), `server.js` (servidor das salas) e `package.json`.
Não precisa instalar nada (zero dependências), só Node 18+.

## Testar no PC / mesma rede Wi-Fi
1. `node server.js`
2. Abra `http://localhost:3000` (ou `http://IP-DO-PC:3000` nos celulares).

## Colocar na internet (grátis, ex.: Render.com)
1. Crie um repositório no GitHub com os 3 arquivos.
2. Render → New → Web Service → escolha o repositório.
3. Build Command: (vazio) · Start Command: `node server.js`
4. Abra o link `https://seu-app.onrender.com` nos dois celulares. Pronto.

Importante: abra o jogo **pelo link do servidor** (ele já entrega o game.html).
Se abrir o arquivo direto do celular, digite o endereço do servidor no campo "Servidor".
No plano grátis o servidor "dorme" após inatividade; o primeiro acesso pode demorar ~30s.

## Convite
Dentro da sala, CONVIDAR compartilha o link `.../?sala=CODIGO`.
