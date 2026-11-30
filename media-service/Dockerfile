FROM node:24-alpine AS build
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
CMD ["npx", "prisma", "migrate", "deploy"]

FROM node:24-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
# The Prisma CLI is a dev dependency that @prisma/client also lists as an optional peer, so npm
# keeps it unless optional packages are omitted too. The runtime needs neither.
# Install scripts stay off, except the Kafka client's: it downloads its prebuilt librdkafka binding.
RUN npm ci --omit=dev --omit=optional --ignore-scripts \
 && npm rebuild @confluentinc/kafka-javascript \
 && npm cache clean --force
COPY --from=build /app/dist ./dist
USER node
EXPOSE 8002
CMD ["node", "dist/server.js"]
