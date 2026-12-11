# Deskbell в контейнере. Секреты в образ не кладутся: токен и ключи приходят переменными окружения (см. docker-compose.yml).
FROM node:24-slim

ENV NODE_ENV=production
WORKDIR /app

# Сначала зависимости: слой пересобирается, только если поменялся package-lock.json
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

COPY src ./src

# База, заметки и резервные копии живут в томе, а не в образе
ENV DB_PATH=/data/deskbell.db \
    FACTS_PATH=/data/facts.md \
    BACKUP_DIR=/data/backups
RUN mkdir -p /data && chown node:node /data
VOLUME /data

USER node
# Node 24 запускает .ts напрямую, сборки нет
CMD ["node", "--disable-warning=ExperimentalWarning", "src/main.ts"]
