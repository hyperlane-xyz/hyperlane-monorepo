import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect } from 'chai';
import { constants, utils } from 'ethers';
import sinon from 'sinon';
import { TimelockController__factory } from '@hyperlane-xyz/core';
import {
  CANCELLER_ROLE,
  EXECUTOR_ROLE,
  EvmEventLogsReader,
  EvmTimelockDeployer,
  MultiProvider,
  PROPOSER_ROLE,
} from '@hyperlane-xyz/sdk';

import { TimelockPurpose } from '../config/environments/mainnet3/governance/timelock/core.js';
import { DEPLOYER } from '../config/environments/mainnet3/owners.js';

import { getEnvironmentConfig } from '../scripts/core-utils.js';
import { getChain, getEnvAddresses, getRegistry } from '../config/registry.js';
import {
  coreAccounts,
  getCoreMultiProvider,
  coreDelays,
  coreSetupSchema,
  provisionController,
  recoveryValidators,
  withCoreSetup,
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
  it('keeps validator order stable across address casing', () => {
    const key = '0xB000000000000000000000000000000000000000';
    expect(recoveryValidators(key)).to.deep.equal(
      recoveryValidators(key.toLowerCase()),
    );
  });

  it('only loads signers for an explicit deployment on the selected pair', async () => {
    const config = getEnvironmentConfig('mainnet3');
    const sandbox = sinon.createSandbox();
    try {
      const registry = sandbox
        .stub(config, 'getRegistry')
        .resolves(getRegistry());
      const signed = sandbox
        .stub(config, 'getMultiProvider')
        .resolves(MultiProvider.createTestMultiProvider());
      const readOnly = await getCoreMultiProvider('base', false);
      expect(signed.called).to.equal(false);
      expect(readOnly.tryGetSigner('base')).to.equal(null);
      expect(registry.firstCall.args[1]).to.deep.equal(['ethereum', 'base']);
      await getCoreMultiProvider('base', true);
      expect(signed.firstCall.args[3]).to.deep.equal(['ethereum', 'base']);
    } finally {
      sandbox.restore();
    }
  });
  it('locks the record before reading and releases it on failure', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'core-setup-'));
    const file = path.join(dir, 'base.json');
    const chains = ['base'];
    try {
      fs.writeFileSync(file, JSON.stringify({ chain: 'base', recoveryKey }));
      await assert.rejects(
        withCoreSetup(file, chains, true, async (setup, save) => {
          await assert.rejects(
            withCoreSetup(file, chains, true, async () => assert.fail()),
            { code: 'EEXIST' },
          );
          save?.({ ...setup, awIca: recoveryKey });
          throw new Error('interrupted');
        }),
        /interrupted/,
      );
      await withCoreSetup(file, chains, true, async (setup) => {
        expect(setup.awIca).to.equal(recoveryKey);
      });
    } finally {
      fs.rmSync(dir, { recursive: true });
    }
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

describe('core controllers', () => {
  const chain = 'test1';
  const regularIca = '0x1111111111111111111111111111111111111111';
  const coreConfig = '0x2222222222222222222222222222222222222222';
  const setup = { chain, regularIca, recoveryKey: regularIca };
  const purpose = TimelockPurpose.CoreConfig;
  const sandbox = sinon.createSandbox();
  afterEach(() => sandbox.restore());

  it('checkpoints the cached controller before role transactions', async () => {
    const mp = MultiProvider.createTestMultiProvider();
    const controller = new TimelockController__factory().attach(coreConfig);
    sandbox
      .stub(EvmTimelockDeployer.prototype, 'deployContractFromFactory')
      .resolves(Promise.resolve(controller));
    const configure = sandbox
      .stub(EvmTimelockDeployer.prototype, 'deployContracts')
      .rejects(new Error('role tx failed'));
    const save = sandbox.spy();
    await assert.rejects(
      provisionController(mp, { ...setup }, purpose, save),
      /role tx failed/,
    );
    expect(save.calledOnceWithExactly({ ...setup, coreConfig })).to.equal(true);
    sinon.assert.callOrder(save, configure);
    expect(
      configure.firstCall.thisValue.cachedAddresses[chain].TimelockController,
    ).to.equal(coreConfig);
  });

  it('rejects unlisted active grants and missing roles but allows revoked grants', async () => {
    const mp = MultiProvider.createTestMultiProvider();
    const provider = mp.getProvider(chain);
    const abi = TimelockController__factory.createInterface();
    const admin = utils.id('TIMELOCK_ADMIN_ROLE');
    const extra = '0x3333333333333333333333333333333333333333';
    const grants = [
      [admin, coreConfig],
      [admin, DEPLOYER],
      [admin, extra],
      [CANCELLER_ROLE, regularIca],
      [PROPOSER_ROLE, regularIca],
      [CANCELLER_ROLE, DEPLOYER],
      [EXECUTOR_ROLE, constants.AddressZero],
    ].map(([role, account], logIndex) => ({
      ...abi.encodeEventLog(abi.getEvent('RoleGranted'), [
        role,
        account,
        DEPLOYER,
      ]),
      address: coreConfig,
      blockNumber: 1,
      logIndex,
      transactionHash: constants.HashZero,
      transactionIndex: 0,
    }));
    const history = sandbox
      .stub(EvmEventLogsReader.prototype, 'getLogsByTopic')
      .resolves(grants);
    sandbox.stub(provider, 'getBlockNumber').resolves(1);
    let extraAdmin = false;
    sandbox.stub(provider, 'call').callsFake(async ({ data }) => {
      const { name, args } = abi.parseTransaction({ data: String(data) });
      if (name === 'getMinDelay')
        return abi.encodeFunctionResult(name, [coreDelays.coreConfig]);
      if (name === 'TIMELOCK_ADMIN_ROLE') return admin;
      const [role, account] = args;
      if (role === admin)
        return abi.encodeFunctionResult(name, [
          account === coreConfig || (extraAdmin && account === extra),
        ]);
      return abi.encodeFunctionResult(name, [
        role !== CANCELLER_ROLE || account !== regularIca,
      ]);
    });
    const check = () =>
      provisionController(mp, { ...setup, coreConfig }, purpose);
    await check();
    expect(history.firstCall.args[0]).to.deep.equal({
      contractAddress: coreConfig,
      eventTopic: abi.getEventTopic('RoleGranted'),
      toBlock: 1,
    });
    extraAdmin = true;
    await assert.rejects(check(), /Unexpected coreConfig role/);
    extraAdmin = false;
    grants.pop();
    await assert.rejects(check(), /Missing coreConfig grant/);
  });
});
