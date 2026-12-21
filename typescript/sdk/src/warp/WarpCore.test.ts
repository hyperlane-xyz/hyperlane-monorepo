import { expect } from 'chai';
import { ethers } from 'ethers';
import fs from 'fs';
import sinon from 'sinon';
import { parse as yamlParse } from 'yaml';

import {
  test1,
  test2,
  testCosmosChain,
  testScale1,
  testScale2,
  testSealevelChain,
  testVSXERC20,
  testXERC20,
  testXERC20Lockbox,
} from '../consts/testChains.js';
import { Address, assert } from '@hyperlane-xyz/utils';

import { UIN256_MAX_VALUE } from '../consts/numbers.js';
import { MultiProtocolProvider } from '../providers/MultiProtocolProvider.js';
import { ProviderType } from '../providers/ProviderType.js';
import { IToken } from '../token/IToken.js';
import { Token } from '../token/Token.js';
import { TokenAmount } from '../token/TokenAmount.js';
import { TokenStandard } from '../token/TokenStandard.js';
import {
  IHypTokenAdapter,
  ITokenAdapter,
  InterchainGasQuote,
} from '../token/adapters/ITokenAdapter.js';
import { TokenType } from '../token/config.js';
import { ChainName } from '../types.js';

import { encodeAbiParameters, zeroAddress } from 'viem';

import { EvmQuotedTransferProvider } from '../quoted-calls/EvmQuotedTransferProvider.js';
import type {
  QuotedCallsParams,
  SubmitQuoteCommand,
} from '../quoted-calls/types.js';
import { TokenPullMode } from '../quoted-calls/types.js';

import { WarpCore } from './WarpCore.js';
import { WarpTxCategory } from './types.js';

const MOCK_LOCAL_QUOTE = { gasUnits: 2_000n, gasPrice: 100, fee: 200_000n };
const MOCK_INTERCHAIN_QUOTE = { amount: 20_000n };
const TRANSFER_AMOUNT = BigInt('1000000000000000000'); // 1 units @ 18 decimals
const MEDIUM_TRANSFER_AMOUNT = BigInt('15000000000000000000'); // 15 units @ 18 deicmals
const BIG_TRANSFER_AMOUNT = BigInt('100000000000000000000'); // 100 units @ 18 decimals
const MOCK_BALANCE = BigInt('10000000000000000000'); // 10 units @ 18 decimals
const MEDIUM_MOCK_BALANCE = BigInt('50000000000000000000'); // 50 units at @ 18 decimals
const MOCK_ADDRESS = '0x0000000000000000000000000000000000000001';
const MOCK_ADDRESS_2 = '0x0000000000000000000000000000000000000002';

// Exposes the protected validation methods so tests can drive them directly.
class TestWarpCore extends WarpCore {
  runValidateDestinationRateLimit(
    originTokenAmount: TokenAmount<IToken>,
    destination: ChainName,
    destinationToken?: IToken,
  ): Promise<Record<string, string> | null> {
    return this.validateDestinationRateLimit(
      originTokenAmount,
      destination,
      destinationToken,
    );
  }

  runValidateOriginCollateral(
    originTokenAmount: TokenAmount<IToken>,
    destination: ChainName,
    recipient: Address,
    sender?: Address,
    destinationToken?: IToken,
  ): Promise<Record<string, string> | null> {
    return this.validateOriginCollateral(
      originTokenAmount,
      destination,
      recipient,
      sender,
      destinationToken,
    );
  }
}

// The sinon stubs below expose only the adapter methods each test exercises;
// these helpers localize the unavoidable cast from a partial double to the full
// adapter interface.
function asHypAdapter(stub: object): IHypTokenAdapter<unknown> {
  // CAST: partial test double stands in for the full adapter interface.
  return stub as unknown as IHypTokenAdapter<unknown>;
}

function asTokenAdapter(stub: object): ITokenAdapter<unknown> {
  // CAST: partial test double stands in for the full adapter interface.
  return stub as unknown as ITokenAdapter<unknown>;
}

