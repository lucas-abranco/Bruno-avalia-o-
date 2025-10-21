# Estágio 1: Builder - Instala dependências e gera Prisma
FROM node:20-alpine AS builder
WORKDIR /app

# Copia package.json e lock file
COPY services/orders-service/package*.json ./
# Copia o schema do Prisma
COPY services/orders-service/prisma ./prisma/

# Instala TODAS as dependências
RUN npm install

# Gera o Prisma Client
RUN npx prisma generate

# Copia o restante do código fonte
COPY services/orders-service/src ./src
COPY common ./common

# Cria/Atualiza o banco de dados SQLite do Orders
RUN npx prisma db push --skip-generate

# Estágio 2: Production - Copia artefatos do builder
FROM node:20-alpine
WORKDIR /app

# Copia dependências de produção, package.json, Prisma e banco
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/package*.json ./
COPY --from=builder /app/node_modules/.prisma ./node_modules/.prisma
COPY --from=builder /app/prisma ./prisma/
COPY --from=builder /app/prisma/dev.db ./prisma/dev.db

# Copia o código fonte
COPY --from=builder /app/src ./src
COPY --from=builder /app/common ./common

ENV PORT=3002
EXPOSE 3002

# Comando para iniciar
CMD ["npm", "start"]