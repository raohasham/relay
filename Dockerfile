FROM node:24-bookworm-slim AS ui
WORKDIR /src
COPY package*.json ./
COPY sdk/package.json sdk/
COPY web/package.json web/
RUN npm ci
COPY sdk sdk
COPY web web
RUN npm run build && chmod -R a+rX web/dist
COPY scripts/notices.sh scripts/
RUN sh scripts/notices.sh ui /licenses

FROM node:24-bookworm-slim AS worker
WORKDIR /app
COPY --chown=node:node --from=ui /src/sdk/dist node_modules/@relay/workflow/dist
COPY --chown=node:node sdk/package.json node_modules/@relay/workflow/
COPY --chown=node:node examples/worker.mjs LICENSE ./
USER node
CMD ["node", "worker.mjs"]

FROM golang:1.26-alpine AS engine
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY internal internal
COPY cmd cmd
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /relay ./cmd/relay

COPY scripts/notices.sh scripts/
RUN CGO_ENABLED=0 sh scripts/notices.sh server /licenses

FROM alpine:3.23 AS relay
WORKDIR /app
COPY --from=engine /relay .
COPY --from=engine /licenses licenses/
COPY --from=ui /licenses licenses/
COPY --chmod=0444 LICENSE .
COPY --from=ui /src/web/dist web/dist
ENV RELAY_ADDR=0.0.0.0:3000
EXPOSE 3000
USER 65532:65532
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s CMD wget -Y off -q -O - http://127.0.0.1:3000/readyz || exit 1
ENTRYPOINT ["/app/relay"]
