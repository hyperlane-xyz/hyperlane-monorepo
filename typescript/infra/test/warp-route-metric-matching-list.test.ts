import { expect } from 'chai';

import {
  TokenConnectionType,
  TokenStandard,
  type WarpCoreConfig,
} from '@hyperlane-xyz/sdk';
import { addressToBytes32 } from '@hyperlane-xyz/utils';

import { readJson } from '@hyperlane-xyz/utils/fs';

import { Contexts } from '../config/contexts.js';
import { agents } from '../config/environments/mainnet3/agent.js';
import { getAgentAppContextConfigJsonPath } from '../scripts/agent-utils.js';
import { AgentEnvironment } from '../src/config/deploy-environment.js';
import {
  type MetricAppContext,
  warpRouteMetricMatchingList,
} from '../src/config/agent/relayer.js';

describe('warpRouteMetricMatchingList', () => {
  const source = '0x1111111111111111111111111111111111111111';
  const first = '0x2222222222222222222222222222222222222222';
  const second = '0x3333333333333333333333333333333333333333';
  const solanaRouter = '4U8M7W9hMZGK7pLyxNxnS2vvK5r2rM2C69EQ3xEiTKFV';
  const token = { name: 'Test token', symbol: 'TEST', decimals: 6 };
  const collateral = TokenStandard.EvmHypCollateral;
  const ccr = TokenStandard.EvmHypCrossCollateralRouter;
  const route: WarpCoreConfig = {
    tokens: [
      {
        ...token,
        chainName: 'ethereum',
        standard: collateral,
        addressOrDenom: source,
        connections: [
          { token: `ethereum|base|${second}` },
          { token: `ethereum|base|${first}` },
          {
            token: `ethereum|base|${first}`,
            type: TokenConnectionType.Hyperlane,
          },
          { token: `sealevel|solanamainnet|${solanaRouter}` },
          // A local sibling can be absent from the registry artifact.
          { token: `ethereum|ethereum|${second}` },
          {
            type: TokenConnectionType.Ibc,
            sourcePort: 'transfer',
            sourceChannel: 'channel-0',
            token: 'cosmos|osmosis|uosmo',
          },
        ],
      },
      { ...token, chainName: 'base', standard: ccr, addressOrDenom: first },
      {
        ...token,
        chainName: 'base',
        standard: ccr,
        addressOrDenom: second,
        connections: [{ token: `ethereum|ethereum|${source}` }],
      },
      {
        ...token,
        chainName: 'solanamainnet',
        standard: TokenStandard.SealevelHypCrossCollateral,
        addressOrDenom: solanaRouter,
      },
    ],
  };

  it('matches only declared directed connections, including ordinary senders on mixed routes', () => {
    const expected = [
      {
        originDomain: 1,
        senderAddress: [addressToBytes32(source)],
        destinationDomain: 8453,
        recipientAddress: [addressToBytes32(first), addressToBytes32(second)],
      },
      {
        originDomain: 1,
        senderAddress: [addressToBytes32(source)],
        destinationDomain: 1399811149,
        recipientAddress: [addressToBytes32(solanaRouter)],
      },
      {
        originDomain: 8453,
        senderAddress: [addressToBytes32(second)],
        destinationDomain: 1,
        recipientAddress: [addressToBytes32(source)],
      },
    ];
    for (const routeId of ['TEST/alpha', 'OTHER/beta']) {
      expect(warpRouteMetricMatchingList(routeId, route)).to.deep.equal(
        expected,
      );
    }
  });

  it('emits one matcher per sender and destination when token records share a router', () => {
    const repeated = {
      tokens: [...route.tokens, { ...route.tokens[0], symbol: 'ALIAS' }],
    };
    expect(warpRouteMetricMatchingList('TEST/alpha', repeated)).to.deep.equal(
      warpRouteMetricMatchingList('TEST/alpha', route),
    );
  });

  it('matches a Tron router in hex or base58 on either end of a connection', () => {
    const hex = '0xa614f803b6fd780986a42c78ec9c7f77e6ded13c';
    const base58 = 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t';
    for (const [router, connection] of [
      [hex, base58],
      [base58, hex],
    ]) {
      const contexts = warpRouteMetricMatchingList('TEST/tron', {
        tokens: [
          {
            ...token,
            chainName: 'tron',
            standard: TokenStandard.TronHypCollateral,
            addressOrDenom: router,
            connections: [{ token: `ethereum|base|${first}` }],
          },
          {
            ...token,
            chainName: 'base',
            standard: ccr,
            addressOrDenom: first,
            connections: [{ token: `tron|tron|${connection}` }],
          },
        ],
      });
      expect(contexts).to.deep.equal([
        {
          originDomain: 728126428,
          senderAddress: [addressToBytes32(hex)],
          destinationDomain: 8453,
          recipientAddress: [addressToBytes32(first)],
        },
        {
          originDomain: 8453,
          senderAddress: [addressToBytes32(first)],
          destinationDomain: 728126428,
          recipientAddress: [addressToBytes32(hex)],
        },
      ]);
    }
  });

  it('reports a dangling Hyperlane connection with its route and endpoint', () => {
    const incomplete = {
      tokens: route.tokens.filter((t) => t.addressOrDenom !== first),
    };
    expect(() =>
      warpRouteMetricMatchingList('TEST/alpha', incomplete),
    ).to.throw(
      `Missing connected router in TEST/alpha: ethereum|base|${first}`,
    );
  });

  it('keeps conventional matching for ordinary collateral routes with a CROSS prefix', () => {
    const ordinary = {
      tokens: [
        {
          ...token,
          chainName: 'ethereum',
          standard: collateral,
          addressOrDenom: source,
        },
        {
          ...token,
          chainName: 'base',
          standard: collateral,
          addressOrDenom: first,
        },
      ],
    };
    expect(
      warpRouteMetricMatchingList('CROSS/ordinary', ordinary),
    ).to.deep.equal([
      {
        originDomain: 1,
        senderAddress: [addressToBytes32(source)],
        destinationDomain: 8453,
        recipientAddress: [addressToBytes32(first)],
      },
      {
        originDomain: 8453,
        senderAddress: [addressToBytes32(first)],
        destinationDomain: 1,
        recipientAddress: [addressToBytes32(source)],
      },
    ]);
  });

  it('generates the mainnet metric contexts in their bundled order', () => {
    const generated =
      agents[Contexts.Hyperlane].relayer?.metricAppContextsGetter?.();
    const bundled = readJson<{ metricAppContexts: MetricAppContext[] }>(
      getAgentAppContextConfigJsonPath(AgentEnvironment.Mainnet),
    );
    expect(generated).to.deep.equal(bundled.metricAppContexts);
  });
});
