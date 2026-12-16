FROM node:24-slim

WORKDIR /app

COPY dist/sqlite-gateway/server.mjs /app/server.mjs
COPY dist/sqlite-gateway/server.mjs.map /app/server.mjs.map

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=8787
ENV DATA_DIR=/data

EXPOSE 8787

CMD ["node", "/app/server.mjs"]
