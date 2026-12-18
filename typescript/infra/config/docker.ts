const GHCR_REGISTRY = 'ghcr.io/hyperlane-xyz';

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
}

export const mainnetDockerTags: MainnetDockerTags = {
  // rust agents
  relayer: '6fff9eb-20261218-153747',
  relayerRC: '6fff9eb-20261218-153747',
  relayerFastPath: '6fff9eb-20261218-153747',
  validator: '6fff9eb-20261218-153747',
  validatorRC: '6fff9eb-20261218-153747',
  validatorFastPath: '6fff9eb-20261218-153747',
  scraper: '6fff9eb-20261218-153747',
  // monorepo services
  checkWarpDeploy: 'c5aca7e-20261218-162111',
  validatorMonitor: 'c5aca7e-20261218-162111',
  // standalone services
  keyFunder: 'c5aca7e-20261218-162132',
  warpMonitor: 'c5aca7e-20261218-162132',
  rebalancer: 'c5aca7e-20261218-162132',
  scraperProxy: 'c5aca7e-20261218-162132',
  feeQuoting: '12d899d-20260325-184337',
};

export const testnetDockerTags: BaseDockerTags = {
  // rust agents
  relayer: '6fff9eb-20261218-153747',
  relayerRC: '6fff9eb-20261218-153747',
  relayerFastPath: '6fff9eb-20261218-153747',
  validator: '6fff9eb-20261218-153747',
  validatorRC: '6fff9eb-20261218-153747',
  validatorFastPath: '6fff9eb-20261218-153747',
  scraper: '6fff9eb-20261218-153747',
  // standalone services
  keyFunder: 'c5aca7e-20261218-162132',
  scraperProxy: 'c5aca7e-20261218-162132',
};
