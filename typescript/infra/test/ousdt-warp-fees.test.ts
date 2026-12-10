import { expect } from 'chai';

import { ChainSubmissionStrategy, TxSubmitterType } from '@hyperlane-xyz/sdk';
import { assert } from '@hyperlane-xyz/utils';

import {
  deploymentChains,
  getoUSDTStrategyConfig,
} from '../config/environments/mainnet3/warp/configGetters/getoUSDTTokenWarpConfig.js';
import { FileSubmitterMetadata } from '../config/environments/mainnet3/warp/configGetters/utils.js';

function isFileSubmitterMetadata(
  value: unknown,
): value is FileSubmitterMetadata {
  return (
    typeof value === 'object' &&
    value !== null &&
    'type' in value &&
    value.type === 'file' &&
    'filepath' in value &&
    typeof value.filepath === 'string'
  );
}

function feeSubmitterFor(strategy: ChainSubmissionStrategy[string]): unknown {
  if ('feeSubmitter' in strategy) {
    return strategy.feeSubmitter;
  }
  return undefined;
}

function assertFileFeeSubmitter(
  strategy: ChainSubmissionStrategy[string],
): asserts strategy is ChainSubmissionStrategy[string] & {
  feeSubmitter: FileSubmitterMetadata;
} {
  assert(
    isFileSubmitterMetadata(feeSubmitterFor(strategy)),
    'Expected file feeSubmitter',
  );
}

function hasSubmitterType(value: unknown): value is { type: string } {
  return (
    typeof value === 'object' &&
    value !== null &&
    'type' in value &&
    typeof value.type === 'string'
  );
}

describe('oUSDT warp fee strategy', () => {
  const originInterchainAccountRouter =
    '0x4444444444444444444444444444444444444444';

  it('writes Turnkey-owned fees to one fresh submission file', () => {
    const strategy = getoUSDTStrategyConfig(originInterchainAccountRouter);
    const turnkeyFeeChains = ['ethereum', 'celo', 'bsc', 'arbitrum'];

    let filepath: string | undefined;
    for (const chain of turnkeyFeeChains) {
      const chainStrategy = strategy[chain];
      assert(chainStrategy, `Expected strategy for ${chain}`);
      assertFileFeeSubmitter(chainStrategy);
      expect(chainStrategy.feeSubmitter.filepath).to.match(
        /^\/tmp\/ousdt-turnkey-fees-\d+\.json$/,
      );
      if (filepath === undefined) {
        filepath = chainStrategy.feeSubmitter.filepath;
      } else {
        expect(chainStrategy.feeSubmitter.filepath).to.equal(filepath);
      }
    }

    const tronFeeSubmitter = feeSubmitterFor(strategy.tron);
    assert(hasSubmitterType(tronFeeSubmitter), 'Expected Tron feeSubmitter');
    expect(tronFeeSubmitter.type).to.equal(TxSubmitterType.INTERCHAIN_ACCOUNT);
    expect(feeSubmitterFor(strategy.base)).to.equal(undefined);
  });

  it('uses timelock router submitters with AW safe or ICA proposers', () => {
    const strategy = getoUSDTStrategyConfig(originInterchainAccountRouter);

    for (const chain of deploymentChains) {
      const chainStrategy = strategy[chain];
      assert(chainStrategy, `Expected strategy for ${chain}`);
      const { submitter } = chainStrategy;
      assert(
        submitter.type === TxSubmitterType.TIMELOCK_CONTROLLER,
        `Expected timelock submitter for ${chain}`,
      );
      expect(submitter.proposerSubmitter.type).to.equal(
        chain === 'ethereum'
          ? TxSubmitterType.GNOSIS_TX_BUILDER
          : TxSubmitterType.INTERCHAIN_ACCOUNT,
      );
    }
  });
});
