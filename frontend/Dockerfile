# The app is static files: build them with Node, serve them with unprivileged nginx.
FROM node:24.22.2-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY . .
# Baked in at build time (Vite inlines import.meta.env).
ARG VITE_API_BASE_URL=http://localhost:8001
ARG VITE_DEV_TOOLS=false
ENV VITE_API_BASE_URL=$VITE_API_BASE_URL VITE_DEV_TOOLS=$VITE_DEV_TOOLS
RUN npm run build

FROM nginxinc/nginx-unprivileged:1.31.7-alpine AS runtime
# Origins the Content-Security-Policy allows besides the app itself; override per deployment.
ENV API_ORIGIN=http://localhost:8001 STORAGE_ORIGIN=http://localhost:8333
ENV PADDLE_SCRIPT_ORIGINS=https://cdn.paddle.com \
    PADDLE_FRAME_ORIGINS="https://sandbox-buy.paddle.com https://buy.paddle.com" \
    PADDLE_CONNECT_ORIGINS="https://*.paddle.com" \
    PADDLE_IMG_ORIGINS="https://*.paddle.com"
# The image runs envsubst on /etc/nginx/templates/*.template into /etc/nginx/conf.d at start.
COPY nginx/ /etc/nginx/templates/
COPY --from=build /app/dist /usr/share/nginx/html
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=3s --retries=5 CMD wget -q -O /dev/null http://127.0.0.1:8080/healthz || exit 1