describe('WarpCore', () => {
  const multiProvider = MultiProtocolProvider.createTestMultiProtocolProvider();
  let warpCore: WarpCore;
  let evmHypNative: Token;
  let evmHypNativeScale1: Token;
  let evmHypNativeScale2: Token;
  let evmHypSynthetic: Token;
  let evmHypXERC20: Token;
  let evmHypVSXERC20: Token;
  let evmHypXERC20Lockbox: Token;
  let evmHypCollateralFiat: Token;
  let sealevelHypSynthetic: Token;
  let cwHypCollateral: Token;
  let cw20: Token;
  let cosmosIbc: Token;

  before(() => {
    const exampleConfig = yamlParse(
      fs.readFileSync('./src/warp/test-warp-core-config.yaml', 'utf-8'),
    );
    warpCore = WarpCore.FromConfig(multiProvider, exampleConfig);
    [
      evmHypNative,
      evmHypSynthetic,
      evmHypXERC20,
      evmHypVSXERC20,
      evmHypXERC20Lockbox,
      evmHypNativeScale1,
      evmHypNativeScale2,
      evmHypCollateralFiat,
      sealevelHypSynthetic,
      cwHypCollateral,
      cw20,
      cosmosIbc,
    ] = warpCore.tokens;
  });

  beforeEach(() => {
    sinon
      .stub(multiProvider, 'estimateTransactionFee')
      .returns(Promise.resolve(MOCK_LOCAL_QUOTE));
  });

  afterEach(() => {
    sinon.restore();
  });

  it('Constructs', () => {
    const fromArgs = new WarpCore(multiProvider, [
      Token.FromChainMetadataNativeToken(test1),
    ]);
    const exampleConfig = yamlParse(
      fs.readFileSync('./src/warp/test-warp-core-config.yaml', 'utf-8'),
    );
    const fromConfig = WarpCore.FromConfig(multiProvider, exampleConfig);
    expect(fromArgs).to.be.instanceOf(WarpCore);
    expect(fromConfig).to.be.instanceOf(WarpCore);
    expect(fromConfig.tokens.length).to.equal(exampleConfig.tokens.length);
  });

  describe('shared portal connections', () => {
    const portal = {
      chainName: test2.name,
      standard: TokenStandard.EvmM0Portal,
      decimals: 6,
      symbol: 'USD',
      name: 'USD',
      addressOrDenom: '0xabcdefabcdefabcdefabcdefabcdefabcdefabcd',
    };
    const connection = {
      token: `ethereum|${test2.name}|${portal.addressOrDenom.replace('abc', 'ABC')}`,
    };
    const source = {
      ...portal,
      chainName: test1.name,
      connections: [connection],
    };

    it('matches within a route and keeps first-match order for untagged sources', () => {
      const { tokens } = WarpCore.FromConfig(multiProvider, {
        tokens: [
          { ...portal, warpRouteId: 'a' },
          { ...portal, warpRouteId: 'b' },
          { ...source, warpRouteId: 'b' },
          source,
        ],
      });
      expect(tokens[2].getConnections()[0].token).to.equal(tokens[1]);
      expect(tokens[3].getConnections()[0].token).to.equal(tokens[0]);
    });

    it('rejects a destination on another route even if its address matches', () => {
      expect(() =>
        WarpCore.FromConfig(multiProvider, {
          tokens: [
            { ...portal, warpRouteId: 'a' },
            { ...source, warpRouteId: 'b' },
          ],
        }),
      ).to.throw('Connected token not found');
    });
  });

  it('Preserves warp route deploy token type in token metadata', () => {
    const fromConfig = WarpCore.FromConfig(multiProvider, {
      tokens: [
        {
          chainName: test1.name,
          standard: TokenStandard.EvmHypCollateral,
          tokenType: TokenType.collateralOft,
          decimals: 6,
          symbol: 'USDT',
          name: 'Tether USD',
          addressOrDenom: MOCK_ADDRESS,
          collateralAddressOrDenom: MOCK_ADDRESS,
          connections: [
            {
              token: `ethereum|${test2.name}|${MOCK_ADDRESS_2}`,
            },
          ],
        },
        {
          chainName: test2.name,
          standard: TokenStandard.EvmHypCollateral,
          tokenType: TokenType.collateralOft,
          decimals: 6,
          symbol: 'USDT',
          name: 'Tether USD',
          addressOrDenom: MOCK_ADDRESS_2,
          collateralAddressOrDenom: MOCK_ADDRESS_2,
        },
      ],
    });

    expect(fromConfig.tokens[0].tokenType).to.equal(TokenType.collateralOft);
    expect(fromConfig.tokens[1].tokenType).to.equal(TokenType.collateralOft);
  });

  it('Finds tokens', () => {
    expect(
      warpCore.findToken(test1.name, evmHypNative.addressOrDenom),
    ).to.be.instanceOf(Token);
    expect(
      warpCore.findToken(
        testSealevelChain.name,
        sealevelHypSynthetic.addressOrDenom,
      ),
    ).to.be.instanceOf(Token);
    expect(
      warpCore.findToken(testCosmosChain.name, cw20.addressOrDenom),
    ).to.be.instanceOf(Token);
    expect(warpCore.findToken(test1.name, sealevelHypSynthetic.addressOrDenom))
      .to.be.null;
  });

  it('Gets transfer gas quote', async () => {
    const stubs = warpCore.tokens.map((t) =>
      sinon.stub(t, 'getHypAdapter').returns({
        quoteTransferRemoteGas: () =>
          Promise.resolve({
            igpQuote: MOCK_INTERCHAIN_QUOTE,
            tokenFeeQuote: MOCK_INTERCHAIN_QUOTE,
          }),
        isApproveRequired: () => Promise.resolve(false),
        populateTransferRemoteTx: () => Promise.resolve({}),
        isRevokeApprovalRequired: () => Promise.resolve(false),
      } as any),
    );

    const testQuote = async (
      token: Token,
      destination: ChainName,
      standard: TokenStandard,
      interchainQuote: InterchainGasQuote = {
        igpQuote: MOCK_INTERCHAIN_QUOTE,
        tokenFeeQuote: MOCK_INTERCHAIN_QUOTE,
      },
    ) => {
      const tokenAmount = new TokenAmount(0, token);
      const result = await warpCore.estimateTransferRemoteFees({
        originTokenAmount: tokenAmount,
        destination,
        sender: MOCK_ADDRESS,
        recipient: MOCK_ADDRESS,
      });
      expect(
        result.localQuote.token.standard,
        `token local standard check for ${token.chainName} to ${destination}`,
      ).equals(standard);
      expect(
        result.localQuote.amount,
        `token local amount check for ${token.chainName} to ${destination}`,
      ).to.equal(MOCK_LOCAL_QUOTE.fee);
      expect(
        result.interchainQuote.token.standard,
        `token interchain standard check for ${token.chainName} to ${destination}`,
      ).equals(standard);
      expect(
        result.interchainQuote.amount,
        `token interchain amount check for ${token.chainName} to ${destination}`,
      ).to.equal(interchainQuote.igpQuote.amount);
      expect(
        result.tokenFeeQuote?.amount,
        `token fee amount check for ${token.chainName} to ${destination}`,
      ).to.equal(interchainQuote.tokenFeeQuote?.amount);
    };

    await testQuote(evmHypNative, test1.name, TokenStandard.EvmNative);
    await testQuote(
      evmHypNative,
      testCosmosChain.name,
      TokenStandard.EvmNative,
    );
    await testQuote(
      evmHypNative,
      testSealevelChain.name,
      TokenStandard.EvmNative,
    );
    await testQuote(evmHypSynthetic, test2.name, TokenStandard.EvmNative);
    await testQuote(
      sealevelHypSynthetic,
      test2.name,
      TokenStandard.SealevelNative,
    );
    await testQuote(cosmosIbc, test1.name, TokenStandard.CosmosNative);
    // Note, this route uses an igp quote const config
    await testQuote(cwHypCollateral, test2.name, TokenStandard.CosmosNative, {
      igpQuote: { amount: 1n, addressOrDenom: 'atom' },
    });

    stubs.forEach((s) => s.restore());
  });

  it('Checks for destination collateral', async () => {
    const stubs = warpCore.tokens.map((t) =>
      sinon.stub(t, 'getHypAdapter').returns({
        getBalance: () => Promise.resolve(MOCK_BALANCE),
        getBridgedSupply: () => Promise.resolve(MOCK_BALANCE),
        isRevokeApprovalRequired: () => Promise.resolve(false),
      } as any),
    );

    const testCollateral = async (
      token: Token,
      destination: ChainName,
      expectedBigResult: boolean,
    ) => {
      const smallResult = await warpCore.isDestinationCollateralSufficient({
        originTokenAmount: token.amount(TRANSFER_AMOUNT),
        destination,
      });
      expect(
        smallResult,
        `small collateral check for ${token.chainName} to ${destination}`,
      ).to.be.true;
      const bigResult = await warpCore.isDestinationCollateralSufficient({
        originTokenAmount: token.amount(BIG_TRANSFER_AMOUNT),
        destination,
      });
      expect(
        bigResult,
        `big collateral check for ${token.chainName} to ${destination}`,
      ).to.equal(expectedBigResult);
    };

    await testCollateral(evmHypNative, test2.name, true);
    await testCollateral(evmHypNative, testCosmosChain.name, false);
    await testCollateral(evmHypNative, testSealevelChain.name, true);
    await testCollateral(cwHypCollateral, test1.name, false);
    await testCollateral(evmHypXERC20, testVSXERC20.name, true);
    await testCollateral(evmHypVSXERC20, testXERC20.name, true);
    await testCollateral(evmHypXERC20Lockbox, testXERC20.name, true);
    await testCollateral(evmHypNative, testXERC20Lockbox.name, false);

    stubs.forEach((s) => s.restore());
  });

  [TokenType.collateralCctp, TokenType.collateralOft].forEach((tokenType) => {
    it(`Skips destination collateral checks for ${tokenType}`, async () => {
      const originToken = new Token({
        chainName: test1.name,
        standard: TokenStandard.EvmHypCollateral,
        tokenType,
        decimals: 6,
        symbol: 'USDC',
        name: 'USD Coin',
        addressOrDenom: MOCK_ADDRESS,
        collateralAddressOrDenom: MOCK_ADDRESS,
        connections: [],
      });
      const destinationToken = new Token({
        chainName: test2.name,
        standard: TokenStandard.EvmHypCollateral,
        tokenType,
        decimals: 6,
        symbol: 'USDC',
        name: 'USD Coin',
        addressOrDenom: MOCK_ADDRESS_2,
        collateralAddressOrDenom: MOCK_ADDRESS_2,
        connections: [],
      });
      originToken.addConnection({ token: destinationToken });
      const protocolBackedWarpCore = new WarpCore(multiProvider, [
        originToken,
        destinationToken,
      ]);
      const destinationAdapterStub = sinon
        .stub(destinationToken, 'getAdapter')
        .throws(new Error('destination collateral should not be read'));
      const destinationHypAdapterStub = sinon
        .stub(destinationToken, 'getHypAdapter')
        .throws(new Error('destination collateral should not be read'));

      const result =
        await protocolBackedWarpCore.isDestinationCollateralSufficient({
          originTokenAmount: originToken.amount(BIG_TRANSFER_AMOUNT),
          destination: test2.name,
        });

      expect(result).to.be.true;
      sinon.assert.notCalled(destinationAdapterStub);
      sinon.assert.notCalled(destinationHypAdapterStub);
    });
  });

  it('Checks destination collateral for non-exempt collateral token types', async () => {
    const originToken = new Token({
      chainName: test1.name,
      standard: TokenStandard.EvmHypCollateral,
      tokenType: TokenType.collateral,
      decimals: 6,
      symbol: 'USDC',
      name: 'USD Coin',
      addressOrDenom: MOCK_ADDRESS,
      collateralAddressOrDenom: MOCK_ADDRESS,
      connections: [],
    });
    const destinationToken = new Token({
      chainName: test2.name,
      standard: TokenStandard.EvmHypCollateral,
      tokenType: TokenType.collateral,
      decimals: 6,
      symbol: 'USDC',
      name: 'USD Coin',
      addressOrDenom: MOCK_ADDRESS_2,
      collateralAddressOrDenom: MOCK_ADDRESS_2,
      connections: [],
    });
    originToken.addConnection({ token: destinationToken });
    const collateralWarpCore = new WarpCore(multiProvider, [
      originToken,
      destinationToken,
    ]);
    const getBalanceStub = sinon.stub().resolves(MOCK_BALANCE);
    const destinationAdapterStub = sinon
      .stub(destinationToken, 'getAdapter')
      .returns({
        getBalance: getBalanceStub,
      } as any);
    const destinationHypAdapterStub = sinon
      .stub(destinationToken, 'getHypAdapter')
      .throws(new Error('destination hyp adapter should not be read'));

    const result = await collateralWarpCore.isDestinationCollateralSufficient({
      originTokenAmount: originToken.amount(BIG_TRANSFER_AMOUNT),
      destination: test2.name,
    });

    expect(result).to.be.false;
    sinon.assert.calledOnce(destinationAdapterStub);
    sinon.assert.calledOnceWithExactly(getBalanceStub, MOCK_ADDRESS_2);
    sinon.assert.notCalled(destinationHypAdapterStub);
  });

  it('Checks for destination collateral with scaling factors', async () => {
    const stubs = warpCore.tokens.map((t) =>
      sinon.stub(t, 'getHypAdapter').returns({
        getBalance: () => Promise.resolve(10n),
        getBridgedSupply: () => Promise.resolve(10n),
        isRevokeApprovalRequired: () => Promise.resolve(false),
      } as any),
    );

    const testCollateral = async (
      token: Token,
      destination: ChainName,
      amount: bigint,
      expectedResult: boolean,
    ) => {
      const result = await warpCore.isDestinationCollateralSufficient({
        originTokenAmount: token.amount(amount),
        destination,
      });

      expect(
        result,
        `collateral check for ${token.chainName} to ${destination}`,
      ).to.equal(expectedResult);
    };

    const originalScale1 = evmHypNativeScale1.scale;
    const originalScale2 = evmHypNativeScale2.scale;

    try {
      await testCollateral(evmHypNativeScale1, testScale2.name, 10n, false);
      await testCollateral(evmHypNativeScale1, testScale2.name, 1n, true);
      await testCollateral(evmHypNativeScale2, testScale1.name, 10n, true);
      await testCollateral(evmHypNativeScale2, testScale1.name, 100n, true);
      await testCollateral(evmHypNativeScale2, testScale1.name, 101n, false);

      evmHypNativeScale1.scale = { numerator: 100n, denominator: 10n };
      evmHypNativeScale2.scale = { numerator: 10n, denominator: 10n };

      await testCollateral(evmHypNativeScale1, testScale2.name, 10n, false);
      await testCollateral(evmHypNativeScale1, testScale2.name, 1n, true);
      await testCollateral(evmHypNativeScale2, testScale1.name, 10n, true);
      await testCollateral(evmHypNativeScale2, testScale1.name, 100n, true);
      await testCollateral(evmHypNativeScale2, testScale1.name, 101n, false);
    } finally {
      evmHypNativeScale1.scale = originalScale1;
      evmHypNativeScale2.scale = originalScale2;
      stubs.forEach((s) => s.restore());
    }
  });

  it('Preserves decimals fallback for mixed-decimal routes missing scale', async () => {
    const originToken = new Token({
      chainName: test1.name,
      standard: TokenStandard.EvmHypCollateral,
      addressOrDenom: zeroAddress,
      decimals: 18,
      symbol: 'TEST',
      name: 'Test Token',
      connections: [],
    });
    const destinationToken = new Token({
      chainName: test2.name,
      standard: TokenStandard.EvmHypCollateral,
      addressOrDenom: zeroAddress,
      decimals: 6,
      symbol: 'TEST',
      name: 'Test Token',
      connections: [],
    });
    originToken.connections!.push({ token: destinationToken });
    const mixedDecimalWarpCore = new WarpCore(multiProvider, [
      originToken,
      destinationToken,
    ]);
    const originStub = sinon.stub(originToken, 'getHypAdapter').returns({
      getBalance: () => Promise.resolve(1_000_000n),
      getBridgedSupply: () => Promise.resolve(1_000_000n),
    } as any);
    const destinationStub = sinon
      .stub(destinationToken, 'getHypAdapter')
      .returns({
        getBalance: () => Promise.resolve(1_000_000n),
        getBridgedSupply: () => Promise.resolve(1_000_000n),
      } as any);

    try {
      expect(
        await mixedDecimalWarpCore.isDestinationCollateralSufficient({
          originTokenAmount: originToken.amount(1_000_000_000_000_000_000n),
          destination: test2.name,
        }),
      ).to.be.true;
      expect(
        await mixedDecimalWarpCore.isDestinationCollateralSufficient({
          originTokenAmount: originToken.amount(1_000_000_000_000_000_001n),
          destination: test2.name,
        }),
      ).to.be.false;
    } finally {
      originStub.restore();
      destinationStub.restore();
    }
  });

  it('Uses message-space collateral checks when one side has rational scale and the other uses implicit identity', async () => {
    const originToken = new Token({
      chainName: test1.name,
      standard: TokenStandard.EvmHypCollateral,
      addressOrDenom: zeroAddress,
      decimals: 18,
      scale: { numerator: 2, denominator: 1_000_000_000_000 },
      symbol: 'TEST',
      name: 'Test Token',
      connections: [],
    });
    const destinationToken = new Token({
      chainName: test2.name,
      standard: TokenStandard.EvmHypCollateral,
      addressOrDenom: zeroAddress,
      decimals: 6,
      symbol: 'TEST',
      name: 'Test Token',
      connections: [],
    });
    originToken.connections!.push({ token: destinationToken });
    const scaledWarpCore = new WarpCore(multiProvider, [
      originToken,
      destinationToken,
    ]);
    const originStub = sinon.stub(originToken, 'getHypAdapter').returns({
      getBalance: () => Promise.resolve(1_000_000n),
      getBridgedSupply: () => Promise.resolve(1_000_000n),
    } as any);
    const destinationStub = sinon
      .stub(destinationToken, 'getHypAdapter')
      .returns({
        getBalance: () => Promise.resolve(1_000_000n),
        getBridgedSupply: () => Promise.resolve(1_000_000n),
      } as any);

    try {
      expect(
        await scaledWarpCore.isDestinationCollateralSufficient({
          originTokenAmount: originToken.amount(500_000_000_000_000_000n),
          destination: test2.name,
        }),
      ).to.be.true;
      expect(
        await scaledWarpCore.isDestinationCollateralSufficient({
          originTokenAmount: originToken.amount(750_000_000_000_000_000n),
          destination: test2.name,
        }),
      ).to.be.false;
    } finally {
      originStub.restore();
      destinationStub.restore();
    }
  });

  it('Uses message-space collateral checks when destination has scale and origin uses implicit identity', async () => {
    // Reverse of the previous test: origin is the "simple" 6-dec side,
    // destination is 18-dec with a rational scale.
    const originToken = new Token({
      chainName: test1.name,
      standard: TokenStandard.EvmHypCollateral,
      addressOrDenom: zeroAddress,
      decimals: 6,
      symbol: 'TEST',
      name: 'Test Token',
      connections: [],
    });
    const destinationToken = new Token({
      chainName: test2.name,
      standard: TokenStandard.EvmHypCollateral,
      addressOrDenom: zeroAddress,
      decimals: 18,
      scale: { numerator: 2, denominator: 1_000_000_000_000 },
      symbol: 'TEST',
      name: 'Test Token',
      connections: [],
    });
    originToken.connections!.push({ token: destinationToken });
    const scaledWarpCore = new WarpCore(multiProvider, [
      originToken,
      destinationToken,
    ]);
    // dest has 1_000_000 local units; scale {2, 1e12} → message = 1_000_000 * 2 / 1e12 = 0
    // So even a small origin amount should be insufficient.
    const originStub = sinon.stub(originToken, 'getHypAdapter').returns({
      getBalance: () => Promise.resolve(1_000_000n),
      getBridgedSupply: () => Promise.resolve(1_000_000n),
    } as any);
    const destinationStub = sinon
      .stub(destinationToken, 'getHypAdapter')
      .returns({
        getBalance: () => Promise.resolve(1_000_000n),
        getBridgedSupply: () => Promise.resolve(1_000_000n),
      } as any);

    try {
      // origin 1_000_000 (6-dec, identity scale) → message = 1_000_000
      // dest 1_000_000 (18-dec, scale 2/1e12) → message = 0 (floor)
      expect(
        await scaledWarpCore.isDestinationCollateralSufficient({
          originTokenAmount: originToken.amount(1n),
          destination: test2.name,
        }),
      ).to.be.false;

      // Give dest enough balance: 500_000_000_000_000_000 * 2 / 1e12 = 1_000_000
      destinationStub.restore();
      const destinationStub2 = sinon
        .stub(destinationToken, 'getHypAdapter')
        .returns({
          getBalance: () => Promise.resolve(500_000_000_000_000_000n),
          getBridgedSupply: () => Promise.resolve(500_000_000_000_000_000n),
        } as any);

      expect(
        await scaledWarpCore.isDestinationCollateralSufficient({
          originTokenAmount: originToken.amount(1_000_000n),
          destination: test2.name,
        }),
      ).to.be.true;

      destinationStub2.restore();
    } finally {
      originStub.restore();
    }
  });

  it('Uses message-space collateral checks when both tokens have non-trivial scale and different decimals', async () => {
    // Production-realistic: origin 18-dec with scale-down {1, 1e12},
    // dest 6-dec with scale-up {2, 1}.
    // origin message amount = localAmount * 1 / 1e12
    // dest message amount = localAmount * 2 / 1
    const originToken = new Token({
      chainName: test1.name,
      standard: TokenStandard.EvmHypCollateral,
      addressOrDenom: zeroAddress,
      decimals: 18,
      scale: { numerator: 1, denominator: 1_000_000_000_000 },
      symbol: 'TEST',
      name: 'Test Token',
      connections: [],
    });
    const destinationToken = new Token({
      chainName: test2.name,
      standard: TokenStandard.EvmHypCollateral,
      addressOrDenom: zeroAddress,
      decimals: 6,
      scale: { numerator: 2, denominator: 1 },
      symbol: 'TEST',
      name: 'Test Token',
      connections: [],
    });
    originToken.connections!.push({ token: destinationToken });
    const scaledWarpCore = new WarpCore(multiProvider, [
      originToken,
      destinationToken,
    ]);
    const originStub = sinon.stub(originToken, 'getHypAdapter').returns({
      getBalance: () => Promise.resolve(1_000_000n),
      getBridgedSupply: () => Promise.resolve(1_000_000n),
    } as any);
    // dest balance 500_000: message = 500_000 * 2 = 1_000_000
    const destinationStub = sinon
      .stub(destinationToken, 'getHypAdapter')
      .returns({
        getBalance: () => Promise.resolve(500_000n),
        getBridgedSupply: () => Promise.resolve(500_000n),
      } as any);

    try {
      // origin 1_000_000_000_000_000_000 (1 token in 18-dec)
      // → message = 1e18 * 1 / 1e12 = 1_000_000
      // dest message = 500_000 * 2 = 1_000_000 → sufficient
      expect(
        await scaledWarpCore.isDestinationCollateralSufficient({
          originTokenAmount: originToken.amount(1_000_000_000_000_000_000n),
          destination: test2.name,
        }),
      ).to.be.true;

      // origin 2e18 → message = 2_000_000
      // dest message = 1_000_000 → insufficient
      expect(
        await scaledWarpCore.isDestinationCollateralSufficient({
          originTokenAmount: originToken.amount(2_000_000_000_000_000_000n),
          destination: test2.name,
        }),
      ).to.be.false;
    } finally {
      originStub.restore();
      destinationStub.restore();
    }
  });

  it('Validates transfers', async () => {
    const balanceStubs = warpCore.tokens.map((t) =>
      sinon.stub(t, 'getBalance').resolves({ amount: MOCK_BALANCE } as any),
    );
    const minimumTransferAmount = 10n;
    const quoteStubs = warpCore.tokens.map((t) =>
      sinon.stub(t, 'getHypAdapter').returns({
        quoteTransferRemoteGas: () =>
          Promise.resolve({ igpQuote: MOCK_INTERCHAIN_QUOTE }),
        isApproveRequired: () => Promise.resolve(false),
        populateTransferRemoteTx: () => Promise.resolve({}),
        getMinimumTransferAmount: () => Promise.resolve(minimumTransferAmount),
        getBalance: () => Promise.resolve(MOCK_BALANCE),
        getBridgedSupply: () => Promise.resolve(MOCK_BALANCE),
        getMintLimit: () => Promise.resolve(MEDIUM_MOCK_BALANCE),
        getMintMaxLimit: () => Promise.resolve(MEDIUM_MOCK_BALANCE),
        isRevokeApprovalRequired: () => Promise.resolve(false),
      } as any),
    );

    // Recipient differs from sender so a dropped `recipient` in
    // validateTokenBalances -> getLocalTransferFeeAmount is observable.
    const localFeeSpy = sinon.spy(warpCore, 'getLocalTransferFeeAmount');
    try {
      const validResult = await warpCore.validateTransfer({
        originTokenAmount: evmHypNative.amount(TRANSFER_AMOUNT),
        destination: test2.name,
        recipient: MOCK_ADDRESS_2,
        sender: MOCK_ADDRESS,
      });
      expect(validResult).to.be.null;
      sinon.assert.calledOnce(localFeeSpy);
      expect(localFeeSpy.firstCall.args[0].recipient).to.equal(MOCK_ADDRESS_2);
    } finally {
      localFeeSpy.restore();
    }

    const invalidChain = await warpCore.validateTransfer({
      originTokenAmount: evmHypNative.amount(TRANSFER_AMOUNT),
      destination: 'fakechain',
      recipient: MOCK_ADDRESS,
      sender: MOCK_ADDRESS,
    });
    expect(Object.keys(invalidChain || {})[0]).to.equal('destination');

    const invalidRecipient = await warpCore.validateTransfer({
      originTokenAmount: evmHypNative.amount(TRANSFER_AMOUNT),
      destination: testCosmosChain.name,
      recipient: MOCK_ADDRESS,
      sender: MOCK_ADDRESS,
    });
    expect(Object.keys(invalidRecipient || {})[0]).to.equal('recipient');

    const invalidAmount = await warpCore.validateTransfer({
      originTokenAmount: evmHypNative.amount(-10),
      destination: test2.name,
      recipient: MOCK_ADDRESS,
      sender: MOCK_ADDRESS,
    });
    expect(Object.keys(invalidAmount || {})[0]).to.equal('amount');

    const insufficientAmount = await warpCore.validateTransfer({
      originTokenAmount: evmHypNative.amount(minimumTransferAmount - 1n),
      destination: test2.name,
      recipient: MOCK_ADDRESS,
      sender: MOCK_ADDRESS,
    });
    expect(Object.keys(insufficientAmount || {})[0]).to.equal('amount');

    const insufficientBalance = await warpCore.validateTransfer({
      originTokenAmount: evmHypNative.amount(BIG_TRANSFER_AMOUNT),
      destination: test2.name,
      recipient: MOCK_ADDRESS,
      sender: MOCK_ADDRESS,
    });
    expect(Object.keys(insufficientBalance || {})[0]).to.equal('amount');

    const validXERC20TokenResult = await warpCore.validateTransfer({
      originTokenAmount: evmHypNative.amount(TRANSFER_AMOUNT),
      destination: testXERC20.name,
      recipient: MOCK_ADDRESS,
      sender: MOCK_ADDRESS,
    });
    expect(validXERC20TokenResult).to.be.null;

    const invalidRateLimit = await warpCore.validateTransfer({
      originTokenAmount: evmHypNative.amount(BIG_TRANSFER_AMOUNT),
      destination: testXERC20.name,
      recipient: MOCK_ADDRESS,
      sender: MOCK_ADDRESS,
    });
    expect(Object.values(invalidRateLimit || {})[0]).to.equal(
      'Rate limit exceeded on destination',
    );

    const invalidXERC20LockboxTokenRateLimit = await warpCore.validateTransfer({
      originTokenAmount: evmHypXERC20.amount(BIG_TRANSFER_AMOUNT),
      destination: testXERC20Lockbox.name,
      recipient: MOCK_ADDRESS,
      sender: MOCK_ADDRESS,
    });
    expect(Object.values(invalidXERC20LockboxTokenRateLimit || {})[0]).to.equal(
      'Rate limit exceeded on destination',
    );

    const invalidCollateralFiatTokenRateLimit = await warpCore.validateTransfer(
      {
        originTokenAmount: evmHypNative.amount(BIG_TRANSFER_AMOUNT),
        destination: evmHypCollateralFiat.chainName,
        recipient: MOCK_ADDRESS,
        sender: MOCK_ADDRESS,
      },
    );
    expect(
      Object.values(invalidCollateralFiatTokenRateLimit || {})[0],
    ).to.equal('Rate limit exceeded on destination');

    const invalidCollateralXERC20LockboxToken = await warpCore.validateTransfer(
      {
        originTokenAmount: evmHypXERC20.amount(MEDIUM_TRANSFER_AMOUNT),
        destination: testXERC20Lockbox.name,
        recipient: MOCK_ADDRESS,
        sender: MOCK_ADDRESS,
      },
    );
    expect(
      Object.values(invalidCollateralXERC20LockboxToken || {})[0],
    ).to.equal('Insufficient collateral on destination');

    balanceStubs.forEach((s) => {
      s.restore();
    });
    quoteStubs.forEach((s) => {
      s.restore();
    });
  });

  it('Quotes the interchain transfer fee once during an xERC20 validateTransfer', async () => {
    // A single shared quote stub across every token adapter. Asserting it fires
    // exactly once proves validateTransfer hoists the interchain fee quote and
    // reuses it across the origin burn-limit and token-balance checks instead
    // of quoting twice.
    // Quote the IGP fee in the origin xERC20 asset (via its addressOrDenom) so
    // the interchain-fee balance check reuses the sender balance rather than
    // looking up a native token that isn't part of the stubbed token set.
    const quoteTransferRemoteGas = sinon.stub().resolves({
      igpQuote: {
        amount: MOCK_INTERCHAIN_QUOTE.amount,
        addressOrDenom: evmHypXERC20.addressOrDenom,
      },
    });
    const minimumTransferAmount = 10n;

    warpCore.tokens.forEach((t) => {
      sinon.stub(t, 'getBalance').resolves(t.amount(MOCK_BALANCE));
      sinon.stub(t, 'getHypAdapter').returns(
        asHypAdapter({
          quoteTransferRemoteGas,
          isApproveRequired: () => Promise.resolve(false),
          populateTransferRemoteTx: () => Promise.resolve({}),
          getMinimumTransferAmount: () =>
            Promise.resolve(minimumTransferAmount),
          getBalance: () => Promise.resolve(MOCK_BALANCE),
          getBridgedSupply: () => Promise.resolve(MOCK_BALANCE),
          getMintLimit: () => Promise.resolve(MEDIUM_MOCK_BALANCE),
          getMintMaxLimit: () => Promise.resolve(MEDIUM_MOCK_BALANCE),
          isRevokeApprovalRequired: () => Promise.resolve(false),
        }),
      );
      // validateOriginCollateral reads the burn limit via getAdapter (not the
      // Hyp adapter). Keep it well above the transfer so the xERC20 origin path
      // passes and execution reaches validateTokenBalances.
      sinon.stub(t, 'getAdapter').returns(
        asTokenAdapter({
          getBurnLimit: () => Promise.resolve(BIG_TRANSFER_AMOUNT),
          getMinimumTransferAmount: () =>
            Promise.resolve(minimumTransferAmount),
          getBalance: () => Promise.resolve(MOCK_BALANCE),
          isApproveRequired: () => Promise.resolve(false),
        }),
      );
    });

    const result = await warpCore.validateTransfer({
      originTokenAmount: evmHypXERC20.amount(TRANSFER_AMOUNT),
      destination: test1.name,
      recipient: MOCK_ADDRESS,
      sender: MOCK_ADDRESS,
    });

    expect(result).to.be.null;
    sinon.assert.calledOnce(quoteTransferRemoteGas);
  });

  it('Validates Tron destination rate limits', async () => {
    const standards = [
      TokenStandard.TronHypXERC20,
      TokenStandard.TronHypXERC20Lockbox,
      TokenStandard.TronHypVSXERC20,
      TokenStandard.TronHypVSXERC20Lockbox,
      TokenStandard.TronHypCollateralFiat,
    ];

    for (const standard of standards) {
      const originToken = new Token({
        chainName: test1.name,
        standard: TokenStandard.EvmHypNative,
        addressOrDenom: MOCK_ADDRESS,
        decimals: 18,
        symbol: 'TEST',
        name: 'Test Token',
        connections: [],
      });
      const destinationToken = new Token({
        chainName: test2.name,
        standard,
        addressOrDenom: MOCK_ADDRESS_2,
        collateralAddressOrDenom: MOCK_ADDRESS_2,
        decimals: 18,
        symbol: 'TEST',
        name: 'Test Token',
        connections: [],
      });
      originToken.addConnection({ token: destinationToken });

      const getMintLimit = sinon.stub().resolves(80n);
      const getMintMaxLimit = sinon.stub().resolves(100n);
      sinon.stub(destinationToken, 'getAdapter').returns(
        asTokenAdapter({
          getMintLimit,
          getMintMaxLimit,
        }),
      );

      const tronWarpCore = new TestWarpCore(multiProvider, [
        originToken,
        destinationToken,
      ]);
      const isVSXERC20 =
        standard === TokenStandard.TronHypVSXERC20 ||
        standard === TokenStandard.TronHypVSXERC20Lockbox;
      const expectedLimit = isVSXERC20 ? 50n : 80n;

      expect(
        await tronWarpCore.runValidateDestinationRateLimit(
          originToken.amount(expectedLimit),
          test2.name,
        ),
      ).to.be.null;
      expect(
        await tronWarpCore.runValidateDestinationRateLimit(
          originToken.amount(expectedLimit + 1n),
          test2.name,
        ),
      ).to.deep.equal({ amount: 'Rate limit exceeded on destination' });
      sinon.assert.calledTwice(getMintLimit);
      if (isVSXERC20) sinon.assert.calledTwice(getMintMaxLimit);
      else sinon.assert.notCalled(getMintMaxLimit);
    }
  });

  it('Validates scaled destination rate limits in message space', async () => {
    // decimals are equal on both sides so decimal-only conversion is a no-op;
    // this isolates the scale term and proves the check compares message amounts
    // (amount * originScale vs mintLimit * destScale) rather than raw local units.
    interface ScaleCase {
      name: string;
      originStandard: TokenStandard;
      destStandard: TokenStandard;
      originScale: number;
      destScale: number;
      mintLimit: bigint;
      // Present only for VS routes, where the effective limit is clamped to
      // bufferCap / 2 before the comparison.
      bufferCap?: bigint;
      amount: bigint;
      expectSufficient: boolean;
    }

    const cases: ScaleCase[] = [
      // xERC20 origin→dest: effective limit 80, origin scale 4 → dest scale 1.
      // decimal-only would compare 80 >= 30 and wrongly approve; message space
      // compares 30*4=120 vs 80*1=80 and correctly rejects.
      {
        name: 'xERC20 origin→dest rejects amount decimal-only would approve',
        originStandard: TokenStandard.TronHypXERC20,
        destStandard: TokenStandard.TronHypXERC20,
        originScale: 4,
        destScale: 1,
        mintLimit: 80n,
        amount: 30n,
        expectSufficient: false,
      },
      {
        name: 'xERC20 origin→dest allows scaled within-limit amount',
        originStandard: TokenStandard.TronHypXERC20,
        destStandard: TokenStandard.TronHypXERC20,
        originScale: 4,
        destScale: 1,
        mintLimit: 80n,
        amount: 20n,
        expectSufficient: true,
      },
      // Reverse direction: origin scale 1 → dest scale 4, available in message
      // space is 80*4=320. decimal-only would compare 80 >= 200 and wrongly
      // reject; message space allows 200*1=200 <= 320.
      {
        name: 'xERC20 dest→origin allows amount decimal-only would reject',
        originStandard: TokenStandard.TronHypXERC20,
        destStandard: TokenStandard.TronHypXERC20,
        originScale: 1,
        destScale: 4,
        mintLimit: 80n,
        amount: 200n,
        expectSufficient: true,
      },
      {
        name: 'xERC20 dest→origin rejects true over-limit amount',
        originStandard: TokenStandard.TronHypXERC20,
        destStandard: TokenStandard.TronHypXERC20,
        originScale: 1,
        destScale: 4,
        mintLimit: 80n,
        amount: 400n,
        expectSufficient: false,
      },
      // VS routes clamp the mint limit to bufferCap / 2 (=80) before comparing.
      {
        name: 'VS xERC20 origin→dest rejects amount decimal-only would approve',
        originStandard: TokenStandard.TronHypVSXERC20,
        destStandard: TokenStandard.TronHypVSXERC20,
        originScale: 4,
        destScale: 1,
        mintLimit: 200n,
        bufferCap: 160n,
        amount: 30n,
        expectSufficient: false,
      },
      {
        name: 'VS xERC20 origin→dest allows scaled within-limit amount',
        originStandard: TokenStandard.TronHypVSXERC20,
        destStandard: TokenStandard.TronHypVSXERC20,
        originScale: 4,
        destScale: 1,
        mintLimit: 200n,
        bufferCap: 160n,
        amount: 20n,
        expectSufficient: true,
      },
      {
        name: 'VS xERC20 dest→origin allows amount decimal-only would reject',
        originStandard: TokenStandard.TronHypVSXERC20,
        destStandard: TokenStandard.TronHypVSXERC20,
        originScale: 1,
        destScale: 4,
        mintLimit: 200n,
        bufferCap: 160n,
        amount: 200n,
        expectSufficient: true,
      },
      {
        name: 'VS xERC20 dest→origin rejects true over-limit amount',
        originStandard: TokenStandard.TronHypVSXERC20,
        destStandard: TokenStandard.TronHypVSXERC20,
        originScale: 1,
        destScale: 4,
        mintLimit: 200n,
        bufferCap: 160n,
        amount: 400n,
        expectSufficient: false,
      },
      // A bare Velodrome router, the standard of the ones `warp deploy` writes,
      // is clamped to half of its maximum, 80, below its mint limit of 200.
      {
        name: 'VS xERC20 allows an amount up to half of its maximum',
        originStandard: TokenStandard.EvmHypVSXERC20,
        destStandard: TokenStandard.EvmHypVSXERC20,
        originScale: 1,
        destScale: 1,
        mintLimit: 200n,
        bufferCap: 160n,
        amount: 80n,
        expectSufficient: true,
      },
      {
        name: 'VS xERC20 rejects an amount between half of its maximum and its mint limit',
        originStandard: TokenStandard.EvmHypVSXERC20,
        destStandard: TokenStandard.EvmHypVSXERC20,
        originScale: 1,
        destScale: 1,
        mintLimit: 200n,
        bufferCap: 160n,
        amount: 81n,
        expectSufficient: false,
      },
      // An Aevo router is limited by its mint limit alone, as a Standard one:
      // its maximum does not clamp it as it clamps a Velodrome one.
      {
        name: 'Aevo router that is not authorized rejects any amount',
        originStandard: TokenStandard.EvmHypAevoXERC20,
        destStandard: TokenStandard.EvmHypAevoXERC20,
        originScale: 1,
        destScale: 1,
        mintLimit: 0n,
        amount: 1n,
        expectSufficient: false,
      },
      {
        name: 'Aevo router without a cap accepts the largest amount',
        originStandard: TokenStandard.EvmHypAevoXERC20,
        destStandard: TokenStandard.EvmHypAevoXERC20,
        originScale: 1,
        destScale: 1,
        mintLimit: UIN256_MAX_VALUE,
        amount: 10n ** 30n,
        expectSufficient: true,
      },
      {
        name: 'Aevo router is not clamped to half of its maximum',
        originStandard: TokenStandard.EvmHypAevoXERC20,
        destStandard: TokenStandard.EvmHypAevoXERC20,
        originScale: 1,
        destScale: 1,
        mintLimit: 200n,
        bufferCap: 100n,
        amount: 150n,
        expectSufficient: true,
      },
    ];

    for (const c of cases) {
      const originToken = new Token({
        chainName: test1.name,
        standard: c.originStandard,
        addressOrDenom: MOCK_ADDRESS,
        collateralAddressOrDenom: MOCK_ADDRESS,
        decimals: 18,
        scale: c.originScale,
        symbol: 'TEST',
        name: 'Test Token',
        connections: [],
      });
      const destinationToken = new Token({
        chainName: test2.name,
        standard: c.destStandard,
        addressOrDenom: MOCK_ADDRESS_2,
        collateralAddressOrDenom: MOCK_ADDRESS_2,
        decimals: 18,
        scale: c.destScale,
        symbol: 'TEST',
        name: 'Test Token',
        connections: [],
      });
      originToken.addConnection({ token: destinationToken });

      const getMintLimit = sinon.stub().resolves(c.mintLimit);
      const getMintMaxLimit = sinon.stub().resolves(c.bufferCap ?? 0n);
      sinon.stub(destinationToken, 'getAdapter').returns(
        asTokenAdapter({
          getMintLimit,
          getMintMaxLimit,
        }),
      );

      const tronWarpCore = new TestWarpCore(multiProvider, [
        originToken,
        destinationToken,
      ]);
      const result = await tronWarpCore.runValidateDestinationRateLimit(
        originToken.amount(c.amount),
        test2.name,
      );
      if (c.expectSufficient) {
        expect(result, c.name).to.be.null;
      } else {
        expect(result, c.name).to.deep.equal({
          amount: 'Rate limit exceeded on destination',
        });
      }
    }
  });

  it('Validates Aevo origin burn limits through the xERC20 adapter', async () => {
    interface Case {
      name: string;
      burnLimit: bigint;
      amount: bigint;
      expected: Record<string, string> | null;
    }

    const cases: Case[] = [
      {
        name: 'a router that has minted nothing has nothing to burn',
        burnLimit: 0n,
        amount: 1n,
        expected: { amount: 'Insufficient burn limit on origin' },
      },
      {
        name: 'a router can burn what it has minted',
        burnLimit: 40n,
        amount: 40n,
        expected: null,
      },
      {
        name: 'a router cannot burn more than it has minted',
        burnLimit: 40n,
        amount: 41n,
        expected: { amount: 'Insufficient burn limit on origin' },
      },
    ];

    for (const c of cases) {
      const originToken = new Token({
        chainName: test1.name,
        standard: TokenStandard.EvmHypAevoXERC20,
        addressOrDenom: MOCK_ADDRESS,
        collateralAddressOrDenom: MOCK_ADDRESS,
        decimals: 18,
        symbol: 'TEST',
        name: 'Test Token',
        connections: [],
      });
      sinon.stub(originToken, 'getAdapter').returns(
        asTokenAdapter({
          getBurnLimit: sinon.stub().resolves(c.burnLimit),
        }),
      );
      sinon.stub(originToken, 'getHypAdapter').returns(
        asHypAdapter({
          quoteTransferRemoteGas: sinon
            .stub()
            .resolves({ igpQuote: { amount: 0n } }),
        }),
      );

      const warpCore = new TestWarpCore(multiProvider, [originToken]);

      expect(
        await warpCore.runValidateOriginCollateral(
          originToken.amount(c.amount),
          test2.name,
          MOCK_ADDRESS,
        ),
        c.name,
      ).to.deep.equal(c.expected);
    }
  });

  it('Validates Tron xERC20 origin burn limits including token fee', async () => {
    const standards = [
      TokenStandard.TronHypXERC20,
      TokenStandard.TronHypXERC20Lockbox,
      TokenStandard.TronHypVSXERC20,
      TokenStandard.TronHypVSXERC20Lockbox,
    ];
    const burnLimit = 40n;
    const tokenFee = 5n;

    for (const standard of standards) {
      const originToken = new Token({
        chainName: test1.name,
        standard,
        addressOrDenom: MOCK_ADDRESS,
        collateralAddressOrDenom: MOCK_ADDRESS,
        decimals: 18,
        symbol: 'TEST',
        name: 'Test Token',
        connections: [],
      });

      const getBurnLimit = sinon.stub().resolves(burnLimit);
      sinon.stub(originToken, 'getAdapter').returns(
        asTokenAdapter({
          getBurnLimit,
        }),
      );

      // Token fee is charged in the origin token (same asset being burned), so it
      // must count toward the burn debit.
      const quoteTransferRemoteGas = sinon.stub().resolves({
        igpQuote: { amount: 0n },
        tokenFeeQuote: { amount: tokenFee, addressOrDenom: MOCK_ADDRESS },
      });
      sinon.stub(originToken, 'getHypAdapter').returns(
        asHypAdapter({
          quoteTransferRemoteGas,
        }),
      );

      const tronWarpCore = new TestWarpCore(multiProvider, [originToken]);

      // amount + tokenFee == burnLimit → within limit.
      expect(
        await tronWarpCore.runValidateOriginCollateral(
          originToken.amount(burnLimit - tokenFee),
          test2.name,
          MOCK_ADDRESS,
        ),
        standard,
      ).to.be.null;

      // amount alone is within the burn limit, but amount + tokenFee exceeds it.
      // Without fee-inclusive accounting this would wrongly pass.
      expect(
        await tronWarpCore.runValidateOriginCollateral(
          originToken.amount(burnLimit - tokenFee + 1n),
          test2.name,
          MOCK_ADDRESS,
        ),
        standard,
      ).to.deep.equal({ amount: 'Insufficient burn limit on origin' });

      sinon.assert.calledTwice(getBurnLimit);
      sinon.assert.calledTwice(quoteTransferRemoteGas);
    }
  });

  it('Validates destination token routing', async () => {
    const balanceStubs = warpCore.tokens.map((t) =>
      sinon.stub(t, 'getBalance').resolves({ amount: MOCK_BALANCE } as any),
    );
    const minimumTransferAmount = 10n;
    const quoteStubs = warpCore.tokens.map((t) =>
      sinon.stub(t, 'getHypAdapter').returns({
        quoteTransferRemoteGas: () =>
          Promise.resolve({ igpQuote: MOCK_INTERCHAIN_QUOTE }),
        isApproveRequired: () => Promise.resolve(false),
        populateTransferRemoteTx: () => Promise.resolve({}),
        getMinimumTransferAmount: () => Promise.resolve(minimumTransferAmount),
        getBalance: () => Promise.resolve(MOCK_BALANCE),
        getBridgedSupply: () => Promise.resolve(MOCK_BALANCE),
        getMintLimit: () => Promise.resolve(MEDIUM_MOCK_BALANCE),
        getMintMaxLimit: () => Promise.resolve(MEDIUM_MOCK_BALANCE),
        isRevokeApprovalRequired: () => Promise.resolve(false),
      } as any),
    );

    const invalidDestinationToken = await warpCore.validateTransfer({
      originTokenAmount: evmHypNative.amount(TRANSFER_AMOUNT),
      destination: test2.name,
      recipient: MOCK_ADDRESS,
      sender: MOCK_ADDRESS,
      destinationToken: evmHypCollateralFiat,
    });
    expect(Object.values(invalidDestinationToken || {})[0]).to.equal(
      `Destination token chain mismatch for ${test2.name}`,
    );

    const validDestinationToken = await warpCore.validateTransfer({
      originTokenAmount: evmHypNative.amount(TRANSFER_AMOUNT),
      destination: test2.name,
      recipient: MOCK_ADDRESS,
      sender: MOCK_ADDRESS,
      destinationToken: evmHypSynthetic,
    });
    expect(validDestinationToken).to.be.null;

    balanceStubs.forEach((s) => {
      s.restore();
    });
    quoteStubs.forEach((s) => {
      s.restore();
    });
  });

  it('Requires explicit destination token for ambiguous routes', async () => {
    const ambiguousConfig = yamlParse(
      fs.readFileSync('./src/warp/test-warp-core-config.yaml', 'utf-8'),
    );
    const extraTest2Address = '0x9876543210987654321098765432109876543219';

    const test1Token = ambiguousConfig.tokens.find(
      (token: any) =>
        token.chainName === test1.name &&
        token.addressOrDenom === evmHypNative.addressOrDenom,
    );
    test1Token.connections.push({
      token: `ethereum|${test2.name}|${extraTest2Address}`,
    });
    ambiguousConfig.tokens.push({
      chainName: test2.name,
      standard: TokenStandard.EvmHypSynthetic,
      decimals: 18,
      symbol: 'ETH2',
      name: 'Ether 2',
      addressOrDenom: extraTest2Address,
      connections: [
        {
          token: `ethereum|${test1.name}|${evmHypNative.addressOrDenom}`,
        },
      ],
    });

    const ambiguousWarpCore = WarpCore.FromConfig(
      multiProvider,
      ambiguousConfig,
    );
    const ambiguousOrigin = ambiguousWarpCore.findToken(
      test1.name,
      evmHypNative.addressOrDenom,
    );
    const extraDestination = ambiguousWarpCore.findToken(
      test2.name,
      extraTest2Address,
    );
    expect(ambiguousOrigin).to.not.be.null;
    expect(extraDestination).to.not.be.null;

    const balanceStubs = ambiguousWarpCore.tokens.map((t) =>
      sinon.stub(t, 'getBalance').resolves({ amount: MOCK_BALANCE } as any),
    );
    const minimumTransferAmount = 10n;
    const quoteStubs = ambiguousWarpCore.tokens.map((t) =>
      sinon.stub(t, 'getHypAdapter').returns({
        quoteTransferRemoteGas: () =>
          Promise.resolve({ igpQuote: MOCK_INTERCHAIN_QUOTE }),
        isApproveRequired: () => Promise.resolve(false),
        populateTransferRemoteTx: () => Promise.resolve({}),
        getMinimumTransferAmount: () => Promise.resolve(minimumTransferAmount),
        getBalance: () => Promise.resolve(MOCK_BALANCE),
        getBridgedSupply: () => Promise.resolve(MOCK_BALANCE),
        getMintLimit: () => Promise.resolve(MEDIUM_MOCK_BALANCE),
        getMintMaxLimit: () => Promise.resolve(MEDIUM_MOCK_BALANCE),
        isRevokeApprovalRequired: () => Promise.resolve(false),
      } as any),
    );

    const ambiguousValidation = await ambiguousWarpCore.validateTransfer({
      originTokenAmount: ambiguousOrigin!.amount(TRANSFER_AMOUNT),
      destination: test2.name,
      recipient: MOCK_ADDRESS,
      sender: MOCK_ADDRESS,
    });
    expect(Object.values(ambiguousValidation || {})[0]).to.equal(
      `Ambiguous route to ${test2.name}; specify destination token`,
    );

    const explicitValidation = await ambiguousWarpCore.validateTransfer({
      originTokenAmount: ambiguousOrigin!.amount(TRANSFER_AMOUNT),
      destination: test2.name,
      recipient: MOCK_ADDRESS,
      sender: MOCK_ADDRESS,
      destinationToken: extraDestination!,
    });
    expect(explicitValidation).to.be.null;

    balanceStubs.forEach((s) => s.restore());
    quoteStubs.forEach((s) => s.restore());
  });

  it('Includes token fee in CrossCollateralRouter approval debit', async () => {
    const tokenFeeAmount = 123n;
    const originalCollateralAddress = evmHypNative.collateralAddressOrDenom;
    (evmHypNative as any).collateralAddressOrDenom =
      evmHypNative.addressOrDenom;

    const originMultiStub = sinon
      .stub(evmHypNative, 'isCrossCollateralToken')
      .returns(true);
    const destinationMultiStub = sinon
      .stub(evmHypSynthetic, 'isCrossCollateralToken')
      .returns(true);

    const quoteTransferRemoteToGas = sinon.stub().resolves({
      igpQuote: { amount: 1n },
      tokenFeeQuote: {
        addressOrDenom: evmHypNative.addressOrDenom,
        amount: tokenFeeAmount,
      },
    });
    const isApproveRequired = sinon.stub().resolves(true);
    const populateApproveTx = sinon.stub().resolves({});
    const populateTransferRemoteToTx = sinon.stub().resolves({});

    const adapterStub = sinon.stub(evmHypNative, 'getHypAdapter').returns({
      quoteTransferRemoteToGas,
      isApproveRequired,
      populateApproveTx,
      populateTransferRemoteToTx,
      isRevokeApprovalRequired: () => Promise.resolve(false),
    } as any);

    try {
      const result = await warpCore.getTransferRemoteTxs({
        originTokenAmount: evmHypNative.amount(TRANSFER_AMOUNT),
        destination: test2.name,
        sender: MOCK_ADDRESS,
        recipient: MOCK_ADDRESS,
        destinationToken: evmHypSynthetic,
      });

      expect(result.length).to.equal(2);
      sinon.assert.calledWithExactly(
        isApproveRequired,
        MOCK_ADDRESS,
        evmHypNative.addressOrDenom,
        TRANSFER_AMOUNT + tokenFeeAmount,
      );
      sinon.assert.calledWithMatch(populateApproveTx, {
        weiAmountOrId: TRANSFER_AMOUNT + tokenFeeAmount,
        recipient: evmHypNative.addressOrDenom,
      });
    } finally {
      adapterStub.restore();
      originMultiStub.restore();
      destinationMultiStub.restore();
      (evmHypNative as any).collateralAddressOrDenom =
        originalCollateralAddress;
    }
  });

  it('Rejects CrossCollateralRouter transfer tx generation when IGP fee denom is non-native', async () => {
    const originalCollateralAddress = evmHypNative.collateralAddressOrDenom;
    (evmHypNative as any).collateralAddressOrDenom =
      evmHypNative.addressOrDenom;

    const originMultiStub = sinon
      .stub(evmHypNative, 'isCrossCollateralToken')
      .returns(true);
    const destinationMultiStub = sinon
      .stub(evmHypSynthetic, 'isCrossCollateralToken')
      .returns(true);

    const adapterStub = sinon.stub(evmHypNative, 'getHypAdapter').returns({
      quoteTransferRemoteToGas: sinon.stub().resolves({
        igpQuote: {
          amount: 1n,
          addressOrDenom: evmHypNative.addressOrDenom,
        },
        tokenFeeQuote: {
          addressOrDenom: evmHypNative.addressOrDenom,
          amount: 0n,
        },
      }),
      isApproveRequired: sinon.stub().resolves(false),
      isRevokeApprovalRequired: sinon.stub().resolves(false),
      populateTransferRemoteToTx: sinon.stub().resolves({}),
    } as any);

    try {
      let thrown: Error | undefined;
      try {
        await warpCore.getTransferRemoteTxs({
          originTokenAmount: evmHypNative.amount(TRANSFER_AMOUNT),
          destination: test2.name,
          sender: MOCK_ADDRESS,
          recipient: MOCK_ADDRESS,
          destinationToken: evmHypSynthetic,
        });
      } catch (error) {
        thrown = error as Error;
      }

      expect(thrown).to.not.equal(undefined);
      expect(thrown!.message).to.contain(
        'CrossCollateralRouter transferRemoteTo requires native IGP fee',
      );
    } finally {
      adapterStub.restore();
      originMultiStub.restore();
      destinationMultiStub.restore();
      (evmHypNative as any).collateralAddressOrDenom =
        originalCollateralAddress;
    }
  });

  it('Checks destination collateral for CrossCollateralRouter route using explicit destination token', async () => {
    const originMultiStub = sinon
      .stub(evmHypNative, 'isCrossCollateralToken')
      .returns(true);
    const destinationMultiStub = sinon
      .stub(cwHypCollateral, 'isCrossCollateralToken')
      .returns(true);
    const destinationAdapterStub = sinon
      .stub(cwHypCollateral, 'getAdapter')
      .returns({
        getBalance: sinon.stub().resolves(10n),
      } as any);

    try {
      const smallResult = await warpCore.isDestinationCollateralSufficient({
        originTokenAmount: evmHypNative.amount(9n),
        destination: cwHypCollateral.chainName,
        destinationToken: cwHypCollateral,
      });
      expect(smallResult).to.equal(true);

      const bigResult = await warpCore.isDestinationCollateralSufficient({
        originTokenAmount: evmHypNative.amount(11n),
        destination: cwHypCollateral.chainName,
        destinationToken: cwHypCollateral,
      });
      expect(bigResult).to.equal(false);
    } finally {
      destinationAdapterStub.restore();
      originMultiStub.restore();
      destinationMultiStub.restore();
    }
  });

  it('Adds revoke before approval for CrossCollateralRouter when allowance must be reset', async () => {
    const tokenFeeAmount = 123n;
    const originalCollateralAddress = evmHypNative.collateralAddressOrDenom;
    (evmHypNative as any).collateralAddressOrDenom =
      evmHypNative.addressOrDenom;

    const originMultiStub = sinon
      .stub(evmHypNative, 'isCrossCollateralToken')
      .returns(true);
    const destinationMultiStub = sinon
      .stub(evmHypSynthetic, 'isCrossCollateralToken')
      .returns(true);

    const quoteTransferRemoteToGas = sinon.stub().resolves({
      igpQuote: { amount: 1n },
      tokenFeeQuote: {
        addressOrDenom: evmHypNative.addressOrDenom,
        amount: tokenFeeAmount,
      },
    });
    const isApproveRequired = sinon.stub().resolves(true);
    const isRevokeApprovalRequired = sinon.stub().resolves(true);
    const populateApproveTx = sinon.stub().resolves({});
    const populateTransferRemoteToTx = sinon.stub().resolves({});

    const adapterStub = sinon.stub(evmHypNative, 'getHypAdapter').returns({
      quoteTransferRemoteToGas,
      isApproveRequired,
      isRevokeApprovalRequired,
      populateApproveTx,
      populateTransferRemoteToTx,
    } as any);

    try {
      const result = await warpCore.getTransferRemoteTxs({
        originTokenAmount: evmHypNative.amount(TRANSFER_AMOUNT),
        destination: test2.name,
        sender: MOCK_ADDRESS,
        recipient: MOCK_ADDRESS,
        destinationToken: evmHypSynthetic,
      });

      expect(result.length).to.equal(3);
      expect(result[0].category).to.equal(WarpTxCategory.Revoke);
      expect(result[1].category).to.equal(WarpTxCategory.Approval);
      expect(result[2].category).to.equal(WarpTxCategory.Transfer);

      sinon.assert.calledWithMatch(populateApproveTx.firstCall, {
        weiAmountOrId: 0,
      });
      sinon.assert.calledWithMatch(populateApproveTx.secondCall, {
        weiAmountOrId: TRANSFER_AMOUNT + tokenFeeAmount,
      });
    } finally {
      adapterStub.restore();
      originMultiStub.restore();
      destinationMultiStub.restore();
      (evmHypNative as any).collateralAddressOrDenom =
        originalCollateralAddress;
    }
  });

  it('Uses destination router-aware quote for CrossCollateralRouter fees', async () => {
    const originMultiStub = sinon
      .stub(evmHypNative, 'isCrossCollateralToken')
      .returns(true);
    const destinationMultiStub = sinon
      .stub(evmHypSynthetic, 'isCrossCollateralToken')
      .returns(true);

    const quoteTransferRemoteToGas = sinon.stub().resolves({
      igpQuote: { amount: 42n },
      tokenFeeQuote: {
        addressOrDenom: evmHypNative.addressOrDenom,
        amount: 11n,
      },
    });

    const adapterStub = sinon.stub(evmHypNative, 'getHypAdapter').returns({
      quoteTransferRemoteToGas,
      populateTransferRemoteToTx: sinon.stub(),
    } as any);

    try {
      const quote = await warpCore.getInterchainTransferFee({
        originTokenAmount: evmHypNative.amount(TRANSFER_AMOUNT),
        destination: test2.name,
        sender: MOCK_ADDRESS,
        recipient: MOCK_ADDRESS,
        destinationToken: evmHypSynthetic,
      });

      expect(quote.igpQuote.amount).to.equal(42n);
      expect(quote.tokenFeeQuote?.amount).to.equal(11n);
      sinon.assert.calledWithMatch(quoteTransferRemoteToGas, {
        destination: test2.domainId,
        recipient: MOCK_ADDRESS,
        amount: TRANSFER_AMOUNT,
        targetRouter: evmHypSynthetic.addressOrDenom,
      });
    } finally {
      adapterStub.restore();
      originMultiStub.restore();
      destinationMultiStub.restore();
    }
  });

  it('uses quoted interchain fee token for CrossCollateralRouter estimateTransferRemoteFees', async () => {
    const originMultiStub = sinon
      .stub(evmHypNative, 'isCrossCollateralToken')
      .returns(true);
    const destinationMultiStub = sinon
      .stub(evmHypSynthetic, 'isCrossCollateralToken')
      .returns(true);
    const quoteTransferRemoteToGas = sinon.stub().resolves({
      igpQuote: {
        amount: 42n,
        addressOrDenom: evmHypNative.addressOrDenom,
      },
    });
    const adapterStub = sinon.stub(evmHypNative, 'getHypAdapter').returns({
      quoteTransferRemoteToGas,
      populateTransferRemoteToTx: sinon.stub(),
    } as any);
    const localFeeAmountStub = sinon
      .stub(warpCore as any, 'getLocalTransferFeeAmount')
      .resolves(evmHypNative.amount(7n));

    try {
      const quote = await warpCore.estimateTransferRemoteFees({
        originTokenAmount: evmHypNative.amount(TRANSFER_AMOUNT),
        destination: test2.name,
        sender: MOCK_ADDRESS,
        recipient: MOCK_ADDRESS_2,
        destinationToken: evmHypSynthetic,
      });

      expect(quote.interchainQuote.amount).to.equal(42n);
      expect(quote.interchainQuote.token.addressOrDenom).to.equal(
        evmHypNative.addressOrDenom,
      );
      expect(quote.localQuote.amount).to.equal(7n);
      expect(localFeeAmountStub.firstCall.args[0].recipient).to.equal(
        MOCK_ADDRESS_2,
      );
    } finally {
      localFeeAmountStub.restore();
      adapterStub.restore();
      destinationMultiStub.restore();
      originMultiStub.restore();
    }
  });

  it('Rejects non-connected destination token for CrossCollateralRouter fee quote', async () => {
    const originMultiStub = sinon
      .stub(evmHypNative, 'isCrossCollateralToken')
      .returns(true);
    const quoteTransferRemoteToGas = sinon.stub().resolves({
      igpQuote: { amount: 42n },
    });
    const adapterStub = sinon.stub(evmHypNative, 'getHypAdapter').returns({
      quoteTransferRemoteToGas,
    } as any);

    const invalidDestinationToken = new Token({
      ...evmHypSynthetic,
      addressOrDenom: '0x9999999999999999999999999999999999999999',
    });
    const invalidDestinationMultiStub = sinon
      .stub(invalidDestinationToken, 'isCrossCollateralToken')
      .returns(true);

    try {
      let error: Error | undefined;
      try {
        await warpCore.getInterchainTransferFee({
          originTokenAmount: evmHypNative.amount(TRANSFER_AMOUNT),
          destination: test2.name,
          sender: MOCK_ADDRESS,
          recipient: MOCK_ADDRESS,
          destinationToken: invalidDestinationToken,
        });
      } catch (e) {
        error = e as Error;
      }

      expect(error).to.exist;
      expect(error!.message).to.contain('is not connected');
      expect(quoteTransferRemoteToGas.called).to.equal(false);
    } finally {
      invalidDestinationMultiStub.restore();
      adapterStub.restore();
      originMultiStub.restore();
    }
  });

  it('Treats Sealevel cross-collateral to EVM cross-collateral as transferRemoteTo route', async () => {
    const sealevelCrossCollateral = new Token({
      chainName: testSealevelChain.name,
      standard: TokenStandard.SealevelHypCrossCollateral,
      addressOrDenom: '4UMNyNWW75zo69hxoJaRX5iXNUa5FdRPZZa9vDVCiESg',
      collateralAddressOrDenom: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
      decimals: 6,
      symbol: 'USDC',
      name: 'USDC',
    });
    const evmCrossCollateral = new Token({
      chainName: test2.name,
      standard: TokenStandard.EvmHypCrossCollateralRouter,
      addressOrDenom: '0x8358D8291e3bEDb04804975eEa0fe9fe0fAfB147',
      collateralAddressOrDenom: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
      decimals: 6,
      symbol: 'USDC',
      name: 'USDC',
    });
    sealevelCrossCollateral.addConnection({ token: evmCrossCollateral });
    evmCrossCollateral.addConnection({ token: sealevelCrossCollateral });

    const crossCollateralWarpCore = new WarpCore(multiProvider, [
      sealevelCrossCollateral,
      evmCrossCollateral,
    ]);
    const quoteTransferRemoteToGas = sinon.stub().resolves({
      igpQuote: { amount: 1n },
      tokenFeeQuote: { amount: 0n },
    });
    const populateTransferRemoteToTx = sinon.stub().resolves({});
    const populateTransferRemoteTx = sinon.stub().resolves({});
    const originAdapterStub = sinon
      .stub(sealevelCrossCollateral, 'getHypAdapter')
      .returns({
        quoteTransferRemoteToGas,
        populateTransferRemoteToTx,
        populateTransferRemoteTx,
        isApproveRequired: sinon.stub().resolves(false),
        isRevokeApprovalRequired: sinon.stub().resolves(false),
      } as any);

    try {
      expect(
        crossCollateralWarpCore.isCrossCollateralTransfer(
          sealevelCrossCollateral,
          evmCrossCollateral,
        ),
      ).to.equal(true);

      const result = await crossCollateralWarpCore.getTransferRemoteTxs({
        originTokenAmount: sealevelCrossCollateral.amount(TRANSFER_AMOUNT),
        destination: test2.name,
        sender: MOCK_ADDRESS,
        recipient: MOCK_ADDRESS,
        destinationToken: evmCrossCollateral,
      });

      expect(result).to.have.length(1);
      expect(result[0].category).to.equal(WarpTxCategory.Transfer);
      sinon.assert.calledOnce(populateTransferRemoteToTx);
      sinon.assert.notCalled(populateTransferRemoteTx);
    } finally {
      originAdapterStub.restore();
    }
  });

  it('Converts destination minimum transfer amount into origin decimals correctly', async () => {
    const destinationAdapterStub = sinon
      .stub(sealevelHypSynthetic, 'getAdapter')
      .returns({
        getMinimumTransferAmount: () => Promise.resolve(1_000_000_000n),
      } as any);

    try {
      const belowMinimum = await (
        warpCore as unknown as {
          validateAmount: (
            originTokenAmount: TokenAmount,
            destination: ChainName,
            recipient: string,
            destinationToken?: Token,
          ) => Promise<Record<string, string> | null>;
        }
      ).validateAmount(
        evmHypNative.amount(500_000_000_000_000_000n),
        testSealevelChain.name,
        MOCK_ADDRESS,
        sealevelHypSynthetic,
      );
      expect(belowMinimum?.amount).to.contain('Minimum transfer amount');

      const atMinimum = await (
        warpCore as unknown as {
          validateAmount: (
            originTokenAmount: TokenAmount,
            destination: ChainName,
            recipient: string,
            destinationToken?: Token,
          ) => Promise<Record<string, string> | null>;
        }
      ).validateAmount(
        evmHypNative.amount(1_000_000_000_000_000_000n),
        testSealevelChain.name,
        MOCK_ADDRESS,
        sealevelHypSynthetic,
      );
      expect(atMinimum).to.be.null;
    } finally {
      destinationAdapterStub.restore();
    }
  });

  it('Gets transfer remote txs', async () => {
    const coreStub = sinon
      .stub(warpCore, 'isApproveRequired')
      .returns(Promise.resolve(false));

    const adapterStubs = warpCore.tokens.map((t) =>
      sinon.stub(t, 'getHypAdapter').returns({
        quoteTransferRemoteGas: () =>
          Promise.resolve({ igpQuote: MOCK_INTERCHAIN_QUOTE }),
        populateTransferRemoteTx: () => Promise.resolve({}),
        isRevokeApprovalRequired: () => Promise.resolve(false),
      } as any),
    );

    const testGetTxs = async (
      token: Token,
      destination: ChainName,
      providerType = ProviderType.EthersV5,
      expectExtraSigners = false,
    ) => {
      const result = await warpCore.getTransferRemoteTxs({
        originTokenAmount: token.amount(TRANSFER_AMOUNT),
        destination,
        sender: MOCK_ADDRESS,
        recipient: MOCK_ADDRESS,
      });
      expect(result.length).to.equal(1);
      if (expectExtraSigners) {
        const tx = result[0];
        expect(tx.category).to.equal(WarpTxCategory.Transfer);
        expect(tx.type).to.equal(providerType);
        expect(tx.transaction).to.eql({});
        if (tx.type === ProviderType.SolanaWeb3) {
          expect(tx.extraSigners).to.be.an('array').with.lengthOf(1);
        }
      } else {
        expect(
          result[0],
          `transfer tx for ${token.chainName} to ${destination}`,
        ).to.eql({
          category: WarpTxCategory.Transfer,
          transaction: {},
          type: providerType,
        });
      }
    };

    await testGetTxs(evmHypNative, test1.name);
    await testGetTxs(evmHypNative, testCosmosChain.name);
    await testGetTxs(evmHypNative, testSealevelChain.name);
    await testGetTxs(evmHypSynthetic, test2.name);
    await testGetTxs(
      sealevelHypSynthetic,
      test2.name,
      ProviderType.SolanaWeb3,
      true,
    );
    await testGetTxs(cwHypCollateral, test1.name, ProviderType.CosmJsWasm);
    await testGetTxs(cosmosIbc, test1.name, ProviderType.CosmJs);

    coreStub.restore();
    adapterStubs.forEach((s) => s.restore());
  });

  // The adapters are the real ones, which answer only what an approval reads of
  // the chain: the hook of the router, the token it wraps, and the allowance
  // the sender gave it.
  it('Asks for no approval to transfer an Aevo token, and for one to transfer any other xERC20', async () => {
    const abi = new ethers.utils.Interface([
      'function hook() view returns (address)',
      'function wrappedToken() view returns (address)',
      'function allowance(address owner, address spender) view returns (uint256)',
    ]);
    const provider = new ethers.providers.StaticJsonRpcProvider(undefined, {
      chainId: 1,
      name: 'test',
    });
    sinon.stub(provider, 'call').callsFake(async (transaction) => {
      const data = await transaction.data;
      assert(data, 'Expected calldata');
      const decoded = abi.parseTransaction({
        data: ethers.utils.hexlify(data),
      });
      const result = {
        hook: zeroAddress,
        wrappedToken: MOCK_ADDRESS_2,
        allowance: 0,
      }[decoded.name];
      return abi.encodeFunctionResult(decoded.name, [result]);
    });
    sinon.stub(multiProvider, 'getEthersV5Provider').returns(provider);

    interface Case {
      name: string;
      standard: TokenStandard;
      // The predicate wrapper the hook of the router holds, which takes the
      // tokens of the sender before the router does.
      predicateWrapper?: Address;
      expected: WarpTxCategory[];
    }

    const cases: Case[] = [
      {
        name: 'an Aevo router',
        standard: TokenStandard.EvmHypAevoXERC20,
        expected: [WarpTxCategory.Transfer],
      },
      {
        name: 'an Aevo router behind a predicate wrapper',
        standard: TokenStandard.EvmHypAevoXERC20,
        predicateWrapper: MOCK_ADDRESS_2,
        expected: [WarpTxCategory.Approval, WarpTxCategory.Transfer],
      },
      {
        name: 'a Standard xERC20 router',
        standard: TokenStandard.EvmHypXERC20,
        expected: [WarpTxCategory.Approval, WarpTxCategory.Transfer],
      },
    ];

    for (const c of cases) {
      const originToken = new Token({
        chainName: test1.name,
        standard: c.standard,
        addressOrDenom: MOCK_ADDRESS,
        collateralAddressOrDenom: MOCK_ADDRESS_2,
        decimals: 18,
        symbol: 'TEST',
        name: 'Test Token',
        connections: [],
      });
      const destinationToken = new Token({
        chainName: test2.name,
        standard: TokenStandard.EvmHypSynthetic,
        addressOrDenom: MOCK_ADDRESS_2,
        decimals: 18,
        symbol: 'TEST',
        name: 'Test Token',
        connections: [],
      });
      originToken.addConnection({ token: destinationToken });
      const adapter = originToken.getHypAdapter(multiProvider);
      sinon
        .stub(adapter, 'quoteTransferRemoteGas')
        .resolves({ igpQuote: MOCK_INTERCHAIN_QUOTE });
      sinon.stub(adapter, 'populateTransferRemoteTx').resolves({});
      if (c.predicateWrapper && 'getPredicateWrapperAddress' in adapter) {
        sinon
          .stub(adapter, 'getPredicateWrapperAddress')
          .resolves(c.predicateWrapper);
      }
      sinon.stub(originToken, 'getHypAdapter').returns(adapter);
      const testWarpCore = new TestWarpCore(multiProvider, [
        originToken,
        destinationToken,
      ]);

      const txs = await testWarpCore.getTransferRemoteTxs({
        originTokenAmount: originToken.amount(TRANSFER_AMOUNT),
        destination: test2.name,
        sender: MOCK_ADDRESS,
        recipient: MOCK_ADDRESS,
      });

      expect(
        txs.map(({ category }) => category),
        c.name,
      ).to.deep.equal(c.expected);
    }
  });

  // ============ QuotedCalls tests ============

  const MOCK_QUOTED_CALLS_ADDRESS =
    '0x0000000000000000000000000000000000AC0101' as `0x${string}`;
  const MOCK_CLIENT_SALT =
    '0x5555555555555555555555555555555555555555555555555555555555555555' as `0x${string}`;
  const MOCK_SUBMIT_QUOTE: SubmitQuoteCommand = {
    quoter: '0x000000000000000000000000000000000000aa01',
    quote: {
      context: '0xdeadbeef',
      data: '0xcafebabe',
      issuedAt: 1000,
      expiry: 1000,
      salt: MOCK_CLIENT_SALT,
      submitter: MOCK_QUOTED_CALLS_ADDRESS,
    },
    signature: '0xaabb',
  };

  // Encode a mock quoteExecute return value (Quote[][])
  function encodeMockQuoteResult(
    results: Array<Array<{ token: `0x${string}`; amount: bigint }>>,
  ): `0x${string}` {
    return encodeAbiParameters(
      [
        {
          type: 'tuple[][]',
          components: [
            { name: 'token', type: 'address' },
            { name: 'amount', type: 'uint256' },
          ],
        },
      ],
      [results],
    );
  }

  it('Gets quoted transfer fee via quoteExecute', async () => {
    const syntheticAddr = evmHypSynthetic.addressOrDenom as `0x${string}`;
    const mockQuoteResult = encodeMockQuoteResult([
      [], // SUBMIT_QUOTE
      [
        // TRANSFER_REMOTE
        { token: zeroAddress, amount: 500n },
        { token: syntheticAddr, amount: TRANSFER_AMOUNT + 100n },
        { token: syntheticAddr, amount: 50n },
      ],
    ]);

    const providerStub = sinon
      .stub(multiProvider, 'getEthersV5Provider')
      .returns({
        _isProvider: true,
        call: () => Promise.resolve(mockQuoteResult),
      } as any);

    try {
      const quotedTransfer = new EvmQuotedTransferProvider({
        address: MOCK_QUOTED_CALLS_ADDRESS,
        quotes: [MOCK_SUBMIT_QUOTE],
        clientSalt: MOCK_CLIENT_SALT,
        tokenPullMode: TokenPullMode.TransferFrom,
      });

      const result = await warpCore.getQuotedTransferFee({
        quotedTransfer,
        originTokenAmount: evmHypSynthetic.amount(TRANSFER_AMOUNT),
        destination: test2.name,
        sender: MOCK_ADDRESS,
        recipient: MOCK_ADDRESS,
      });

      expect(result.igpQuote.amount).to.equal(500n);
      expect(result.tokenFeeQuote?.amount).to.equal(150n); // (TRANSFER_AMOUNT+100+50) - TRANSFER_AMOUNT
    } finally {
      providerStub.restore();
    }
  });

  it('Gets quoted transfer remote txs with approval', async () => {
    const syntheticAddr = evmHypSynthetic.addressOrDenom as `0x${string}`;
    const mockQuoteResult = encodeMockQuoteResult([
      [], // SUBMIT_QUOTE
      [
        // TRANSFER_REMOTE
        { token: zeroAddress, amount: 500n },
        { token: syntheticAddr, amount: TRANSFER_AMOUNT + 100n },
      ],
    ]);

    const providerStub = sinon
      .stub(multiProvider, 'getEthersV5Provider')
      .returns({
        call: () => Promise.resolve(mockQuoteResult),
      } as any);
    const adapterStubs = warpCore.tokens.map((t) =>
      sinon.stub(t, 'getAdapter').returns({
        isApproveRequired: () => Promise.resolve(true),
        populateApproveTx: () =>
          Promise.resolve({
            to: MOCK_QUOTED_CALLS_ADDRESS,
            data: '0x',
          }),
        isRevokeApprovalRequired: () => Promise.resolve(false),
      } as any),
    );

    try {
      const quotedCalls: QuotedCallsParams = {
        address: MOCK_QUOTED_CALLS_ADDRESS,
        quotes: [MOCK_SUBMIT_QUOTE],
        clientSalt: MOCK_CLIENT_SALT,
        tokenPullMode: TokenPullMode.TransferFrom,
      };

      const result = await warpCore.getTransferRemoteTxs({
        originTokenAmount: evmHypSynthetic.amount(TRANSFER_AMOUNT),
        destination: test2.name,
        sender: MOCK_ADDRESS,
        recipient: MOCK_ADDRESS,
        quotedCalls,
      });

      // Should have [Approval, Transfer]
      expect(result.length).to.equal(2);
      expect(result[0].category).to.equal(WarpTxCategory.Approval);
      expect(result[1].category).to.equal(WarpTxCategory.Transfer);
      expect(result[1].type).to.equal(ProviderType.EthersV5);
    } finally {
      providerStub.restore();
      adapterStubs.forEach((s) => s.restore());
    }
  });

  it('Routes ERC4626 collateral tokens through getBridgedSupply in getTokenCollateral', async () => {
    const ownerCollateralToken = warpCore.tokens.find(
      (t) => t.standard === TokenStandard.EvmHypOwnerCollateral,
    );
    const rebaseCollateralToken = warpCore.tokens.find(
      (t) => t.standard === TokenStandard.EvmHypRebaseCollateral,
    );
    const nativeToken = warpCore.tokens.find(
      (t) => t.standard === TokenStandard.EvmHypNative,
    );

    expect(ownerCollateralToken, 'EvmHypOwnerCollateral token missing').to
      .exist;
    expect(rebaseCollateralToken, 'EvmHypRebaseCollateral token missing').to
      .exist;

    const ERC4626_COLLATERAL_BALANCE = BigInt('5000000000000000000');
    const REGULAR_COLLATERAL_BALANCE = BigInt('3000000000000000000');

    const getBridgedSupplyStub = sinon
      .stub()
      .resolves(ERC4626_COLLATERAL_BALANCE);
    const getBalanceStub = sinon.stub().resolves(REGULAR_COLLATERAL_BALANCE);

    const stubs = warpCore.tokens.map((t) =>
      sinon.stub(t, 'getHypAdapter').returns({
        getBridgedSupply: getBridgedSupplyStub,
      } as any),
    );
    const adapterStubs = warpCore.tokens.map((t) =>
      sinon.stub(t, 'getAdapter').returns({
        getBalance: getBalanceStub,
      } as any),
    );

    const ownerCollateralResult = await warpCore.getTokenCollateral(
      ownerCollateralToken!,
    );
    expect(ownerCollateralResult).to.equal(ERC4626_COLLATERAL_BALANCE);
    expect(getBridgedSupplyStub.callCount).to.equal(1);
    expect(getBalanceStub.callCount).to.equal(0);

    getBridgedSupplyStub.resetHistory();
    getBalanceStub.resetHistory();

    const rebaseCollateralResult = await warpCore.getTokenCollateral(
      rebaseCollateralToken!,
    );
    expect(rebaseCollateralResult).to.equal(ERC4626_COLLATERAL_BALANCE);
    expect(getBridgedSupplyStub.callCount).to.equal(1);
    expect(getBalanceStub.callCount).to.equal(0);

    getBridgedSupplyStub.resetHistory();
    getBalanceStub.resetHistory();

    const nativeResult = await warpCore.getTokenCollateral(nativeToken!);
    expect(nativeResult).to.equal(REGULAR_COLLATERAL_BALANCE);
    expect(getBridgedSupplyStub.callCount).to.equal(0);
    expect(getBalanceStub.callCount).to.equal(1);

    stubs.forEach((s) => s.restore());
    adapterStubs.forEach((s) => s.restore());
  });

  describe('estimateTransferRemoteFees / estimateCrossCollateralFees attestation gating', () => {
    // Regression: amount must only be forwarded to getLocalTransferFeeAmount when attestation is present.
    // Without this gate, simulating large balances on native routes causes eth_estimateGas failures.

    it('does not forward amount to getLocalTransferFeeAmount when no attestation', async () => {
      const interchainFeeStub = sinon
        .stub(warpCore as any, 'getInterchainTransferFee')
        .resolves({
          igpQuote: evmHypNative.amount(20_000n),
          tokenFeeQuote: undefined,
        });
      const localFeeStub = sinon
        .stub(warpCore as any, 'getLocalTransferFeeAmount')
        .resolves(evmHypNative.amount(200_000n));

      try {
        await warpCore.estimateTransferRemoteFees({
          originTokenAmount: evmHypNative.amount(MOCK_BALANCE),
          destination: test2.name,
          sender: MOCK_ADDRESS,
          recipient: MOCK_ADDRESS_2,
        });

        sinon.assert.calledOnce(localFeeStub);
        const localFeeArgs = localFeeStub.firstCall.args[0];
        expect(localFeeArgs.recipient).to.equal(MOCK_ADDRESS_2);
        expect(localFeeArgs.amount).to.be.undefined;
      } finally {
        interchainFeeStub.restore();
        localFeeStub.restore();
      }
    });

    it('forwards amount to getLocalTransferFeeAmount when attestation is present', async () => {
      const mockAttestation = { signature: '0xdeadbeef' } as any;
      const interchainFeeStub = sinon
        .stub(warpCore as any, 'getInterchainTransferFee')
        .resolves({
          igpQuote: evmHypNative.amount(20_000n),
          tokenFeeQuote: undefined,
        });
      const localFeeStub = sinon
        .stub(warpCore as any, 'getLocalTransferFeeAmount')
        .resolves(evmHypNative.amount(200_000n));

      try {
        await warpCore.estimateTransferRemoteFees({
          originTokenAmount: evmHypNative.amount(MOCK_BALANCE),
          destination: test2.name,
          sender: MOCK_ADDRESS,
          recipient: MOCK_ADDRESS_2,
          attestation: mockAttestation,
        });

        sinon.assert.calledOnce(localFeeStub);
        const localFeeArgs = localFeeStub.firstCall.args[0];
        expect(localFeeArgs.recipient).to.equal(MOCK_ADDRESS_2);
        expect(localFeeArgs.amount).to.equal(MOCK_BALANCE);
      } finally {
        interchainFeeStub.restore();
        localFeeStub.restore();
      }
    });

    // Regression: the local-gas simulation must use the real recipient. An
    // origin-side recipient policy (allowlist hook, fee program) rejects the
    // sender-as-recipient placeholder and a valid transfer fails pre-flight.
    it('simulates local gas with the real recipient when one is given', async () => {
      const txsStub = sinon.stub(warpCore, 'getTransferRemoteTxs').resolves([
        {
          category: WarpTxCategory.Transfer,
          type: ProviderType.EthersV5,
          transaction: { to: MOCK_ADDRESS, data: '0x' },
        },
      ]);
      try {
        await warpCore.getLocalTransferFee({
          originToken: evmHypNative,
          destination: test2.name,
          sender: MOCK_ADDRESS,
          recipient: MOCK_ADDRESS_2,
        });
        sinon.assert.calledOnce(txsStub);
        expect(txsStub.firstCall.args[0].recipient).to.equal(MOCK_ADDRESS_2);
        expect(txsStub.firstCall.args[0].sender).to.equal(MOCK_ADDRESS);
      } finally {
        txsStub.restore();
      }
    });

    it('falls back to the sender as recipient when none is given', async () => {
      const txsStub = sinon.stub(warpCore, 'getTransferRemoteTxs').resolves([
        {
          category: WarpTxCategory.Transfer,
          type: ProviderType.EthersV5,
          transaction: { to: MOCK_ADDRESS, data: '0x' },
        },
      ]);
      try {
        await warpCore.getLocalTransferFee({
          originToken: evmHypNative,
          destination: test2.name,
          sender: MOCK_ADDRESS,
        });
        expect(txsStub.firstCall.args[0].recipient).to.equal(MOCK_ADDRESS);
      } finally {
        txsStub.restore();
      }
    });

    it('does not forward amount in estimateCrossCollateralFees without attestation', async () => {
      const originCrossStub = sinon
        .stub(evmHypNative, 'isCrossCollateralToken')
        .returns(true);
      const destCrossStub = sinon
        .stub(evmHypSynthetic, 'isCrossCollateralToken')
        .returns(true);
      const interchainFeeStub = sinon
        .stub(warpCore as any, 'getInterchainTransferFee')
        .resolves({
          igpQuote: evmHypNative.amount(20_000n),
          tokenFeeQuote: undefined,
        });
      const localFeeStub = sinon
        .stub(warpCore as any, 'getLocalTransferFeeAmount')
        .resolves(evmHypNative.amount(200_000n));

      try {
        await warpCore.estimateTransferRemoteFees({
          originTokenAmount: evmHypNative.amount(MOCK_BALANCE),
          destination: test2.name,
          sender: MOCK_ADDRESS,
          recipient: MOCK_ADDRESS_2,
          destinationToken: evmHypSynthetic,
        });

        sinon.assert.calledOnce(localFeeStub);
        const localFeeArgs = localFeeStub.firstCall.args[0];
        expect(localFeeArgs.recipient).to.equal(MOCK_ADDRESS_2);
        expect(localFeeArgs.amount).to.be.undefined;
      } finally {
        originCrossStub.restore();
        destCrossStub.restore();
        interchainFeeStub.restore();
        localFeeStub.restore();
      }
    });
  });

  describe('getMaxTransferAmount fee calculation', () => {
    // Regression: getInterchainTransferFee must receive the full balance (for percentage-based fees),
    // and getLocalTransferFeeAmount must receive no amount (to avoid eth_estimateGas failures on
    // native routes where the full balance leaves nothing to cover gas).

    it('calls getInterchainTransferFee with full balance and getLocalTransferFeeAmount with no amount', async () => {
      const interchainFeeStub = sinon
        .stub(warpCore as any, 'getInterchainTransferFee')
        .resolves({
          igpQuote: evmHypNative.amount(20_000n),
          tokenFeeQuote: undefined,
        });
      const localFeeStub = sinon
        .stub(warpCore as any, 'getLocalTransferFeeAmount')
        .resolves(evmHypNative.amount(200_000n));

      try {
        const balance = evmHypNative.amount(MOCK_BALANCE);
        await warpCore.getMaxTransferAmount({
          balance,
          destination: test2.name,
          sender: MOCK_ADDRESS,
          recipient: MOCK_ADDRESS_2,
        });

        // First call: fee calculation pass with full balance
        sinon.assert.calledWithMatch(interchainFeeStub.firstCall, {
          originTokenAmount: sinon.match(
            (v: TokenAmount) => v.amount === MOCK_BALANCE,
          ),
        });

        // getLocalTransferFeeAmount called without amount
        sinon.assert.calledOnce(localFeeStub);
        const localFeeArgs = localFeeStub.firstCall.args[0];
        expect(localFeeArgs.recipient).to.equal(MOCK_ADDRESS_2);
        expect(localFeeArgs.amount).to.be.undefined;
      } finally {
        interchainFeeStub.restore();
        localFeeStub.restore();
      }
    });

    it('skips fee calculation and uses provided feeEstimate', async () => {
      const interchainFeeStub = sinon.stub(
        warpCore as any,
        'getInterchainTransferFee',
      );
      const localFeeStub = sinon.stub(
        warpCore as any,
        'getLocalTransferFeeAmount',
      );

      try {
        const balance = evmHypNative.amount(MOCK_BALANCE);
        const feeEstimate = {
          interchainQuote: evmHypNative.amount(20_000n),
          localQuote: evmHypNative.amount(200_000n),
          tokenFeeQuote: undefined,
        };
        const result = await warpCore.getMaxTransferAmount({
          balance,
          destination: test2.name,
          sender: MOCK_ADDRESS,
          recipient: MOCK_ADDRESS,
          feeEstimate,
        });

        sinon.assert.notCalled(interchainFeeStub);
        sinon.assert.notCalled(localFeeStub);
        expect(result.amount).to.equal(MOCK_BALANCE - 20_000n - 200_000n);
      } finally {
        interchainFeeStub.restore();
        localFeeStub.restore();
      }
    });
  });
});
