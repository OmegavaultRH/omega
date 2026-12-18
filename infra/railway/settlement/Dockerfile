# Railway service "settlement" (cron). Build context: the directory written by infra/railway/stage.sh settlement.
FROM node:26-slim
WORKDIR /repo
RUN npm install -g pnpm@11.17.0 && npm cache clean --force
COPY . .
RUN pnpm install --frozen-lockfile --prod=false --filter "@omega/settlement..." --filter "@omega/indexer..." \
 && rm -rf /root/.cache /root/.local/share/pnpm/store
ENV NODE_ENV=production
# Runs once and exits: Railway starts it on the cron schedule in railway.json.
CMD ["/repo/infra/railway/settlement/start.sh"]
