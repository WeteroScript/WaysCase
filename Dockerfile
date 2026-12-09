FROM node:20-bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 ca-certificates \
 && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production PORT=3000 DATA_DIR=/data PYTHONUNBUFFERED=1
WORKDIR /app
COPY package.json package-lock.json ./
COPY server.mjs ./server.mjs
COPY lib ./lib
COPY public ./public
COPY bot ./bot
RUN mkdir -p /data && chown -R node:node /data /app/bot
VOLUME ["/data"]
USER node
EXPOSE 3000
CMD ["node", "/app/server.mjs"]
