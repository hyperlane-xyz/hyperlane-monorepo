import { ethers } from 'ethers';

import {
  ChainMap,
  ChainSubmissionStrategy,
  HookConfig,
  HookType,
  HypTokenRouterConfig,
  IsmConfig,
  IsmType,
  SubmitterMetadata,
  TokenType,
  TxSubmitterType,
} from '@hyperlane-xyz/sdk';
import { Address, assert } from '@hyperlane-xyz/utils';

import { legacyEthIcaRouter } from '../../../../../src/config/chain.js';
import { RouterConfigWithoutOwner } from '../../../../../src/config/warp.js';
import { irregularSafes } from '../../governance/safe/irregular.js';
import { PAUSER } from '../../owners.js';

// HYPER and stHYPER routers on ethereum are owned by the HYPER AccessManager.
// Router changes are scheduled by the Irregular Safe (Seven Day role) and
// executed by the same Safe 7 days later.
const HYPER_ACCESS_MANAGER = '0x3D079E977d644c914a344Dcb5Ba54dB243Cc4863';

const remoteChains = ['arbitrum', 'base', 'bsc', 'optimism'] as const;
type RemoteChain = (typeof remoteChains)[number];

// The remote legs are owned by V1 (legacy) ICAs of the AccessManager, reached
// through the legacy ethereum ICA router and these legacy remote routers.
const legacyIcaRouters: Record<RemoteChain, Address> = {
  arbitrum: '0x91874Dbed74925dFe6059B90385EEb90DdE0B2E6',
  base: '0x4767D22117bBeeb295413000B620B93FD8522d53',
  bsc: '0x32A07c1B7a7fe8D4A0e44B0181873aB9d64C16c1',
  optimism: '0x03D6cC17d45E9EA27ED757A8214d1F07F7D901aD',
};

const legacyIcaOwners: Record<RemoteChain, Address> = {
  arbitrum: '0xB4819e005091c10851bd4f5ECFa91f724FE7E83d',
  base: '0xcE1F1eB67477c2Ca49946Bb4f0e676fbA8a5Ad87',
  bsc: '0x117E878B9f8b1C2B455d3636380C1ED26e5e826e',
  optimism: '0x9A7E243d6b7B9caA172B39c424A92df8282352Bf',
};

const RATE_LIMIT_DURATION_SECONDS = 86_400n;

// Whole tokens (18 decimals) to wei, rounded up to a multiple of the
// rate-limit window so the contracts store the value unchanged.
const dailyCapacity = (tokens: number): string => {
  const wei = ethers.utils.parseEther(tokens.toString()).toBigInt();
  const windows =
    (wei + RATE_LIMIT_DURATION_SECONDS - 1n) / RATE_LIMIT_DURATION_SECONDS;
  return (windows * RATE_LIMIT_DURATION_SECONDS).toString();
};

// n-of-n: mailbox default ISM verification, plus blacklist, pause and an
// inbound daily cap owned by the Turnkey pauser.
const getSecuredIsm = (inboundTokensPerDay: number): IsmConfig => ({
  type: IsmType.AGGREGATION,
  threshold: 4,
  modules: [
    { type: IsmType.MAILBOX_DEFAULT },
    { type: IsmType.BLACKLIST, owner: PAUSER, blacklistedIds: [] },
    { type: IsmType.PAUSABLE, owner: PAUSER, paused: false },
    {
      type: IsmType.RATE_LIMITED,
      owner: PAUSER,
      maxCapacity: dailyCapacity(inboundTokensPerDay),
      duration: RATE_LIMIT_DURATION_SECONDS,
    },
  ],
});

const getSecuredHook = (outboundTokensPerDay: number): HookConfig => ({
  type: HookType.AGGREGATION,
  hooks: [
    { type: HookType.MAILBOX_DEFAULT },
    { type: HookType.PAUSABLE, owner: PAUSER, paused: false },
    {
      type: HookType.RATE_LIMITED,
      owner: PAUSER,
      maxCapacity: dailyCapacity(outboundTokensPerDay),
      duration: RATE_LIMIT_DURATION_SECONDS,
    },
  ],
});

// Daily caps in message units: HYPER tokens, stHYPER vault shares.
const hyperCaps: Record<
  RemoteChain | 'ethereum',
  { ism: number; hook: number }
> = {
  arbitrum: { ism: 300_000, hook: 300_000 },
  base: { ism: 330_000, hook: 300_000 },
  bsc: { ism: 300_000, hook: 300_000 },
  ethereum: { ism: 300_000, hook: 470_000 },
  optimism: { ism: 300_000, hook: 300_000 },
};

