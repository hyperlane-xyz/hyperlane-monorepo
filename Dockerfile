# syntax=docker/dockerfile:1.4
ARG NODE_VERSION=26.12.1
FROM node:${NODE_VERSION}-slim AS base

WORKDIR /hyperlane-monorepo

RUN apt-get update && apt-get install -y --no-install-recommends \
    git g++ make python3 python3-pip jq bash curl ca-certificates unzip \
    && rm -rf /var/lib/apt/lists/*

FROM base AS compilers

# Install Foundry (Linux binaries) - pinned version for reproducibility
ARG FOUNDRY_VERSION
ARG TARGETARCH
SHELL ["/bin/bash", "-c"]
RUN set -o pipefail && \
    ARCH=$([ "$TARGETARCH" = "arm64" ] && echo "arm64" || echo "amd64") && \
    curl --fail -L "https://github.com/foundry-rs/foundry/releases/download/${FOUNDRY_VERSION}/foundry_${FOUNDRY_VERSION}_linux_${ARCH}.tar.gz" | tar -xzC /usr/local/bin forge cast
SHELL ["/bin/sh", "-c"]

# Pre-download solc compiler to avoid flaky network issues during build.
# Hardhat downloads this on-demand, but the network request can timeout in CI.
#
# To update when changing solidity version in solidity/rootHardhatConfig.cts:
#   1. Find the commit hash: curl -s "https://binaries.soliditylang.org/linux-amd64/list.json" | jq '.releases["X.Y.Z"]'
#   2. Update SOLC_VERSION and SOLC_COMMIT below
ARG SOLC_VERSION=0.8.33
ARG SOLC_COMMIT=64118f21
RUN SOLC_BINARY="solc-linux-amd64-v${SOLC_VERSION}+commit.${SOLC_COMMIT}" && \
    SOLC_LIST_URL="https://binaries.soliditylang.org/linux-amd64/list.json" && \
    SOLC_BIN_URL="https://binaries.soliditylang.org/linux-amd64/${SOLC_BINARY}" && \
    CACHE_DIR="/root/.cache/hardhat-nodejs/compilers-v2/linux-amd64" && \
    mkdir -p "$CACHE_DIR" && \
    curl --retry 5 --retry-delay 5 --retry-all-errors -fsSL "$SOLC_LIST_URL" -o "$CACHE_DIR/list.json" && \
    curl --retry 5 --retry-delay 5 --retry-all-errors -fsSL "$SOLC_BIN_URL" -o "$CACHE_DIR/${SOLC_BINARY}" && \
    chmod +x "$CACHE_DIR/${SOLC_BINARY}"

# Keep the registry checkout independent of application source and build args.
FROM base AS registry
ARG REGISTRY_COMMIT="main"
RUN git clone https://github.com/hyperlane-xyz/hyperlane-registry.git /hyperlane-registry \
    && cd /hyperlane-registry \
    && git fetch origin "$REGISTRY_COMMIT" \
    && git checkout "$REGISTRY_COMMIT"

FROM base

RUN npm install --global pnpm@12.3.0

# Copy dependency inputs before application source.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY patches ./patches

COPY typescript/aleo-sdk/package.json ./typescript/aleo-sdk/
COPY typescript/ccip-server/package.json ./typescript/ccip-server/
COPY typescript/ccip-server/prisma ./typescript/ccip-server/prisma
COPY typescript/cli/package.json ./typescript/cli/
COPY typescript/cosmos-sdk/package.json ./typescript/cosmos-sdk/
COPY typescript/cosmos-types/package.json ./typescript/cosmos-types/
COPY typescript/deploy-sdk/package.json ./typescript/deploy-sdk/
COPY typescript/fee-quoting/package.json ./typescript/fee-quoting/
COPY typescript/forking-sdk/package.json ./typescript/forking-sdk/
COPY typescript/github-proxy/package.json ./typescript/github-proxy/
COPY typescript/helloworld/package.json ./typescript/helloworld/
COPY typescript/http-registry-server/package.json ./typescript/http-registry-server/
COPY typescript/infra/package.json ./typescript/infra/
COPY typescript/keyfunder/package.json ./typescript/keyfunder/
COPY typescript/provider-sdk/package.json ./typescript/provider-sdk/
COPY typescript/radix-sdk/package.json ./typescript/radix-sdk/
COPY typescript/tron-sdk/package.json ./typescript/tron-sdk/
COPY typescript/rebalancer/package.json ./typescript/rebalancer/
COPY typescript/rebalancer-sim/package.json ./typescript/rebalancer-sim/
COPY typescript/relayer/package.json ./typescript/relayer/
COPY typescript/scraper-proxy/package.json ./typescript/scraper-proxy/package.json
COPY typescript/sdk/package.json ./typescript/sdk/
COPY typescript/svm-sdk/package.json ./typescript/svm-sdk/
COPY typescript/starknet-sdk/package.json ./typescript/starknet-sdk/
COPY typescript/tsconfig/package.json ./typescript/tsconfig/
COPY typescript/utils/package.json ./typescript/utils/
COPY typescript/metrics/package.json ./typescript/metrics/
COPY typescript/warp-monitor/package.json ./typescript/warp-monitor/
COPY typescript/warp-widget/package.json ./typescript/warp-widget/
COPY typescript/widgets/package.json ./typescript/widgets/
COPY solidity/package.json ./solidity/
COPY solhint-plugin/package.json ./solhint-plugin/
COPY starknet/package.json ./starknet/

# Set dummy DATABASE_URL for ccip-server prisma generate during install
ENV DATABASE_URL="postgresql://placeholder:placeholder@localhost:5432/placeholder"

# Use the same store path for installs at build time and from the entrypoint.
ENV PNPM_CONFIG_STORE_DIR=/pnpm/store
ARG TARGETARCH
RUN --mount=type=cache,id=monorepo-pnpm-${TARGETARCH},target=/pnpm/store \
    pnpm install --frozen-lockfile

COPY --from=compilers /usr/local/bin/forge /usr/local/bin/cast /usr/local/bin/
COPY --from=compilers /root/.cache/hardhat-nodejs/compilers-v2 /root/.cache/hardhat-nodejs/compilers-v2

# Keep source layers reusable when other source trees or dependencies change.
COPY --link turbo.json ./
COPY --link typescript ./typescript
COPY --link solidity ./solidity
COPY --link solhint-plugin ./solhint-plugin
COPY --link starknet ./starknet
# infra test/solaxy-igp.test.ts imports this file and the infra build compiles tests
COPY --link rust/sealevel/environments/mainnet3/gas-oracle-configs.json ./rust/sealevel/environments/mainnet3/gas-oracle-configs.json

# The frozen install already checked the patches. pnpm 12.3.0 can report
# unchanged patches as modified and start a second install before a script.
RUN --mount=type=cache,id=monorepo-turbo-${TARGETARCH},target=/hyperlane-monorepo/.turbo/cache \
    --mount=type=cache,target=/root/.tron/solc \
    PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN=false pnpm build

# Baked-in registry version
# keep for back-compat until we update all usage of the monorepo image (e.g. key-funder)
ENV REGISTRY_URI="/hyperlane-registry"
COPY --link --from=registry /hyperlane-registry /hyperlane-registry

# Add entrypoint script that allows overriding the registry commit
COPY --link --chmod=755 docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
ENTRYPOINT ["docker-entrypoint.sh"]
