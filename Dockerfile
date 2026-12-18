# Container image for hosting the AI CSR (Render, Railway, Fly.io, any Docker host).
FROM node:22-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY server ./server
COPY public ./public
COPY scripts ./scripts
# Data (database, documents) lives here. Mount a persistent disk at /app/data to keep it.
RUN mkdir -p /app/data && chown -R node:node /app
USER node
ENV PORT=10000
EXPOSE 10000
CMD ["node", "--no-warnings", "server/index.js"]
