import { rejects } from 'node:assert/strict';
import { expect } from 'chai';
import { BigNumber, constants, providers, utils } from 'ethers';
import sinon from 'sinon';

import { proxyFactoryFactories } from '@hyperlane-xyz/sdk';
import { ProtocolType } from '@hyperlane-xyz/utils';

import {
  checkFactory,
  destinations,
  registryGaps,
} from '../scripts/check/check-timelock-prereqs.js';

const mailbox = '0x1111111111111111111111111111111111111111';
const implementation = '0x2222222222222222222222222222222222222222';
const factory = '0x3333333333333333333333333333333333333333';

describe('timelock prerequisites', () => {
  afterEach(() => sinon.restore());

  it('includes Tron and keeps migration exclusions out of the target list', () => {
    expect(destinations).to.include.members([
      'base',
      'tron',
      'coti',
      'electroneum',
    ]);
    for (const chain of [
      'ethereum',
      'eden',
      'abstract',
      'sonic',
      'lazai',
      'krown',
      'viction',
      'solanamainnet',
    ]) {
      expect(destinations).not.to.include(chain);
    }
  });

  it('checks the origin tree without requiring destination factories', () => {
    expect(
      registryGaps('ethereum', { mailbox, interchainAccountRouterV3: factory }),
    ).to.deep.equal(['merkleTreeHook']);
  });

  it('reports every missing factory, including unrelated deployments the ism deployer would attempt', () => {
    const gaps = registryGaps('base', {
      mailbox,
      proxyAdmin: factory,
      interchainAccountRouterV3: implementation,
    });
    expect(gaps).to.have.members(Object.keys(proxyFactoryFactories));
  });

  it('rejects legacy aliases, zero addresses and malformed entries', () => {
    const gaps = registryGaps('base', {
      mailbox: constants.AddressZero,
      proxyAdmin: 'invalid',
      interchainAccountRouter: implementation,
      interchainAccountRouterV3: implementation,
      domainRoutingIsmFactory: factory,
      incrementalDomainRoutingIsmFactory: factory,
    });
    expect(gaps).to.include.members([
      'mailbox',
      'proxyAdmin',
      'incrementalDomainRoutingIsmFactory',
      'interchainAccountRouterV3',
    ]);
    expect(gaps).not.to.include('domainRoutingIsmFactory');
  });

  it('estimates the incremental factory without submitting anything', async () => {
    const provider = new providers.StaticJsonRpcProvider();
    const estimate = sinon
      .stub(provider, 'estimateGas')
      .resolves(BigNumber.from(123));
    const result = await checkFactory(provider, {}, ProtocolType.Ethereum);
    expect(result).to.deep.equal({ estimatedDeployGas: '123' });
    sinon.assert.calledOnceWithExactly(
      estimate,
      proxyFactoryFactories.incrementalDomainRoutingIsmFactory.getDeployTransaction(),
    );
    await rejects(
      checkFactory(provider, {}, ProtocolType.Tron),
      /Tron deployment path/,
    );
    sinon.assert.calledOnce(estimate);
  });

  for (const protocol of [ProtocolType.Tron, ProtocolType.Ethereum]) {
    it(`reads implementation code and simulates a clone on ${protocol}`, async () => {
      const provider = new providers.StaticJsonRpcProvider();
      const block = protocol === ProtocolType.Tron ? 'latest' : 100;
      sinon.stub(provider, 'getBlockNumber').resolves(100);
      const calls = sinon
        .stub(provider, 'call')
        .resolves(utils.hexZeroPad(implementation, 32));
      const code = sinon.stub(provider, 'getCode').resolves('0x1234');
      const addresses = {
        mailbox,
        incrementalDomainRoutingIsmFactory: factory,
      };
      expect(await checkFactory(provider, addresses, protocol)).to.deep.equal({
        block,
        implementation,
      });
      sinon.assert.calledOnceWithExactly(code, implementation, block);
      sinon.assert.calledTwice(calls);
      expect(calls.secondCall.args[1]).to.equal(block);
      code.resolves('0x');
      await rejects(
        checkFactory(provider, addresses, protocol),
        /No implementation code/,
      );
      sinon.assert.calledThrice(calls);
    });
  }
});
