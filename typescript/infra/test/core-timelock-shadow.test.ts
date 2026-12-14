import { expect } from 'chai';
import { constants } from 'ethers';

import { IsmType } from '@hyperlane-xyz/sdk';

import { getCore } from '../config/environments/mainnet3/core.js';
import { getCheckDeployArgs } from '../scripts/check/check-utils.js';
import { projectCoreShadow } from '../scripts/core-shadow.js';

describe('mainnet3 core shadow', () => {
  const target = {
    coreConfig: '0x1111111111111111111111111111111111111111',
    coreUpgrade: '0x2222222222222222222222222222222222222222',
    awIca: '0x3333333333333333333333333333333333333333',
  };

  for (const chain of ['base', 'arbitrum', 'tron', 'coti']) {
    it(`preserves the ${chain} routing table, pauser and unrelated owners`, () => {
      const core = getCore();
      const config = core[chain];
      const { defaultIsm } = config;
      if (
        typeof defaultIsm === 'string' ||
        defaultIsm.type !== IsmType.AGGREGATION
      )
        throw new Error('Missing aggregation ISM');
      const [router, pauser] = defaultIsm.modules;
      if (typeof router === 'string' || router.type !== IsmType.ROUTING)
        throw new Error('Missing routing ISM');
      const before = JSON.stringify(config);
      const projected = projectCoreShadow(core, [chain], { [chain]: target });
      expect(Object.keys(projected)).to.deep.equal([chain]);
      expect(projected[chain]).to.deep.equal({
        ...config,
        ownerOverrides: {
          ...config.ownerOverrides,
          mailbox: target.coreConfig,
          proxyAdmin: target.coreUpgrade,
        },
        defaultIsm: {
          type: IsmType.AGGREGATION,
          threshold: 2,
          modules: [
            {
              type: IsmType.INCREMENTAL_ROUTING,
              owner: target.awIca,
              domains: router.domains,
            },
            pauser,
          ],
        },
      });
      expect(JSON.stringify(getCore()[chain])).to.equal(before);
    });
  }

  it('rejects origins, excluded destinations and missing core configs', () => {
    for (const chain of [
      'ethereum',
      'eden',
      'abstract',
      'krown',
      'viction',
      'lazai',
      'sonic',
      'solanamainnet',
    ]) {
      expect(() =>
        projectCoreShadow(getCore(), [chain], { [chain]: target }),
      ).to.throw('Unsupported core shadow destination');
    }
  });

  it('requires explicit matching chains and distinct nonzero addresses', () => {
    const core = getCore();
    for (const chains of [[], ['tron'], ['base', 'tron']]) {
      expect(() =>
        projectCoreShadow(core, chains, { base: target }),
      ).to.throw();
    }
    for (const awIca of [
      target.coreUpgrade,
      constants.AddressZero,
      undefined,
      'bad',
    ]) {
      expect(() =>
        projectCoreShadow(core, ['base'], { base: { ...target, awIca } }),
      ).to.throw();
    }
  });

  it('rejects unexpected default ISM topology', () => {
    const base = { ...getCore().base, defaultIsm: constants.AddressZero };
    expect(() =>
      projectCoreShadow({ base }, ['base'], { base: target }),
    ).to.throw('2-of-2');
  });

  it('prevents governance and transaction export in shadow mode', () => {
    const parse = (...args: string[]) =>
      getCheckDeployArgs()
        .exitProcess(false)
        .showHelpOnFail(false)
        .parseSync([
          '-e',
          'mainnet3',
          '-m',
          'core',
          '--coreShadow',
          'staged.json',
          ...args,
        ]);
    expect(() => parse('--govern')).to.throw('cannot govern');
    expect(() => parse('--transactionsFile', 'tx.json')).to.throw(
      'cannot govern',
    );
    expect(parse('--fork', 'base').coreShadow).to.equal('staged.json');
  });
});
