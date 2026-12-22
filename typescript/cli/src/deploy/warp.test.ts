import chai, { expect } from 'chai';
import chaiAsPromised from 'chai-as-promised';
import { Wallet, ethers } from 'ethers';
import fs from 'fs';
import os from 'os';
import path from 'path';
import sinon from 'sinon';

import {
  type HypERC20,
  IAccessManager__factory,
  type IPostDispatchHook,
  IPostDispatchHook__factory,
  type Mailbox,
  Mailbox__factory,
  TimelockController__factory,
} from '@hyperlane-xyz/core';
import { type IRegistry, PartialRegistry } from '@hyperlane-xyz/registry';
import {
  ProtocolType,
  addressToBytes32,
  assert,
  isNullish,
  rootLogger,
} from '@hyperlane-xyz/utils';
import {
  type ChainMap,
  ContractVerifier,
  type DerivedTokenRouterConfig,
  EvmLayerZeroV2HookIsmModule,
  EvmWarpModule,
  EV5GnosisSafeTxBuilder,
  type EV5TransactionWithMetadata,
  EV5GnosisSafeTxSubmitter,
  EV5JsonRpcTxSubmitter,
  EvmWarpRouteReader,
  EvmWormholeHookIsmModule,
  type HookConfig,
  HyperlaneDeployer,
  HookType,
  HypERC20Deployer,
  InterchainAccount,
  type IsmConfig,
  IsmType,
  LayerZeroV2ConfigMode,
  MultiProtocolProvider,
  MultiProvider,
  OnchainHookType,
  type ProtocolTransactionWithMetadata,
  ROUTING_SENDER_SUBMIT_ATTEMPTS,
  RoutingSenderSubmissionError,
  TestChainName,
  TokenStandard,
  TokenMetadataMap,
  TokenType,
  TxSubmitterType,
  type WarpCoreConfig,
  type WarpRouteDeployConfigMailboxRequired,
  WormholeConsistencyType,
  contractDouble,
  testChainMetadata,
  testCosmosChain,
} from '@hyperlane-xyz/sdk';

import {
  AltVMJsonRpcSubmitter,
  loadProtocolProviders,
} from '@hyperlane-xyz/deploy-sdk';
import { type AltVM } from '@hyperlane-xyz/provider-sdk';
import {
  type AnnotatedTx,
  type TxReceipt,
} from '@hyperlane-xyz/provider-sdk/module';

import { HttpSignerClient } from '../context/strategies/signer/HttpSignerClient.js';
import { type WriteCommandContext } from '../context/types.js';
import { EV5FileSubmitter } from '../submitters/EV5FileSubmitter.js';
import { writeCombinedBundles } from '../submitters/results.js';
import {
  CustomTxSubmitterType,
  type ExtendedChainSubmissionStrategy,
  ExtendedChainSubmissionStrategySchema,
  isRecord,
} from '../submitters/types.js';
import { readYamlOrJson, writeYamlOrJson } from '../utils/files.js';

import {
  assertValidRoutingSenderStrategy,
  deriveOnChainStandards,
  extendWarpRoute,
  fullyConnectTokens,
  generateTokenConfigs,
  getSubmitterByStrategy,
  getWarpCoreConfig,
  retryChainSubmission,
  runWarpRouteApply,
  runWarpRouteCombine,
  runWarpRouteDeploy,
  runWarpUpdatePlanning,
  submitChainTransactions,
  transformDeployConfigForDisplay,
  withIntermediateWarpOwner,
} from './warp.js';

chai.use(chaiAsPromised);

// What the derivation of the standard of an Aevo token calls the token with: the
// selector of the getter of what a minter has minted, with the zero address as
// the minter.
const OUTSTANDING_GETTER_CALL_DATA = `0x963aee20${'0'.repeat(64)}`;

// The standard of an Aevo token is derived with a call of the getter of what a
// minter has minted: a token that has it answers, and one that has not reverts
// without data. Any other call to the provider, and any other call data to
// these tokens, is one that is not expected.
function stubOutstandingGetter(
  provider: ethers.providers.Provider,
  getters: { answering: string[]; reverting: string[] },
): void {
  sinon.stub(provider, 'call').callsFake(async (transaction) => {
    const to = await transaction.to;
    const data = await transaction.data;
    const answering = !isNullish(to) && getters.answering.includes(to);
    const reverting = !isNullish(to) && getters.reverting.includes(to);
    if ((answering || reverting) && data !== OUTSTANDING_GETTER_CALL_DATA) {
      throw new Error(`Unexpected call data ${data}`);
    }
    if (answering) return ethers.utils.hexZeroPad('0x00', 32);
    if (reverting) {
      throw Object.assign(new Error('call revert exception'), {
        code: 'CALL_EXCEPTION',
        data: '0x',
      });
    }
    throw new Error(`Unexpected call to ${to}`);
  });
}

describe('generateTokenConfigs', () => {
  for (const scale of [1e12, undefined]) {
    it(`preserves the new Aleo leg's scale (${scale}) in deployment artifacts`, () => {
      const multiProvider = new MultiProvider({
        aleo: {
          name: 'aleo',
          protocol: ProtocolType.Aleo,
          chainId: 1,
          domainId: 1634493807,
          nativeToken: { name: 'Aleo', symbol: 'ALEO', decimals: 6 },
          rpcUrls: [{ http: 'http://127.0.0.1:13030' }],
        },
      });
      const config: WarpRouteDeployConfigMailboxRequired = {
        aleo: {
          type: TokenType.synthetic,
          owner: 'aleo1owner',
          mailbox: 'aleo1mailbox',
          name: 'Tether USD',
          symbol: 'USDT',
          decimals: 6,
          scale,
        },
      };
      const metadata = new TokenMetadataMap();
      metadata.set('aleo', {
        name: 'Tether USD',
        symbol: 'USDT',
        decimals: 6,
        scale,
      });
      const core: WarpCoreConfig = { tokens: [] };
      generateTokenConfigs(
        multiProvider,
        core,
        config,
        { aleo: 'hyp_warp_token_usdt_v3.aleo' },
        metadata,
      );
      expect(core.tokens[0]).to.include({
        chainName: 'aleo',
        standard: TokenStandard.AleoHypSynthetic,
        decimals: 6,
        scale,
        addressOrDenom: 'hyp_warp_token_usdt_v3.aleo',
      });
    });
  }

  interface StandardsCase {
    name: string;
    standards?: ChainMap<TokenStandard>;
    expected: TokenStandard;
  }

  const standardsCases: StandardsCase[] = [
    {
      name: 'gives the standard of the token type when no standards are derived',
      expected: TokenStandard.EvmHypXERC20,
    },
    {
      name: 'gives the standard that was derived for the chain',
      standards: { [TestChainName.test1]: TokenStandard.EvmHypAevoXERC20 },
      expected: TokenStandard.EvmHypAevoXERC20,
    },
    {
      name: 'gives the standard that was derived for a Velodrome router',
      standards: { [TestChainName.test1]: TokenStandard.EvmHypVSXERC20 },
      expected: TokenStandard.EvmHypVSXERC20,
    },
    {
      name: 'gives the standard of the token type to a chain with none derived',
      standards: { [TestChainName.test2]: TokenStandard.EvmHypAevoXERC20 },
      expected: TokenStandard.EvmHypXERC20,
    },
  ];

  for (const c of standardsCases) {
    it(`${c.name}`, () => {
      const address = '0x1111111111111111111111111111111111111111';
      const config: WarpRouteDeployConfigMailboxRequired = {
        [TestChainName.test1]: {
          type: TokenType.XERC20,
          token: address,
          owner: address,
          mailbox: address,
        },
      };
      const metadata = new TokenMetadataMap();
      metadata.set(TestChainName.test1, {
        name: 'USD Coin',
        symbol: 'USDC',
        decimals: 6,
      });
      const core: WarpCoreConfig = { tokens: [] };

      generateTokenConfigs(
        MultiProvider.createTestMultiProvider(),
        core,
        config,
        { [TestChainName.test1]: address },
        metadata,
        c.standards,
      );

      expect(core.tokens[0]).to.include({
        chainName: TestChainName.test1,
        standard: c.expected,
        tokenType: TokenType.XERC20,
      });
    });
  }
});

describe('deriveOnChainStandards', () => {
  const address = '0x1111111111111111111111111111111111111111';
  const standardToken = '0x2222222222222222222222222222222222222222';
  const aevoToken = '0x3333333333333333333333333333333333333333';
  const veloToken = '0x4444444444444444444444444444444444444444';
  const aevoWithoutGetterToken = '0x5555555555555555555555555555555555555555';
  // The selectors the recorded Aevo token carries: authorities, caps,
  // updateAuthority and setCap, and the getter of what a minter has minted.
  const AEVO_CODE_WITHOUT_GETTER = '0x91223d6966d97b21' + '6cd22eaf80ad2cf3';
  const AEVO_CODE = AEVO_CODE_WITHOUT_GETTER + '963aee20';
  const STANDARD_CODE = `0x${ethers.utils
    .id('setLimits(address,uint256,uint256)')
    .slice(2, 10)}`;
  const VELO_CODE = `0x${ethers.utils
    .id('setBufferCap(address,uint256)')
    .slice(2, 10)}`;
  const codes: Record<string, string> = {
    [standardToken]: STANDARD_CODE,
    [aevoToken]: AEVO_CODE,
    [veloToken]: VELO_CODE,
    [aevoWithoutGetterToken]: AEVO_CODE_WITHOUT_GETTER,
  };

  const xerc20 = (
    token: string,
  ): WarpRouteDeployConfigMailboxRequired[string] => ({
    type: TokenType.XERC20,
    token,
    owner: address,
    mailbox: address,
  });

  let multiProvider: MultiProvider;

  beforeEach(() => {
    multiProvider = new MultiProvider({
      ...testChainMetadata,
      aleo: {
        name: 'aleo',
        protocol: ProtocolType.Aleo,
        chainId: 1,
        domainId: 1634493807,
        nativeToken: { name: 'Aleo', symbol: 'ALEO', decimals: 6 },
        rpcUrls: [{ http: 'http://127.0.0.1:13030' }],
      },
      tron: {
        name: 'tron',
        protocol: ProtocolType.Tron,
        chainId: 2494104990,
        domainId: 728126428,
        nativeToken: { name: 'Tron', symbol: 'TRX', decimals: 6 },
        rpcUrls: [{ http: 'http://127.0.0.1:8090' }],
      },
    });
    // Answers the bytecode of the tokens above, and fails for any other
    // address: a chain that needs no derivation must not be read.
    for (const chain of [
      TestChainName.test1,
      TestChainName.test2,
      TestChainName.test3,
    ]) {
      stubOutstandingGetter(multiProvider.getProvider(chain), {
        answering: [aevoToken],
        reverting: [aevoWithoutGetterToken],
      });
      sinon
        .stub(multiProvider.getProvider(chain), 'getCode')
        .callsFake(async (addressOrName) => {
          const target = await addressOrName;
          const code = codes[target];
          if (code === undefined) {
            throw new Error(`Unexpected getCode call for ${target}`);
          }
          return code;
        });
    }
  });

  afterEach(() => sinon.restore());

  it('derives the standard of the token an EVM xERC20 router wraps', async () => {
    expect(
      await deriveOnChainStandards(multiProvider, {
        [TestChainName.test1]: xerc20(aevoToken),
        [TestChainName.test2]: xerc20(standardToken),
        [TestChainName.test3]: xerc20(veloToken),
      }),
    ).to.deep.equal({
      [TestChainName.test1]: TokenStandard.EvmHypAevoXERC20,
      [TestChainName.test2]: TokenStandard.EvmHypXERC20,
      [TestChainName.test3]: TokenStandard.EvmHypVSXERC20,
    });
  });

  it('rejects an Aevo token whose standard cannot read its limits', async () => {
    let error: unknown;
    try {
      await deriveOnChainStandards(multiProvider, {
        [TestChainName.test1]: xerc20(aevoToken),
        [TestChainName.test2]: xerc20(aevoWithoutGetterToken),
      });
    } catch (e) {
      error = e;
    }

    if (!(error instanceof Error)) throw error;
    expect(error.message).to.include(
      `Unable to derive the standard of ${aevoWithoutGetterToken}`,
    );
    expect(error.message).to.include('0x963aee20');
  });

  it('leaves out the chains whose token type alone decides their standard', async () => {
    expect(
      await deriveOnChainStandards(multiProvider, {
        [TestChainName.test1]: {
          type: TokenType.collateral,
          token: aevoToken,
          owner: address,
          mailbox: address,
        },
        [TestChainName.test2]: {
          type: TokenType.synthetic,
          owner: address,
          mailbox: address,
          name: 'USD Coin',
          symbol: 'USDC',
          decimals: 6,
        },
        aleo: {
          type: TokenType.XERC20,
          token: aevoToken,
          owner: 'aleo1owner',
          mailbox: 'aleo1mailbox',
        },
        // Its standard stays the one of its token type, TronHypXERC20.
        tron: xerc20(aevoToken),
      }),
    ).to.deep.equal({});
  });
});

