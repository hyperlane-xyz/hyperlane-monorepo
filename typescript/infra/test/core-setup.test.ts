import { expect } from 'chai';
import { constants } from 'ethers';
import { MultiProvider } from '@hyperlane-xyz/sdk';

import { getChain, getEnvAddresses } from '../config/registry.js';
import {
  coreAccounts,
  coreDelays,
  coreSetupSchema,
  recoveryValidators,
} from '../scripts/keys/core-setup.js';

describe('core provisioning', () => {
  const recoveryKey = '0x1111111111111111111111111111111111111111';
  it('requires a dedicated nonzero recovery validator', () => {
    const validators = recoveryValidators(recoveryKey);
    expect(validators).to.have.length(2);
    const aw = validators.find((v) => v !== recoveryKey);
    if (!aw) throw new Error('Missing AW validator');
    expect(() => recoveryValidators(aw)).to.throw('distinct');
    expect(() =>
      coreSetupSchema.parse({
        chain: 'base',
        recoveryKey: constants.AddressZero,
      }),
    ).to.throw();
    expect(() =>
      coreSetupSchema.parse({ chain: 'base', recoveryKey, owner: aw }),
    ).to.throw();
  });
  it('uses the same v3 pair and DAO ISM for two different Safes', () => {
    const provider = new MultiProvider({
      base: getChain('base'),
      ethereum: getChain('ethereum'),
    });
    const addresses = getEnvAddresses('mainnet3');
    const daoIsm = '0x2222222222222222222222222222222222222222';
    const { regularIca, awIca } = coreAccounts('base', daoIsm, provider);
    expect(regularIca.owner).not.to.equal(awIca.owner);
    for (const account of [regularIca, awIca]) {
      expect(account).to.include({
        localRouter: addresses.ethereum.interchainAccountRouterV3,
        routerOverride: addresses.base.interchainAccountRouterV3,
        ismOverride: daoIsm,
        userSalt: constants.HashZero,
      });
    }
    expect(coreDelays).to.deep.equal({
      coreConfig: 172800,
      coreUpgrade: 2592000,
    });
  });
});
