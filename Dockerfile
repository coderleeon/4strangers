FROM node:22-alpine

WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# server/ is the realtime backend; public/ is only needed so the container can
# also serve the UI for smoke tests.
COPY server ./server
COPY public ./public

ENV PORT=8787
EXPOSE 8787

CMD ["node", "server/index.js"]