// The standards of the routers are resolved from the tokens before any router
// is deployed, and the registry config reuses them: a lookup that failed after
// the deployment would leave routers on chain that no config points to.
describe('the standards of the routers of a route', () => {
  const OWNER = '0x1111111111111111111111111111111111111111';
  const MAILBOX = '0x2222222222222222222222222222222222222222';
  const aevoToken = '0x3333333333333333333333333333333333333333';
  const standardToken = '0x4444444444444444444444444444444444444444';
  const veloToken = '0x5555555555555555555555555555555555555555';
  const failingToken = '0x6666666666666666666666666666666666666666';
  const STANDARD_CODE = `0x${ethers.utils
    .id('setLimits(address,uint256,uint256)')
    .slice(2, 10)}`;
  const lookupError = new Error('RPC unreachable');
  type DeployedContracts = Awaited<
    ReturnType<HypERC20Deployer['deploy']>
  >[string];
  const ROUTER = '0x7777777777777777777777777777777777777777';
  const AEVO_CODE = '0x91223d6966d97b216cd22eaf80ad2cf3963aee20';
  const VELO_CODE = `0x${ethers.utils
    .id('setBufferCap(address,uint256)')
    .slice(2, 10)}`;
  const chains = [
    TestChainName.test1,
    TestChainName.test2,
    TestChainName.test3,
  ];

  const xerc20 = (
    token: string,
  ): WarpRouteDeployConfigMailboxRequired[string] => ({
    type: TokenType.XERC20,
    token,
    owner: OWNER,
    mailbox: MAILBOX,
  });

  let multiProvider: MultiProvider;
  let getCodes: sinon.SinonStub[];
  let metadata: TokenMetadataMap;

  beforeEach(() => {
    multiProvider = new MultiProvider(testChainMetadata);
    metadata = new TokenMetadataMap();
    for (const chain of chains) {
      metadata.set(chain, { name: 'USD Coin', symbol: 'USDC', decimals: 6 });
    }
    sinon.stub(HypERC20Deployer, 'deriveTokenMetadata').resolves(metadata);
    getCodes = chains.map((chain) =>
      sinon.stub(multiProvider.getProvider(chain), 'getCode'),
    );
  });

  afterEach(() => sinon.restore());

  describe('getWarpCoreConfig', () => {
    interface Case {
      name: string;
      deployed: string[];
      expected: [string, TokenStandard][];
    }

    const cases: Case[] = [
      {
        name: 'gives each deployed router the standard resolved for its chain',
        deployed: chains,
        expected: [
          [TestChainName.test1, TokenStandard.EvmHypAevoXERC20],
          [TestChainName.test2, TokenStandard.EvmHypXERC20],
          [TestChainName.test3, TokenStandard.EvmHypVSXERC20],
        ],
      },
      {
        name: 'leaves out a chain whose router did not deploy',
        deployed: [TestChainName.test1, TestChainName.test3],
        expected: [
          [TestChainName.test1, TokenStandard.EvmHypAevoXERC20],
          [TestChainName.test3, TokenStandard.EvmHypVSXERC20],
        ],
      },
    ];

    for (const c of cases) {
      it(c.name, async () => {
        const params = {
          context: { multiProvider },
          warpDeployConfig: {
            [TestChainName.test1]: xerc20(aevoToken),
            [TestChainName.test2]: xerc20(standardToken),
            [TestChainName.test3]: xerc20(veloToken),
          },
          // CAST: getWarpCoreConfig reads only the multi provider of the context.
        } as unknown as Parameters<typeof getWarpCoreConfig>[0];
        const contracts: ChainMap<string> = {};
        for (const chain of c.deployed) contracts[chain] = MAILBOX;

        // A bytecode read below is a standard that is derived a second time.
        for (const getCode of getCodes) getCode.rejects(lookupError);
        const { warpCoreConfig } = await getWarpCoreConfig(params, contracts, {
          [TestChainName.test1]: TokenStandard.EvmHypAevoXERC20,
          [TestChainName.test2]: TokenStandard.EvmHypXERC20,
          [TestChainName.test3]: TokenStandard.EvmHypVSXERC20,
        });

        expect(
          warpCoreConfig.tokens.map((token) => [
            token.chainName,
            token.standard,
          ]),
        ).to.deep.equal(c.expected);
        for (const getCode of getCodes) expect(getCode.called).to.equal(false);
      });
    }
  });

  describe('extendWarpRoute', () => {
    it('writes the standards resolved before the deployment, derived once per chain', async () => {
      const existing: WarpCoreConfig['tokens'][number] = {
        chainName: TestChainName.test1,
        standard: TokenStandard.EvmHypAevoXERC20,
        tokenType: TokenType.XERC20,
        decimals: 6,
        symbol: 'USDC',
        name: 'USD Coin',
        addressOrDenom: MAILBOX,
        collateralAddressOrDenom: aevoToken,
      };
      const warpCoreConfig: WarpCoreConfig = { tokens: [existing] };
      const addWarpRoute = sinon.stub().resolves();
      const warn = sinon.stub(rootLogger, 'warn');
      sinon
        .stub(multiProvider, 'getSigner')
        .returns(ethers.Wallet.createRandom());
      sinon.stub(HypERC20Deployer.prototype, 'deploy').resolves({
        [TestChainName.test2]: contractDouble<DeployedContracts>({
          synthetic: contractDouble<HypERC20>({ address: ROUTER }),
        }),
      });
      getCodes[0].resolves(AEVO_CODE);
      getCodes[1].resolves(VELO_CODE);
      stubOutstandingGetter(multiProvider.getProvider(chains[0]), {
        answering: [aevoToken],
        reverting: [],
      });

      await extendWarpRoute(
        {
          context: {
            altVmSigners: {},
            multiProvider,
            registry: {
              addWarpRoute,
              addWarpRouteConfig: sinon.stub().resolves(),
              getAddresses: sinon
                .stub()
                .resolves(
                  Object.fromEntries(chains.map((chain) => [chain, {}])),
                ),
            },
            supportedProtocols: [ProtocolType.Ethereum],
            // CAST: the extension reads only these members of the context.
          } as unknown as Parameters<typeof extendWarpRoute>[0]['context'],
          receiptsDir: '',
          warpCoreConfig,
          warpDeployConfig: {
            [TestChainName.test1]: xerc20(aevoToken),
            [TestChainName.test2]: xerc20(veloToken),
          },
        },
        {},
        warpCoreConfig,
        {},
      );

      expect(
        addWarpRoute.firstCall.args[0].tokens.map(
          (token: WarpCoreConfig['tokens'][number]) => [
            token.chainName,
            token.standard,
          ],
        ),
      ).to.deep.equal([
        [TestChainName.test1, TokenStandard.EvmHypAevoXERC20],
        [TestChainName.test2, TokenStandard.EvmHypVSXERC20],
      ]);
      expect(getCodes[0].callCount).to.equal(1);
      expect(getCodes[1].callCount).to.equal(1);
      expect(getCodes[2].called).to.equal(false);
      // The standard of the existing chain is derived, not reused from its
      // registry token, which holds the same one.
      expect(warn.called).to.equal(false);
    });

    // A chain of a protocol the context does not support is left out of the
    // extension, and its token is not looked up either: a lookup that failed for
    // it would stop the extension of the chains that are supported.
    it('does not look up the token of a chain it skips, and extends the supported chains', async () => {
      const extendedMultiProvider = new MultiProvider({
        ...testChainMetadata,
        tron: {
          name: 'tron',
          protocol: ProtocolType.Tron,
          chainId: 2494104990,
          domainId: 728126428,
          nativeToken: { name: 'Tron', symbol: 'TRX', decimals: 6 },
          rpcUrls: [{ http: 'http://127.0.0.1:8090' }],
        },
      });
      metadata.set('tron', { name: 'USD Coin', symbol: 'USDC', decimals: 6 });
      const skippedGetCode = sinon
        .stub(extendedMultiProvider.getProvider(TestChainName.test1), 'getCode')
        .rejects(lookupError);
      const skipped: WarpCoreConfig['tokens'][number] = {
        chainName: TestChainName.test1,
        standard: TokenStandard.EvmHypAevoXERC20,
        tokenType: TokenType.XERC20,
        decimals: 6,
        symbol: 'USDC',
        name: 'USD Coin',
        addressOrDenom: MAILBOX,
        collateralAddressOrDenom: failingToken,
      };
      const warpCoreConfig: WarpCoreConfig = { tokens: [skipped] };
      const addWarpRoute = sinon.stub().resolves();
      sinon
        .stub(extendedMultiProvider, 'getSigner')
        .returns(ethers.Wallet.createRandom());
      const deploy = sinon.stub(HypERC20Deployer.prototype, 'deploy').resolves({
        tron: contractDouble<DeployedContracts>({
          synthetic: contractDouble<HypERC20>({ address: ROUTER }),
        }),
      });

      await extendWarpRoute(
        {
          context: {
            altVmSigners: {},
            multiProvider: extendedMultiProvider,
            registry: {
              addWarpRoute,
              addWarpRouteConfig: sinon.stub().resolves(),
              getAddresses: sinon.stub().resolves({ tron: {} }),
            },
            supportedProtocols: [ProtocolType.Tron],
            // CAST: the extension reads only these members of the context.
          } as unknown as Parameters<typeof extendWarpRoute>[0]['context'],
          receiptsDir: '',
          warpCoreConfig,
          warpDeployConfig: {
            [TestChainName.test1]: xerc20(failingToken),
            tron: {
              type: TokenType.synthetic,
              owner: OWNER,
              mailbox: MAILBOX,
              name: 'USD Coin',
              symbol: 'USDC',
              decimals: 6,
            },
          },
        },
        {},
        warpCoreConfig,
        {},
      );

      expect(skippedGetCode.called).to.equal(false);
      expect(deploy.calledOnce).to.equal(true);
      expect(
        addWarpRoute.firstCall.args[0].tokens.map(
          (token: WarpCoreConfig['tokens'][number]) => [
            token.chainName,
            token.standard,
          ],
        ),
      ).to.deep.equal([
        ['tron', TokenStandard.TronHypSynthetic],
        [TestChainName.test1, TokenStandard.EvmHypAevoXERC20],
      ]);
    });
  });

  // What stops a run that cannot resolve a standard: the routers are what a
  // run deploys, and each one is deployed through a signer of the multi provider.
  describe('a standard that cannot be resolved', () => {
    let getSigner: sinon.SinonStub;
    let getAddresses: sinon.SinonStub;
    let addWarpRoute: sinon.SinonStub;
    let addWarpRouteConfig: sinon.SinonStub;
    let deploy: sinon.SinonStub;
    let warn: sinon.SinonStub;

    beforeEach(() => {
      warn = sinon.stub(rootLogger, 'warn');
      addWarpRoute = sinon.stub().resolves();
      addWarpRouteConfig = sinon.stub().resolves();
      getSigner = sinon
        .stub(multiProvider, 'getSigner')
        .returns(ethers.Wallet.createRandom());
      getAddresses = sinon
        .stub()
        .resolves(Object.fromEntries(chains.map((chain) => [chain, {}])));
      deploy = sinon
        .stub(HypERC20Deployer.prototype, 'deploy')
        .rejects(new Error('A router was deployed'));
      for (const [index, chain] of chains.entries()) {
        const provider = multiProvider.getProvider(chain);
        sinon.stub(provider, 'getGasPrice').resolves(ethers.BigNumber.from(1));
        sinon
          .stub(provider, 'getBalance')
          .resolves(ethers.utils.parseEther('1000'));
        getCodes[index].callsFake(async (addressOrName) => {
          const target = await addressOrName;
          if (target === failingToken) throw lookupError;
          if (target === standardToken) return STANDARD_CODE;
          if (target === veloToken) return VELO_CODE;
          throw new Error(`Unexpected getCode call for ${target}`);
        });
      }
    });

    async function rejection(run: Promise<unknown>): Promise<unknown> {
      try {
        await run;
      } catch (error) {
        return error;
      }
      return undefined;
    }

    function expectNothingDeployed() {
      expect(getSigner.called).to.equal(false);
      expect(getAddresses.called).to.equal(false);
      expect(deploy.called).to.equal(false);
    }

    it('aborts a deployment before anything is deployed', async () => {
      const error = await rejection(
        runWarpRouteDeploy({
          context: {
            altVmSigners: {},
            chainMetadata: testChainMetadata,
            multiProvider,
            registry: { getAddresses },
            skipConfirmation: true,
            // CAST: the deployment stops at the lookup, before the rest of the context is read.
          } as unknown as Parameters<typeof runWarpRouteDeploy>[0]['context'],
          warpDeployConfig: {
            [TestChainName.test1]: xerc20(standardToken),
            [TestChainName.test2]: xerc20(failingToken),
          },
        }),
      );

      expect(error).to.equal(lookupError);
      expectNothingDeployed();
    });

    const existingToken = (
      chainName: string,
      token: string | undefined,
      standard: TokenStandard = TokenStandard.EvmHypXERC20,
      tokenType: TokenType = TokenType.XERC20,
    ): WarpCoreConfig['tokens'][number] => ({
      chainName,
      standard,
      tokenType,
      decimals: 6,
      symbol: 'USDC',
      name: 'USD Coin',
      addressOrDenom: MAILBOX,
      collateralAddressOrDenom: token,
    });

    function extend(
      existing: WarpCoreConfig['tokens'],
      warpDeployConfig: WarpRouteDeployConfigMailboxRequired,
    ) {
      const warpCoreConfig: WarpCoreConfig = { tokens: existing };
      return extendWarpRoute(
        {
          context: contractDouble<
            Parameters<typeof extendWarpRoute>[0]['context']
          >({
            altVmSigners: {},
            multiProvider,
            registry: contractDouble<IRegistry>({
              addWarpRoute,
              addWarpRouteConfig,
              getAddresses,
            }),
            supportedProtocols: [ProtocolType.Ethereum],
          }),
          receiptsDir: '',
          warpCoreConfig,
          warpDeployConfig,
        },
        {},
        warpCoreConfig,
        {},
      );
    }

    // A router is deployed for each chain of the extension that the deployer is
    // asked for, answering the router of that chain.
    function deployEachChain() {
      deploy.callsFake(async (configMap) =>
        Object.fromEntries(
          Object.keys(configMap).map((chain) => [
            chain,
            contractDouble<DeployedContracts>({
              synthetic: contractDouble<HypERC20>({ address: ROUTER }),
            }),
          ]),
        ),
      );
    }

    // The standard of a chain that exists is what the registry config is made
    // from, so it is resolved before any router of the extension is deployed.
    it('aborts an extension before any router is deployed when the token of an existing chain cannot be read, and the registry token is not the configured one', async () => {
      const error = await rejection(
        extend([existingToken(TestChainName.test1, standardToken)], {
          [TestChainName.test1]: xerc20(failingToken),
          [TestChainName.test2]: xerc20(veloToken),
        }),
      );

      expect(error).to.equal(lookupError);
      expectNothingDeployed();
      expect(warn.called).to.equal(false);
    });

    interface MismatchCase {
      name: string;
      token: WarpCoreConfig['tokens'][number];
    }

    // Only the standard of a registry token that is the configured xERC20 token
    // is the standard of the token that cannot be read.
    const mismatchCases: MismatchCase[] = [
      {
        name: 'is of another token type',
        token: existingToken(
          TestChainName.test1,
          failingToken,
          TokenStandard.EvmHypXERC20,
          TokenType.collateral,
        ),
      },
      {
        name: 'has no collateral address',
        token: existingToken(TestChainName.test1, undefined),
      },
      {
        name: 'has a standard that is not an xERC20 one',
        token: existingToken(
          TestChainName.test1,
          failingToken,
          TokenStandard.EvmHypCollateral,
        ),
      },
    ];

    for (const c of mismatchCases) {
      it(`aborts an extension before any router is deployed when the token of an existing chain cannot be read, and its registry token ${c.name}`, async () => {
        const error = await rejection(
          extend([c.token], {
            [TestChainName.test1]: xerc20(failingToken),
            [TestChainName.test2]: xerc20(veloToken),
          }),
        );

        expect(error).to.equal(lookupError);
        expectNothingDeployed();
        expect(warn.called).to.equal(false);
      });
    }

    // Every chain that cannot be read is decided before any is reported as
    // reused: one whose registry token is not the configured one aborts the
    // extension without a line for the others.
    it('aborts without a warning when a later existing chain cannot reuse its registry standard', async () => {
      const error = await rejection(
        extend(
          [
            existingToken(
              TestChainName.test1,
              failingToken,
              TokenStandard.EvmHypAevoXERC20,
            ),
            existingToken(TestChainName.test2, standardToken),
          ],
          {
            [TestChainName.test1]: xerc20(failingToken),
            [TestChainName.test2]: xerc20(failingToken),
            [TestChainName.test3]: xerc20(veloToken),
          },
        ),
      );

      expect(error).to.equal(lookupError);
      expectNothingDeployed();
      expect(warn.called).to.equal(false);
    });

    // The standard of the registry token is the one of the configured token
    // when it is that token, so the extension goes on with it and says so.
    it('reuses the registry standard of an existing chain whose token cannot be read, and extends the route', async () => {
      deployEachChain();

      await extend(
        [
          existingToken(
            TestChainName.test1,
            failingToken,
            TokenStandard.EvmHypAevoXERC20,
          ),
        ],
        {
          [TestChainName.test1]: xerc20(failingToken),
          [TestChainName.test2]: xerc20(veloToken),
        },
      );

      expect(deploy.calledOnce).to.equal(true);
      expect(Object.keys(deploy.firstCall.args[0])).to.deep.equal([
        TestChainName.test2,
      ]);
      expect(
        addWarpRoute.firstCall.args[0].tokens.map(
          (token: WarpCoreConfig['tokens'][number]) => [
            token.chainName,
            token.standard,
          ],
        ),
      ).to.deep.equal([
        [TestChainName.test1, TokenStandard.EvmHypAevoXERC20],
        [TestChainName.test2, TokenStandard.EvmHypVSXERC20],
      ]);
      const warnings = warn.getCalls().map((call) => String(call.args[0]));
      expect(warnings).to.have.length(1);
      expect(warnings[0]).to.include(TestChainName.test1);
      expect(warnings[0]).to.include(TokenStandard.EvmHypAevoXERC20);
      expect(warnings[0]).to.include(lookupError.message);
    });

    // What the token answers wins over what the registry holds.
    it('writes the standard that is derived for an existing chain over the one of its registry token', async () => {
      deployEachChain();

      await extend(
        [
          existingToken(
            TestChainName.test1,
            standardToken,
            TokenStandard.EvmHypAevoXERC20,
          ),
        ],
        {
          [TestChainName.test1]: xerc20(standardToken),
          [TestChainName.test2]: xerc20(veloToken),
        },
      );

      expect(
        addWarpRoute.firstCall.args[0].tokens.map(
          (token: WarpCoreConfig['tokens'][number]) => [
            token.chainName,
            token.standard,
          ],
        ),
      ).to.deep.equal([
        [TestChainName.test1, TokenStandard.EvmHypXERC20],
        [TestChainName.test2, TokenStandard.EvmHypVSXERC20],
      ]);
      expect(warn.called).to.equal(false);
    });

    // The standard of a new chain is resolved with its deployment, and a lookup
    // that fails fails that chain like its deployment would.
    it('fails an extension whose new chains all fail their lookup, deploying and writing nothing', async () => {
      const error = await rejection(
        extend([existingToken(TestChainName.test1, standardToken)], {
          [TestChainName.test1]: xerc20(standardToken),
          [TestChainName.test2]: xerc20(failingToken),
        }),
      );

      if (!(error instanceof Error)) throw error;
      expect(error.message).to.equal(
        `Extension deployment failed for all chains: ${TestChainName.test2}. Re-run to retry.`,
      );
      expect(getSigner.called).to.equal(false);
      expect(deploy.called).to.equal(false);
      expect(addWarpRoute.called).to.equal(false);
      expect(addWarpRouteConfig.called).to.equal(false);
    });

    it('deploys and saves the new chains whose lookup succeeds when another new chain fails its lookup', async () => {
      deployEachChain();

      const error = await rejection(
        extend([existingToken(TestChainName.test1, standardToken)], {
          [TestChainName.test1]: xerc20(standardToken),
          [TestChainName.test2]: xerc20(veloToken),
          [TestChainName.test3]: xerc20(failingToken),
        }),
      );

      if (!(error instanceof Error)) throw error;
      expect(error.message).to.include(
        `Extension deployment failed for chain(s): ${TestChainName.test3}.`,
      );
      expect(deploy.calledOnce).to.equal(true);
      expect(Object.keys(deploy.firstCall.args[0])).to.deep.equal([
        TestChainName.test2,
      ]);
      expect(
        addWarpRoute.firstCall.args[0].tokens.map(
          (token: WarpCoreConfig['tokens'][number]) => [
            token.chainName,
            token.standard,
          ],
        ),
      ).to.deep.equal([
        [TestChainName.test1, TokenStandard.EvmHypXERC20],
        [TestChainName.test2, TokenStandard.EvmHypVSXERC20],
      ]);
      expect(addWarpRouteConfig.calledOnce).to.equal(true);
    });

    // The routers of a hybrid extension are deployed together, or none is.
    it('aborts a hybrid extension before the routers are deployed when the token of a new chain cannot be read', async () => {
      deployEachChain();

      const error = await rejection(
        extend([existingToken(TestChainName.test1, standardToken)], {
          [TestChainName.test1]: xerc20(standardToken),
          [TestChainName.test2]: {
            type: TokenType.native,
            mailbox: MAILBOX,
            owner: OWNER,
            hook: {
              type: HookType.NET_FLOW_RATE_LIMITED,
              thresholdBps: 500,
              duration: 86400n,
              owner: OWNER,
            },
            interchainSecurityModule: {
              type: IsmType.AGGREGATION,
              threshold: 2,
              modules: [
                { type: IsmType.TRUSTED_RELAYER, relayer: OWNER },
                {
                  type: IsmType.NET_FLOW_RATE_LIMITED,
                  thresholdBps: 500,
                  duration: 86400n,
                  owner: OWNER,
                },
              ],
            },
          },
          [TestChainName.test3]: xerc20(failingToken),
        }),
      );

      expect(error).to.equal(lookupError);
      expect(getSigner.called).to.equal(false);
      expect(deploy.called).to.equal(false);
      expect(addWarpRoute.called).to.equal(false);
    });
  });
});

