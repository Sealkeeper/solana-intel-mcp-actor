FROM node:22-slim

LABEL maintainer="Sealkeeper"
LABEL org.opencontainers.image.title="Solana Onchain Risk & Perp-Edge MCP Server"
LABEL org.opencontainers.image.description="Zero-bloat Node 22 Pay-Per-Event Apify Actor & Streamable HTTP/SSE MCP Server"

WORKDIR /usr/src/app

ENV NODE_ENV=production

COPY package.json ./
COPY .actor ./.actor
COPY src ./src
COPY README.md ./

EXPOSE 3000

CMD ["node", "src/main.mjs"]
