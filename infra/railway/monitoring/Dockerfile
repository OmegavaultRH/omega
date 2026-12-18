# Railway service "monitoring" (internal: private network only, no public domain).
# Build context: the directory written by infra/railway/stage.sh monitoring.
FROM node:26-slim
WORKDIR /repo
RUN npm install -g pnpm@11.17.0 && npm cache clean --force
COPY . .
RUN pnpm install --frozen-lockfile --prod=false --filter "@omega/monitoring..." --filter "@omega/indexer..." \
 && rm -rf /root/.cache /root/.local/share/pnpm/store
ENV NODE_ENV=production
CMD ["/repo/infra/railway/monitoring/start.sh"]
