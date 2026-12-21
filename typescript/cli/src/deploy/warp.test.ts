import { expect } from 'chai';
import { Wallet, ethers } from 'ethers';
import fs from 'fs';
import os from 'os';
import path from 'path';
import sinon from 'sinon';

import {
  type HypERC20,
  type IPostDispatchHook,
  IPostDispatchHook__factory,
  type Mailbox,
  Mailbox__factory,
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
  EV5JsonRpcSubmissionError,
  EV5JsonRpcTxSubmitter,
  type EV5SubmittedTransaction,
  EvmLayerZeroV2HookIsmModule,
  EvmWarpModule,
  EvmWarpRouteReader,
  EvmWormholeHookIsmModule,
  type HookConfig,
  HyperlaneDeployer,
  HookType,
  HypERC20Deployer,
  type IsmConfig,
  IsmType,
  LayerZeroV2ConfigMode,
  MultiProtocolProvider,
  MultiProvider,
  OnchainHookType,
  TestChainName,
  TokenStandard,
  TokenMetadataMap,
  TokenType,
  TxSubmitterType,
  type TypedAnnotatedTransaction,
  type WarpCoreConfig,
  type WarpRouteDeployConfigMailboxRequired,
  WormholeConsistencyType,
  contractDouble,
  testChainMetadata,
} from '@hyperlane-xyz/sdk';

import { type WriteCommandContext } from '../context/types.js';
import {
  type ExtendedChainSubmissionStrategy,
  ExtendedSubmissionStrategySchema,
} from '../submitters/types.js';
import { readYamlOrJson, writeYamlOrJson } from '../utils/files.js';

import {
  deriveOnChainStandards,
  extendWarpRoute,
  extractSafeAddressFromSubmitter,
  fullyConnectTokens,
  generateTokenConfigs,
  getSubmitterByStrategy,
  getWarpCoreConfig,
  runWarpRouteApply,
  runWarpRouteCombine,
  runWarpRouteDeploy,
  runWarpUpdatePlanning,
  splitSafeTxBuilderPayloads,
  submitChainTransactions,
  transformDeployConfigForDisplay,
  withIntermediateWarpOwner,
} from './warp.js';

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

