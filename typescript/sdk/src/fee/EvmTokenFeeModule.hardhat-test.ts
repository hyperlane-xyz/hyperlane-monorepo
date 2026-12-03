import { SignerWithAddress } from '@nomiclabs/hardhat-ethers/signers.js';
import { expect } from 'chai';
import { constants } from 'ethers';
import hre from 'hardhat';
import sinon from 'sinon';

import {
  CrossCollateralRoutingFee__factory,
  ERC20Test,
  ERC20Test__factory,
  RoutingFee__factory,
} from '@hyperlane-xyz/core';
import { assert } from '@hyperlane-xyz/utils';

import { TestChainName } from '../consts/testChains.js';
import { MultiProvider } from '../providers/MultiProvider.js';
import { randomAddress } from '../test/testUtils.js';
import { normalizeConfig } from '../utils/ism.js';

import { EvmTokenFeeModule } from './EvmTokenFeeModule.js';
import { BPS, HALF_AMOUNT, MAX_FEE } from './EvmTokenFeeReader.hardhat-test.js';
import {
  EvmTokenFeeReader,
  TokenFeeReaderParams,
} from './EvmTokenFeeReader.js';
import {
  CrossCollateralRoutingFeeConfigSchema,
  DEFAULT_ROUTER_KEY,
  LinearFeeConfig,
  OffchainQuotedLinearFeeConfig,
  ResolvedCrossCollateralRoutingFeeConfigInput,
  ResolvedTokenFeeConfigInput,
  RoutingFeeConfig,
  TokenFeeConfig,
  TokenFeeConfigSchema,
  TokenFeeType,
} from './types.js';
import { convertToBps } from './utils.js';

