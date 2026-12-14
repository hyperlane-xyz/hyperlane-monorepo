import { providers } from 'ethers';
import { pathToFileURL } from 'node:url';
import yargs from 'yargs';

import type { ChainAddresses } from '@hyperlane-xyz/registry';
import { proxyFactoryFactories } from '@hyperlane-xyz/sdk';
import {
  ProtocolType,
  assert,
  concurrentMap,
  eqAddressEvm,
  isEmptyAddress,
  isValidAddressEvm,
} from '@hyperlane-xyz/utils';

import { icaOwnerChain } from '../../config/environments/mainnet3/owners.js';
import { ethereumChainNames } from '../../config/environments/mainnet3/chains.js';
import { getChain, getMainnetAddresses } from '../../config/registry.js';
import { chainsToSkip } from '../../src/config/chain.js';
import { withChains } from '../agent-utils.js';

const factoryKey = 'incrementalDomainRoutingIsmFactory';
// Migration exclusions only. Viction is a fork rehearsal. Krown requires
// deployment approval. Keep the shared mainnet3 deployment policy unchanged.
export const destinations = ethereumChainNames.filter(
  (chain) =>
    chain !== icaOwnerChain &&
    !chainsToSkip.includes(chain) &&
    chain !== 'viction' &&
    chain !== 'krown',
);
const shared = ['mailbox', 'interchainAccountRouterV3'];
// The ism deployer fills every uncached factory. Surface the entire deployment
// scope before asking an operator to run it for the incremental factory.
const destinationKeys = [
  ...shared,
  'proxyAdmin',
  ...Object.keys(proxyFactoryFactories),
];

export function registryGaps(chain: string, addresses: ChainAddresses = {}) {
  const required =
    chain === icaOwnerChain ? [...shared, 'merkleTreeHook'] : destinationKeys;
  return required.filter((key) => {
    const address = addresses[key];
    if (!address || !isValidAddressEvm(address) || isEmptyAddress(address))
      return true;
    if (key === factoryKey && addresses.domainRoutingIsmFactory)
      return eqAddressEvm(address, addresses.domainRoutingIsmFactory);
    if (
      key === 'interchainAccountRouterV3' &&
      addresses.interchainAccountRouter
    )
      return eqAddressEvm(address, addresses.interchainAccountRouter);
    return false;
  });
}

export async function checkFactory(
  provider: providers.Provider,
  addresses: ChainAddresses,
  protocol: ProtocolType,
) {
  const factory = proxyFactoryFactories.incrementalDomainRoutingIsmFactory;
  const address = addresses[factoryKey];
  if (!address) {
    assert(protocol !== ProtocolType.Tron, 'Use the Tron deployment path');
    const gas = await provider.estimateGas(factory.getDeployTransaction());
    return { estimatedDeployGas: gas.toString() };
  }
  // TronGrid supports latest only for eth_call and eth_getCode.
  const block =
    protocol === ProtocolType.Tron ? 'latest' : await provider.getBlockNumber();
  const contract = factory.attach(address).connect(provider);
  const implementation = await contract.implementation({ blockTag: block });
  assert(
    (await provider.getCode(implementation, block)) !== '0x',
    'No implementation code',
  );
  // eth_call discards the clone. This checks factory liveness, not ownership.
  const clone = await contract.callStatic.deploy(addresses.mailbox, [], [], {
    blockTag: block,
  });
  assert(!isEmptyAddress(clone), 'Empty clone address');
  return { block, implementation };
}

async function probe(chain: string, addresses: ChainAddresses) {
  const { rpcUrls, chainId, protocol } = getChain(chain);
  const errors = new Set<string>();
  for (const { http } of rpcUrls) {
    try {
      const provider = new providers.StaticJsonRpcProvider({
        url: http,
        timeout: 8000,
      });
      assert(
        (await provider.getNetwork()).chainId === chainId,
        'Wrong RPC chain ID',
      );
      return await checkFactory(provider, addresses, protocol);
    } catch (error) {
      // The full ethers error can contain the entire deployment bytecode.
      if (
        error instanceof Error &&
        error.message.includes('invalid opcode: PUSH0')
      ) {
        errors.add('PUSH0 unsupported');
      } else {
        errors.add(
          error instanceof Error
            ? error.message.split(' (')[0].slice(0, 100)
            : 'RPC failure',
        );
      }
    }
  }
  return { error: [...errors].join(', ') || 'No RPC configured' };
}

async function main() {
  const { chains, rpc } = await withChains(
    yargs(process.argv.slice(2)),
    destinations,
  )
    .option('rpc', {
      type: 'boolean',
      description:
        'Read incremental factories or estimate missing deployments using public registry RPCs',
    })
    .strict()
    .parseAsync();
  const addresses = getMainnetAddresses();
  const targets = chains ?? destinations;
  assert(targets.length, 'Expected at least one destination');
  const report = await concurrentMap(
    5,
    [icaOwnerChain, ...targets],
    async (chain) => {
      const contracts = addresses[chain] ?? {};
      const gaps = registryGaps(chain, contracts);
      const row = { chain, gaps };
      if (!rpc || chain === icaOwnerChain) return row;
      if (
        contracts[factoryKey] &&
        (gaps.includes(factoryKey) || gaps.includes('mailbox'))
      ) {
        return { ...row, error: 'Invalid registry input for factory check' };
      }
      return { ...row, ...(await probe(chain, contracts)) };
    },
  );
  console.log(JSON.stringify(report, null, 2));
  if (report.some((row) => row.gaps.length || 'error' in row))
    process.exitCode = 1;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
