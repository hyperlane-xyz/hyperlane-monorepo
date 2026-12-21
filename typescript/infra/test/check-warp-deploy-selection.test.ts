import { expect } from 'chai';
import { rejects } from 'node:assert/strict';
import sinon from 'sinon';

import { PartialRegistry } from '@hyperlane-xyz/registry';
import { TokenType, WarpRouteDeployConfigSchema } from '@hyperlane-xyz/sdk';

import { getWarpConfigMapFromMergedRegistry } from '../config/warp.js';
import { getWarpIdsToCheck } from '../scripts/check/warp-route-selection.js';

describe('check-warp-deploy registry reads', () => {
  it('classifies mixed routes with one metadata read per environment', async () => {
    const registry = new PartialRegistry({
      chainMetadata: { ethereum: {}, sepolia: { isTestnet: true } },
    });
    const reads = sinon.spy(registry, 'getMetadata');
    const options = {
      registry,
      supportedChains: new Set(['ethereum', 'sepolia']),
      registryWarpDeployConfigMap: {
        'A/ethereum': { ethereum: {} },
        'B/ethereum-sepolia': { ethereum: {}, sepolia: {} },
        'C/unknown': { unknown: {} },
        'D/attestation': { ethereum: {} },
        'E/ethereum-test': { ethereum: {} },
        'F/ethereum-staging': { ethereum: {} },
        'GSTAGE/ethereum': { ethereum: {} },
        'USDC/ethereum-form': { ethereum: {}, form: {} },
      },
    };
    expect(
      await getWarpIdsToCheck({ ...options, environment: 'mainnet3' }),
    ).to.deep.equal({
      warpIdsToCheck: ['A/ethereum', 'D/attestation'],
      routesWithUnsupportedChains: ['C/unknown (unknown)'],
    });
    sinon.assert.calledOnce(reads);
    expect(
      await getWarpIdsToCheck({ ...options, environment: 'testnet4' }),
    ).to.deep.equal({
      warpIdsToCheck: ['B/ethereum-sepolia'],
      routesWithUnsupportedChains: [],
    });
    sinon.assert.calledTwice(reads);
  });

  it('fills missing mailboxes from the ICA address snapshot and preserves overrides', async () => {
    const owner = '0x' + '11'.repeat(20);
    const mailbox = '0x' + '22'.repeat(20);
    const registry = new PartialRegistry({
      chainAddresses: { ethereum: { mailbox } },
    });
    const config = WarpRouteDeployConfigSchema.parse({
      ethereum: { owner, type: TokenType.native },
    });
    sinon.stub(registry, 'getWarpDeployConfigs').returns({
      'A/ethereum': config,
      'B/ethereum': { ethereum: { ...config.ethereum, mailbox: owner } },
    });
    const reads = sinon.spy(registry, 'getAddresses');
    const legReads = sinon.spy(registry, 'getChainAddresses');
    const configs = await getWarpConfigMapFromMergedRegistry(
      registry,
      registry.getAddresses(),
    );
    expect(configs['A/ethereum'].ethereum.mailbox).to.equal(mailbox);
    expect(configs['B/ethereum'].ethereum.mailbox).to.equal(owner);
    await rejects(
      getWarpConfigMapFromMergedRegistry(registry, {}),
      /Mailbox not found for ethereum/,
    );
    sinon.assert.calledOnce(reads);
    sinon.assert.notCalled(legReads);
  });
});