describe('fullyConnectTokens', () => {
  it('does not connect operational ALRB entries', () => {
    const warpCoreConfig: WarpCoreConfig = {
      tokens: [
        buildCrossCollateralToken({
          chainName: 'anvil2',
          symbol: 'USDC',
          address: '0x1111111111111111111111111111111111111111',
          decimals: 6,
        }),
        buildCrossCollateralToken({
          chainName: 'anvil3',
          symbol: 'USDT',
          address: '0x2222222222222222222222222222222222222222',
          decimals: 6,
        }),
        {
          chainName: 'anvil4',
          standard: TokenStandard.EvmAtomicLocalRebalancingBridge,
          tokenType: TokenType.atomicLocalRebalancing,
          decimals: 6,
          symbol: 'ALRB',
          name: 'Atomic Local Rebalancing Bridge',
          addressOrDenom: '0x3333333333333333333333333333333333333333',
        },
      ],
    };
    const multiProvider = sinon.createStubInstance(MultiProvider);
    multiProvider.getProtocol.returns(ProtocolType.Ethereum);

    fullyConnectTokens(warpCoreConfig, multiProvider);

    expect(warpCoreConfig.tokens[0].connections).to.have.length(1);
    expect(warpCoreConfig.tokens[1].connections).to.have.length(1);
    expect(warpCoreConfig.tokens[2].connections).to.equal(undefined);
    expect(
      warpCoreConfig.tokens
        .flatMap((token) => token.connections ?? [])
        .some((connection) =>
          connection.token.endsWith(
            '0x3333333333333333333333333333333333333333',
          ),
        ),
    ).to.equal(false);
  });
});

describe('withIntermediateWarpOwner', () => {
  it('rewrites the router and nested hybrid owners for extension deployment', () => {
    const finalOwner = '0x1111111111111111111111111111111111111111';
    const intermediateOwner = '0x2222222222222222222222222222222222222222';
    const config: WarpRouteDeployConfigMailboxRequired[string] = {
      type: TokenType.synthetic,
      mailbox: '0x3333333333333333333333333333333333333333',
      owner: finalOwner,
      interchainSecurityModule: {
        type: IsmType.AGGREGATION,
        threshold: 2,
        modules: [
          {
            type: IsmType.TRUSTED_RELAYER,
            relayer: '0x4444444444444444444444444444444444444444',
          },
          {
            type: IsmType.NET_FLOW_RATE_LIMITED,
            thresholdBps: 500,
            duration: 86400n,
            owner: finalOwner,
          },
        ],
      },
      hook: {
        type: HookType.NET_FLOW_RATE_LIMITED,
        thresholdBps: 500,
        duration: 86400n,
        owner: finalOwner,
      },
    };

    expect(withIntermediateWarpOwner(config, intermediateOwner)).to.deep.equal({
      ...config,
      owner: intermediateOwner,
      interchainSecurityModule: {
        type: IsmType.AGGREGATION,
        threshold: 2,
        modules: [
          {
            type: IsmType.TRUSTED_RELAYER,
            relayer: '0x4444444444444444444444444444444444444444',
          },
          {
            type: IsmType.NET_FLOW_RATE_LIMITED,
            thresholdBps: 500,
            duration: 86400n,
            owner: intermediateOwner,
          },
        ],
      },
      hook: {
        type: HookType.NET_FLOW_RATE_LIMITED,
        thresholdBps: 500,
        duration: 86400n,
        owner: intermediateOwner,
      },
    });
  });
});

const DOMAIN_BY_CHAIN: Record<string, number> = {
  anvil2: 31337,
  anvil3: 31338,
  anvil4: 31339,
};

function buildCrossCollateralToken({
  chainName,
  symbol,
  address,
  decimals,
  scale,
}: {
  chainName: string;
  symbol: string;
  address: string;
  decimals: number;
  scale?: number | { numerator: number; denominator: number };
}) {
  return {
    chainName,
    standard: TokenStandard.EvmHypCrossCollateralRouter,
    decimals,
    symbol,
    name: symbol,
    addressOrDenom: address,
    collateralAddressOrDenom: address,
    ...(scale ? { scale } : {}),
  };
}

function buildContext(
  routes: Record<string, { coreConfig: WarpCoreConfig; deployConfig: any }>,
) {
  const getWarpRoute = sinon.stub();
  const getWarpDeployConfig = sinon.stub();

  for (const [id, route] of Object.entries(routes)) {
    getWarpRoute.withArgs(id).resolves(route.coreConfig);
    getWarpDeployConfig.withArgs(id).resolves(route.deployConfig);
  }

  const addWarpRouteConfig = sinon.stub().resolves();
  const addWarpRoute = sinon.stub().resolves();

  return {
    context: {
      registry: {
        getWarpRoute,
        getWarpDeployConfig,
        addWarpRouteConfig,
        addWarpRoute,
      },
      multiProvider: {
        getDomainId(chain: string) {
          return DOMAIN_BY_CHAIN[chain];
        },
        getProtocol() {
          return ProtocolType.Ethereum;
        },
      },
    } as any,
    addWarpRouteConfig,
    addWarpRoute,
  };
}

describe('runWarpRouteCombine', () => {
  const ROUTER_A = '0x1111111111111111111111111111111111111111';
  const ROUTER_B = '0x2222222222222222222222222222222222222222';
  const ROUTER_C = '0x3333333333333333333333333333333333333333';

  afterEach(() => {
    sinon.restore();
  });

  it('warns when combine will remove previously enrolled routers', async () => {
    const routeA = {
      coreConfig: {
        tokens: [
          buildCrossCollateralToken({
            chainName: 'anvil2',
            symbol: 'USDC',
            address: ROUTER_A,
            decimals: 18,
          }),
        ],
      } as WarpCoreConfig,
      deployConfig: {
        anvil2: {
          type: TokenType.crossCollateral,
          owner: ROUTER_A,
          token: ROUTER_A,
          crossCollateralRouters: {
            [DOMAIN_BY_CHAIN.anvil3.toString()]: [addressToBytes32(ROUTER_C)],
          },
        },
      },
    };
    const routeB = {
      coreConfig: {
        tokens: [
          buildCrossCollateralToken({
            chainName: 'anvil3',
            symbol: 'USDT',
            address: ROUTER_B,
            decimals: 18,
          }),
        ],
      } as WarpCoreConfig,
      deployConfig: {
        anvil3: {
          type: TokenType.crossCollateral,
          owner: ROUTER_B,
          token: ROUTER_B,
        },
      },
    };

    const { context, addWarpRouteConfig } = buildContext({
      'route-a': routeA,
      'route-b': routeB,
    });
    const warnSpy = sinon.spy(rootLogger, 'warn');

    await runWarpRouteCombine({
      context,
      routeIds: ['route-a', 'route-b'],
      outputWarpRouteId: 'MULTI/test',
    });

    expect(warnSpy.called).to.equal(true);
    const warnings = warnSpy.getCalls().map((call) => String(call.args[0]));
    expect(
      warnings.some(
        (warning) =>
          warning.includes('route-a') &&
          warning.includes('will remove 1 enrolled router'),
      ),
    ).to.equal(true);

    const updatedRouteAConfig = addWarpRouteConfig.getCall(0).args[0];
    expect(updatedRouteAConfig.anvil2.crossCollateralRouters).to.deep.equal({
      [DOMAIN_BY_CHAIN.anvil3.toString()]: [addressToBytes32(ROUTER_B)],
    });
  });

  it('rejects duplicate route IDs', async () => {
    let thrown: Error | undefined;
    try {
      await runWarpRouteCombine({
        context: {} as any,
        routeIds: ['route-a', 'route-a'],
        outputWarpRouteId: 'MULTI/test',
      });
    } catch (error) {
      thrown = error as Error;
    }

    expect(thrown?.message).to.include('Duplicate route IDs are not allowed');
  });

  it('rejects empty route IDs', async () => {
    let thrown: Error | undefined;
    try {
      await runWarpRouteCombine({
        context: {} as any,
        routeIds: ['route-a', ''],
        outputWarpRouteId: 'MULTI/test',
      });
    } catch (error) {
      thrown = error as Error;
    }

    expect(thrown?.message).to.include('Route IDs must be non-empty strings');
  });

  it('rejects routes that are not CrossCollateralRouter', async () => {
    const routeA = {
      coreConfig: {
        tokens: [
          buildCrossCollateralToken({
            chainName: 'anvil2',
            symbol: 'USDC',
            address: ROUTER_A,
            decimals: 18,
          }),
        ],
      } as WarpCoreConfig,
      deployConfig: {
        anvil2: {
          type: TokenType.crossCollateral,
          owner: ROUTER_A,
          token: ROUTER_A,
        },
      },
    };
    const routeB = {
      coreConfig: {
        tokens: [
          {
            chainName: 'anvil3',
            standard: TokenStandard.EvmHypCollateral,
            decimals: 18,
            symbol: 'USDT',
            name: 'USDT',
            addressOrDenom: ROUTER_B,
            collateralAddressOrDenom: ROUTER_B,
          },
        ],
      } as WarpCoreConfig,
      deployConfig: {
        anvil3: {
          type: TokenType.collateral,
          owner: ROUTER_B,
          token: ROUTER_B,
        },
      },
    };

    const { context } = buildContext({
      'route-a': routeA,
      'route-b': routeB,
    });

    let thrown: Error | undefined;
    try {
      await runWarpRouteCombine({
        context,
        routeIds: ['route-a', 'route-b'],
        outputWarpRouteId: 'MULTI/test',
      });
    } catch (error) {
      thrown = error as Error;
    }

    expect(thrown?.message).to.include(
      'contains non-CrossCollateralRouter deploy configs',
    );
  });

  it('rejects routes with incompatible decimals/scale on the same chain', async () => {
    const routeA = {
      coreConfig: {
        tokens: [
          buildCrossCollateralToken({
            chainName: 'anvil2',
            symbol: 'USDC',
            address: ROUTER_A,
            decimals: 6,
            scale: 1_000_000_000_000,
          }),
        ],
      } as WarpCoreConfig,
      deployConfig: {
        anvil2: {
          type: TokenType.crossCollateral,
          owner: ROUTER_A,
          token: ROUTER_A,
          scale: 1_000_000_000_000,
        },
      },
    };
    const routeB = {
      coreConfig: {
        tokens: [
          buildCrossCollateralToken({
            chainName: 'anvil2',
            symbol: 'USDT',
            address: ROUTER_B,
            decimals: 18,
            scale: 2,
          }),
        ],
      } as WarpCoreConfig,
      deployConfig: {
        anvil2: {
          type: TokenType.crossCollateral,
          owner: ROUTER_B,
          token: ROUTER_B,
          scale: 2,
        },
      },
    };

    const { context } = buildContext({
      'route-a': routeA,
      'route-b': routeB,
    });

    let thrown: Error | undefined;
    try {
      await runWarpRouteCombine({
        context,
        routeIds: ['route-a', 'route-b'],
        outputWarpRouteId: 'MULTI/test',
      });
    } catch (error) {
      thrown = error as Error;
    }

    expect(thrown?.message).to.include(
      'Incompatible decimals/scale on chain "anvil2"',
    );
  });

  it('formats ratio scales in incompatibility error messages', async () => {
    const routeA = {
      coreConfig: {
        tokens: [
          buildCrossCollateralToken({
            chainName: 'anvil2',
            symbol: 'USDC',
            address: ROUTER_A,
            decimals: 18,
            scale: { numerator: 3, denominator: 2 },
          }),
        ],
      } as WarpCoreConfig,
      deployConfig: {
        anvil2: {
          type: TokenType.crossCollateral,
          owner: ROUTER_A,
          token: ROUTER_A,
          scale: { numerator: 3, denominator: 2 },
        },
      },
    };
    const routeB = {
      coreConfig: {
        tokens: [
          buildCrossCollateralToken({
            chainName: 'anvil2',
            symbol: 'USDT',
            address: ROUTER_B,
            decimals: 18,
            scale: 1,
          }),
        ],
      } as WarpCoreConfig,
      deployConfig: {
        anvil2: {
          type: TokenType.crossCollateral,
          owner: ROUTER_B,
          token: ROUTER_B,
          scale: 1,
        },
      },
    };

    const { context } = buildContext({
      'route-a': routeA,
      'route-b': routeB,
    });

    let thrown: Error | undefined;
    try {
      await runWarpRouteCombine({
        context,
        routeIds: ['route-a', 'route-b'],
        outputWarpRouteId: 'MULTI/test',
      });
    } catch (error) {
      thrown = error as Error;
    }

    expect(thrown?.message).to.include('scale=3/2');
    expect(thrown?.message).to.include('scale=1');
    expect(thrown?.message).to.not.include('[object Object]');
  });
});

