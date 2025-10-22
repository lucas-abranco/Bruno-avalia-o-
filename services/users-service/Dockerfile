# Estágio 1: Builder - Instala dependências e gera Prisma
FROM node:20-alpine AS builder
WORKDIR /app

# Copia package.json e lock file (se existir)
COPY services/users-service/package*.json ./

# Copia o schema do Prisma ANTES de instalar dependências
COPY services/users-service/prisma ./prisma/

# --- ADICIONA A CÓPIA DO YAML AQUI ---
COPY services/users-service/openapi.yaml ./openapi.yaml
# ------------------------------------

# Instala TODAS as dependências (incluindo devDependencies como 'prisma')
RUN npm install

# Gera o Prisma Client (agora com as dependências instaladas)
RUN npx prisma generate

# Copia o restante do código fonte
COPY services/users-service/src ./src
COPY common ./common

# Cria/Atualiza o banco de dados SQLite
# Importante: Isso cria o arquivo dev.db dentro da imagem
RUN npx prisma db push --skip-generate

# Estágio 2: Production - Copia artefatos do builder e roda a aplicação
FROM node:20-alpine
WORKDIR /app

# Copia apenas as dependências de produção do estágio builder
COPY --from=builder /app/node_modules ./node_modules
# Copia package.json/package-lock.json
COPY --from=builder /app/package*.json ./
# Copia o Prisma Client gerado
COPY --from=builder /app/node_modules/.prisma ./node_modules/.prisma
# Copia o schema (necessário para o cliente em runtime)
COPY --from=builder /app/prisma ./prisma/
# Copia o arquivo do banco de dados SQLite criado
COPY --from=builder /app/prisma/dev.db ./prisma/dev.db

# Copia o código fonte da aplicação
COPY --from=builder /app/src ./src
COPY --from=builder /app/common ./common

# --- CORRIGE A CÓPIA DO YAML AQUI ---
# Copia o openapi.yaml DO ESTÁGIO BUILDER
COPY --from=builder /app/openapi.yaml ./openapi.yaml
# -----------------------------------

ENV PORT=3001
EXPOSE 3001

# Comando para iniciar a aplicação
CMD ["npm", "start"]