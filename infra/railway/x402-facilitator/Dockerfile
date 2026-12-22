# Railway service "x402-facilitator" (public: x402.omegavault.tech). Build context: infra/railway/stage.sh x402-facilitator.
# Runs services/x402-facilitator: x402 verify/settle for USDC on Base and USDG on Robinhood Chain. Secret: the
# settlement key X402_FACILITATOR_PRIVATE_KEY (set from stdin, never in a file). Volume at /data for the consumed
# direct-transfer hashes. Not created yet: see infra/railway/README.md "x402 facilitator".
FROM node:26-slim
WORKDIR /repo
RUN npm install -g pnpm@11.17.0 && npm cache clean --force
COPY . .
RUN pnpm install --frozen-lockfile --prod=false --filter "@omega/x402-facilitator..." \
 && rm -rf /root/.cache /root/.local/share/pnpm/store
ENV NODE_ENV=production
# Runs as root like relayer: Railway mounts volumes root-owned, and /data holds the consumed-hash file.
CMD ["/repo/infra/railway/x402-facilitator/start.sh"]