// ~300k HYPER at 1.77 HYPER per share.
const ST_HYPER_SHARES_PER_DAY = 170_000;

const hyperMetadata = { name: 'Hyperlane', symbol: 'HYPER', decimals: 18 };
const stHyperMetadata = {
  name: 'Staked HYPER',
  symbol: 'stHYPER',
  decimals: 18,
};

const getRouterConfig = (
  routerConfig: ChainMap<RouterConfigWithoutOwner>,
  chain: string,
): RouterConfigWithoutOwner => {
  const config = routerConfig[chain];
  assert(config, `Missing router config for ${chain}`);
  return config;
};

export const getHYPERWarpConfig = async (
  routerConfig: ChainMap<RouterConfigWithoutOwner>,
): Promise<ChainMap<HypTokenRouterConfig>> => {
  const ethereum: HypTokenRouterConfig = {
    ...getRouterConfig(routerConfig, 'ethereum'),
    ...hyperMetadata,
    type: TokenType.synthetic,
    owner: HYPER_ACCESS_MANAGER,
    interchainSecurityModule: getSecuredIsm(hyperCaps.ethereum.ism),
    hook: getSecuredHook(hyperCaps.ethereum.hook),
  };

  const remotes = Object.fromEntries(
    remoteChains.map((chain): [string, HypTokenRouterConfig] => [
      chain,
      {
        ...getRouterConfig(routerConfig, chain),
        ...hyperMetadata,
        type: TokenType.synthetic,
        owner: legacyIcaOwners[chain],
        interchainSecurityModule: getSecuredIsm(hyperCaps[chain].ism),
        hook: getSecuredHook(hyperCaps[chain].hook),
      },
    ]),
  );

  return { ...remotes, ethereum };
};

export const getStHYPERWarpConfig = async (
  routerConfig: ChainMap<RouterConfigWithoutOwner>,
): Promise<ChainMap<HypTokenRouterConfig>> => ({
  bsc: {
    ...getRouterConfig(routerConfig, 'bsc'),
    ...stHyperMetadata,
    type: TokenType.syntheticRebase,
    collateralChainName: 'ethereum',
    owner: legacyIcaOwners.bsc,
    interchainSecurityModule: getSecuredIsm(ST_HYPER_SHARES_PER_DAY),
    hook: getSecuredHook(ST_HYPER_SHARES_PER_DAY),
  },
  ethereum: {
    ...getRouterConfig(routerConfig, 'ethereum'),
    ...stHyperMetadata,
    type: TokenType.collateralVaultRebase,
    // stHYPER ERC4626 vault
    token: '0xa860e01Cc4A889BB2917EC97104510A2e1Ae0e53',
    owner: HYPER_ACCESS_MANAGER,
    interchainSecurityModule: getSecuredIsm(ST_HYPER_SHARES_PER_DAY),
    hook: getSecuredHook(ST_HYPER_SHARES_PER_DAY),
  },
});

// AccessManager calls are scheduled (and later executed) by the Irregular Safe
// through a Safe Transaction Builder batch.
const accessManagerSubmitter: SubmitterMetadata = {
  type: TxSubmitterType.ACCESS_MANAGER,
  chain: 'ethereum',
  accessManagerAddress: HYPER_ACCESS_MANAGER,
  proposerSubmitter: {
    type: TxSubmitterType.GNOSIS_TX_BUILDER,
    chain: 'ethereum',
    safeAddress: irregularSafes.ethereum,
    version: '1.0',
  },
};

const getLegacyIcaSubmitter = (chain: RemoteChain): SubmitterMetadata => ({
  type: TxSubmitterType.INTERCHAIN_ACCOUNT,
  chain: 'ethereum',
  owner: HYPER_ACCESS_MANAGER,
  destinationChain: chain,
  originInterchainAccountRouter: legacyEthIcaRouter,
  destinationInterchainAccountRouter: legacyIcaRouters[chain],
  // IGP overpayment goes back to the Safe that pays for execute()
  refundAddress: irregularSafes.ethereum,
  internalSubmitter: accessManagerSubmitter,
});

const getStrategy = (
  chains: readonly RemoteChain[],
): ChainSubmissionStrategy => ({
  ethereum: { submitter: accessManagerSubmitter },
  ...Object.fromEntries(
    chains.map((chain) => [chain, { submitter: getLegacyIcaSubmitter(chain) }]),
  ),
});

export const getHYPERStrategyConfig = (): ChainSubmissionStrategy =>
  getStrategy(remoteChains);

export const getStHYPERStrategyConfig = (): ChainSubmissionStrategy =>
  getStrategy(['bsc']);
