const GHCR_REGISTRY = 'ghcr.io/hyperlane-xyz';
const ABACUS_ARTIFACT_REGISTRY =
  'us-east1-docker.pkg.dev/abacus-labs-dev/hyperlane';
export const DockerImageNames = {
  AGENT: 'hyperlane-agent',
  MONOREPO: 'hyperlane-monorepo',
  NODE_SERVICES: 'hyperlane-node-services',
  FEE_QUOTING: 'hyperlane-fee-quoting',
} as const;

type DockerImageReposType = {
  [K in keyof typeof DockerImageNames]: `${typeof GHCR_REGISTRY}/${(typeof DockerImageNames)[K]}`;
};

export const DockerImageRepos = Object.fromEntries(
  Object.entries(DockerImageNames).map(([key, name]) => [
    key,
    `${GHCR_REGISTRY}/${name}`,
  ]),
) as DockerImageReposType;

export const UniversalRouterEngineDockerImageRepo = `${ABACUS_ARTIFACT_REGISTRY}/hyperlane-universal-router-engine`;

interface AgentDockerTags {
  relayer: string;
  relayerRC: string;
  relayerFastPath: string;
  validator: string;
  validatorRC: string;
  validatorFastPath: string;
  scraper: string;
}

interface BaseDockerTags extends AgentDockerTags {
  keyFunder: string;
  scraperProxy: string;
}

interface MainnetDockerTags extends BaseDockerTags {
  checkWarpDeploy: string;
  validatorMonitor: string;
  warpMonitor: string;
  rebalancer: string;
  feeQuoting: string;
  universalRouterEngine: string;
}

export const mainnetDockerTags: MainnetDockerTags = {
  // rust agents
  relayer: '9dac66d-20261210-143120',
  relayerRC: '9dac66d-20261210-143120',
  relayerFastPath: '9dac66d-20261210-143120',
  validator: 'e3a8e29-20261207-111422',
  validatorRC: 'e3a8e29-20261207-111422',
  validatorFastPath: 'e3a8e29-20261207-111422',
  scraper: '6cd8dc7-20261210-000657',
  // monorepo services
  checkWarpDeploy: 'main',
  validatorMonitor: '957cb09-20261021-152517',
  // standalone services
  keyFunder: 'fa8c137-20261120-114705',
  warpMonitor: '957cb09-20261021-152528',
  rebalancer: '957cb09-20261021-152528',
  scraperProxy: '8e917e2-20261210-181434',
  feeQuoting: '12d899d-20260325-184337',
  universalRouterEngine: 'main',
};

export const testnetDockerTags: BaseDockerTags = {
  // rust agents
  relayer: '9dac66d-20261210-143120',
  relayerRC: '9dac66d-20261210-143120',
  relayerFastPath: '9dac66d-20261210-143120',
  validator: 'e3a8e29-20261207-111422',
  validatorRC: 'e3a8e29-20261207-111422',
  validatorFastPath: 'e3a8e29-20261207-111422',
  scraper: '6cd8dc7-20261210-000657',
  // standalone services
  keyFunder: '957cb09-20261021-152528',
  scraperProxy: '8e917e2-20261210-181434',
};