describe('runWarpRouteApply', () => {
  const OWNER = '0x3333333333333333333333333333333333333333';
  const MAILBOX = '0x2222222222222222222222222222222222222222';

  afterEach(() => {
    sinon.restore();
  });

  it('rejects mixed AltVM timelock config before extension or update planning', async () => {
    const registryGetAddresses = sinon.stub().resolves({});
    const updateSplitSpy = sinon.spy(EvmWarpModule.prototype, 'updateSplit');
    const deployTimelockSpy = sinon.spy(
      HyperlaneDeployer.prototype,
      'deployTimelock',
    );
    const multiProvider = {
      tryGetProtocol: (chain: string) =>
        chain === 'solana' ? ProtocolType.Sealevel : ProtocolType.Ethereum,
    };
    const warpDeployConfig: WarpRouteDeployConfigMailboxRequired = {
      ethereum: {
        mailbox: MAILBOX,
        owner: OWNER,
        type: TokenType.native,
      },
      solana: {
        mailbox: MAILBOX,
        owner: OWNER,
        timelock: {
          delay: 259200,
          roles: {
            executor: OWNER,
            proposer: OWNER,
          },
        },
        type: TokenType.native,
      },
    };
    const warpCoreConfig: WarpCoreConfig = {
      tokens: [],
    };

    try {
      await runWarpRouteApply({
        context: {
          altVmSigners: {},
          chainMetadata: {},
          // CAST: runWarpRouteApply rejects after the protocol guard, before using the full MultiProvider surface.
          multiProvider,
          registry: {
            getAddresses: registryGetAddresses,
          },
          skipConfirmation: true,
        },
        warpCoreConfig,
        warpDeployConfig,
        // CAST: runWarpRouteApply rejects before reading the remaining DeployParams fields.
      } as unknown as Parameters<typeof runWarpRouteApply>[0]);
      expect.fail('expected AltVM timelock config to reject');
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      expect(error.message).to.include(
        "Timelock config is not supported on Alt-VM chain 'solana'",
      );
      expect(registryGetAddresses.called).to.equal(false);
      expect(updateSplitSpy.called).to.equal(false);
      expect(deployTimelockSpy.called).to.equal(false);
    }
  });

  interface ProbeCase {
    name: string;
    hookIsm: (
      chain: string,
      remote: string,
    ) => { hook: HookConfig; interchainSecurityModule: IsmConfig };
    onchainHookType: OnchainHookType;
    stubReconcileMesh: () => sinon.SinonStub;
  }

  const WORMHOLE_CHAIN_IDS: Record<string, number> = {
    [TestChainName.test1]: 4001,
    [TestChainName.test2]: 4002,
  };
  const LAYER_ZERO_DOMAIN_IDS: Record<string, number> = {
    [TestChainName.test1]: 30_101,
    [TestChainName.test2]: 30_102,
  };
  const COMBINED_HOOK_ISM_DEPENDENCY =
    '0x6666666666666666666666666666666666666666';
  const LAYER_ZERO_LIBRARY = '0x7777777777777777777777777777777777777777';

  const probeCases: ProbeCase[] = [
    {
      name: 'Wormhole',
      hookIsm: (chain) => ({
        hook: { type: HookType.WORMHOLE },
        interchainSecurityModule: {
          type: IsmType.WORMHOLE,
          owner: OWNER,
          core: COMBINED_HOOK_ISM_DEPENDENCY,
          wormholeChainId: WORMHOLE_CHAIN_IDS[chain],
          consistencyLevel: { type: WormholeConsistencyType.Finalized },
          urls: ['https://example.com/{data}'],
        },
      }),
      onchainHookType: OnchainHookType.WORMHOLE,
      stubReconcileMesh: () =>
        sinon.stub(EvmWormholeHookIsmModule, 'reconcileMesh'),
    },
    {
      name: 'LayerZero',
      hookIsm: (chain, remote) => ({
        hook: { type: HookType.LAYER_ZERO_V2 },
        interchainSecurityModule: {
          type: IsmType.LAYER_ZERO_V2,
          owner: OWNER,
          endpoint: COMBINED_HOOK_ISM_DEPENDENCY,
          layerZeroDomainId: LAYER_ZERO_DOMAIN_IDS[chain],
          urls: ['https://example.com/layerzero'],
          pathways: {
            [remote]: {
              layerZeroDomainId: LAYER_ZERO_DOMAIN_IDS[remote],
              sendLibrary: LAYER_ZERO_LIBRARY,
              receiveLibrary: LAYER_ZERO_LIBRARY,
              sendConfig: {
                executor: { type: LayerZeroV2ConfigMode.Default },
                uln: { type: LayerZeroV2ConfigMode.Default },
              },
              receiveConfig: { uln: { type: LayerZeroV2ConfigMode.Default } },
            },
          },
        },
      }),
      onchainHookType: OnchainHookType.LAYER_ZERO,
      stubReconcileMesh: () =>
        sinon.stub(EvmLayerZeroV2HookIsmModule, 'reconcileMesh'),
    },
  ];

  for (const { name, hookIsm, stubReconcileMesh } of probeCases) {
    it(`rethrows a transport error from the ${name} router probe instead of dropping the deployed router`, async () => {
      const DEPLOYED_ROUTER = '0x4444444444444444444444444444444444444444';
      const SHARED_HOOK_ISM = '0x5555555555555555555555555555555555555555';
      const chainConfig = (
        chain: string,
        remote: string,
      ): WarpRouteDeployConfigMailboxRequired[string] => {
        const { hook, interchainSecurityModule } = hookIsm(chain, remote);
        return {
          type: TokenType.native,
          mailbox: MAILBOX,
          owner: OWNER,
          hook,
          interchainSecurityModule,
        };
      };
      const warpDeployConfig: WarpRouteDeployConfigMailboxRequired = {
        [TestChainName.test1]: chainConfig(
          TestChainName.test1,
          TestChainName.test2,
        ),
        [TestChainName.test2]: chainConfig(
          TestChainName.test2,
          TestChainName.test1,
        ),
      };
      const warpCoreConfig: WarpCoreConfig = {
        tokens: [
          {
            chainName: TestChainName.test1,
            standard: TokenStandard.EvmHypNative,
            decimals: 18,
            symbol: 'ETH',
            name: 'Ether',
            addressOrDenom: DEPLOYED_ROUTER,
          },
        ],
      };
      const deployed: DerivedTokenRouterConfig = {
        type: TokenType.native,
        mailbox: MAILBOX,
        owner: OWNER,
        hook: SHARED_HOOK_ISM,
        interchainSecurityModule: SHARED_HOOK_ISM,
        remoteRouters: {},
        destinationGas: {},
      };
      const transportError = Object.assign(
        new Error(
          'missing revert data in call exception (data="0x", code=CALL_EXCEPTION)',
        ),
        {
          code: 'CALL_EXCEPTION',
          data: '0x',
          error: {
            code: 'SERVER_ERROR',
            message:
              'bad response (status=429, headers={}, body="Too Many Requests")',
            status: 429,
          },
        },
      );
      sinon
        .stub(EvmWarpRouteReader.prototype, 'deriveWarpRouteConfig')
        .resolves(deployed);
      const connect = sinon
        .stub(IPostDispatchHook__factory, 'connect')
        .returns({
          hookType: sinon.stub().rejects(transportError),
          // CAST: test double exposing only the hookType() probe.
        } as unknown as IPostDispatchHook);
      const reconcileMesh = stubReconcileMesh();

      try {
        await runWarpRouteApply({
          context: {
            altVmSigners: {},
            chainMetadata: {},
            multiProvider: new MultiProvider(testChainMetadata),
            registry: {},
            skipConfirmation: true,
          },
          warpCoreConfig,
          warpDeployConfig,
          // CAST: runWarpRouteApply rejects in the combined hook/ISM prepass, before extension or update planning reads the remaining context.
        } as unknown as Parameters<typeof runWarpRouteApply>[0]);
        expect.fail(`expected the ${name} probe transport error to reject`);
      } catch (error) {
        expect(error).to.equal(transportError);
      }

      expect(connect.calledOnce).to.equal(true);
      expect(connect.firstCall.args[0]).to.equal(SHARED_HOOK_ISM);
      expect(reconcileMesh.called).to.equal(false);
    });
  }

  describe('combined hook/ISM router probe next to a shared flow-control hybrid', () => {
    const DEPLOYED_ROUTER = '0xdddddddddddddddddddddddddddddddddddddddd';
    const HYBRID_HOOK_ISM = '0x8888888888888888888888888888888888888888';
    const COMBINED_HOOK_ISM = '0x9999999999999999999999999999999999999999';
    const RELAYER_ISM = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const AGGREGATION_HOOK = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const AGGREGATION_ISM = '0xcccccccccccccccccccccccccccccccccccccccc';

    interface Case {
      name: string;
      hybridIsm: IsmConfig;
      hybridHook: HookConfig;
      hybridOnchainHookType: OnchainHookType;
    }

    const cases: Case[] = [
      {
        name: 'NetFlowRateLimitedHookIsm',
        hybridIsm: {
          type: IsmType.NET_FLOW_RATE_LIMITED,
          thresholdBps: 5000,
          duration: 86400n,
          owner: OWNER,
        },
        hybridHook: {
          type: HookType.NET_FLOW_RATE_LIMITED,
          thresholdBps: 5000,
          duration: 86400n,
          owner: OWNER,
        },
        hybridOnchainHookType: OnchainHookType.RATE_LIMITED,
      },
      {
        name: 'DelayedFlowRouterHookIsm',
        hybridIsm: {
          type: IsmType.DELAYED_FLOW_ROUTER,
          thresholdBps: 10000,
          maxDelay: 60,
          duration: 86400n,
          owner: OWNER,
        },
        hybridHook: {
          type: HookType.DELAYED_FLOW_ROUTER,
          thresholdBps: 10000,
          maxDelay: 60,
          duration: 86400n,
          owner: OWNER,
        },
        hybridOnchainHookType: OnchainHookType.ROUTING,
      },
    ];

    for (const protocol of probeCases) {
      for (const c of cases) {
        it(`keeps the deployed ${c.name} out of the ${protocol.name} router candidates`, async () => {
          const chainConfig = (
            chain: string,
            remote: string,
          ): WarpRouteDeployConfigMailboxRequired[string] => {
            const { hook, interchainSecurityModule } = protocol.hookIsm(
              chain,
              remote,
            );
            return {
              type: TokenType.native,
              mailbox: MAILBOX,
              owner: OWNER,
              hook: {
                type: HookType.AGGREGATION,
                hooks: [c.hybridHook, hook],
              },
              interchainSecurityModule: {
                type: IsmType.AGGREGATION,
                threshold: 3,
                modules: [
                  { type: IsmType.TRUSTED_RELAYER, relayer: OWNER },
                  c.hybridIsm,
                  interchainSecurityModule,
                ],
              },
            };
          };
          const warpDeployConfig: WarpRouteDeployConfigMailboxRequired = {
            [TestChainName.test1]: chainConfig(
              TestChainName.test1,
              TestChainName.test2,
            ),
            [TestChainName.test2]: chainConfig(
              TestChainName.test2,
              TestChainName.test1,
            ),
          };
          const warpCoreConfig: WarpCoreConfig = {
            tokens: [
              {
                chainName: TestChainName.test1,
                standard: TokenStandard.EvmHypNative,
                decimals: 18,
                symbol: 'ETH',
                name: 'Ether',
                addressOrDenom: DEPLOYED_ROUTER,
              },
            ],
          };
          const deployed: DerivedTokenRouterConfig = {
            type: TokenType.native,
            mailbox: MAILBOX,
            owner: OWNER,
            hook: {
              type: HookType.AGGREGATION,
              address: AGGREGATION_HOOK,
              hooks: [HYBRID_HOOK_ISM, COMBINED_HOOK_ISM],
            },
            interchainSecurityModule: {
              type: IsmType.AGGREGATION,
              address: AGGREGATION_ISM,
              threshold: 3,
              modules: [RELAYER_ISM, HYBRID_HOOK_ISM, COMBINED_HOOK_ISM],
            },
            remoteRouters: {},
            destinationGas: {},
          };
          const reconcileStopped = new Error('stop after candidate discovery');

          sinon
            .stub(EvmWarpRouteReader.prototype, 'deriveWarpRouteConfig')
            .resolves(deployed);
          const connect = sinon.stub(IPostDispatchHook__factory, 'connect');
          connect.withArgs(HYBRID_HOOK_ISM).returns({
            hookType: sinon.stub().resolves(c.hybridOnchainHookType),
            // CAST: test double exposing only the hookType() probe.
          } as unknown as IPostDispatchHook);
          connect.withArgs(COMBINED_HOOK_ISM).returns({
            hookType: sinon.stub().resolves(protocol.onchainHookType),
            // CAST: test double exposing only the hookType() probe.
          } as unknown as IPostDispatchHook);
          sinon.stub(Mailbox__factory, 'connect').returns({
            nonce: sinon.stub().resolves(1),
            // CAST: test double exposing only the nonce() read of the delayed-flow mailbox precondition.
          } as unknown as Mailbox);
          const reconcileMesh = protocol
            .stubReconcileMesh()
            .rejects(reconcileStopped);

          try {
            await runWarpRouteApply({
              context: {
                altVmSigners: {},
                chainMetadata: {},
                multiProvider: new MultiProvider(testChainMetadata),
                registry: {},
                skipConfirmation: true,
              },
              warpCoreConfig,
              warpDeployConfig,
              // CAST: runWarpRouteApply rejects in the combined hook/ISM prepass, before extension or update planning reads the remaining context.
            } as unknown as Parameters<typeof runWarpRouteApply>[0]);
            expect.fail(
              `expected the stubbed ${protocol.name} reconciliation to reject`,
            );
          } catch (error) {
            expect(error).to.equal(reconcileStopped);
          }

          expect(connect.callCount).to.equal(2);
          expect(connect.args.map(([address]) => address)).to.have.members([
            HYBRID_HOOK_ISM,
            COMBINED_HOOK_ISM,
          ]);
          expect(reconcileMesh.calledOnce).to.equal(true);
          expect(reconcileMesh.firstCall.args[2]).to.deep.equal({
            [TestChainName.test1]: COMBINED_HOOK_ISM,
          });
          expect(reconcileMesh.firstCall.args[3]).to.be.instanceOf(
            ContractVerifier,
          );
        });
      }
    }
  });
});

describe('runWarpUpdatePlanning', () => {
  for (const protocolType of [ProtocolType.Ethereum, ProtocolType.Tron]) {
    it(`does not retry ${protocolType} planning after a deployment followed by failure`, async () => {
      const runner = sinon
        .stub()
        .rejects(new Error('failure after deployment'));

      let message = '';
      try {
        await runWarpUpdatePlanning(protocolType, runner);
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }

      expect(message).to.equal('failure after deployment');
      expect(runner.calledOnce).to.equal(true);
    });
  }

  it('retains retries for AltVM planning', async () => {
    const runner = sinon.stub();
    runner.onFirstCall().rejects(new Error('transient read failure'));
    runner.onSecondCall().resolves('planned');

    expect(await runWarpUpdatePlanning(ProtocolType.Sealevel, runner)).to.equal(
      'planned',
    );
    expect(runner.callCount).to.equal(2);
  });
});

describe('retryChainSubmission', () => {
  const payload = (description: string) => ({
    version: '1.0',
    chainId: '1',
    meta: { description },
    transactions: [],
  });

  it('returns only the payloads and fee error of the successful attempt', async () => {
    let calls = 0;

    const result = await retryChainSubmission(
      async (attempt) => {
        calls += 1;
        if (calls === 1) {
          attempt.safePayloads.push(payload('main-1'));
          attempt.feeError = 'transient fee failure';
          throw new Error('transient ownership batch failure');
        }
        attempt.safePayloads.push(payload('main-2'));
      },
      2,
      1,
    );

    expect(calls).to.equal(2);
    expect(result).to.deep.equal({ safePayloads: [payload('main-2')] });
  });

  it('rethrows once attempts are exhausted', async () => {
    let calls = 0;
    let message = '';
    try {
      await retryChainSubmission(
        async () => {
          calls += 1;
          throw new Error(`attempt ${calls} failed`);
        },
        2,
        1,
      );
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }

    expect(message).to.equal('attempt 2 failed');
    expect(calls).to.equal(2);
  });
});

