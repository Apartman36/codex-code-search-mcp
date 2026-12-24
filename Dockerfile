FROM node:22-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e

LABEL io.modelcontextprotocol.server.name="io.github.Apartman36/codex-code-search-mcp"

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

USER node

ENTRYPOINT ["node", "dist/server.js"]
