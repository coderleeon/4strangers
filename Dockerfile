FROM node:22-alpine

WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# server/ is the realtime backend; public/ is only needed so the container can
# also serve the UI for smoke tests.
COPY server ./server
COPY public ./public

# The app reads PORT from the environment (Render, Railway, Riven, Fly all
# inject one) and binds 0.0.0.0. 8787 is only the fallback for local runs.
EXPOSE 8787

CMD ["node", "server/index.js"]
