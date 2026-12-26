import { IRegistry } from '@hyperlane-xyz/registry';
import { ChainMap, ChainMetadata, ChainName } from '@hyperlane-xyz/sdk';

import { getRegistryForEnvironment } from '../../../src/config/chain.js';
import { isEthereumProtocolChain } from '../../../src/utils/utils.js';

import { supportedChainNames } from './supportedChainNames.js';

export const environment = 'mainnet3';

export const ethereumChainNames = supportedChainNames.filter(
  isEthereumProtocolChain,
);

// Agent specific chain metadata overrides
// Such as minGasPrice, minFeePerGas, minPriorityFeePerGas
export const agentSpecificChainMetadataOverrides: ChainMap<
  Partial<ChainMetadata>
> = {
  coti: {
    transactionOverrides: {
      priorityFeeCap: 50 * 10 ** 9, // 50 gwei
    },
  },
  ink: {
    transactionOverrides: {
      minGasPrice: 1, // 1 wei
      minFeePerGas: 1, // 1 wei
      minPriorityFeePerGas: 1, // 1 wei
    },
  },
  krown: {
    transactionOverrides: {
      minGasPrice: 11 * 10 ** 5,
      minFeePerGas: 11 * 10 ** 5,
      minPriorityFeePerGas: 11 * 10 ** 5,
    },
  },
  ethereum: {
    transactionOverrides: {
      // The lander's gas escalator raises maxFeePerGas but not the tip. When the
      // RPC's eth_maxPriorityFeePerGas estimate is near-zero (~0.0001 gwei), the
      // head-of-line tx is submitted with an effectively zero tip and never mines,
      // freezing the EOA nonce and backing up the submit queue (incident 2026-12-04,
      // PD Q1BRCIRODCLDHE). Floor the tip so ethereum txs stay mineable.
      minPriorityFeePerGas: 1 * 10 ** 9, // 1 gwei tip floor
    },
  },
  eni: {
    transactionOverrides: {
      // ENI is Cosmos EVM (Ethermint) with a fixed 99 gwei base fee.
      // Cap the priority fee to prevent the gas escalation logic from
      // driving the effective gas price too high (median was 297 gwei without this).
      maxPriorityFeePerGas: 15 * 10 ** 9, // 15 gwei tip
    },
  },
  ethereum: {
    transactionOverrides: {
      // The default estimator takes the median of the last 10 blocks' p5 tips,
      // which is ~0 on ethereum and floors at 100000 wei (0.0001 gwei). Track the
      // p50 tip instead, floored for windows where fee history returns all-zero
      // rewards. A static 1 gwei floor made tips ~84% of ethereum delivery spend.
      // The 12-05 nonce stall was an insufficient-funds escalation, not the tip.
      priorityFeePercentile: 50,
      minPriorityFeePerGas: 5 * 10 ** 7, // 0.05 gwei tip floor
      // Replacement tip and max fee are capped at 3x the fresh estimate. Compute
      // both caps from at least 1 gwei, so a pending tip sent under the old 1 gwei
      // floor (or any tip below 2.7 gwei) can still take the 10% replacement bump.
      priorityFeeEscalationFloor: 1 * 10 ** 9,
    },
  },
  fluent: {
    transactionOverrides: {
      minGasPrice: 1 * 10 ** 6, // 0.001 gwei
      minFeePerGas: 1 * 10 ** 6, // 0.001 gwei
      minPriorityFeePerGas: 1 * 10 ** 6, // 0.001 gwei
    },
  },
  linea: {
    transactionOverrides: {
      // Linea's base fee is fixed at 7 wei, so the tip is the price. The default p5
      // estimator follows single blocks whose p5 tip is 1 gwei, so relayer tips swung
      // 0.07-1 gwei while the sequencer floor for a process tx was ~0.04 gwei. The
      // floor tracks L1 data cost: ~0.19 gwei at the 2026-12-05 L1 spike, the peak
      // since January. The cap keeps ~2.7x headroom over that.
      priorityFeeCap: 5 * 10 ** 8, // 0.5 gwei
    },
  },
  polygon: {
    transactionOverrides: {
      minPriorityFeePerGas: 25 * 10 ** 9, // 25 gwei
      priorityFeeCap: 250 * 10 ** 9, // 250 gwei
    },
  },
  zerogravity: {
    transactionOverrides: {
      minFeePerGas: 2 * 10 ** 9, // Preserve the existing agent minimum.
      minPriorityFeePerGas: 2 * 10 ** 9, // 2 gwei
      priorityFeeCap: 30 * 10 ** 9, // 30 gwei
    },
  },
};

// Chains without CoinGecko listings - these won't be overwritten by print-token-prices.ts
export const tokenPriceOverrides: ChainMap<string> = {
  tempo: '1', // pathUSD peg
  krown: '0.0015',
};

export const chainMetadataOverrides: ChainMap<Partial<ChainMetadata>> = {
  kyve: {
    gasPrice: {
      amount: '63.0',
      denom: 'ukyve',
    },
  },
  bsc: {
    transactionOverrides: {
      gasPrice: 1 * 10 ** 8, // 0.1 gwei
    },
  },
  sei: {
    // Sei's `eth_feeHistory` is not to spec and incompatible with ethers-rs,
    // so we force legacy transactions by setting a gas price.
    // A minimum fee of 100 gwei is imposed https://seitrace.com/proposal/83?chain=pacific-1
    transactionOverrides: {
      gasPrice: 101 * 10 ** 9, // 101 gwei
    },
  },
  // Deploy-only overrides, set when deploying contracts
  // xlayer: {
  //   blocks: {
  //     confirmations: 5,
  //   },
  // },
  // citrea: {
  //   blocks: {
  //     confirmations: 5,
  //   },
  // },
  // soneium: {
  //   blocks: {
  //     confirmations: 3,
  //   },
  // },
  // arbitrum: {
  //   blocks: {
  //     confirmations: 3,
  //   },
  // },
  // unichain: {
  //   blocks: {
  //     confirmations: 5,
  //   },
  // },
  // optimism: {
  //   blocks: {
  //     confirmations: 5,
  //   },
  // },
};

export const getRegistry = async (
  useSecrets = true,
  chains: ChainName[] = supportedChainNames,
): Promise<IRegistry> =>
  getRegistryForEnvironment(
    environment,
    chains,
    chainMetadataOverrides,
    useSecrets,
  );
