# Railway service "mcp-http" (public: mcp.omegavault.tech). Build context: infra/railway/stage.sh mcp-http.
# Runs services/mcp-http: the Omega MCP tools over Streamable HTTP, read and unsigned-build tools only. No key, no
# volume, no secret (a keyed RPC URL, if used, is set from stdin). Not created yet: see infra/railway/README.md
# "Hosted MCP server".
FROM node:26-slim
WORKDIR /repo
RUN npm install -g pnpm@11.17.0 && npm cache clean --force
COPY . .
RUN pnpm install --frozen-lockfile --prod=false --filter "@omega/mcp-http..." \
 && rm -rf /root/.cache /root/.local/share/pnpm/store
ENV NODE_ENV=production
USER node
CMD ["/repo/infra/railway/mcp-http/start.sh"]
