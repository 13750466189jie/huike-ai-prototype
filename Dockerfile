FROM node:22-bookworm-slim
WORKDIR /app
COPY server ./server
COPY app.css ./app.css
ENV HOST=0.0.0.0
ENV PORT=8787
ENV DATABASE_PATH=/data/huike.sqlite
ENV OUTBOUND_LIVE=false
EXPOSE 8787
VOLUME ["/data"]
CMD ["node", "server/src/server.js"]