describe('transformDeployConfigForDisplay', () => {
  const OWNER = '11111111111111111111111111111111111111111';
  const MAILBOX = '22222222222222222222222222222222222222222';
  const RELAYER = '33333333333333333333333333333333333333333';

  it('recurses into routing/fallbackRouting domain sub-nodes of a composite ISM', () => {
    const deployConfig: WarpRouteDeployConfigMailboxRequired = {
      solanamainnet: {
        type: TokenType.synthetic,
        owner: OWNER,
        mailbox: MAILBOX,
        interchainSecurityModule: {
          type: IsmType.COMPOSITE,
          owner: OWNER,
          root: {
            type: 'routing',
            domains: {
              ethereum: {
                type: 'multisigMessageId',
                validators: [RELAYER],
                threshold: 1,
              },
            },
          },
        },
      },
    };

    const { transformedIsmConfigs } =
      transformDeployConfigForDisplay(deployConfig);

    const rows = transformedIsmConfigs.solanamainnet;
    expect(rows.some((row) => row.Type === 'multisigMessageId')).to.equal(true);
  });

  it('tags each domain row with its own path when multiple domains have distinct configs', () => {
    const RELAYER_2 = '44444444444444444444444444444444444444444';
    const deployConfig: WarpRouteDeployConfigMailboxRequired = {
      solanamainnet: {
        type: TokenType.synthetic,
        owner: OWNER,
        mailbox: MAILBOX,
        interchainSecurityModule: {
          type: IsmType.COMPOSITE,
          owner: OWNER,
          root: {
            type: 'routing',
            domains: {
              ethereum: {
                type: 'multisigMessageId',
                validators: [RELAYER],
                threshold: 1,
              },
              polygon: {
                type: 'trustedRelayer',
                relayer: RELAYER_2,
              },
            },
          },
        },
      },
    };

    const { transformedIsmConfigs } =
      transformDeployConfigForDisplay(deployConfig);

    const rows = transformedIsmConfigs.solanamainnet;
    const ethereumRow = rows.find(
      (row) =>
        row.Path === 'root.domains.ethereum' &&
        row.Type === 'multisigMessageId',
    );
    const polygonRow = rows.find(
      (row) =>
        row.Path === 'root.domains.polygon' && row.Type === 'trustedRelayer',
    );
    expect(ethereumRow?.Validators).to.deep.equal([RELAYER]);
    expect(polygonRow?.Relayer).to.equal(RELAYER_2);
  });

  it('disambiguates a nested tree via Path when sibling rows would otherwise collide', () => {
    const deployConfig: WarpRouteDeployConfigMailboxRequired = {
      solanamainnet: {
        type: TokenType.synthetic,
        owner: OWNER,
        mailbox: MAILBOX,
        interchainSecurityModule: {
          type: IsmType.COMPOSITE,
          owner: OWNER,
          root: {
            type: 'aggregation',
            threshold: 1,
            subIsms: [
              {
                type: 'amountRouting',
                threshold: '1000',
                lower: { type: 'test', accept: true },
                upper: { type: 'test', accept: false },
              },
              { type: 'trustedRelayer', relayer: RELAYER },
            ],
          },
        },
      },
    };

    const { transformedIsmConfigs } =
      transformDeployConfigForDisplay(deployConfig);

    const rows = transformedIsmConfigs.solanamainnet;
    const lowerRow = rows.find(
      (row) => row.Path === 'root.subIsms[0].lower' && row.Type === 'test',
    );
    const upperRow = rows.find(
      (row) => row.Path === 'root.subIsms[0].upper' && row.Type === 'test',
    );
    const relayerRow = rows.find(
      (row) => row.Path === 'root.subIsms[1]' && row.Type === 'trustedRelayer',
    );
    expect(lowerRow?.Accept).to.equal(true);
    expect(upperRow?.Accept).to.equal(false);
    expect(relayerRow?.Relayer).to.equal(RELAYER);
  });

  it('emits one row per domain for a routingMessageIdMultisigIsm', () => {
    const VALIDATOR = `0x${'1'.repeat(40)}`;
    const deployConfig: WarpRouteDeployConfigMailboxRequired = {
      solanamainnet: {
        type: TokenType.synthetic,
        owner: OWNER,
        mailbox: MAILBOX,
        interchainSecurityModule: {
          type: IsmType.ROUTING_MESSAGE_ID_MULTISIG,
          owner: OWNER,
          domains: {
            ethereum: { validators: [VALIDATOR], threshold: 1 },
          },
        },
      },
    };

    const { transformedIsmConfigs } =
      transformDeployConfigForDisplay(deployConfig);

    const rows = transformedIsmConfigs.solanamainnet;
    expect(rows[0].Type).to.equal(IsmType.ROUTING_MESSAGE_ID_MULTISIG);
    expect(rows[0].Owner).to.equal(OWNER);
    expect(rows[1]).to.deep.equal({
      Path: 'domains.ethereum',
      Validators: [VALIDATOR],
      Threshold: 1,
    });
  });
});

describe('getSubmitterByStrategy', () => {
  let directory: string;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'warp-submitter-'));
  });

  afterEach(() => {
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it('returns the default jsonRpc config when the strategy file has no entry for the chain', async () => {
    const strategyUrl = path.join(directory, 'strategy.yaml');
    const strategy: ExtendedChainSubmissionStrategy = {
      [TestChainName.test2]: {
        submitter: {
          type: TxSubmitterType.JSON_RPC,
          chain: TestChainName.test2,
        },
      },
    };
    writeYamlOrJson(strategyUrl, strategy);

    const context: WriteCommandContext = {
      altVmSigners: {},
      altVmProviders: {},
      chainMetadata: testChainMetadata,
      key: {},
      multiProtocolProvider: new MultiProtocolProvider(testChainMetadata),
      multiProvider: new MultiProvider(testChainMetadata),
      registry: new PartialRegistry({ chainMetadata: testChainMetadata }),
      signer: Wallet.createRandom(),
      skipConfirmation: true,
      supportedProtocols: [ProtocolType.Ethereum],
    };

    const { config } = await getSubmitterByStrategy({
      chain: TestChainName.test1,
      context,
      strategyUrl,
    });

    expect(config).to.deep.equal({
      submitter: {
        chain: TestChainName.test1,
        type: TxSubmitterType.JSON_RPC,
      },
    });
  });
});

describe('getSubmitterByStrategy on an AltVM chain', () => {
  const STARKNET_CHAIN = 'starknettest';
  const STARKNET_KEY = `0x${'0'.repeat(63)}1`;
  const CHAIN_SIGNER_ACCOUNT =
    '0x049d36570d4e46f48e99674bd3fcc84644ddd6b96f7c741b1562b82f9e004dc7';
  const SENDER_ACCOUNT =
    '0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d';
  const chainMetadata = {
    ...testChainMetadata,
    [STARKNET_CHAIN]: {
      chainId: '0x534e5f5345504f4c4941',
      domainId: 5854809,
      name: STARKNET_CHAIN,
      protocol: ProtocolType.Starknet,
      rpcUrls: [{ http: 'http://127.0.0.1:5050' }],
    },
  };

  let directory: string;
  let context: WriteCommandContext;
  let chainSigner: AltVM.ISigner<AnnotatedTx, TxReceipt>;
  let submittingSigners: string[];

  before(async () => {
    await loadProtocolProviders(new Set([ProtocolType.Starknet]));
  });

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'warp-altvm-'));
    const stubSigner = { getSignerAddress: () => CHAIN_SIGNER_ACCOUNT };
    // CAST: test double implementing only the signer method under test.
    chainSigner = stubSigner as unknown as AltVM.ISigner<
      AnnotatedTx,
      TxReceipt
    >;
    context = {
      altVmSigners: { [STARKNET_CHAIN]: chainSigner },
      altVmProviders: {},
      chainMetadata,
      key: {},
      multiProtocolProvider: new MultiProtocolProvider(chainMetadata),
      multiProvider: new MultiProvider(chainMetadata),
      registry: new PartialRegistry({ chainMetadata }),
      signer: Wallet.createRandom(),
      skipConfirmation: true,
      supportedProtocols: [ProtocolType.Starknet],
    };
    submittingSigners = [];
    sinon
      .stub(AltVMJsonRpcSubmitter.prototype, 'submit')
      .callsFake(async function (this: AltVMJsonRpcSubmitter) {
        submittingSigners.push(this.signer.getSignerAddress());
        return [];
      });
  });

  afterEach(() => {
    sinon.restore();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  async function submitThroughStrategy(
    submitter: Record<string, unknown>,
  ): Promise<void> {
    const strategyUrl = path.join(directory, 'strategy.yaml');
    writeYamlOrJson(strategyUrl, { [STARKNET_CHAIN]: { submitter } });
    const { submitter: builder } = await getSubmitterByStrategy({
      chain: STARKNET_CHAIN,
      context,
      strategyUrl,
    });
    await builder.submit({
      chain: STARKNET_CHAIN,
      sender: SENDER_ACCOUNT,
      transaction: { contractAddress: SENDER_ACCOUNT, entrypoint: 'noop' },
    });
  }

  it('signs a top-level jsonRpc submitter with a privateKey with the chain signer created from it', async () => {
    await submitThroughStrategy({
      type: TxSubmitterType.JSON_RPC,
      privateKey: STARKNET_KEY,
      accountAddress: CHAIN_SIGNER_ACCOUNT,
    });

    expect(submittingSigners).to.deep.equal([CHAIN_SIGNER_ACCOUNT]);
  });

  it('signs a jsonRpc child with a privateKey with a signer of its userAddress account', async () => {
    await submitThroughStrategy({
      type: TxSubmitterType.ROUTING_SENDER,
      submitters: {
        [SENDER_ACCOUNT]: {
          type: TxSubmitterType.JSON_RPC,
          privateKey: STARKNET_KEY,
          userAddress: SENDER_ACCOUNT,
        },
      },
      fallbackSubmitter: { type: TxSubmitterType.JSON_RPC },
    });

    expect(submittingSigners).to.deep.equal([SENDER_ACCOUNT]);
  });
});

