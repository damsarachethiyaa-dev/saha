FROM node:26-alpine AS packages
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY crdt/package.json crdt/
COPY server/package.json server/
COPY web/package.json web/

FROM packages AS build
RUN npm ci
COPY crdt crdt
COPY server server
COPY web web
RUN npm run build -w web

FROM packages
RUN npm ci --omit=dev -w server -w crdt && npm cache clean --force
COPY crdt/src crdt/src
COPY server/src server/src
COPY --from=build /app/web/dist web/dist
USER node
ENV NODE_ENV=production
EXPOSE 4600
CMD ["node", "server/src/main.ts"]