describe('EvmTokenFeeModule', () => {
  const test4Chain = TestChainName.test4;
  let multiProvider: MultiProvider;
  let signer: SignerWithAddress;
  let token: ERC20Test;
  let config: LinearFeeConfig;

  before(async () => {
    [signer] = await hre.ethers.getSigners();
    multiProvider = MultiProvider.createTestMultiProvider({ signer });
    const factory = new ERC20Test__factory(signer);
    token = await factory.deploy('fake', 'FAKE', '100000000000000000000', 18);
    await token.deployed();

    config = {
      type: TokenFeeType.LinearFee,
      owner: signer.address,
      token: token.address,
      maxFee: MAX_FEE,
      halfAmount: HALF_AMOUNT,
      bps: BPS,
    };
  });

  async function deployCrossCollateralRoutingFee(owner: string) {
    const factory = new CrossCollateralRoutingFee__factory(signer);
    const ccrf = await factory.deploy(owner);
    await ccrf.deployed();
    return ccrf;
  }

  async function expectTxsAndUpdate(
    feeModule: EvmTokenFeeModule,
    config: TokenFeeConfig,
    n: number,
    params?: Partial<TokenFeeReaderParams>,
  ) {
    const txs = await feeModule.update(config, params);
    expect(txs.length).to.equal(n);

    for (const { transaction } of txs) {
      await multiProvider.sendTransaction(test4Chain, transaction);
    }
  }

  function getLinearBps(feeConfig: TokenFeeConfig | undefined): number {
    assert(
      feeConfig?.type === TokenFeeType.LinearFee,
      `Must be ${TokenFeeType.LinearFee}`,
    );
    assert(feeConfig.bps !== undefined, 'LinearFee must define bps');
    return feeConfig.bps;
  }

  function getFeeToken(feeConfig: TokenFeeConfig | undefined): string {
    assert(feeConfig, 'Fee config must exist');
    assert(
      feeConfig.type !== TokenFeeType.CrossCollateralRoutingFee,
      'CrossCollateralRoutingFee does not have a token',
    );
    return feeConfig.token;
  }

  it('should create a new token fee', async () => {
    const module = await EvmTokenFeeModule.create({
      multiProvider,
      chain: TestChainName.test2,
      config,
    });
    const onchainConfig = await module.read();
    expect(normalizeConfig(onchainConfig)).to.deep.equal(
      normalizeConfig({
        ...config,
        maxFee: MAX_FEE,
        halfAmount: HALF_AMOUNT,
      }),
    );
  });

  it('should create a new token fee with bps', async () => {
    const module = await EvmTokenFeeModule.create({
      multiProvider,
      chain: test4Chain,
      config,
    });
    const onchainConfig = await module.read();
    assert(
      onchainConfig.type === TokenFeeType.LinearFee,
      `Must be ${TokenFeeType.LinearFee}`,
    );
    assert(
      onchainConfig.type === TokenFeeType.LinearFee,
      `Must be ${TokenFeeType.LinearFee}`,
    );
    expect(onchainConfig.bps).to.equal(BPS);
  });

  it('should deploy and read the routing fee config', async () => {
    const routingFeeConfig: RoutingFeeConfig = {
      feeContracts: {
        [test4Chain]: config,
      },
      owner: signer.address,
      token: token.address,
      type: TokenFeeType.RoutingFee,
    };
    const module = await EvmTokenFeeModule.create({
      multiProvider,
      chain: test4Chain,
      config: routingFeeConfig,
    });
    const routingDestination = multiProvider.getDomainId(test4Chain);
    const onchainConfig = await module.read({
      routingDestinations: [routingDestination],
    });
    expect(normalizeConfig(onchainConfig)).to.deep.equal(
      normalizeConfig(routingFeeConfig),
    );
  });

  describe('Update', async () => {
    it('should not update if the linear configs are the same', async () => {
      const module = await EvmTokenFeeModule.create({
        multiProvider,
        chain: test4Chain,
        config,
      });

      const txs = await module.update(config);
      expect(txs).to.have.lengthOf(0);
    });

    it('should not update if the routing configs are the same', async () => {
      const routingConfig = TokenFeeConfigSchema.parse({
        type: TokenFeeType.RoutingFee,
        owner: signer.address,
        token: token.address,
        feeContracts: {
          [test4Chain]: config,
        },
      });
      const module = await EvmTokenFeeModule.create({
        multiProvider,
        chain: test4Chain,
        config: routingConfig,
      });
      const chainId = multiProvider.getDomainId(test4Chain);
      const txs = await module.update(routingConfig, {
        routingDestinations: [chainId],
      });
      expect(txs).to.have.lengthOf(0);
    });

    it('should not update if providing a bps that is the same as the result of calculating with maxFee and halfAmount', async () => {
      const module = await EvmTokenFeeModule.create({
        multiProvider,
        chain: test4Chain,
        config,
      });
      const updatedConfig: ResolvedTokenFeeConfigInput = {
        type: TokenFeeType.LinearFee,
        owner: config.owner,
        token: config.token,
        bps: BPS,
      };
      const txs = await module.update(updatedConfig);
      expect(txs).to.have.lengthOf(0);
    });

    it(`should redeploy immutable fees if updating token for ${TokenFeeType.LinearFee}`, async () => {
      const module = await EvmTokenFeeModule.create({
        multiProvider,
        chain: test4Chain,
        config,
      });
      const updatedConfig = { ...config, bps: BPS + 1 };
      await expectTxsAndUpdate(module, updatedConfig, 0);
      const onchainConfig = await module.read();
      assert(
        onchainConfig.type === TokenFeeType.LinearFee,
        `Must be ${TokenFeeType.LinearFee}`,
      );
      expect(onchainConfig.bps).to.eql(updatedConfig.bps);
    });

    it(`should redeploy routing fees when nested fee config changes`, async () => {
      const feeContracts = {
        [test4Chain]: config,
      };
      const routingFeeConfig: TokenFeeConfig = {
        type: TokenFeeType.RoutingFee,
        owner: signer.address,
        token: token.address,
        feeContracts: feeContracts,
      };
      const module = await EvmTokenFeeModule.create({
        multiProvider,
        chain: test4Chain,
        config: routingFeeConfig,
      });
      const updatedConfig = {
        ...routingFeeConfig,
        feeContracts: {
          [test4Chain]: {
            ...feeContracts[test4Chain],
            bps: BPS + 1,
          },
        },
      };

      // 1 tx: setFeeContract to point to redeployed sub-fee
      await expectTxsAndUpdate(module, updatedConfig, 1, {
        routingDestinations: [multiProvider.getDomainId(test4Chain)],
      });
      const onchainConfig = await module.read({
        routingDestinations: [multiProvider.getDomainId(test4Chain)],
      });
      assert(
        onchainConfig.type === TokenFeeType.RoutingFee,
        `Must be ${TokenFeeType.RoutingFee}`,
      );
      expect(getLinearBps(onchainConfig.feeContracts[test4Chain])).to.equal(
        BPS + 1,
      );
    });

    it('should transfer ownership if they are different', async () => {
      const module = await EvmTokenFeeModule.create({
        multiProvider,
        chain: test4Chain,
        config,
      });
      await expectTxsAndUpdate(module, { ...config, owner: config.owner }, 0);
      const newOwner = randomAddress();
      await expectTxsAndUpdate(module, { ...config, owner: newOwner }, 1);
      const onchainConfig = await module.read();
      assert(
        onchainConfig.type === TokenFeeType.LinearFee,
        `Must be ${TokenFeeType.LinearFee}`,
      );
      expect(normalizeConfig(onchainConfig).owner).to.equal(
        normalizeConfig(newOwner),
      );
    });

    it('should redeploy routing fees when nested owner changes', async () => {
      const feeContracts = {
        [test4Chain]: config,
      };
      const routingFeeConfig: TokenFeeConfig = {
        type: TokenFeeType.RoutingFee,
        owner: signer.address,
        token: token.address,
        feeContracts: feeContracts,
      };
      const module = await EvmTokenFeeModule.create({
        multiProvider,
        chain: test4Chain,
        config: routingFeeConfig,
      });

      const newOwner = normalizeConfig(randomAddress());
      // 2 txs: sub-fee ownership transfer + routing fee ownership transfer
      await expectTxsAndUpdate(
        module,
        {
          ...routingFeeConfig,
          owner: newOwner,
          feeContracts: {
            [test4Chain]: {
              ...feeContracts[test4Chain],
              owner: newOwner,
            },
          },
        },
        2,
        {
          routingDestinations: [multiProvider.getDomainId(test4Chain)],
        },
      );
      const onchainConfig = await module.read({
        routingDestinations: [multiProvider.getDomainId(test4Chain)],
      });
      assert(
        onchainConfig.type === TokenFeeType.RoutingFee,
        `Must be ${TokenFeeType.RoutingFee}`,
      );
      expect(normalizeConfig(onchainConfig).owner).to.equal(newOwner);
      expect(
        normalizeConfig(onchainConfig.feeContracts[test4Chain]).owner,
      ).to.equal(newOwner);
    });

    it('sends routing fee and sub-fee transactions from their own current owners', async () => {
      const routingOwner = '0x1000000000000000000000000000000000000001';
      const subFeeOwner = '0x2000000000000000000000000000000000000002';
      const newOwner = '0x3000000000000000000000000000000000000003';
      const test3Chain = TestChainName.test3;
      const routingDestinations = [
        multiProvider.getDomainId(test3Chain),
        multiProvider.getDomainId(test4Chain),
      ];
      const routingFeeConfig = (
        owner: string,
        subOwner: string,
        destinations: string[],
      ): TokenFeeConfig => ({
        type: TokenFeeType.RoutingFee,
        owner,
        token: token.address,
        feeContracts: Object.fromEntries(
          destinations.map((destination): [string, LinearFeeConfig] => [
            destination,
            {
              type: config.type,
              owner: subOwner,
              token: config.token,
              maxFee: config.maxFee,
              halfAmount: config.halfAmount,
              bps: config.bps,
            },
          ]),
        ),
      });
      const module = await EvmTokenFeeModule.create({
        multiProvider,
        chain: test4Chain,
        config: routingFeeConfig(signer.address, signer.address, [
          test3Chain,
          test4Chain,
        ]),
      });
      // Hand the routing fee and its sub-fees to distinct non-deployer owners.
      await expectTxsAndUpdate(
        module,
        routingFeeConfig(routingOwner, subFeeOwner, [test3Chain, test4Chain]),
        3,
        { routingDestinations },
      );
      const current = await module.read({ routingDestinations });
      assert(
        current.type === TokenFeeType.RoutingFee,
        `Must be ${TokenFeeType.RoutingFee}`,
      );
      const routingFee = module.serialize().deployedFee.toLowerCase();
      const test4SubFee = current.feeContracts[test4Chain]?.address;
      assert(test4SubFee, 'Expected a test4 sub-fee');

      const txs = await module.update(
        routingFeeConfig(newOwner, newOwner, [test4Chain]),
        { routingDestinations },
      );

      expect(
        txs.map(({ chain, sender, transaction }) => ({
          chain,
          sender: sender?.toLowerCase(),
          to: transaction.to?.toLowerCase(),
        })),
      ).to.deep.equal([
        {
          chain: test4Chain,
          sender: subFeeOwner,
          to: test4SubFee.toLowerCase(),
        },
        { chain: test4Chain, sender: routingOwner, to: routingFee },
        { chain: test4Chain, sender: routingOwner, to: routingFee },
      ]);
    });

    it('should derive routingDestinations from target config when not provided', async () => {
      const feeContracts = {
        [test4Chain]: config,
      };
      const routingFeeConfig: TokenFeeConfig = {
        type: TokenFeeType.RoutingFee,
        owner: signer.address,
        token: token.address,
        feeContracts,
      };
      const module = await EvmTokenFeeModule.create({
        multiProvider,
        chain: test4Chain,
        config: routingFeeConfig,
      });

      // Update without providing routingDestinations - should derive from target config
      const updatedConfig = {
        ...routingFeeConfig,
        feeContracts: {
          [test4Chain]: {
            ...feeContracts[test4Chain],
            bps: BPS + 1,
          },
        },
      };

      // 1 tx: setFeeContract to point to redeployed sub-fee
      const txs = await module.update(updatedConfig);
      expect(txs.length).to.equal(1);
      for (const { transaction } of txs) {
        await multiProvider.sendTransaction(test4Chain, transaction);
      }
      const onchainConfig = await module.read({
        routingDestinations: [multiProvider.getDomainId(test4Chain)],
      });
      assert(
        onchainConfig.type === TokenFeeType.RoutingFee,
        `Must be ${TokenFeeType.RoutingFee}`,
      );
      expect(getLinearBps(onchainConfig.feeContracts[test4Chain])).to.equal(
        BPS + 1,
      );
    });

    it('should clear routing fee destinations removed from the target config', async () => {
      const test3Chain = TestChainName.test3;
      const twoDestConfig: TokenFeeConfig = {
        type: TokenFeeType.RoutingFee,
        owner: signer.address,
        token: token.address,
        feeContracts: {
          [test3Chain]: config,
          [test4Chain]: config,
        },
      };
      const module = await EvmTokenFeeModule.create({
        multiProvider,
        chain: test4Chain,
        config: twoDestConfig,
      });

      const test3Domain = multiProvider.getDomainId(test3Chain);
      const test4Domain = multiProvider.getDomainId(test4Chain);
      const routingDestinations = [test3Domain, test4Domain];

      // Sanity check: both destinations wired on-chain after deploy.
      const before = await module.read({ routingDestinations });
      assert(
        before.type === TokenFeeType.RoutingFee,
        `Must be ${TokenFeeType.RoutingFee}`,
      );
      expect(Object.keys(before.feeContracts).sort()).to.deep.equal(
        [test3Chain, test4Chain].sort(),
      );

      // Drop test3 from the target config.
      const targetConfig: TokenFeeConfig = {
        ...twoDestConfig,
        feeContracts: {
          [test4Chain]: config,
        },
      };

      // 1 tx: setFeeContract(test3Domain, 0) to clear the removed destination.
      await expectTxsAndUpdate(module, targetConfig, 1, {
        routingDestinations,
      });

      const after = await module.read({ routingDestinations });
      assert(
        after.type === TokenFeeType.RoutingFee,
        `Must be ${TokenFeeType.RoutingFee}`,
      );
      // test3 pointer cleared on-chain (reader skips zero-address pointers),
      // test4 remains wired.
      expect(Object.keys(after.feeContracts)).to.deep.equal([test4Chain]);
    });

    // Regression (PR #10146 review, comment 3): clearing must reconcile against the
    // RoutingFee contract's own domains() set, not the reader's router-enrollment-limited
    // view. An orphan pointer (router unenrolled before its fee key was removed from the
    // target) is absent from the reader hints but must still be cleared to zero.
    it('clears orphan routing fee pointers not visible through router hints', async () => {
      const test2Chain = TestChainName.test2;
      const test3Chain = TestChainName.test3;
      const twoDestConfig: TokenFeeConfig = {
        type: TokenFeeType.RoutingFee,
        owner: signer.address,
        token: token.address,
        feeContracts: {
          [test2Chain]: config,
          [test3Chain]: config,
        },
      };
      const module = await EvmTokenFeeModule.create({
        multiProvider,
        chain: test4Chain,
        config: twoDestConfig,
      });

      const test2Domain = multiProvider.getDomainId(test2Chain);
      const test3Domain = multiProvider.getDomainId(test3Chain);

      const routingFee = RoutingFee__factory.connect(
        module.serialize().deployedFee,
        signer,
      );
      // Both pointers wired on-chain after deploy.
      expect((await routingFee.domains()).map(Number).sort()).to.deep.equal(
        [test2Domain, test3Domain].sort(),
      );
      expect(await routingFee.feeContracts(test3Domain)).to.not.equal(
        constants.AddressZero,
      );

      // Drop test3 from the target, and pass hints that OMIT test3 (simulating a router
      // that was unenrolled before its fee key removal, so the reader cannot observe it).
      const targetConfig: TokenFeeConfig = {
        ...twoDestConfig,
        feeContracts: {
          [test2Chain]: config,
        },
      };

      // 1 tx: setFeeContract(test3Domain, 0), discovered via domains() not the hints.
      await expectTxsAndUpdate(module, targetConfig, 1, {
        routingDestinations: [test2Domain],
      });

      // Orphan pointer cleared and removed from the domain set.
      expect(await routingFee.feeContracts(test3Domain)).to.equal(
        constants.AddressZero,
      );
      expect((await routingFee.domains()).map(Number)).to.deep.equal([
        test2Domain,
      ]);
    });

    // Regression (PR #10146 review, comment 1): reader hints must be UNIONED with the
    // target's own destinations. When a target fee destination is omitted from the hints
    // (e.g. its router is temporarily unenrolled), the reader must still read its existing
    // sub-fee address so the update is idempotent and does not redeploy a replacement.
    it('does not redeploy an existing target fee destination omitted from hints', async () => {
      const test3Chain = TestChainName.test3;
      const routingConfig: TokenFeeConfig = {
        type: TokenFeeType.RoutingFee,
        owner: signer.address,
        token: token.address,
        feeContracts: {
          [test3Chain]: config,
        },
      };
      const module = await EvmTokenFeeModule.create({
        multiProvider,
        chain: test4Chain,
        config: routingConfig,
      });
      const test3Domain = multiProvider.getDomainId(test3Chain);

      const routingFee = RoutingFee__factory.connect(
        module.serialize().deployedFee,
        signer,
      );
      const subFeeBefore = await routingFee.feeContracts(test3Domain);
      expect(subFeeBefore).to.not.equal(constants.AddressZero);

      // Same target, but hints omit test3 (its router appears unenrolled). Before the fix
      // the reader derived no destinations, missed the existing sub-fee, and emitted a
      // replacement deployment + pointer tx. After the fix: idempotent (0 txs).
      const txs = await module.update(routingConfig, {
        routingDestinations: [],
      });
      expect(txs).to.have.lengthOf(0);

      // Existing sub-fee contract retained (no replacement deployed).
      expect(await routingFee.feeContracts(test3Domain)).to.equal(subFeeBefore);
    });

    // Regression (PR #10146 review, comment 2): removal transactions must carry the EVM
    // chain ID (EIP-155 / submitter validation), not the Hyperlane domain ID, which differ
    // on chains where domainId !== chainId. Otherwise EV5JsonRpcTxSubmitter rejects them.
    it('uses the EVM chain ID (not the domain ID) for removal transactions', async () => {
      const test2Chain = TestChainName.test2;
      const test3Chain = TestChainName.test3;
      const twoDestConfig: TokenFeeConfig = {
        type: TokenFeeType.RoutingFee,
        owner: signer.address,
        token: token.address,
        feeContracts: {
          [test2Chain]: config,
          [test3Chain]: config,
        },
      };
      const module = await EvmTokenFeeModule.create({
        multiProvider,
        chain: test4Chain,
        config: twoDestConfig,
      });
      const deployedFee = module.serialize().deployedFee;

      // Build a MultiProvider where test4's Hyperlane domain != its EVM chain ID.
      const unequalDomain = 1000031337;
      const mpUnequal = multiProvider.extendChainMetadata({
        [test4Chain]: { domainId: unequalDomain },
      });
      mpUnequal.setSharedSigner(signer);
      // Re-wire the in-process hardhat provider lost when cloning the MultiProvider.
      mpUnequal.setProvider(test4Chain, multiProvider.getProvider(test4Chain));
      expect(mpUnequal.getDomainId(test4Chain)).to.equal(unequalDomain);
      expect(mpUnequal.getEvmChainId(test4Chain)).to.equal(31337);

      const moduleUnequal = new EvmTokenFeeModule(mpUnequal, {
        chain: test4Chain,
        config: twoDestConfig,
        addresses: { deployedFee },
      });

      const test2Domain = mpUnequal.getDomainId(test2Chain);
      const test3Domain = mpUnequal.getDomainId(test3Chain);
      const targetConfig: TokenFeeConfig = {
        ...twoDestConfig,
        feeContracts: {
          [test2Chain]: config,
        },
      };

      const txs = await moduleUnequal.update(targetConfig, {
        routingDestinations: [test2Domain, test3Domain],
      });
      expect(txs).to.have.lengthOf(1);
      expect(txs[0].transaction.chainId).to.equal(31337);
      expect(txs[0].transaction.chainId).to.not.equal(unequalDomain);
    });

    it('should not emit removal txs when no routing destinations are removed', async () => {
      const routingFeeConfig: TokenFeeConfig = {
        type: TokenFeeType.RoutingFee,
        owner: signer.address,
        token: token.address,
        feeContracts: {
          [test4Chain]: config,
        },
      };
      const module = await EvmTokenFeeModule.create({
        multiProvider,
        chain: test4Chain,
        config: routingFeeConfig,
      });
      const routingDestinations = [multiProvider.getDomainId(test4Chain)];

      // Same config, same destinations -> no txs (no spurious removals).
      const txs = await module.update(routingFeeConfig, {
        routingDestinations,
      });
      expect(txs).to.have.lengthOf(0);
    });

    it('should forward token reader params when updating routing fees', async () => {
      const routingConfig: RoutingFeeConfig = {
        type: TokenFeeType.RoutingFee,
        owner: signer.address,
        token: token.address,
        feeContracts: {
          [test4Chain]: config,
        },
      };
      const module = await EvmTokenFeeModule.create({
        multiProvider,
        chain: test4Chain,
        config: routingConfig,
      });
      const routingDestination = multiProvider.getDomainId(test4Chain);
      const actualConfig = await module.read({
        routingDestinations: [routingDestination],
      });
      const readStub = sinon.stub(module, 'read').resolves(actualConfig);

      try {
        const txs = await module.update(
          {
            type: TokenFeeType.RoutingFee,
            owner: signer.address,
            feeContracts: {
              [test4Chain]: {
                type: TokenFeeType.LinearFee,
                owner: signer.address,
                bps: BPS,
              },
            },
          },
          {
            routingDestinations: [routingDestination],
          },
        );

        expect(txs).to.have.lengthOf(0);
        expect(readStub.calledOnce).to.be.true;
        expect(readStub.firstCall.args[0]).to.deep.equal({
          routingDestinations: [routingDestination],
        });
      } finally {
        readStub.restore();
      }
    });

    it('should update CCRF owner when reader params are provided', async () => {
      const initialSubFeeModule = await EvmTokenFeeModule.create({
        multiProvider,
        chain: test4Chain,
        config,
      });
      const ccrf = await deployCrossCollateralRoutingFee(signer.address);
      const routingDestination = multiProvider.getDomainId(test4Chain);
      await ccrf.setCrossCollateralRouterFeeContracts(
        [routingDestination],
        [await ccrf.DEFAULT_ROUTER()],
        [initialSubFeeModule.serialize().deployedFee],
      );

      const routingConfig: RoutingFeeConfig = {
        type: TokenFeeType.RoutingFee,
        owner: signer.address,
        token: token.address,
        feeContracts: {},
      };
      const module = new EvmTokenFeeModule(multiProvider, {
        chain: test4Chain,
        config: routingConfig,
        addresses: { deployedFee: ccrf.address },
      });

      const newOwner = randomAddress();
      const txs = await module.update(
        {
          type: TokenFeeType.CrossCollateralRoutingFee,
          owner: newOwner,
          feeContracts: {
            [test4Chain]: {
              [DEFAULT_ROUTER_KEY]: {
                type: TokenFeeType.LinearFee,
                owner: signer.address,
                bps: BPS,
              },
            },
          },
        },
        {
          routingDestinations: [routingDestination],
          crossCollateralRouters: {
            [routingDestination]: [],
          },
        },
      );

      expect(txs).to.have.lengthOf(1);
      await multiProvider.sendTransaction(test4Chain, txs[0].transaction);
      expect(await ccrf.owner()).to.equal(
        hre.ethers.utils.getAddress(newOwner),
      );
    });

    it('should update CCRF sub-fee when fee contracts differ', async () => {
      const initialSubFeeModule = await EvmTokenFeeModule.create({
        multiProvider,
        chain: test4Chain,
        config,
      });
      const ccrf = await deployCrossCollateralRoutingFee(signer.address);

      const routingDestination = multiProvider.getDomainId(test4Chain);
      await ccrf.setCrossCollateralRouterFeeContracts(
        [routingDestination],
        [await ccrf.DEFAULT_ROUTER()],
        [initialSubFeeModule.serialize().deployedFee],
      );

      const routingConfig: RoutingFeeConfig = {
        type: TokenFeeType.RoutingFee,
        owner: signer.address,
        token: token.address,
        feeContracts: {},
      };
      const module = new EvmTokenFeeModule(multiProvider, {
        chain: test4Chain,
        config: routingConfig,
        addresses: { deployedFee: ccrf.address },
      });

      const txs = await module.update(
        {
          type: TokenFeeType.CrossCollateralRoutingFee,
          owner: signer.address,
          feeContracts: {
            [test4Chain]: {
              [DEFAULT_ROUTER_KEY]: {
                type: TokenFeeType.LinearFee,
                owner: signer.address,
                bps: BPS + 1,
              },
            },
          },
        },
        {
          routingDestinations: [routingDestination],
        },
      );

      expect(txs).to.have.lengthOf(1);
      expect(module.serialize().deployedFee).to.equal(ccrf.address);
      await multiProvider.sendTransaction(test4Chain, txs[0].transaction);

      const onchainConfig = await module.read({
        routingDestinations: [routingDestination],
        crossCollateralRouters: {
          [routingDestination]: [],
        },
      });
      assert(
        onchainConfig.type === TokenFeeType.CrossCollateralRoutingFee,
        `Must be ${TokenFeeType.CrossCollateralRoutingFee}`,
      );
      assert(
        onchainConfig.feeContracts[test4Chain]?.[DEFAULT_ROUTER_KEY]?.type ===
          TokenFeeType.LinearFee,
        `Must be ${TokenFeeType.LinearFee}`,
      );
      expect(
        onchainConfig.feeContracts[test4Chain]?.[DEFAULT_ROUTER_KEY]?.bps,
      ).to.equal(BPS + 1);
    });

    it('sends CCRF sub-contract pointer updates from the CCRF owner', async () => {
      const ccrfOwner = '0x4000000000000000000000000000000000000004';
      const subFeeOwner = '0x5000000000000000000000000000000000000005';
      const initialSubFeeModule = await EvmTokenFeeModule.create({
        multiProvider,
        chain: test4Chain,
        config: {
          type: config.type,
          owner: subFeeOwner,
          token: config.token,
          maxFee: config.maxFee,
          halfAmount: config.halfAmount,
          bps: config.bps,
        },
      });
      const ccrf = await deployCrossCollateralRoutingFee(signer.address);
      const routingDestination = multiProvider.getDomainId(test4Chain);
      await ccrf.setCrossCollateralRouterFeeContracts(
        [routingDestination],
        [await ccrf.DEFAULT_ROUTER()],
        [initialSubFeeModule.serialize().deployedFee],
      );
      await ccrf.transferOwnership(ccrfOwner);

      const routingConfig: RoutingFeeConfig = {
        type: TokenFeeType.RoutingFee,
        owner: ccrfOwner,
        token: token.address,
        feeContracts: {},
      };
      const module = new EvmTokenFeeModule(multiProvider, {
        chain: test4Chain,
        config: routingConfig,
        addresses: { deployedFee: ccrf.address },
      });

      const txs = await module.update(
        {
          type: TokenFeeType.CrossCollateralRoutingFee,
          owner: ccrfOwner,
          feeContracts: {
            [test4Chain]: {
              [DEFAULT_ROUTER_KEY]: {
                type: TokenFeeType.LinearFee,
                owner: subFeeOwner,
                bps: BPS + 1,
              },
            },
          },
        },
        { routingDestinations: [routingDestination] },
      );

      expect(
        txs.map(({ chain, sender, transaction }) => ({
          chain,
          sender: sender?.toLowerCase(),
          to: transaction.to?.toLowerCase(),
        })),
      ).to.deep.equal([
        {
          chain: test4Chain,
          sender: ccrfOwner,
          to: ccrf.address.toLowerCase(),
        },
      ]);
    });

    it('should update an empty CCRF using explicitly resolved child tokens', async () => {
      const emptyCcrf = await deployCrossCollateralRoutingFee(signer.address);
      const routingDestination = multiProvider.getDomainId(test4Chain);
      const module = new EvmTokenFeeModule(multiProvider, {
        chain: test4Chain,
        config: CrossCollateralRoutingFeeConfigSchema.parse({
          type: TokenFeeType.CrossCollateralRoutingFee,
          owner: signer.address,
          feeContracts: {},
        }),
        addresses: { deployedFee: emptyCcrf.address },
      });

      const targetConfig: ResolvedCrossCollateralRoutingFeeConfigInput = {
        type: TokenFeeType.CrossCollateralRoutingFee,
        owner: signer.address,
        feeContracts: {
          [test4Chain]: {
            [DEFAULT_ROUTER_KEY]: {
              type: TokenFeeType.LinearFee,
              owner: signer.address,
              token: token.address,
              bps: BPS,
            },
          },
        },
      };

      const txs = await module.update(targetConfig, {
        routingDestinations: [routingDestination],
        crossCollateralRouters: {
          [routingDestination]: [],
        },
      });

      expect(txs).to.have.lengthOf(1);
      expect(module.serialize().deployedFee).to.equal(emptyCcrf.address);
      await multiProvider.sendTransaction(test4Chain, txs[0].transaction);

      const onchainConfig = await module.read({
        routingDestinations: [routingDestination],
        crossCollateralRouters: {
          [routingDestination]: [],
        },
      });
      assert(
        onchainConfig.type === TokenFeeType.CrossCollateralRoutingFee,
        `Must be ${TokenFeeType.CrossCollateralRoutingFee}`,
      );
      expect(
        getFeeToken(
          onchainConfig.feeContracts[test4Chain]?.[DEFAULT_ROUTER_KEY],
        ),
      ).to.equal(token.address);
    });

    it('should preserve caller-provided CCR routers when diffing for update', async () => {
      const initialSubFeeModule = await EvmTokenFeeModule.create({
        multiProvider,
        chain: test4Chain,
        config,
      });
      const ccrf = await deployCrossCollateralRoutingFee(signer.address);
      const routerKey = hre.ethers.utils.hexZeroPad(signer.address, 32);
      const routingDestination = multiProvider.getDomainId(test4Chain);

      await ccrf.setCrossCollateralRouterFeeContracts(
        [routingDestination],
        [routerKey],
        [initialSubFeeModule.serialize().deployedFee],
      );

      const module = new EvmTokenFeeModule(multiProvider, {
        chain: test4Chain,
        config: {
          type: TokenFeeType.CrossCollateralRoutingFee,
          owner: signer.address,
          feeContracts: {
            [test4Chain]: {
              [routerKey]: config,
            },
          },
        },
        addresses: { deployedFee: ccrf.address },
      });

      const txs = await module.update(
        {
          type: TokenFeeType.CrossCollateralRoutingFee,
          owner: signer.address,
          feeContracts: {
            [test4Chain]: {
              [DEFAULT_ROUTER_KEY]: {
                type: TokenFeeType.LinearFee,
                owner: signer.address,
                bps: BPS,
              },
            },
          },
        },
        {
          crossCollateralRouters: {
            [routingDestination]: [routerKey],
          },
        },
      );

      // 2 txs: one to wire DEFAULT_ROUTER_KEY, one to clear the removed routerKey
      expect(txs).to.have.lengthOf(2);
      expect(module.serialize().deployedFee).to.equal(ccrf.address);
      await multiProvider.sendTransaction(test4Chain, txs[0].transaction);
      await multiProvider.sendTransaction(test4Chain, txs[1].transaction);

      const onchainConfig = await module.read({
        crossCollateralRouters: {
          [routingDestination]: [],
        },
      });
      assert(
        onchainConfig.type === TokenFeeType.CrossCollateralRoutingFee,
        `Must be ${TokenFeeType.CrossCollateralRoutingFee}`,
      );
      expect(
        onchainConfig.feeContracts[test4Chain]?.[DEFAULT_ROUTER_KEY]?.type,
      ).to.equal(TokenFeeType.LinearFee);
      // Verify the orphan routerKey pointer was actually cleared on-chain
      expect(await ccrf.feeContracts(routingDestination, routerKey)).to.equal(
        hre.ethers.constants.AddressZero,
      );
    });

    it('should deploy a fresh sub-fee when two routers sharing an address diverge in target config', async () => {
      // Arrange: one shared sub-fee; both router keys wired to it
      const sharedSubFeeModule = await EvmTokenFeeModule.create({
        multiProvider,
        chain: test4Chain,
        config, // bps: BPS
      });
      const sharedSubFeeAddr = sharedSubFeeModule.serialize().deployedFee;

      const ccrf = await deployCrossCollateralRoutingFee(signer.address);
      const routingDestination = multiProvider.getDomainId(test4Chain);
      const routerKeyA = hre.ethers.utils.hexZeroPad('0x01', 32);
      const routerKeyB = hre.ethers.utils.hexZeroPad('0x02', 32);

      await ccrf.setCrossCollateralRouterFeeContracts(
        [routingDestination, routingDestination],
        [routerKeyA, routerKeyB],
        [sharedSubFeeAddr, sharedSubFeeAddr],
      );

      const module = new EvmTokenFeeModule(multiProvider, {
        chain: test4Chain,
        config: CrossCollateralRoutingFeeConfigSchema.parse({
          type: TokenFeeType.CrossCollateralRoutingFee,
          owner: signer.address,
          feeContracts: {},
        }),
        addresses: { deployedFee: ccrf.address },
      });

      // routerKeyA keeps config (bps: BPS), routerKeyB diverges — processed in A-first order
      const txs = await module.update({
        type: TokenFeeType.CrossCollateralRoutingFee,
        owner: signer.address,
        feeContracts: {
          [test4Chain]: {
            [routerKeyA]: config, // unchanged
            [routerKeyB]: { ...config, bps: BPS + 5 }, // diverged
          },
        },
      });

      // routerKeyA: config matches, pointer stays → no tx for A
      // routerKeyB: diverges from cached A config → split deploy, pointer updated → 1 tx
      expect(txs).to.have.lengthOf(1);
      await multiProvider.sendTransaction(test4Chain, txs[0].transaction);

      const addrA = await ccrf.feeContracts(routingDestination, routerKeyA);
      const addrB = await ccrf.feeContracts(routingDestination, routerKeyB);

      // routerKeyA retained the shared address (no change needed)
      expect(addrA.toLowerCase()).to.equal(sharedSubFeeAddr.toLowerCase());
      // routerKeyB received a fresh contract
      expect(addrB.toLowerCase()).to.not.equal(sharedSubFeeAddr.toLowerCase());

      // Both have the correct on-chain configs
      const onchainConfig = await module.read({
        crossCollateralRouters: {
          [routingDestination]: [routerKeyA, routerKeyB],
        },
      });
      assert(
        onchainConfig.type === TokenFeeType.CrossCollateralRoutingFee,
        `Must be ${TokenFeeType.CrossCollateralRoutingFee}`,
      );
      expect(
        getLinearBps(onchainConfig.feeContracts[test4Chain]?.[routerKeyA]),
      ).to.equal(BPS);
      expect(
        getLinearBps(onchainConfig.feeContracts[test4Chain]?.[routerKeyB]),
      ).to.equal(BPS + 5);
    });

    it('should produce correct per-router configs regardless of split iteration order', async () => {
      // Same scenario as above but routerKeyB appears first in the feeContracts object,
      // so the update loop processes it first — exercising the opposite split code path
      // (B triggers the "first time" update+cache, A is the split deployment).
      const sharedSubFeeModule = await EvmTokenFeeModule.create({
        multiProvider,
        chain: test4Chain,
        config, // bps: BPS
      });
      const sharedSubFeeAddr = sharedSubFeeModule.serialize().deployedFee;

      const ccrf = await deployCrossCollateralRoutingFee(signer.address);
      const routingDestination = multiProvider.getDomainId(test4Chain);
      const routerKeyA = hre.ethers.utils.hexZeroPad('0x01', 32);
      const routerKeyB = hre.ethers.utils.hexZeroPad('0x02', 32);

      await ccrf.setCrossCollateralRouterFeeContracts(
        [routingDestination, routingDestination],
        [routerKeyA, routerKeyB],
        [sharedSubFeeAddr, sharedSubFeeAddr],
      );

      const module = new EvmTokenFeeModule(multiProvider, {
        chain: test4Chain,
        config: CrossCollateralRoutingFeeConfigSchema.parse({
          type: TokenFeeType.CrossCollateralRoutingFee,
          owner: signer.address,
          feeContracts: {},
        }),
        addresses: { deployedFee: ccrf.address },
      });

      // B-first iteration order: routerKeyB processed before routerKeyA
      const txs = await module.update({
        type: TokenFeeType.CrossCollateralRoutingFee,
        owner: signer.address,
        feeContracts: {
          [test4Chain]: {
            [routerKeyB]: { ...config, bps: BPS + 5 }, // B first in insertion order
            [routerKeyA]: config,
          },
        },
      });

      // B triggers a redeploy (bps changed), A then sees B's cached config ≠ A's config → split.
      // Both pointers change → both packed into 1 setCrossCollateralRouterFeeContracts tx.
      expect(txs).to.have.lengthOf(1);
      await multiProvider.sendTransaction(test4Chain, txs[0].transaction);

      const addrA = await ccrf.feeContracts(routingDestination, routerKeyA);
      const addrB = await ccrf.feeContracts(routingDestination, routerKeyB);

      // Both routers now have their own unique contracts (neither retained sharedAddr)
      expect(addrA.toLowerCase()).to.not.equal(sharedSubFeeAddr.toLowerCase());
      expect(addrB.toLowerCase()).to.not.equal(sharedSubFeeAddr.toLowerCase());
      expect(addrA.toLowerCase()).to.not.equal(addrB.toLowerCase());

      // Config correctness: same outcome as A-first order
      const onchainConfig = await module.read({
        crossCollateralRouters: {
          [routingDestination]: [routerKeyA, routerKeyB],
        },
      });
      assert(
        onchainConfig.type === TokenFeeType.CrossCollateralRoutingFee,
        `Must be ${TokenFeeType.CrossCollateralRoutingFee}`,
      );
      expect(
        getLinearBps(onchainConfig.feeContracts[test4Chain]?.[routerKeyA]),
      ).to.equal(BPS);
      expect(
        getLinearBps(onchainConfig.feeContracts[test4Chain]?.[routerKeyB]),
      ).to.equal(BPS + 5);
    });

    it('should redeploy when fee type changes', async () => {
      const module = await EvmTokenFeeModule.create({
        multiProvider,
        chain: test4Chain,
        config,
      });
      const initialFeeAddress = module.serialize().deployedFee;
      const routingDestination = multiProvider.getDomainId(test4Chain);
      const txs = await module.update({
        type: TokenFeeType.RoutingFee,
        owner: signer.address,
        feeContracts: {
          [test4Chain]: {
            type: TokenFeeType.LinearFee,
            owner: signer.address,
            bps: BPS,
          },
        },
      });

      expect(txs).to.have.lengthOf(0);
      expect(module.serialize().deployedFee).to.not.equal(initialFeeAddress);
      const onchainConfig = await module.read({
        routingDestinations: [routingDestination],
      });
      assert(
        onchainConfig.type === TokenFeeType.RoutingFee,
        `Must be ${TokenFeeType.RoutingFee}`,
      );
    });

    it('should redeploy routing fee when adding a new destination', async () => {
      // Create a routing fee with one destination
      const initialFeeContracts = {
        [test4Chain]: config,
      };
      const routingFeeConfig: TokenFeeConfig = {
        type: TokenFeeType.RoutingFee,
        owner: signer.address,
        token: token.address,
        feeContracts: initialFeeContracts,
      };
      const module = await EvmTokenFeeModule.create({
        multiProvider,
        chain: test4Chain,
        config: routingFeeConfig,
      });

      // Update with an additional destination (test1)
      const test1Chain = TestChainName.test1;
      const updatedConfig: RoutingFeeConfig = {
        ...routingFeeConfig,
        feeContracts: {
          [test4Chain]: initialFeeContracts[test4Chain],
          [test1Chain]: {
            ...config,
            // New destination - should trigger deployment
          },
        },
      };

      // 1 tx: setFeeContract for the new destination
      const txs = await module.update(updatedConfig);
      expect(txs.length).to.equal(1);
      for (const { transaction } of txs) {
        await multiProvider.sendTransaction(test4Chain, transaction);
      }

      const onchainConfig = await module.read({
        routingDestinations: [
          multiProvider.getDomainId(test4Chain),
          multiProvider.getDomainId(test1Chain),
        ],
      });
      assert(
        onchainConfig.type === TokenFeeType.RoutingFee,
        `Must be ${TokenFeeType.RoutingFee}`,
      );
      expect(onchainConfig.feeContracts[test1Chain]).to.not.be.undefined;
    });
  });

  describe('expandConfig', () => {
    it('should expand config for zero-supply token using safe fallback', async () => {
      const factory = new ERC20Test__factory(signer);
      const zeroSupplyToken = await factory.deploy('ZeroSupply', 'ZERO', 0, 18);
      await zeroSupplyToken.deployed();

      const inputConfig: ResolvedTokenFeeConfigInput = {
        type: TokenFeeType.LinearFee,
        owner: signer.address,
        token: zeroSupplyToken.address,
        bps: 8,
      };

      const expandedConfig = await EvmTokenFeeModule.expandConfig({
        config: inputConfig,
        multiProvider,
        chainName: test4Chain,
      });

      assert(
        expandedConfig.type === TokenFeeType.LinearFee,
        `Must be ${TokenFeeType.LinearFee}`,
      );

      expect(expandedConfig.maxFee > 0n).to.be.true;
      expect(expandedConfig.halfAmount > 0n).to.be.true;
      expect(expandedConfig.bps).to.equal(8);

      const roundTripBps = convertToBps(
        expandedConfig.maxFee,
        expandedConfig.halfAmount,
      );
      expect(roundTripBps).to.equal(8);
    });

    it('should expand nested RoutingFee config for zero-supply token', async () => {
      const factory = new ERC20Test__factory(signer);
      const zeroSupplyToken = await factory.deploy('ZeroSupply', 'ZERO', 0, 18);
      await zeroSupplyToken.deployed();

      const inputConfig: ResolvedTokenFeeConfigInput = {
        type: TokenFeeType.RoutingFee,
        owner: signer.address,
        token: zeroSupplyToken.address,
        feeContracts: {
          [test4Chain]: {
            type: TokenFeeType.LinearFee,
            owner: signer.address,
            token: zeroSupplyToken.address,
            bps: 8,
          },
        },
      };

      const expandedConfig = await EvmTokenFeeModule.expandConfig({
        config: inputConfig,
        multiProvider,
        chainName: test4Chain,
      });

      assert(
        expandedConfig.type === TokenFeeType.RoutingFee,
        `Must be ${TokenFeeType.RoutingFee}`,
      );
      const routingConfig = expandedConfig as RoutingFeeConfig;
      const nestedFee = routingConfig.feeContracts[test4Chain];
      assert(nestedFee, 'Nested fee must exist');
      assert(
        nestedFee.type === TokenFeeType.LinearFee,
        `Nested fee must be ${TokenFeeType.LinearFee}`,
      );

      const linearFee = nestedFee as LinearFeeConfig;
      expect(linearFee.maxFee > 0n).to.be.true;
      expect(linearFee.halfAmount > 0n).to.be.true;
      expect(linearFee.bps).to.equal(8);
    });

    it('should expand config with explicit maxFee/halfAmount (no bps) and preserve values', async () => {
      const explicitMaxFee = 10_000n;
      const explicitHalfAmount = 5_000n;
      const expectedBps = convertToBps(explicitMaxFee, explicitHalfAmount);

      // Using type assertion because we're testing the pre-schema-transform input path
      // where bps is computed from maxFee/halfAmount at runtime
      const inputConfig = {
        type: TokenFeeType.LinearFee,
        owner: signer.address,
        token: token.address,
        maxFee: explicitMaxFee,
        halfAmount: explicitHalfAmount,
      } as ResolvedTokenFeeConfigInput;

      const expandedConfig = await EvmTokenFeeModule.expandConfig({
        config: inputConfig,
        multiProvider,
        chainName: test4Chain,
      });

      assert(
        expandedConfig.type === TokenFeeType.LinearFee,
        `Must be ${TokenFeeType.LinearFee}`,
      );

      expect(expandedConfig.maxFee).to.equal(explicitMaxFee);
      expect(expandedConfig.halfAmount).to.equal(explicitHalfAmount);
      expect(expandedConfig.bps).to.equal(expectedBps);
    });

    it('should expand nested RoutingFee with explicit maxFee/halfAmount in child LinearFee', async () => {
      const explicitMaxFee = 10_000n;
      const explicitHalfAmount = 5_000n;

      // Using type assertion because we're testing the pre-schema-transform input path
      const inputConfig = {
        type: TokenFeeType.RoutingFee,
        owner: signer.address,
        token: token.address,
        feeContracts: {
          [test4Chain]: {
            type: TokenFeeType.LinearFee,
            owner: signer.address,
            token: token.address,
            maxFee: explicitMaxFee,
            halfAmount: explicitHalfAmount,
          },
        },
      } as unknown as ResolvedTokenFeeConfigInput;

      const expandedConfig = await EvmTokenFeeModule.expandConfig({
        config: inputConfig,
        multiProvider,
        chainName: test4Chain,
      });

      assert(
        expandedConfig.type === TokenFeeType.RoutingFee,
        `Must be ${TokenFeeType.RoutingFee}`,
      );
      const routingConfig = expandedConfig as RoutingFeeConfig;
      const nestedFee = routingConfig.feeContracts[test4Chain];
      assert(nestedFee, 'Nested fee must exist');
      assert(
        nestedFee.type === TokenFeeType.LinearFee,
        `Nested fee must be ${TokenFeeType.LinearFee}`,
      );

      const linearFee = nestedFee as LinearFeeConfig;
      expect(linearFee.maxFee).to.equal(explicitMaxFee);
      expect(linearFee.halfAmount).to.equal(explicitHalfAmount);
    });

    it('should propagate parent token to nested feeContracts without explicit token', async () => {
      const inputConfig = {
        type: TokenFeeType.RoutingFee,
        owner: signer.address,
        token: token.address,
        feeContracts: {
          [test4Chain]: {
            type: TokenFeeType.LinearFee,
            owner: signer.address,
            bps: 8,
          },
        },
      } as unknown as ResolvedTokenFeeConfigInput;

      const expandedConfig = await EvmTokenFeeModule.expandConfig({
        config: inputConfig,
        multiProvider,
        chainName: test4Chain,
      });

      assert(
        expandedConfig.type === TokenFeeType.RoutingFee,
        `Must be ${TokenFeeType.RoutingFee}`,
      );
      const routingConfig = expandedConfig as RoutingFeeConfig;
      const nestedFee = routingConfig.feeContracts[test4Chain];
      assert(nestedFee, 'Nested fee must exist');
      expect(getFeeToken(nestedFee)).to.equal(token.address);
    });

    it('should expand config with fractional bps (1.5)', async () => {
      const reader = new EvmTokenFeeReader(multiProvider, test4Chain);
      const expected = reader.convertFromBps(1.5);

      const inputConfig: ResolvedTokenFeeConfigInput = {
        type: TokenFeeType.LinearFee,
        owner: signer.address,
        token: token.address,
        bps: 1.5,
      };

      const expandedConfig = await EvmTokenFeeModule.expandConfig({
        config: inputConfig,
        multiProvider,
        chainName: test4Chain,
      });

      assert(
        expandedConfig.type === TokenFeeType.LinearFee,
        `Must be ${TokenFeeType.LinearFee}`,
      );

      expect(expandedConfig.maxFee).to.equal(expected.maxFee);
      expect(expandedConfig.halfAmount).to.equal(expected.halfAmount);
      expect(expandedConfig.bps).to.equal(1.5);
    });
  });

  describe('OffchainQuotedLinearFee', () => {
    let offchainConfig: OffchainQuotedLinearFeeConfig;

    before(() => {
      offchainConfig = TokenFeeConfigSchema.parse({
        type: TokenFeeType.OffchainQuotedLinearFee,
        owner: signer.address,
        token: token.address,
        maxFee: MAX_FEE,
        halfAmount: HALF_AMOUNT,
        bps: BPS,
        quoteSigners: [signer.address],
      }) as OffchainQuotedLinearFeeConfig;
    });

    it('should create and read OffchainQuotedLinearFee', async () => {
      const module = await EvmTokenFeeModule.create({
        multiProvider,
        chain: test4Chain,
        config: offchainConfig,
      });
      const onchainConfig = await module.read();
      expect(normalizeConfig(onchainConfig)).to.deep.equal(
        normalizeConfig(offchainConfig),
      );
    });

    it('should not update if configs are the same', async () => {
      const module = await EvmTokenFeeModule.create({
        multiProvider,
        chain: test4Chain,
        config: offchainConfig,
      });
      const txs = await module.update(offchainConfig);
      expect(txs).to.have.lengthOf(0);
    });

    it('should redeploy if fee params change', async () => {
      const module = await EvmTokenFeeModule.create({
        multiProvider,
        chain: test4Chain,
        config: offchainConfig,
      });
      const updatedConfig = { ...offchainConfig, bps: BPS + 1 };
      await expectTxsAndUpdate(module, updatedConfig, 0);
      const onchainConfig = await module.read();
      assert(
        onchainConfig.type === TokenFeeType.OffchainQuotedLinearFee,
        `Must be ${TokenFeeType.OffchainQuotedLinearFee}`,
      );
      expect(onchainConfig.bps).to.eql(updatedConfig.bps);
    });

    it('should redeploy when transitioning from LinearFee to OffchainQuotedLinearFee', async () => {
      const module = await EvmTokenFeeModule.create({
        multiProvider,
        chain: test4Chain,
        config, // LinearFee
      });
      // 0 txs because redeploy happens inline
      await expectTxsAndUpdate(module, offchainConfig, 0);
      const onchainConfig = await module.read();
      assert(
        onchainConfig.type === TokenFeeType.OffchainQuotedLinearFee,
        `Must be ${TokenFeeType.OffchainQuotedLinearFee}`,
      );
    });

    it('should update signers without redeploying', async () => {
      const module = await EvmTokenFeeModule.create({
        multiProvider,
        chain: test4Chain,
        config: offchainConfig,
      });
      const [, otherSigner] = await hre.ethers.getSigners();
      const updatedConfig: OffchainQuotedLinearFeeConfig = {
        ...offchainConfig,
        quoteSigners: [signer.address, otherSigner.address],
      };
      // 1 tx to add the new signer
      await expectTxsAndUpdate(module, updatedConfig, 1);
      const onchainConfig = await module.read();
      assert(
        onchainConfig.type === TokenFeeType.OffchainQuotedLinearFee,
        `Must be ${TokenFeeType.OffchainQuotedLinearFee}`,
      );
      expect(onchainConfig.quoteSigners).to.have.lengthOf(2);
      expect(onchainConfig.quoteSigners).to.include(otherSigner.address);
    });

    it('sends quote signer updates from the fee owner', async () => {
      const feeOwner = '0x6000000000000000000000000000000000000006';
      const ownedConfig: OffchainQuotedLinearFeeConfig = {
        type: offchainConfig.type,
        owner: feeOwner,
        token: offchainConfig.token,
        maxFee: offchainConfig.maxFee,
        halfAmount: offchainConfig.halfAmount,
        bps: offchainConfig.bps,
        quoteSigners: offchainConfig.quoteSigners,
      };
      const module = await EvmTokenFeeModule.create({
        multiProvider,
        chain: test4Chain,
        config: ownedConfig,
      });
      const [, otherSigner] = await hre.ethers.getSigners();

      const txs = await module.update({
        type: ownedConfig.type,
        owner: ownedConfig.owner,
        maxFee: ownedConfig.maxFee,
        halfAmount: ownedConfig.halfAmount,
        bps: ownedConfig.bps,
        quoteSigners: [signer.address, otherSigner.address],
      });

      expect(
        txs.map(({ chain, sender, transaction }) => ({
          chain,
          sender: sender?.toLowerCase(),
          to: transaction.to?.toLowerCase(),
        })),
      ).to.deep.equal([
        {
          chain: test4Chain,
          sender: feeOwner,
          to: module.serialize().deployedFee.toLowerCase(),
        },
      ]);
    });

    it('should remove signers without redeploying', async () => {
      const [, otherSigner] = await hre.ethers.getSigners();
      const twoSignerConfig: OffchainQuotedLinearFeeConfig = {
        ...offchainConfig,
        quoteSigners: [signer.address, otherSigner.address],
      };
      const module = await EvmTokenFeeModule.create({
        multiProvider,
        chain: test4Chain,
        config: twoSignerConfig,
      });
      const updatedConfig: OffchainQuotedLinearFeeConfig = {
        ...offchainConfig,
        quoteSigners: [signer.address],
      };
      // 1 tx to remove the other signer
      await expectTxsAndUpdate(module, updatedConfig, 1);
      const onchainConfig = await module.read();
      assert(
        onchainConfig.type === TokenFeeType.OffchainQuotedLinearFee,
        `Must be ${TokenFeeType.OffchainQuotedLinearFee}`,
      );
      expect(onchainConfig.quoteSigners).to.have.lengthOf(1);
      expect(onchainConfig.quoteSigners).to.include(signer.address);
    });
  });
});
