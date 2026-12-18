# Railway service "relayer" (public: relay.omegavault.tech). Build context: infra/railway/stage.sh relayer.
# Runs services/relayer in RELAYER_MODE=live (one chain, local signer from the Railway secret RELAYER_SIGNER_KEY).
# Not created yet: see infra/railway/README.md "Relayer" for the order of steps.
FROM node:26-slim
WORKDIR /repo
RUN npm install -g pnpm@11.17.0 && npm cache clean --force
COPY . .
RUN pnpm install --frozen-lockfile --prod=false --filter "@omega/relayer..." \
 && rm -rf /root/.cache /root/.local/share/pnpm/store
ENV NODE_ENV=production
CMD ["/repo/infra/railway/relayer/start.sh"]