describe('submitChainTransactions', function () {
  // Exhausting the submitter build retries sleeps 100+200+400+800ms.
  this.timeout(10_000);

  const chain = TestChainName.test1;
  const TxBatch = {
    Main: 'main',
    Fee: 'fee',
    Ownership: 'ownership',
  } as const;
  type TxBatch = (typeof TxBatch)[keyof typeof TxBatch];

  interface Case {
    name: string;
    dedicatedFeeSubmitter: boolean;
    failingRegistryReads: number[];
    failingBatch?: TxBatch;
    failingBatchSubmittedTxs?: EV5SubmittedTransaction[];
    expectedRejection?: string;
    expectedResult?: Awaited<ReturnType<typeof submitChainTransactions>>;
    expectedSubmittedBatches: TxBatch[];
    expectedRegistryReads: number;
    expectedPartialReceiptFiles?: string[];
  }

  const NOW = 1_700_000_000_000;
  const submittedTxs: EV5SubmittedTransaction[] = [
    {
      // Built rather than written out so the pre-commit key check doesn't
      // read a 32-byte hex literal as a private key.
      transactionHash: `0x${'ab'.repeat(32)}`,
    },
  ];

  const cases: Case[] = [
    {
      name: 'retries a transient submitter build failure and submits each batch once',
      dedicatedFeeSubmitter: false,
      failingRegistryReads: [1],
      expectedResult: { safePayloads: [] },
      expectedSubmittedBatches: [TxBatch.Main, TxBatch.Fee, TxBatch.Ownership],
      expectedRegistryReads: 2,
    },
    {
      name: 'rethrows the submitter build failure once its attempts are exhausted',
      dedicatedFeeSubmitter: false,
      failingRegistryReads: [1, 2, 3, 4, 5],
      expectedRejection: 'registry read 5 failed',
      expectedSubmittedBatches: [],
      expectedRegistryReads: 5,
    },
    {
      name: 'retries a transient fee submitter build failure',
      dedicatedFeeSubmitter: true,
      failingRegistryReads: [2],
      expectedResult: { safePayloads: [] },
      expectedSubmittedBatches: [TxBatch.Main, TxBatch.Fee, TxBatch.Ownership],
      expectedRegistryReads: 3,
    },
    {
      name: 'reports an exhausted fee submitter build as a fee error',
      dedicatedFeeSubmitter: true,
      failingRegistryReads: [2, 3, 4, 5, 6],
      expectedResult: {
        safePayloads: [],
        feeError: 'registry read 6 failed',
      },
      expectedSubmittedBatches: [TxBatch.Main, TxBatch.Ownership],
      expectedRegistryReads: 6,
    },
    {
      name: 'does not resubmit a failed main batch',
      dedicatedFeeSubmitter: false,
      failingRegistryReads: [],
      failingBatch: TxBatch.Main,
      expectedRejection: 'main batch failed',
      expectedSubmittedBatches: [TxBatch.Main],
      expectedRegistryReads: 1,
    },
    {
      name: 'reports a failed fee batch as a fee error and still submits ownership',
      dedicatedFeeSubmitter: false,
      failingRegistryReads: [],
      failingBatch: TxBatch.Fee,
      expectedResult: { safePayloads: [], feeError: 'fee batch failed' },
      expectedSubmittedBatches: [TxBatch.Main, TxBatch.Fee, TxBatch.Ownership],
      expectedRegistryReads: 1,
    },
    {
      name: 'does not resubmit the main batch when the ownership batch fails',
      dedicatedFeeSubmitter: false,
      failingRegistryReads: [],
      failingBatch: TxBatch.Ownership,
      expectedRejection: 'ownership batch failed',
      expectedSubmittedBatches: [TxBatch.Main, TxBatch.Fee, TxBatch.Ownership],
      expectedRegistryReads: 1,
    },
    {
      name: 'writes partial main receipts when the main batch fails after broadcasting',
      dedicatedFeeSubmitter: false,
      failingRegistryReads: [],
      failingBatch: TxBatch.Main,
      failingBatchSubmittedTxs: submittedTxs,
      expectedRejection: 'main batch failed',
      expectedSubmittedBatches: [TxBatch.Main],
      expectedRegistryReads: 1,
      expectedPartialReceiptFiles: [
        `${chain}-jsonRpc-partial-${NOW}-receipts.json`,
      ],
    },
    {
      name: 'writes partial fee receipts and reports a fee error when the fee batch fails after broadcasting',
      dedicatedFeeSubmitter: false,
      failingRegistryReads: [],
      failingBatch: TxBatch.Fee,
      failingBatchSubmittedTxs: submittedTxs,
      expectedResult: { safePayloads: [], feeError: 'fee batch failed' },
      expectedSubmittedBatches: [TxBatch.Main, TxBatch.Fee, TxBatch.Ownership],
      expectedRegistryReads: 1,
      expectedPartialReceiptFiles: [
        `${chain}-fee-partial-${NOW}-receipts.json`,
      ],
    },
    {
      name: 'writes partial ownership receipts when the ownership batch fails after broadcasting',
      dedicatedFeeSubmitter: false,
      failingRegistryReads: [],
      failingBatch: TxBatch.Ownership,
      failingBatchSubmittedTxs: submittedTxs,
      expectedRejection: 'ownership batch failed',
      expectedSubmittedBatches: [TxBatch.Main, TxBatch.Fee, TxBatch.Ownership],
      expectedRegistryReads: 1,
      expectedPartialReceiptFiles: [
        `${chain}-ownership-partial-${NOW}-receipts.json`,
      ],
    },
    {
      name: 'writes no partial receipts when the failed main batch broadcast nothing',
      dedicatedFeeSubmitter: false,
      failingRegistryReads: [],
      failingBatch: TxBatch.Main,
      failingBatchSubmittedTxs: [],
      expectedRejection: 'main batch failed',
      expectedSubmittedBatches: [TxBatch.Main],
      expectedRegistryReads: 1,
    },
  ];

  let directory: string;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'warp-chain-submit-'));
  });

  afterEach(() => {
    sinon.restore();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const batch = (label: TxBatch): TypedAnnotatedTransaction[] => [
    {
      to: '0x1111111111111111111111111111111111111111',
      annotation: label,
    },
  ];

  for (const c of cases) {
    it(c.name, async () => {
      sinon.stub(Date, 'now').returns(NOW);
      const registry = new PartialRegistry({
        chainMetadata: testChainMetadata,
      });
      let registryReads = 0;
      sinon.stub(registry, 'getAddresses').callsFake(() => {
        registryReads += 1;
        if (c.failingRegistryReads.includes(registryReads)) {
          throw new Error(`registry read ${registryReads} failed`);
        }
        return {};
      });

      const submittedBatches: string[] = [];
      sinon
        .stub(EV5JsonRpcTxSubmitter.prototype, 'submit')
        .callsFake(async (...txs) => {
          const [first] = txs;
          assert(first?.annotation, 'Submitted batch is missing its label');
          submittedBatches.push(first.annotation);
          if (first.annotation === c.failingBatch) {
            const message = `${first.annotation} batch failed`;
            if (c.failingBatchSubmittedTxs) {
              throw new EV5JsonRpcSubmissionError(
                message,
                c.failingBatchSubmittedTxs,
                new Error('broadcast failed'),
              );
            }
            throw new Error(message);
          }
          return [];
        });

      let strategyUrl: string | undefined;
      if (c.dedicatedFeeSubmitter) {
        strategyUrl = path.join(directory, 'strategy.yaml');
        const strategy: ExtendedChainSubmissionStrategy = {
          [chain]: {
            submitter: { type: TxSubmitterType.JSON_RPC, chain },
            feeSubmitter: { type: TxSubmitterType.JSON_RPC, chain },
          },
        };
        writeYamlOrJson(strategyUrl, strategy);
      }

      const params: Parameters<typeof submitChainTransactions>[0] = {
        context: {
          altVmSigners: {},
          altVmProviders: {},
          chainMetadata: testChainMetadata,
          key: {},
          multiProtocolProvider: new MultiProtocolProvider(testChainMetadata),
          multiProvider: new MultiProvider(testChainMetadata),
          registry,
          signer: Wallet.createRandom(),
          skipConfirmation: true,
          supportedProtocols: [ProtocolType.Ethereum],
        },
        warpDeployConfig: {},
        warpCoreConfig: { tokens: [] },
        receiptsDir: directory,
        strategyUrl,
      };

      let result:
        | Awaited<ReturnType<typeof submitChainTransactions>>
        | undefined;
      let rejection: string | undefined;
      try {
        result = await submitChainTransactions(
          params,
          chain,
          batch(TxBatch.Main),
          batch(TxBatch.Fee),
          batch(TxBatch.Ownership),
          false,
        );
      } catch (error) {
        rejection = error instanceof Error ? error.message : String(error);
      }

      expect(rejection).to.equal(c.expectedRejection);
      expect(result).to.deep.equal(c.expectedResult);
      expect(submittedBatches).to.deep.equal(c.expectedSubmittedBatches);
      expect(registryReads).to.equal(c.expectedRegistryReads);

      const expectedPartialReceiptFiles = c.expectedPartialReceiptFiles ?? [];
      const partialReceiptFiles = fs
        .readdirSync(directory)
        .filter((file) => file.includes('-partial-'));
      expect(partialReceiptFiles).to.have.members(expectedPartialReceiptFiles);
      for (const file of expectedPartialReceiptFiles) {
        expect(readYamlOrJson(path.join(directory, file))).to.deep.equal(
          submittedTxs,
        );
      }
    });
  }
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

describe('splitSafeTxBuilderPayloads', () => {
  const SAFE_ADDRESS = '0x5FbDB2315678afecb367f032d93F642f64180aa3';
  const ACCESS_MANAGER = '0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512';

  interface SafePayloadFixture {
    version: string;
    chainId: string;
    meta: Record<string, unknown>;
    transactions: Array<{ to: string; value: string; data: string }>;
  }

  interface DeferredTxFixture {
    to: string;
    data: string;
    chainId: number;
  }

  interface ReceiptFixture {
    transactionHash: string;
    blockNumber: number;
    cumulativeGasUsed: string;
  }

  type SubmitResultItem =
    | SafePayloadFixture
    | DeferredTxFixture
    | ReceiptFixture;

  const scheduleCall = {
    to: ACCESS_MANAGER,
    value: '0',
    data: '0xf801a698',
  };
  const payload: SafePayloadFixture = {
    version: '1.0',
    chainId: '31347',
    meta: {},
    transactions: [scheduleCall],
  };
  const payloadWithMeta: SafePayloadFixture = {
    version: '1.0',
    chainId: '31347',
    meta: { name: 'Warp apply' },
    transactions: [scheduleCall, scheduleCall],
  };
  const firstExecuteTx: DeferredTxFixture = {
    to: ACCESS_MANAGER,
    data: '0x1cff79cd01',
    chainId: 31347,
  };
  const secondExecuteTx: DeferredTxFixture = {
    to: ACCESS_MANAGER,
    data: '0x1cff79cd02',
    chainId: 31347,
  };
  const receipt: ReceiptFixture = {
    transactionHash: `0x${'ab'.repeat(32)}`,
    blockNumber: 12,
    cumulativeGasUsed: '21000',
  };
  const taggedPayload: SafePayloadFixture = {
    version: '1.0',
    chainId: '31347',
    meta: { _safeAddress: SAFE_ADDRESS },
    transactions: [scheduleCall],
  };
  const taggedPayloadWithMeta: SafePayloadFixture = {
    version: '1.0',
    chainId: '31347',
    meta: { name: 'Warp apply', _safeAddress: SAFE_ADDRESS },
    transactions: [scheduleCall, scheduleCall],
  };

  interface Case {
    name: string;
    result: void | SubmitResultItem | SubmitResultItem[];
    expectedSafePayloads: SafePayloadFixture[];
    expectedRest: void | SubmitResultItem | SubmitResultItem[];
  }

  const cases: Case[] = [
    {
      name: 'no result',
      result: undefined,
      expectedSafePayloads: [],
      expectedRest: undefined,
    },
    {
      name: 'a bare payload',
      result: payload,
      expectedSafePayloads: [taggedPayload],
      expectedRest: undefined,
    },
    {
      name: 'a single receipt',
      result: receipt,
      expectedSafePayloads: [],
      expectedRest: receipt,
    },
    {
      name: 'an empty array',
      result: [],
      expectedSafePayloads: [],
      expectedRest: [],
    },
    {
      name: 'receipts followed by deferred execute txs',
      result: [receipt, firstExecuteTx],
      expectedSafePayloads: [],
      expectedRest: [receipt, firstExecuteTx],
    },
    {
      name: 'a payload followed by deferred execute txs',
      result: [payload, firstExecuteTx, secondExecuteTx],
      expectedSafePayloads: [taggedPayload],
      expectedRest: [firstExecuteTx, secondExecuteTx],
    },
    {
      name: 'an array holding only a payload',
      result: [payloadWithMeta],
      expectedSafePayloads: [taggedPayloadWithMeta],
      expectedRest: undefined,
    },
    {
      name: 'multiple payloads mixed with deferred execute txs',
      result: [payload, firstExecuteTx, payloadWithMeta],
      expectedSafePayloads: [taggedPayload, taggedPayloadWithMeta],
      expectedRest: [firstExecuteTx],
    },
  ];

  for (const testCase of cases) {
    it(`splits ${testCase.name}`, () => {
      const { safePayloads, rest } = splitSafeTxBuilderPayloads(
        testCase.result,
        SAFE_ADDRESS,
      );

      expect(safePayloads).to.deep.equal(testCase.expectedSafePayloads);
      expect(rest).to.deep.equal(testCase.expectedRest);
    });
  }

  it('does not mutate the input payload meta', () => {
    splitSafeTxBuilderPayloads([payload, firstExecuteTx], SAFE_ADDRESS);

    expect(payload.meta).to.deep.equal({});
  });
});

describe('extractSafeAddressFromSubmitter', () => {
  const ORIGIN = TestChainName.test1;
  const DESTINATION = TestChainName.test2;
  const SAFE_ADDRESS = '0x5FbDB2315678afecb367f032d93F642f64180aa3';
  const ACCESS_MANAGER = '0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512';
  const TIMELOCK = '0x9fE46736679d2D9a65F0992F2272dE9f3c7fa6e0';
  const ICA_OWNER = '0xCf7Ed3AccA5a467e9e704C703E8D87F634fB0Fc9';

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
  const accessManagerWith = (proposerSubmitter: unknown) => ({
    type: TxSubmitterType.ACCESS_MANAGER,
    chain: ORIGIN,
    accessManagerAddress: ACCESS_MANAGER,
    proposerSubmitter,
  });
  const icaWith = (internalSubmitter: unknown) => ({
    type: TxSubmitterType.INTERCHAIN_ACCOUNT,
    chain: ORIGIN,
    destinationChain: DESTINATION,
    owner: ICA_OWNER,
    internalSubmitter,
  });

  interface Case {
    name: string;
    submitter: unknown;
    expected: string;
  }

  const cases: Case[] = [
    { name: 'a Safe submitter', submitter: safe, expected: SAFE_ADDRESS },
    {
      name: 'a Safe Tx Builder submitter',
      submitter: safeTxBuilder,
      expected: SAFE_ADDRESS,
    },
    { name: 'ICA -> Safe', submitter: icaWith(safe), expected: SAFE_ADDRESS },
    {
      name: 'AccessManager -> Safe Tx Builder',
      submitter: accessManagerWith(safeTxBuilder),
      expected: SAFE_ADDRESS,
    },
    {
      name: 'timelock -> Safe',
      submitter: {
        type: TxSubmitterType.TIMELOCK_CONTROLLER,
        chain: ORIGIN,
        timelockAddress: TIMELOCK,
        proposerSubmitter: safe,
      },
      expected: SAFE_ADDRESS,
    },
    {
      name: 'ICA -> AccessManager -> Safe Tx Builder',
      submitter: icaWith(accessManagerWith(safeTxBuilder)),
      expected: SAFE_ADDRESS,
    },
    {
      name: 'AccessManager -> ICA -> Safe',
      submitter: accessManagerWith(icaWith(safe)),
      expected: SAFE_ADDRESS,
    },
    { name: 'a jsonRpc submitter', submitter: jsonRpc, expected: '' },
    {
      name: 'ICA -> AccessManager -> jsonRpc',
      submitter: icaWith(accessManagerWith(jsonRpc)),
      expected: '',
    },
  ];

  for (const testCase of cases) {
    it(`resolves ${testCase.name}`, () => {
      const { submitter } = ExtendedSubmissionStrategySchema.parse({
        submitter: testCase.submitter,
      });

      expect(extractSafeAddressFromSubmitter(submitter)).to.equal(
        testCase.expected,
      );
    });
  }

  it('returns an empty string for a missing submitter', () => {
    expect(extractSafeAddressFromSubmitter(undefined)).to.equal('');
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
