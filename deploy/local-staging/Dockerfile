FROM node:24-bookworm-slim AS build
WORKDIR /app
ENV ONNXRUNTIME_NODE_INSTALL_CUDA=skip
COPY package.json package-lock.json ./
COPY server/package.json server/package.json
COPY client/package.json client/package.json
COPY shared/package.json shared/package.json
COPY training/package.json training/package.json
RUN npm ci --no-audit --no-fund
COPY server/ server/
COPY shared/ shared/
RUN npm run build --workspace=server

FROM node:24-bookworm-slim
WORKDIR /app
COPY --from=build /app/node_modules/ node_modules/
COPY --from=build /app/server/dist/ server/dist/
COPY server/package.json server/package.json
COPY e2e/staging-preflight.mjs e2e/staging-preflight.mjs
COPY deploy/local-staging/tls-edge.mjs deploy/local-staging/generator.mjs deploy/local-staging/
RUN mkdir /app/story-fixtures
