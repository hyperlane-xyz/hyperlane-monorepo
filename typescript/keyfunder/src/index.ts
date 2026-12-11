export { KeyFunderConfigLoader } from './config/KeyFunderConfig.js';
export {
  KeyFunderConfigSchema,
  RoleConfigSchema,
  IgpConfigSchema,
  SweepConfigSchema,
  ChainConfigSchema,
  MetricsConfigSchema,
  isValidCosmosBech32Address,
} from './config/types.js';
export type {
  KeyFunderConfig,
  KeyFunderConfigInput,
  RoleConfig,
  IgpConfig,
  SweepConfig,
  ChainConfig,
  MetricsConfig,
  ResolvedKeyConfig,
} from './config/types.js';

export {
  KeyFunder,
  calculateMultipliedBalance,
  parseAmountForDecimals,
  type KeyFunderOptions,
} from './core/KeyFunder.js';
export {
  assertCosmosAddressPrefix,
  connectCosmosChainClient,
  deriveCosmosAddressFromPrivateKey,
  isCosmosProtocol,
  type ConnectCosmosChainClientDeps,
  type CosmosChainClient,
} from './cosmos/CosmosChainClient.js';
export { KeyFunderMetrics } from './metrics/Metrics.js';
export {
  configureKeyFunderSigners,
  createEvmSigner,
  getChainPrivateKeyEnvVar,
  getPrivateKeyForChain,
  type ConfigureKeyFunderSignersOptions,
  type KeyFunderSignerSetup,
} from './utils/keyFunderSigners.js';
