FROM oven/bun:1
WORKDIR /app
COPY package.json ./
RUN bun install --production
COPY server.ts ./
CMD ["bun", "server.ts"]
