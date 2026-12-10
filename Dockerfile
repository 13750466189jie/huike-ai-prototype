FROM node:22-bookworm-slim
WORKDIR /app
COPY server ./server
COPY app.css index.html app.js data.js doc.js ./
ENV HOST=0.0.0.0
ENV PORT=8787
ENV DATABASE_PATH=/data/huike.sqlite
ENV OUTBOUND_LIVE=false
EXPOSE 8787
VOLUME ["/data"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8787/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server/src/server.js"]