describe('the Safe bundle of each submitter topology', () => {
  const ORIGIN = TestChainName.test1;
  const DESTINATION = TestChainName.test2;
  const SAFE_ADDRESS = '0x5FbDB2315678afecb367f032d93F642f64180aa3';
  const ACCESS_MANAGER = '0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512';
  const TIMELOCK = '0x9fE46736679d2D9a65F0992F2272dE9f3c7fa6e0';
  const ICA_OWNER = '0xCf7Ed3AccA5a467e9e704C703E8D87F634fB0Fc9';
  const ORIGIN_ICA_ROUTER = '0x0000000000000000000000000000000000001ca1';
  const DESTINATION_ICA_ROUTER = '0x0000000000000000000000000000000000001ca2';
  const WARP_ROUTER = '0x0000000000000000000000000000000000000a11';
  const WARP_CALL = '0xdeadbeef';
  const CALL_REMOTE_DATA = '0xc0ffee00';

  const accessManagerInterface = IAccessManager__factory.createInterface();
  const timelockInterface = TimelockController__factory.createInterface();

  const safe = {
    type: TxSubmitterType.GNOSIS_SAFE,
    chain: ORIGIN,
    safeAddress: SAFE_ADDRESS,
  };
  const safeTxBuilder = {
    type: TxSubmitterType.GNOSIS_TX_BUILDER,
    chain: ORIGIN,
    safeAddress: SAFE_ADDRESS,
    version: '1.0',
  };
  const jsonRpc = { type: TxSubmitterType.JSON_RPC, chain: ORIGIN };
  const accessManagerWith = (
    proposerSubmitter: unknown,
    chain: string = ORIGIN,
  ) => ({
    type: TxSubmitterType.ACCESS_MANAGER,
    chain,
    accessManagerAddress: ACCESS_MANAGER,
    proposerSubmitter,
  });
  // The strategy validation requires the owner of an interchain account to be
  // the Safe or AccessManager it submits through, and a refund address other
  // than the AccessManager.
  const icaWith = (owner: string, internalSubmitter: unknown) => ({
    type: TxSubmitterType.INTERCHAIN_ACCOUNT,
    chain: ORIGIN,
    destinationChain: DESTINATION,
    owner,
    refundAddress: ICA_OWNER,
    internalSubmitter,
  });

  interface Call {
    to: string | undefined;
    data: string | undefined;
  }
  interface SafeProposal {
    safe: string;
    txs: Call[];
  }
  interface JsonRpcSubmission {
    chain: string;
    txs: Call[];
  }

  let directory: string;
  let multiProvider: MultiProvider;
  let context: WriteCommandContext;
  let safeProposals: SafeProposal[];
  let jsonRpcSubmissions: JsonRpcSubmission[];
  let jsonRpcSigners: (string | undefined)[];
  let icaInnerCalls: Call[][];

  function toCalls(txs: EV5TransactionWithMetadata[]): Call[] {
    return txs.map(({ transaction }) => ({
      to: transaction.to,
      data: transaction.data,
    }));
  }

  function chainIdOf(chain: string): number {
    const chainId = multiProvider.getChainId(chain);
    assert(typeof chainId === 'number', `Expected a numeric chain id`);
    return chainId;
  }

  // Answers the reads of the AccessManager and the timelock: open targets, no
  // delay, no existing operation.
  function stubContractReads(chain: string): void {
    const provider = multiProvider.getProvider(chain);
    const answers: Record<string, string> = {
      [accessManagerInterface.getSighash('isTargetClosed')]:
        accessManagerInterface.encodeFunctionResult('isTargetClosed', [false]),
      [accessManagerInterface.getSighash('expiration')]:
        accessManagerInterface.encodeFunctionResult('expiration', [0]),
      [timelockInterface.getSighash('getMinDelay')]:
        timelockInterface.encodeFunctionResult('getMinDelay', [0]),
      [timelockInterface.getSighash('hashOperationBatch')]:
        timelockInterface.encodeFunctionResult('hashOperationBatch', [
          ethers.constants.HashZero,
        ]),
      [timelockInterface.getSighash('isOperation')]:
        timelockInterface.encodeFunctionResult('isOperation', [false]),
    };
    sinon.stub(provider, 'call').callsFake(async (transaction) => {
      const data = await transaction.data;
      const answer =
        typeof data === 'string' ? answers[data.slice(0, 10)] : undefined;
      assert(answer, `Unexpected call data ${data}`);
      return answer;
    });
    sinon.stub(provider, 'getBlock').resolves({
      hash: ethers.constants.HashZero,
      parentHash: ethers.constants.HashZero,
      number: 1,
      timestamp: 1,
      nonce: '0x0',
      difficulty: 0,
      _difficulty: ethers.BigNumber.from(0),
      gasLimit: ethers.BigNumber.from(0),
      gasUsed: ethers.BigNumber.from(0),
      miner: ethers.constants.AddressZero,
      extraData: '0x',
      transactions: [],
      l1BatchNumber: 0,
      l1BatchTimestamp: 0,
    });
  }

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'warp-safe-bundle-'));
    multiProvider = new MultiProvider(testChainMetadata);
    multiProvider.setSharedSigner(Wallet.createRandom());
    const registry = new PartialRegistry({
      chainMetadata: testChainMetadata,
      chainAddresses: {
        [ORIGIN]: { interchainAccountRouter: ORIGIN_ICA_ROUTER },
        [DESTINATION]: { interchainAccountRouter: DESTINATION_ICA_ROUTER },
      },
    });
    context = {
      altVmSigners: {},
      altVmProviders: {},
      chainMetadata: testChainMetadata,
      key: {},
      multiProtocolProvider: new MultiProtocolProvider(testChainMetadata),
      multiProvider,
      registry,
      signer: Wallet.createRandom(),
      skipConfirmation: true,
      supportedProtocols: [ProtocolType.Ethereum],
    };

    // The Safe SDK reads the Safe on chain: build the submitters with a Safe
    // that turns each call into its Safe transaction data.
    const safeDouble = Object.create(null);
    safeDouble.createTransaction = async ({
      transactions,
    }: {
      transactions: Array<{ to: string; data: string; value: string }>;
    }) => ({ data: transactions[0] });
    sinon
      .stub(EV5GnosisSafeTxBuilder, 'create')
      .callsFake(
        async (builderMultiProvider, props) =>
          new EV5GnosisSafeTxBuilder(
            builderMultiProvider,
            props,
            safeDouble,
            Object.create(null),
          ),
      );
    sinon
      .stub(EV5GnosisSafeTxSubmitter, 'create')
      .callsFake(
        async (submitterMultiProvider, props) =>
          new EV5GnosisSafeTxSubmitter(
            submitterMultiProvider,
            props,
            safeDouble,
            Object.create(null),
          ),
      );
    // A Safe proposal goes to the Safe API and returns nothing.
    safeProposals = [];
    sinon
      .stub(EV5GnosisSafeTxSubmitter.prototype, 'submit')
      .callsFake(async function (
        this: EV5GnosisSafeTxSubmitter,
        ...txs: EV5TransactionWithMetadata[]
      ) {
        safeProposals.push({
          safe: this.props.safeAddress,
          txs: toCalls(txs),
        });
      });
    jsonRpcSubmissions = [];
    jsonRpcSigners = [];
    sinon
      .stub(EV5JsonRpcTxSubmitter.prototype, 'submit')
      .callsFake(async function (
        this: EV5JsonRpcTxSubmitter,
        ...txs: EV5TransactionWithMetadata[]
      ) {
        jsonRpcSubmissions.push({ chain: this.props.chain, txs: toCalls(txs) });
        jsonRpcSigners.push(await this.signer?.getAddress());
        return [];
      });
    sinon
      .stub(InterchainAccount.prototype, 'estimateIcaHandleGas')
      .resolves(ethers.BigNumber.from(50_000));
    icaInnerCalls = [];
    sinon
      .stub(InterchainAccount.prototype, 'getCallRemote')
      .callsFake(async ({ innerCalls }) => {
        icaInnerCalls.push(innerCalls.map(({ to, data }) => ({ to, data })));
        return { to: ORIGIN_ICA_ROUTER, data: CALL_REMOTE_DATA };
      });
    stubContractReads(ORIGIN);
    stubContractReads(DESTINATION);
  });

  afterEach(() => {
    sinon.restore();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  function scheduleCall(target: string, data: string) {
    return {
      to: ACCESS_MANAGER,
      data: accessManagerInterface.encodeFunctionData('schedule', [
        target,
        data,
        0,
      ]),
      value: '0',
    };
  }

  const warpCall: Call = { to: WARP_ROUTER, data: WARP_CALL };
  const callRemote: Call = { to: ORIGIN_ICA_ROUTER, data: CALL_REMOTE_DATA };

  function scheduleThroughAccessManager(target: string, data: string): Call {
    const { to, data: scheduleData } = scheduleCall(target, data);
    return { to, data: scheduleData };
  }

  interface Case {
    name: string;
    /** The chain the strategy entry and the warp tx are for. */
    chain: string;
    submitter: unknown;
    /** The transactions of the bundle of SAFE_ADDRESS, if any. */
    expectedSafeBundle?: () => Array<{
      to: string;
      data: string;
      value: string;
    }>;
    expectedSafeProposals: () => SafeProposal[];
    expectedJsonRpcSubmissions: () => JsonRpcSubmission[];
    /** The inner calls of each callRemote of the interchain account. */
    expectedIcaInnerCalls: () => Call[][];
  }

  const cases: Case[] = [
    {
      name: 'a Safe submitter',
      chain: ORIGIN,
      submitter: safe,
      expectedSafeProposals: () => [{ safe: SAFE_ADDRESS, txs: [warpCall] }],
      expectedJsonRpcSubmissions: () => [],
      expectedIcaInnerCalls: () => [],
    },
    {
      name: 'a Safe Tx Builder submitter',
      chain: ORIGIN,
      submitter: safeTxBuilder,
      expectedSafeBundle: () => [
        { to: WARP_ROUTER, data: WARP_CALL, value: '0' },
      ],
      expectedSafeProposals: () => [],
      expectedJsonRpcSubmissions: () => [],
      expectedIcaInnerCalls: () => [],
    },
    {
      name: 'ICA -> Safe',
      chain: DESTINATION,
      submitter: icaWith(SAFE_ADDRESS, safe),
      expectedSafeProposals: () => [{ safe: SAFE_ADDRESS, txs: [callRemote] }],
      expectedJsonRpcSubmissions: () => [],
      expectedIcaInnerCalls: () => [[warpCall]],
    },
    {
      name: 'AccessManager -> Safe Tx Builder',
      chain: ORIGIN,
      submitter: accessManagerWith(safeTxBuilder),
      expectedSafeBundle: () => [scheduleCall(WARP_ROUTER, WARP_CALL)],
      expectedSafeProposals: () => [],
      expectedJsonRpcSubmissions: () => [],
      expectedIcaInnerCalls: () => [],
    },
    {
      name: 'timelock -> Safe',
      chain: ORIGIN,
      submitter: {
        type: TxSubmitterType.TIMELOCK_CONTROLLER,
        chain: ORIGIN,
        timelockAddress: TIMELOCK,
        proposerSubmitter: safe,
      },
      expectedSafeProposals: () => [
        {
          safe: SAFE_ADDRESS,
          txs: [
            {
              to: TIMELOCK,
              data: timelockInterface.encodeFunctionData('scheduleBatch', [
                [WARP_ROUTER],
                ['0'],
                [WARP_CALL],
                ethers.constants.HashZero,
                ethers.constants.HashZero,
                0,
              ]),
            },
          ],
        },
      ],
      expectedJsonRpcSubmissions: () => [],
      expectedIcaInnerCalls: () => [],
    },
    {
      name: 'ICA -> AccessManager -> Safe Tx Builder',
      chain: DESTINATION,
      submitter: icaWith(ACCESS_MANAGER, accessManagerWith(safeTxBuilder)),
      expectedSafeBundle: () => [
        scheduleCall(ORIGIN_ICA_ROUTER, CALL_REMOTE_DATA),
      ],
      expectedSafeProposals: () => [],
      expectedJsonRpcSubmissions: () => [],
      expectedIcaInnerCalls: () => [[warpCall]],
    },
    {
      name: 'AccessManager -> ICA -> Safe',
      chain: DESTINATION,
      submitter: accessManagerWith(icaWith(SAFE_ADDRESS, safe), DESTINATION),
      expectedSafeProposals: () => [{ safe: SAFE_ADDRESS, txs: [callRemote] }],
      expectedJsonRpcSubmissions: () => [],
      expectedIcaInnerCalls: () => [
        [scheduleThroughAccessManager(WARP_ROUTER, WARP_CALL)],
      ],
    },
    {
      name: 'a jsonRpc submitter',
      chain: ORIGIN,
      submitter: jsonRpc,
      expectedSafeProposals: () => [],
      expectedJsonRpcSubmissions: () => [{ chain: ORIGIN, txs: [warpCall] }],
      expectedIcaInnerCalls: () => [],
    },
    {
      name: 'ICA -> AccessManager -> jsonRpc',
      chain: DESTINATION,
      submitter: icaWith(ACCESS_MANAGER, accessManagerWith(jsonRpc)),
      expectedSafeProposals: () => [],
      expectedJsonRpcSubmissions: () => [
        {
          chain: ORIGIN,
          txs: [
            scheduleThroughAccessManager(ORIGIN_ICA_ROUTER, CALL_REMOTE_DATA),
          ],
        },
      ],
      expectedIcaInnerCalls: () => [[warpCall]],
    },
  ];

  /** Submits one warp tx on `chain` and writes the Safe bundles it produced. */
  async function submitAndBundle(chain: string, strategyUrl?: string) {
    const { safePayloads } = await submitChainTransactions(
      {
        context,
        warpDeployConfig: {},
        warpCoreConfig: { tokens: [] },
        receiptsDir: directory,
        strategyUrl,
      },
      chain,
      [
        {
          chain,
          sender: undefined,
          transaction: {
            chainId: chainIdOf(chain),
            to: WARP_ROUTER,
            data: WARP_CALL,
          },
        },
      ],
      [],
      [],
      false,
    );
    return writeCombinedBundles(directory, safePayloads).map((bundlePath) => {
      const bundle: unknown = readYamlOrJson(bundlePath);
      assert(
        isRecord(bundle) && Array.isArray(bundle.transactions),
        `Expected a Safe bundle at ${bundlePath}`,
      );
      return {
        file: path.basename(bundlePath).replace(/-\d+-receipts\.json$/, ''),
        transactions: bundle.transactions,
      };
    });
  }

  for (const testCase of cases) {
    it(`resolves ${testCase.name}`, async () => {
      const strategyUrl = path.join(directory, 'strategy.yaml');
      writeYamlOrJson(strategyUrl, {
        [testCase.chain]: { submitter: testCase.submitter },
      });

      const bundles = await submitAndBundle(testCase.chain, strategyUrl);

      expect(bundles).to.deep.equal(
        testCase.expectedSafeBundle
          ? [
              {
                file: `combined-chainId${chainIdOf(ORIGIN)}-safe${SAFE_ADDRESS.slice(0, 8)}`,
                transactions: testCase.expectedSafeBundle(),
              },
            ]
          : [],
      );
      expect(safeProposals).to.deep.equal(testCase.expectedSafeProposals());
      expect(jsonRpcSubmissions).to.deep.equal(
        testCase.expectedJsonRpcSubmissions(),
      );
      expect(icaInnerCalls).to.deep.equal(testCase.expectedIcaInnerCalls());
    });
  }

  describe('a jsonRpc submitter with a privateKey', () => {
    // Deterministic hardhat/anvil account 1.
    const KEY =
      '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
    const KEY_ADDRESS = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
    const keyedJsonRpc = {
      type: TxSubmitterType.JSON_RPC,
      chain: ORIGIN,
      privateKey: KEY,
    };

    interface KeyedCase {
      name: string;
      chain: string;
      submitter: unknown;
    }

    const keyedCases: KeyedCase[] = [
      { name: 'at the top level', chain: ORIGIN, submitter: keyedJsonRpc },
      {
        name: 'as the internal submitter of an ICA',
        chain: DESTINATION,
        submitter: icaWith(ICA_OWNER, keyedJsonRpc),
      },
      {
        name: 'as the proposer of a timelock',
        chain: ORIGIN,
        submitter: {
          type: TxSubmitterType.TIMELOCK_CONTROLLER,
          chain: ORIGIN,
          timelockAddress: TIMELOCK,
          proposerSubmitter: keyedJsonRpc,
        },
      },
      {
        name: 'as the proposer of an AccessManager',
        chain: ORIGIN,
        submitter: accessManagerWith(keyedJsonRpc),
      },
      {
        name: 'as the proposer of the AccessManager of an ICA',
        chain: DESTINATION,
        submitter: icaWith(ACCESS_MANAGER, accessManagerWith(keyedJsonRpc)),
      },
      {
        name: 'as the fallback of a routingSender',
        chain: ORIGIN,
        submitter: {
          type: TxSubmitterType.ROUTING_SENDER,
          chain: ORIGIN,
          submitters: {},
          fallbackSubmitter: keyedJsonRpc,
        },
      },
    ];

    for (const { name, chain, submitter } of keyedCases) {
      it(`signs with its privateKey ${name}`, async () => {
        const strategyUrl = path.join(directory, 'strategy.yaml');
        writeYamlOrJson(strategyUrl, { [chain]: { submitter } });

        await submitAndBundle(chain, strategyUrl);

        expect(jsonRpcSigners).to.deep.equal([KEY_ADDRESS]);
      });
    }

    it('signs with the chain signer without a privateKey', async () => {
      const strategyUrl = path.join(directory, 'strategy.yaml');
      writeYamlOrJson(strategyUrl, {
        [DESTINATION]: { submitter: icaWith(ICA_OWNER, jsonRpc) },
      });

      await submitAndBundle(DESTINATION, strategyUrl);

      expect(jsonRpcSigners).to.deep.equal([undefined]);
    });
  });

  it('writes no Safe bundle for a missing submitter', async () => {
    const bundles = await submitAndBundle(ORIGIN);

    expect(bundles).to.deep.equal([]);
    expect(safeProposals).to.deep.equal([]);
    expect(jsonRpcSubmissions).to.deep.equal([
      { chain: ORIGIN, txs: [warpCall] },
    ]);
    expect(icaInnerCalls).to.deep.equal([]);
  });
});

