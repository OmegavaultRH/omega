# Railway service "ceremony" (public: ceremony.omegavault.tech, volume /data). Build context: infra/railway/stage.sh ceremony.
# Runs contracts/circuits/ceremony/host.mjs: the hosted Groth16 phase-2 ceremony (docs/ceremony.md, "Founder runbook").
# Everything downloaded here is pinned: circom by sha256 (same digest GitHub publishes for the v2.2.3 release asset),
# the npm tree by package-lock.json, the phase-1 file by the blake2b published in the snarkjs README (ptau-manifest.json)
# plus its sha256.
FROM node:26-slim
WORKDIR /repo
COPY infra/railway/ceremony/fetch-pinned.mjs /tmp/fetch-pinned.mjs
RUN node /tmp/fetch-pinned.mjs https://github.com/iden3/circom/releases/download/v2.2.3/circom-linux-amd64 \
      sha256:85342c7ff332d948df7c0c50ecf201e6129349aef550ce873f3c811b79fe53a3 /usr/local/bin/circom \
 && circom --version | grep -qx 'circom compiler 2.2.3'
COPY contracts/circuits/package.json contracts/circuits/package-lock.json contracts/circuits/
RUN cd contracts/circuits && npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force
COPY contracts/circuits/ceremony contracts/circuits/ceremony
RUN cd contracts/circuits && node ceremony/fetch-ptau.mjs \
 && echo "3ef2ecc5b75d687048cf2d59195119b42fb07c5af639c5f283d84bfa69829e7f  build/ptau/powersOfTau28_hez_final_15.ptau" | sha256sum -c -
COPY contracts/circuits/src contracts/circuits/src
COPY infra/railway/ceremony infra/railway/ceremony
ENV NODE_ENV=production
CMD ["/repo/infra/railway/ceremony/start.sh"]
