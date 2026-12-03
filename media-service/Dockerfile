FROM node:24.23.0-alpine3.24@sha256:da569d43a16b0fb87cfd57abdbf55e8bf7175a19683ebca4328bbddb68061a4c AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY tsconfig.json prisma.config.ts ./
COPY prisma ./prisma
COPY src ./src
# Generates the Prisma client into src/generated, then compiles.
RUN npm run build

# Applies migrations (compose runs this stage once before the service starts), so the Prisma
# CLI never ships in the runtime image.
FROM build AS migrate
USER node
CMD ["npx", "prisma", "migrate", "deploy"]

FROM node:24.23.0-alpine3.24@sha256:da569d43a16b0fb87cfd57abdbf55e8bf7175a19683ebca4328bbddb68061a4c AS deps
WORKDIR /app
COPY package.json package-lock.json ./
# The Prisma CLI is a dev dependency that @prisma/client also lists as an optional peer, so npm
# keeps it unless optional packages are omitted too. The runtime needs neither.
# Install scripts stay off, except the Kafka client's: it downloads its prebuilt librdkafka binding.
RUN npm ci --omit=dev --omit=optional --ignore-scripts \
 && npm rebuild @confluentinc/kafka-javascript

# No package managers at runtime (F12): npm, npx, corepack and yarn are removed. Files are owned by
# root and the process runs as node, so it cannot change its own code.
FROM node:24.23.0-alpine3.24@sha256:da569d43a16b0fb87cfd57abdbf55e8bf7175a19683ebca4328bbddb68061a4c AS runtime
RUN apk upgrade --no-cache \
 && rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
           /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-v*
ENV NODE_ENV=production
WORKDIR /app
COPY package.json ./
COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
USER node
EXPOSE 8002
CMD ["node", "dist/server.js"]