describe('routingSender warp apply submission', () => {
  const CHAIN = TestChainName.test1;
  const OWNER_A = '0x7232Ad76d905ae9D8D00379359DDa744a7A21C46';
  const OWNER_B = '0x32e02dDB233958834fcB5E93b11E254F8D1EAd1b';
  // Deterministic hardhat/anvil accounts 1 and 2.
  const KEY_1 =
    '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
  const KEY_1_ADDRESS = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
  const KEY_2 =
    '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a';
  const KEY_2_ADDRESS = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';

  function keyedJsonRpc(privateKey: string) {
    return { type: TxSubmitterType.JSON_RPC, privateKey };
  }

  type SubmitParams = Parameters<typeof runWarpRouteApply>[0];

  let directory: string;
  let signer: Wallet;
  let multiProvider: MultiProvider;
  let params: SubmitParams;

  function writeStrategy(entry: Record<string, unknown>): void {
    const strategyUrl = path.join(directory, 'strategy.yaml');
    writeYamlOrJson(strategyUrl, { [CHAIN]: entry });
    params = {
      context: params.context,
      warpDeployConfig: params.warpDeployConfig,
      warpCoreConfig: params.warpCoreConfig,
      receiptsDir: params.receiptsDir,
      strategyUrl,
    };
  }

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'warp-routed-'));
    signer = Wallet.createRandom();
    multiProvider = new MultiProvider(testChainMetadata);
    multiProvider.setSharedSigner(signer);
    const context: WriteCommandContext = {
      altVmSigners: {},
      altVmProviders: {},
      chainMetadata: testChainMetadata,
      key: {},
      multiProtocolProvider: new MultiProtocolProvider(testChainMetadata),
      multiProvider,
      registry: new PartialRegistry({ chainMetadata: testChainMetadata }),
      signer,
      skipConfirmation: true,
      supportedProtocols: [ProtocolType.Ethereum],
    };
    params = {
      context,
      warpDeployConfig: {},
      warpCoreConfig: { tokens: [] },
      receiptsDir: directory,
    };
  });

  afterEach(() => {
    sinon.restore();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  describe('assertValidRoutingSenderStrategy', () => {
    const fileChild = {
      type: CustomTxSubmitterType.FILE,
      filepath: './a.json',
    };
    // The route's token on CHAIN, so that CHAIN is not extended by the apply.
    const deployedToken: WarpCoreConfig['tokens'][number] = {
      chainName: CHAIN,
      standard: TokenStandard.EvmHypNative,
      decimals: 18,
      symbol: 'ETH',
      name: 'Ether',
      addressOrDenom: '0x3333333333333333333333333333333333333333',
    };
    const duplicateRouting = {
      type: TxSubmitterType.ROUTING_SENDER,
      submitters: {
        [OWNER_A]: fileChild,
        [OWNER_A.toLowerCase()]: fileChild,
      },
      fallbackSubmitter: fileChild,
    };

    interface StrategyCase {
      name: string;
      entry: () => Record<string, unknown>;
      expectedError?: string;
    }

    const cases: StrategyCase[] = [
      {
        name: 'accepts distinct sender keys with file children',
        entry: () => ({
          submitter: {
            type: TxSubmitterType.ROUTING_SENDER,
            submitters: { [OWNER_A]: fileChild, [OWNER_B]: fileChild },
            fallbackSubmitter: fileChild,
          },
        }),
      },
      {
        name: 'rejects submitter keys that are the same sender',
        entry: () => ({
          submitter: {
            type: TxSubmitterType.ROUTING_SENDER,
            submitters: {
              [OWNER_A]: fileChild,
              [OWNER_A.toLowerCase()]: fileChild,
            },
            fallbackSubmitter: fileChild,
          },
        }),
        expectedError: `routingSender submitter on ${CHAIN} has duplicate submitters for ${OWNER_A} and ${OWNER_A.toLowerCase()}`,
      },
      {
        name: 'rejects a feeSubmitter child that sends as another address than its key',
        entry: () => ({
          submitter: { type: TxSubmitterType.JSON_RPC },
          feeSubmitter: {
            type: TxSubmitterType.ROUTING_SENDER,
            submitters: {
              [OWNER_A]: {
                type: TxSubmitterType.IMPERSONATED_ACCOUNT,
                userAddress: OWNER_B,
              },
            },
            fallbackSubmitter: fileChild,
          },
        }),
        expectedError: `routingSender submitter on ${CHAIN} has a ${TxSubmitterType.IMPERSONATED_ACCOUNT} submitter for ${OWNER_A} with the userAddress ${OWNER_B}`,
      },
    ];

    for (const { name, entry, expectedError } of cases) {
      it(name, () => {
        const strategy = ExtendedChainSubmissionStrategySchema.parse({
          [CHAIN]: entry(),
        });
        const check = () =>
          assertValidRoutingSenderStrategy(
            multiProvider,
            strategy,
            [CHAIN],
            [],
          );

        if (expectedError) {
          expect(check).to.throw(expectedError);
        } else {
          expect(check).to.not.throw();
        }
      });
    }

    it('ignores the main routingSender submitter of an extended chain, which submits through the deployer', () => {
      const strategy = ExtendedChainSubmissionStrategySchema.parse({
        [CHAIN]: { submitter: duplicateRouting },
      });

      expect(() =>
        assertValidRoutingSenderStrategy(
          multiProvider,
          strategy,
          [CHAIN],
          [CHAIN],
        ),
      ).to.not.throw();
    });

    it('checks the routingSender feeSubmitter of an extended chain', () => {
      const strategy = ExtendedChainSubmissionStrategySchema.parse({
        [CHAIN]: {
          submitter: { type: TxSubmitterType.JSON_RPC },
          feeSubmitter: duplicateRouting,
        },
      });

      expect(() =>
        assertValidRoutingSenderStrategy(
          multiProvider,
          strategy,
          [CHAIN],
          [CHAIN],
        ),
      ).to.throw(
        `routingSender submitter on ${CHAIN} has duplicate submitters for ${OWNER_A} and ${OWNER_A.toLowerCase()}`,
      );
    });

    it('does not ask the HTTP signers of the main submitter of an extended chain before warp apply plans anything', async () => {
      writeStrategy({
        submitter: {
          type: TxSubmitterType.ROUTING_SENDER,
          submitters: {
            [OWNER_A]: {
              type: TxSubmitterType.JSON_RPC,
              signerUrl: `http://127.0.0.1:1/#${OWNER_A}`,
            },
          },
          fallbackSubmitter: fileChild,
        },
      });
      const previousToken = process.env.HYP_HTTP_SIGNER_TOKEN;
      process.env.HYP_HTTP_SIGNER_TOKEN = 'ab'.repeat(32);
      const getAccount = sinon.spy(HttpSignerClient.prototype, 'getAccount');
      const planningStarted = new Error('planning started');
      sinon
        .stub(params.context.registry, 'getAddresses')
        .rejects(planningStarted);

      try {
        await expect(
          runWarpRouteApply({
            context: params.context,
            strategyUrl: params.strategyUrl,
            receiptsDir: params.receiptsDir,
            warpCoreConfig: { tokens: [] },
            warpDeployConfig: {
              [CHAIN]: {
                mailbox: '0x2222222222222222222222222222222222222222',
                owner: OWNER_A,
                type: TokenType.native,
              },
            },
          }),
        ).to.be.rejectedWith(planningStarted.message);
      } finally {
        if (previousToken === undefined) {
          delete process.env.HYP_HTTP_SIGNER_TOKEN;
        } else {
          process.env.HYP_HTTP_SIGNER_TOKEN = previousToken;
        }
      }
      expect(getAccount.called).to.equal(false);
    });

    describe('the jsonRpc submitter an extended chain deployer is built from', () => {
      const previousToken = process.env.HYP_HTTP_SIGNER_TOKEN;

      beforeEach(() => {
        process.env.HYP_HTTP_SIGNER_TOKEN = 'ab'.repeat(32);
      });

      afterEach(() => {
        if (previousToken === undefined) {
          delete process.env.HYP_HTTP_SIGNER_TOKEN;
        } else {
          process.env.HYP_HTTP_SIGNER_TOKEN = previousToken;
        }
      });

      interface DeployerCase {
        name: string;
        submitter: Record<string, unknown>;
        signerServerAddress?: string;
        expectedError: string;
      }

      const deployerCases: DeployerCase[] = [
        {
          name: 'a privateKey that is not the key of its userAddress',
          submitter: {
            type: TxSubmitterType.JSON_RPC,
            privateKey: KEY_1,
            userAddress: KEY_2_ADDRESS,
          },
          expectedError: `${TxSubmitterType.JSON_RPC} submitter on ${CHAIN} has a privateKey for ${KEY_1_ADDRESS}, but its userAddress is ${KEY_2_ADDRESS}`,
        },
        {
          name: 'a signerUrl whose HTTP signer signs as another account',
          submitter: {
            type: TxSubmitterType.JSON_RPC,
            signerUrl: `http://127.0.0.1:1/#${OWNER_A}`,
          },
          signerServerAddress: OWNER_B,
          expectedError: `HTTP signer at http://127.0.0.1:1 signs on ${CHAIN} as ${OWNER_B}, but the signerUrl of a ${TxSubmitterType.JSON_RPC} submitter on ${CHAIN} is for ${OWNER_A}`,
        },
      ];

      for (const {
        name,
        submitter,
        signerServerAddress,
        expectedError,
      } of deployerCases) {
        it(`rejects ${name} before warp apply plans or deploys anything`, async () => {
          writeStrategy({ submitter });
          const getAccount = sinon
            .stub(HttpSignerClient.prototype, 'getAccount')
            .resolves({
              chain: CHAIN,
              protocol: ProtocolType.Ethereum,
              address: signerServerAddress ?? OWNER_A,
              curve: 'secp256k1',
            });
          const getAddresses = sinon.spy(
            params.context.registry,
            'getAddresses',
          );

          await expect(
            runWarpRouteApply({
              context: params.context,
              strategyUrl: params.strategyUrl,
              receiptsDir: params.receiptsDir,
              warpCoreConfig: { tokens: [] },
              warpDeployConfig: {
                [CHAIN]: {
                  mailbox: '0x2222222222222222222222222222222222222222',
                  owner: OWNER_A,
                  type: TokenType.native,
                },
              },
            }),
          ).to.be.rejectedWith(expectedError);
          expect(getAddresses.called).to.equal(false);
          expect(getAccount.callCount).to.equal(signerServerAddress ? 1 : 0);
        });
      }
    });

    describe('a route chain that warp apply skips', () => {
      const COSMOS_CHAIN = testCosmosChain.name;
      const routeChainMetadata = {
        [CHAIN]: testChainMetadata[CHAIN],
        [COSMOS_CHAIN]: testCosmosChain,
      };
      const cosmosToken: WarpCoreConfig['tokens'][number] = {
        chainName: COSMOS_CHAIN,
        standard: TokenStandard.CwHypNative,
        decimals: 6,
        symbol: 'ATOM',
        name: 'Atom',
        addressOrDenom: 'testcosmos1dwnrgwsf5c9vqjxsax04pdm0mx007yrraj2dgn',
      };
      // A keyed deployer and an invalid routingSender, both of which the
      // preflight would reject on a chain that apply plans.
      const skippedChainStrategy = {
        submitter: { type: TxSubmitterType.JSON_RPC, privateKey: KEY_1 },
        feeSubmitter: duplicateRouting,
      };

      let routeContext: WriteCommandContext;

      beforeEach(() => {
        const routeMultiProvider = new MultiProvider(routeChainMetadata);
        routeMultiProvider.setSharedSigner(signer);
        routeContext = {
          altVmSigners: {},
          altVmProviders: {},
          chainMetadata: routeChainMetadata,
          key: {},
          multiProtocolProvider: new MultiProtocolProvider(routeChainMetadata),
          multiProvider: routeMultiProvider,
          registry: new PartialRegistry({ chainMetadata: routeChainMetadata }),
          signer,
          skipConfirmation: true,
          supportedProtocols: [ProtocolType.Ethereum],
        };
      });

      function applyRoute(strategy: Record<string, unknown>) {
        const strategyUrl = path.join(directory, 'route-strategy.yaml');
        writeYamlOrJson(strategyUrl, strategy);
        return runWarpRouteApply({
          context: routeContext,
          strategyUrl,
          receiptsDir: directory,
          warpCoreConfig: { tokens: [deployedToken, cosmosToken] },
          warpDeployConfig: {
            [CHAIN]: {
              mailbox: '0x2222222222222222222222222222222222222222',
              owner: OWNER_A,
              type: TokenType.native,
            },
            [COSMOS_CHAIN]: {
              mailbox: '0x2222222222222222222222222222222222222222',
              owner: OWNER_A,
              type: TokenType.native,
            },
          },
        });
      }

      it('does not check its strategy, so warp apply reaches planning', async () => {
        const planningStarted = new Error('planning started');
        sinon
          .stub(routeContext.registry, 'getAddresses')
          .rejects(planningStarted);

        await expect(
          applyRoute({ [COSMOS_CHAIN]: skippedChainStrategy }),
        ).to.be.rejectedWith(planningStarted.message);
      });

      it('still checks the strategy of the chains warp apply plans', async () => {
        const getAddresses = sinon.spy(routeContext.registry, 'getAddresses');

        await expect(
          applyRoute({
            [CHAIN]: { submitter: duplicateRouting },
            [COSMOS_CHAIN]: skippedChainStrategy,
          }),
        ).to.be.rejectedWith(
          `routingSender submitter on ${CHAIN} has duplicate submitters for ${OWNER_A} and ${OWNER_A.toLowerCase()}`,
        );
        expect(getAddresses.called).to.equal(false);
      });
    });

    it('ignores the routingSender submitters of chains outside the route', () => {
      const strategy = ExtendedChainSubmissionStrategySchema.parse({
        [TestChainName.test2]: {
          submitter: {
            type: TxSubmitterType.ROUTING_SENDER,
            submitters: {
              [OWNER_A]: fileChild,
              [OWNER_A.toLowerCase()]: fileChild,
            },
            fallbackSubmitter: fileChild,
          },
        },
      });

      expect(() =>
        assertValidRoutingSenderStrategy(multiProvider, strategy, [CHAIN], []),
      ).to.not.throw();
    });

    it('rejects a malformed routingSender strategy before warp apply plans anything', async () => {
      writeStrategy({
        submitter: {
          type: TxSubmitterType.ROUTING_SENDER,
          submitters: {
            [OWNER_A]: fileChild,
            [OWNER_A.toLowerCase()]: fileChild,
          },
          fallbackSubmitter: fileChild,
        },
      });
      const getAddresses = sinon.spy(params.context.registry, 'getAddresses');
      const updatePhases = sinon.spy(EvmWarpModule.prototype, 'updatePhases');

      await expect(
        runWarpRouteApply({
          context: params.context,
          strategyUrl: params.strategyUrl,
          receiptsDir: params.receiptsDir,
          warpCoreConfig: { tokens: [deployedToken] },
          warpDeployConfig: {
            [CHAIN]: {
              mailbox: '0x2222222222222222222222222222222222222222',
              owner: OWNER_A,
              type: TokenType.native,
            },
          },
        }),
      ).to.be.rejectedWith(
        `routingSender submitter on ${CHAIN} has duplicate submitters for ${OWNER_A} and ${OWNER_A.toLowerCase()}`,
      );
      expect(getAddresses.called).to.equal(false);
      expect(updatePhases.called).to.equal(false);
    });

    it('rejects a jsonRpc child whose privateKey is not its sender key before warp apply plans anything', async () => {
      writeStrategy({
        submitter: { type: TxSubmitterType.JSON_RPC },
        feeSubmitter: {
          type: TxSubmitterType.ROUTING_SENDER,
          submitters: { [KEY_2_ADDRESS]: keyedJsonRpc(KEY_1) },
          fallbackSubmitter: fileChild,
        },
      });
      const getAddresses = sinon.spy(params.context.registry, 'getAddresses');
      const updatePhases = sinon.spy(EvmWarpModule.prototype, 'updatePhases');

      await expect(
        runWarpRouteApply({
          context: params.context,
          strategyUrl: params.strategyUrl,
          receiptsDir: params.receiptsDir,
          warpCoreConfig: { tokens: [] },
          warpDeployConfig: {
            [CHAIN]: {
              mailbox: '0x2222222222222222222222222222222222222222',
              owner: OWNER_A,
              type: TokenType.native,
            },
          },
        }),
      ).to.be.rejectedWith(
        `routingSender submitter on ${CHAIN} has a ${TxSubmitterType.JSON_RPC} submitter for ${KEY_2_ADDRESS} whose privateKey is for ${KEY_1_ADDRESS}`,
      );
      expect(getAddresses.called).to.equal(false);
      expect(updatePhases.called).to.equal(false);
    });
  });

  describe('submitChainTransactions', () => {
    type ChainTx = ProtocolTransactionWithMetadata<ProtocolType>;

    function tx(sender: string, data: string): ChainTx {
      return {
        chain: CHAIN,
        sender,
        annotation: `call ${data}`,
        transaction: { to: OWNER_A, data },
      };
    }

    function filePath(name: string): string {
      return path.join(directory, `${name}.json`);
    }

    function fileSubmitter(name: string) {
      return { type: CustomTxSubmitterType.FILE, filepath: filePath(name) };
    }

    function routingWithFiles() {
      return {
        type: TxSubmitterType.ROUTING_SENDER,
        submitters: {
          [OWNER_A]: fileSubmitter('owner-a'),
          [OWNER_B]: fileSubmitter('owner-b'),
        },
        fallbackSubmitter: fileSubmitter('fallback'),
      };
    }

    function submittedBatches(spy: sinon.SinonSpy): string[][] {
      return spy.getCalls().map((call) =>
        call.args.map((entry: ChainTx) => {
          const { transaction } = entry;
          assert('data' in transaction, 'Expected an EVM transaction');
          return String(transaction.data);
        }),
      );
    }

    interface FeeCase {
      name: string;
      entry: () => Record<string, unknown>;
      expectedBatches: string[][];
    }

    const feeCases: FeeCase[] = [
      {
        name: 'submits the fee txs apart through a routingSender submitter when there is no feeSubmitter',
        entry: () => ({ submitter: routingWithFiles() }),
        expectedBatches: [['0xa1'], ['0xb1'], ['0xbf'], ['0xa2']],
      },
      {
        name: 'submits the fee txs apart through a dedicated feeSubmitter next to a routingSender submitter',
        entry: () => ({
          submitter: routingWithFiles(),
          feeSubmitter: fileSubmitter('fee'),
        }),
        expectedBatches: [['0xa1'], ['0xb1'], ['0xbf'], ['0xa2']],
      },
    ];

    for (const { name, entry, expectedBatches } of feeCases) {
      it(name, async () => {
        const submit = sinon.spy(EV5FileSubmitter.prototype, 'submit');
        writeStrategy(entry());

        await submitChainTransactions(
          params,
          CHAIN,
          [tx(OWNER_A, '0xa1'), tx(OWNER_B, '0xb1')],
          [tx(OWNER_B, '0xbf')],
          [tx(OWNER_A, '0xa2')],
          false,
        );

        expect(submittedBatches(submit)).to.deep.equal(expectedBatches);
      });
    }

    it('reports failing fee txs of a routingSender submitter without re-submitting the main txs or skipping the ownership txs', async function () {
      this.timeout(10_000);
      const submit = sinon
        .stub(EV5FileSubmitter.prototype, 'submit')
        .callsFake(async (...txs) => {
          if (txs.some(({ transaction }) => transaction.data === '0xbf')) {
            throw new Error('fee write failed');
          }
          return [];
        });
      writeStrategy({ submitter: routingWithFiles() });

      const result = await submitChainTransactions(
        params,
        CHAIN,
        [tx(OWNER_A, '0xa1'), tx(OWNER_B, '0xb1')],
        [tx(OWNER_B, '0xbf')],
        [tx(OWNER_A, '0xa2')],
        false,
      );

      expect(result).to.deep.equal({
        safePayloads: [],
        feeError: `Failed to submit 1 transaction(s) of sender ${OWNER_B} through the ${CustomTxSubmitterType.FILE} submitter on ${CHAIN} after 0 of 1 bucket(s) were submitted: fee write failed`,
      });
      expect(submittedBatches(submit)).to.deep.equal([
        ['0xa1'],
        ['0xb1'],
        ...Array<string[]>(ROUTING_SENDER_SUBMIT_ATTEMPTS).fill(['0xbf']),
        ['0xa2'],
      ]);
    });

    describe('with jsonRpc children that have a privateKey', () => {
      let jsonRpcBatches: string[][];

      beforeEach(() => {
        jsonRpcBatches = [];
        sinon
          .stub(EV5JsonRpcTxSubmitter.prototype, 'submit')
          .callsFake(async function (
            this: EV5JsonRpcTxSubmitter,
            ...txs: EV5TransactionWithMetadata[]
          ) {
            assert(this.signer, 'Expected the submitter to have a signer');
            jsonRpcBatches.push([
              await this.signer.getAddress(),
              ...txs.map(({ transaction }) => String(transaction.data)),
            ]);
            return [];
          });
      });

      it('signs the buckets of the submitter and the feeSubmitter with the privateKey of their sender', async () => {
        writeStrategy({
          submitter: {
            type: TxSubmitterType.ROUTING_SENDER,
            submitters: {
              [KEY_1_ADDRESS]: keyedJsonRpc(KEY_1),
              [KEY_2_ADDRESS]: keyedJsonRpc(KEY_2),
            },
            fallbackSubmitter: fileSubmitter('fallback'),
          },
          feeSubmitter: {
            type: TxSubmitterType.ROUTING_SENDER,
            submitters: { [KEY_2_ADDRESS]: keyedJsonRpc(KEY_2) },
            fallbackSubmitter: fileSubmitter('fee-fallback'),
          },
        });

        await submitChainTransactions(
          params,
          CHAIN,
          [tx(KEY_1_ADDRESS, '0xa1'), tx(KEY_2_ADDRESS, '0xb1')],
          [tx(KEY_2_ADDRESS, '0xbf')],
          [],
          false,
        );

        expect(jsonRpcBatches).to.deep.equal([
          [KEY_1_ADDRESS, '0xa1'],
          [KEY_2_ADDRESS, '0xb1'],
          [KEY_2_ADDRESS, '0xbf'],
        ]);
      });

      it('rejects a child whose privateKey is not its sender key before submitting any bucket', async () => {
        writeStrategy({
          submitter: {
            type: TxSubmitterType.ROUTING_SENDER,
            submitters: {
              [KEY_1_ADDRESS]: keyedJsonRpc(KEY_1),
              [KEY_2_ADDRESS]: keyedJsonRpc(KEY_1),
            },
            fallbackSubmitter: fileSubmitter('fallback'),
          },
        });

        await expect(
          submitChainTransactions(
            params,
            CHAIN,
            [tx(KEY_1_ADDRESS, '0xa1'), tx(KEY_2_ADDRESS, '0xb1')],
            [],
            [],
            false,
          ),
        ).to.be.rejectedWith(
          `routingSender submitter on ${CHAIN} has a ${TxSubmitterType.JSON_RPC} submitter for ${KEY_2_ADDRESS} whose privateKey is for ${KEY_1_ADDRESS}`,
        );
        expect(jsonRpcBatches).to.deep.equal([]);
      });

      it('rejects a fallback whose privateKey is not the key of its userAddress before submitting any bucket', async () => {
        writeStrategy({
          submitter: {
            type: TxSubmitterType.ROUTING_SENDER,
            submitters: { [KEY_1_ADDRESS]: keyedJsonRpc(KEY_1) },
            fallbackSubmitter: {
              type: TxSubmitterType.JSON_RPC,
              privateKey: KEY_1,
              userAddress: KEY_2_ADDRESS,
            },
          },
        });

        await expect(
          submitChainTransactions(
            params,
            CHAIN,
            [tx(KEY_1_ADDRESS, '0xa1'), tx(KEY_2_ADDRESS, '0xb1')],
            [],
            [],
            false,
          ),
        ).to.be.rejectedWith(
          `${TxSubmitterType.JSON_RPC} submitter on ${CHAIN} has a privateKey for ${KEY_1_ADDRESS}, but its userAddress is ${KEY_2_ADDRESS}`,
        );
        expect(jsonRpcBatches).to.deep.equal([]);
      });
    });

    it('merges the fee payload of a routingSender Safe child into the bundle of its Safe', async () => {
      const SAFE_A = '0x5FbDB2315678afecb367f032d93F642f64180aa3';
      const SAFE_B = '0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512';
      sinon
        .stub(EV5GnosisSafeTxBuilder, 'create')
        .callsFake(
          async (builderMultiProvider, props) =>
            new EV5GnosisSafeTxBuilder(
              builderMultiProvider,
              props,
              Object.create(null),
              Object.create(null),
            ),
        );
      // Mirrors the payload of the Safe Transaction Builder, which names its
      // Safe in `createdFromSafeAddress`.
      sinon
        .stub(EV5GnosisSafeTxBuilder.prototype, 'submit')
        .callsFake(async function (
          this: EV5GnosisSafeTxBuilder,
          ...txs: ChainTx[]
        ) {
          return {
            version: this.props.version,
            chainId: String(multiProvider.getChainId(CHAIN)),
            meta: { createdFromSafeAddress: this.props.safeAddress },
            transactions: txs.map(({ transaction }) => {
              assert('data' in transaction, 'Expected an EVM transaction');
              return { data: transaction.data };
            }),
          };
        });
      const safeBuilder = (safeAddress: string) => ({
        type: TxSubmitterType.GNOSIS_TX_BUILDER,
        safeAddress,
        version: '1.0',
      });
      writeStrategy({
        submitter: {
          type: TxSubmitterType.ROUTING_SENDER,
          submitters: {
            [OWNER_A]: safeBuilder(SAFE_A),
            [OWNER_B]: safeBuilder(SAFE_B),
          },
          fallbackSubmitter: fileSubmitter('fallback'),
        },
      });

      const result = await submitChainTransactions(
        params,
        CHAIN,
        [tx(OWNER_A, '0xa1'), tx(OWNER_B, '0xb1')],
        [tx(OWNER_B, '0xbf')],
        [],
        false,
      );

      expect(result.feeError).to.equal(undefined);
      const bundles = writeCombinedBundles(directory, result.safePayloads).map(
        (bundlePath) => readYamlOrJson(bundlePath),
      );
      const chainId = String(multiProvider.getChainId(CHAIN));
      expect(bundles).to.deep.equal([
        {
          version: '1.0',
          chainId,
          meta: { createdFromSafeAddress: SAFE_A },
          transactions: [{ data: '0xa1' }],
        },
        {
          version: '1.0',
          chainId,
          meta: { createdFromSafeAddress: SAFE_B },
          transactions: [{ data: '0xb1' }, { data: '0xbf' }],
        },
      ]);
    });

    it('does not re-run the chain submission when its fee txs went through a routingSender feeSubmitter', async () => {
      let ownershipFailures = 1;
      const submit = sinon
        .stub(EV5FileSubmitter.prototype, 'submit')
        .callsFake(async (...txs) => {
          if (
            ownershipFailures > 0 &&
            txs.some(({ transaction }) => transaction.data === '0xa2')
          ) {
            ownershipFailures -= 1;
            throw new Error('ownership write failed');
          }
          return [];
        });
      writeStrategy({
        submitter: fileSubmitter('main'),
        feeSubmitter: routingWithFiles(),
      });

      await expect(
        submitChainTransactions(
          params,
          CHAIN,
          [tx(OWNER_A, '0xa1')],
          [tx(OWNER_B, '0xbf')],
          [tx(OWNER_A, '0xa2')],
          false,
        ),
      ).to.be.rejectedWith(Error, 'ownership write failed');
      expect(submittedBatches(submit)).to.deep.equal([
        ['0xa1'],
        ['0xbf'],
        ['0xa2'],
      ]);
    });

    it('does not re-run a failing routingSender submission, whose buckets retry on their own', async function () {
      this.timeout(10_000);
      const submit = sinon
        .stub(EV5FileSubmitter.prototype, 'submit')
        .rejects(new Error('file write failed'));
      writeStrategy({ submitter: routingWithFiles() });

      await expect(
        submitChainTransactions(
          params,
          CHAIN,
          [tx(OWNER_A, '0xa1')],
          [],
          [],
          false,
        ),
      ).to.be.rejectedWith(
        RoutingSenderSubmissionError,
        `Failed to submit 1 transaction(s) of sender ${OWNER_A} through the ${CustomTxSubmitterType.FILE} submitter on ${CHAIN} after 0 of 1 bucket(s) were submitted: file write failed`,
      );
      // Each attempt of the CLI would re-run every retry of the bucket.
      expect(submit.callCount).to.equal(ROUTING_SENDER_SUBMIT_ATTEMPTS);
    });

    it('submits a successful batch once when its receipts cannot be written, and fails with the write error', async () => {
      const submit = sinon
        .stub(EV5JsonRpcTxSubmitter.prototype, 'submit')
        .resolves([]);
      const receiptsFile = path.join(directory, 'not-a-directory');
      fs.writeFileSync(receiptsFile, '');

      const error = await submitChainTransactions(
        {
          context: params.context,
          warpDeployConfig: params.warpDeployConfig,
          warpCoreConfig: params.warpCoreConfig,
          receiptsDir: receiptsFile,
        },
        CHAIN,
        [tx(OWNER_A, '0xa1')],
        [],
        [],
        false,
      ).then(
        () => undefined,
        (reason: unknown) => reason,
      );

      expect(submit.callCount).to.equal(1);
      assert(error instanceof Error, 'Expected the receipts write to fail');
      expect(error).to.have.property('code', 'ENOTDIR');
    });

    it('writes only the receipts of the attempt that succeeds when a failed ownership batch retries the chain', async () => {
      const receipt = (
        transactionHash: string,
      ): ethers.providers.TransactionReceipt => ({
        to: OWNER_A,
        from: OWNER_A,
        contractAddress: ethers.constants.AddressZero,
        transactionIndex: 0,
        gasUsed: ethers.BigNumber.from(21_000),
        logsBloom: '0x',
        blockHash: `0x${'0'.repeat(64)}`,
        transactionHash,
        logs: [],
        blockNumber: 1,
        confirmations: 1,
        cumulativeGasUsed: ethers.BigNumber.from(21_000),
        effectiveGasPrice: ethers.BigNumber.from(1),
        byzantium: true,
        type: 2,
        status: 1,
      });
      const mainA = receipt(`0x${'a'.repeat(64)}`);
      const mainB = receipt(`0x${'b'.repeat(64)}`);
      const ownershipC = receipt(`0x${'c'.repeat(64)}`);
      const submit = sinon.stub(EV5JsonRpcTxSubmitter.prototype, 'submit');
      submit.onCall(0).resolves([mainA]);
      submit.onCall(1).rejects(new Error('ownership batch failed'));
      submit.onCall(2).resolves([mainB]);
      submit.onCall(3).resolves([ownershipC]);
      // Receipts files are named by millisecond: distinct timestamps keep a
      // stale receipts write from being overwritten by a later one.
      let now = Date.now();
      sinon.stub(Date, 'now').callsFake(() => (now += 1));

      await submitChainTransactions(
        params,
        CHAIN,
        [tx(OWNER_A, '0xa1')],
        [],
        [tx(OWNER_A, '0xa2')],
        false,
      );

      expect(submit.callCount).to.equal(4);
      expect(submittedBatches(submit)).to.deep.equal([
        ['0xa1'],
        ['0xa2'],
        ['0xa1'],
        ['0xa2'],
      ]);
      const written = (transactionHash: string) => ({
        to: OWNER_A,
        from: OWNER_A,
        contractAddress: ethers.constants.AddressZero,
        transactionIndex: 0,
        gasUsed: '21000',
        logsBloom: '0x',
        blockHash: `0x${'0'.repeat(64)}`,
        transactionHash,
        logs: [],
        blockNumber: 1,
        confirmations: 1,
        cumulativeGasUsed: '21000',
        effectiveGasPrice: '1',
        byzantium: true,
        type: 2,
        status: 1,
      });
      const receiptFiles = fs
        .readdirSync(directory)
        .filter((file) => file.endsWith('-receipts.json'));
      expect(receiptFiles).to.have.lengthOf(2);
      const fileWithPrefix = (prefix: string): string => {
        const file = receiptFiles.find((name) => name.startsWith(prefix));
        assert(file, `Expected a receipts file starting with ${prefix}`);
        return path.join(directory, file);
      };
      expect(readYamlOrJson(fileWithPrefix(`${CHAIN}-jsonRpc-`))).to.deep.equal(
        [written(mainB.transactionHash)],
      );
      expect(
        readYamlOrJson(fileWithPrefix(`${CHAIN}-ownership-`)),
      ).to.deep.equal([written(ownershipC.transactionHash)]);
      for (const file of fs.readdirSync(directory)) {
        expect(
          fs.readFileSync(path.join(directory, file), 'utf8'),
        ).to.not.include(mainA.transactionHash);
      }
    });

    it('writes the receipts of an AltVM chain and submits only its main txs', async () => {
      const STARKNET_CHAIN = 'starknettest';
      const CONTRACT = `0x${'4'.repeat(64)}`;
      const chainMetadata = {
        ...testChainMetadata,
        [STARKNET_CHAIN]: {
          chainId: '0x534e5f5345504f4c4941',
          domainId: 5854809,
          name: STARKNET_CHAIN,
          protocol: ProtocolType.Starknet,
          rpcUrls: [{ http: 'http://127.0.0.1:5050' }],
        },
      };
      await loadProtocolProviders(new Set([ProtocolType.Starknet]));
      // CAST: test double implementing only the signer method the jsonRpc
      // submitter is built with.
      const chainSigner = {
        getSignerAddress: () => CONTRACT,
      } as unknown as AltVM.ISigner<AnnotatedTx, TxReceipt>;
      const receipt = { transactionHash: `0x${'ab'.repeat(32)}` };
      const batches: string[][] = [];
      sinon
        .stub(AltVMJsonRpcSubmitter.prototype, 'submit')
        .callsFake(async (...txs) => {
          batches.push(txs.map(({ annotation }) => String(annotation)));
          return [receipt];
        });
      const starknetTx = (annotation: string) => ({
        chain: STARKNET_CHAIN,
        sender: CONTRACT,
        annotation,
        transaction: { contractAddress: CONTRACT, entrypoint: annotation },
      });

      const result = await submitChainTransactions(
        {
          context: {
            altVmSigners: { [STARKNET_CHAIN]: chainSigner },
            altVmProviders: {},
            chainMetadata,
            key: {},
            multiProtocolProvider: new MultiProtocolProvider(chainMetadata),
            multiProvider: new MultiProvider(chainMetadata),
            registry: new PartialRegistry({ chainMetadata }),
            signer,
            skipConfirmation: true,
            supportedProtocols: [ProtocolType.Starknet],
          },
          warpDeployConfig: {},
          warpCoreConfig: { tokens: [] },
          receiptsDir: directory,
        },
        STARKNET_CHAIN,
        [starknetTx('main')],
        [starknetTx('fee')],
        [starknetTx('ownership')],
        false,
      );

      expect(result).to.deep.equal({ safePayloads: [] });
      expect(batches).to.deep.equal([['main']]);
      const receiptFiles = fs
        .readdirSync(directory)
        .filter((file) => file.endsWith('-receipts.json'));
      expect(
        receiptFiles.map((file) => file.replace(/-\d+-receipts\.json$/, '')),
      ).to.deep.equal([`${STARKNET_CHAIN}-jsonRPC`]);
      const [receiptFile] = receiptFiles;
      assert(receiptFile, 'Expected a receipts file');
      expect(readYamlOrJson(path.join(directory, receiptFile))).to.deep.equal([
        receipt,
      ]);
    });
  });
});
