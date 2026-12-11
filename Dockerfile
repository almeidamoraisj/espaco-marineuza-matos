FROM node:24-bookworm-slim

WORKDIR /app
COPY agenda.mjs duracoes.json ./
COPY dist/ ./dist/

CMD ["node", "agenda.mjs"]
