FROM node:22-alpine

WORKDIR /app

ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 \
    PUPPETEER_SKIP_DOWNLOAD=true \
    PUPPETEER_SKIP_CHROMIUM_DOWNLOAD=true

COPY package.json ./
RUN npm install --no-audit --no-fund

COPY tsconfig.json build.js scrapers-state.json ./
COPY src ./src

RUN npm run build

ENV NODE_ENV=production \
    PORT=7000

EXPOSE 7000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -qO- http://127.0.0.1:${PORT:-7000}/health || exit 1

CMD ["node", "dist/server.js"]
