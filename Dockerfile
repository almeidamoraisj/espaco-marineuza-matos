FROM node:24-bookworm-slim

WORKDIR /app
RUN npm install --no-audit --no-fund web-push@3.6.7
COPY agenda.mjs push.mjs duracoes.json ./
COPY dist/ ./dist/

CMD ["node", "agenda.mjs"]
