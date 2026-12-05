import { execFileSync } from 'child_process';
import { expect } from 'chai';
import path from 'path';
import YAML from 'yaml';

import { KeyFunderConfigSchema } from '@hyperlane-xyz/keyfunder';
import { bytesToAddressCosmos } from '@hyperlane-xyz/utils';

import { Contexts } from '../config/contexts.js';
import quoteSubmitterAddresses from '../config/quotesubmitter.json' with { type: 'json' };
import { getAgentConfig } from '../scripts/agent-utils.js';
import { getEnvironmentConfig } from '../scripts/core-utils.js';
import {
  KeyFunderHelmManager,
  getKeyFunderConfig,
} from '../src/funding/key-funder.js';
import { readRebalancerConfig } from '../src/rebalancer/config.js';
import { Role } from '../src/roles.js';
import { getInfraPath } from '../src/utils/utils.js';

describe('KeyFunderHelmManager', () => {
  it('funds Elysium and HyperEVM gas for the configured inventory address', async () => {
    const manager = KeyFunderHelmManager.forEnvironment(
      'mainnet3',
      'test-registry-commit',
    );
    const values = await manager.helmValues();
    const config = KeyFunderConfigSchema.parse(
      YAML.parse(values.hyperlane.keyfunderConfig),
    );
    const route = readRebalancerConfig(
      path.join(
        getInfraPath(),
        'config/environments/mainnet3/rebalancer/USDC/eclipsemainnet-config.yaml',
      ),
    );
    const role = 'hyperlane-inventoryrebalancer';
    expect(config.roles[role].address).to.equal(
      route.config.inventorySigners?.ethereum?.address,
    );
    expect(config.chains.elysium.balances?.[role]).to.equal('0.1');
    expect(config.chains.hyperevm.balances?.[role]).to.equal('0.1');
  });

  it('opts Tempo into pathUSD funding without changing native-send chains', async () => {
    const manager = KeyFunderHelmManager.forEnvironment(
      'mainnet3',
      'test-registry-commit',
    );
    const values = await manager.helmValues();
    const config = KeyFunderConfigSchema.parse(
      YAML.parse(values.hyperlane.keyfunderConfig),
    );
    expect(config.chains.tempo.erc20GasToken).to.deep.equal({
      address: '0x20c0000000000000000000000000000000000000',
      decimals: 6,
    });
    expect(config.chains.tempo.balances?.['hyperlane-relayer']).to.equal('25');
    expect(config.chains.tempo.igp?.address).to.be.a('string');
    expect(config.chains.arc.erc20GasToken).to.equal(undefined);
    expect(config.chains.ethereum.erc20GasToken).to.equal(undefined);
  });

  it('funds the quote submitter only on CROSS/moonpay EVM origins', async () => {
    const manager = KeyFunderHelmManager.forEnvironment(
      'mainnet3',
      'test-registry-commit',
    );
    const values = await manager.helmValues();
    const config = KeyFunderConfigSchema.parse(
      YAML.parse(values.hyperlane.keyfunderConfig),
    );
    const role = 'hyperlane-quotesubmitter';
    const expectedBalances = new Map([
      ['arbitrum', '0.02'],
      ['base', '0.02'],
      ['bsc', '0.02'],
      ['ethereum', '0.02'],
      ['katana', '0.04'],
      ['polygon', '40'],
    ]);

    expect(config.roles[role].address).to.equal(
      quoteSubmitterAddresses.mainnet3.hyperlane,
    );

    const fundedChains: string[] = [];
    for (const [chain, chainConfig] of Object.entries(config.chains)) {
      const balance = chainConfig.balances?.[role];
      expect(balance).to.equal(expectedBalances.get(chain));
      if (balance) fundedChains.push(chain);
    }
    expect(fundedChains.sort()).to.deep.equal(
      [...expectedBalances.keys()].sort(),
    );
  });

  it('includes configured Cosmos chains in Helm values, role chainAddresses, IGP claims, and sweep overrides', async () => {
    const envConfig = getEnvironmentConfig('mainnet3');
    const baseConfig = getKeyFunderConfig(envConfig);
    const agentConfig = getAgentConfig(Contexts.Hyperlane, 'mainnet3');

    const celestiaRelayer = bytesToAddressCosmos(
      new Uint8Array(20).fill(0x21),
      'celestia',
    );
    const celestiaRcRelayer = bytesToAddressCosmos(
      new Uint8Array(20).fill(0x22),
      'celestia',
    );
    const celestiaSweep = bytesToAddressCosmos(
      new Uint8Array(20).fill(0x23),
      'celestia',
    );
    const kyveRelayer = bytesToAddressCosmos(
      new Uint8Array(20).fill(0x24),
      'kyve',
    );

    const manager = new KeyFunderHelmManager(
      {
        ...baseConfig,
        sweepEnabled: true,
        cosmosRoleAddresses: {
          celestia: {
            [Contexts.Hyperlane]: { [Role.Relayer]: celestiaRelayer },
            [Contexts.ReleaseCandidate]: { [Role.Relayer]: celestiaRcRelayer },
          },
          kyve: {
            [Contexts.Hyperlane]: { [Role.Relayer]: kyveRelayer },
          },
        },
        sweepOverrides: {
          ...baseConfig.sweepOverrides,
          celestia: {
            sweepAddress: celestiaSweep,
            targetMultiplier: 1.5,
            triggerMultiplier: 2.0,
          },
        },
      },
      agentConfig,
      'test-registry-commit',
    );

    const values = await manager.helmValues();
    expect(values.hyperlane.chains).to.include('celestia');
    expect(values.hyperlane.chains).to.include('kyve');
    expect(values.hyperlane.cosmosChains).to.deep.equal(['celestia', 'kyve']);

    const config = KeyFunderConfigSchema.parse(
      YAML.parse(values.hyperlane.keyfunderConfig),
    );

    expect(config.roles['hyperlane-relayer'].chainAddresses).to.deep.equal({
      celestia: celestiaRelayer,
      kyve: kyveRelayer,
    });
    expect(config.roles['rc-relayer'].chainAddresses).to.deep.equal({
      celestia: celestiaRcRelayer,
    });

    expect(config.chains.celestia.balances?.['hyperlane-relayer']).to.equal(
      '12',
    );
    expect(config.chains.celestia.balances?.['rc-relayer']).to.equal('2.4');
    expect(config.chains.celestia.igp?.claimThreshold).to.equal('2.4');
    expect(config.chains.celestia.igp?.address).to.be.a('string');
    expect(config.chains.celestia.sweep).to.deep.equal({
      enabled: true,
      address: celestiaSweep,
      threshold: '18',
      targetMultiplier: 1.5,
      triggerMultiplier: 2.0,
    });

    expect(config.chains.kyve.balances?.['hyperlane-relayer']).to.equal('500');
    expect(config.chains.kyve.balances?.['rc-relayer']).to.equal(undefined);
    expect(config.chains.kyve.igp?.claimThreshold).to.equal('100.0');
    expect(config.chains.kyve.sweep).to.equal(undefined);

    const renderedManifest = execFileSync(
      'helm',
      [
        'template',
        manager.helmReleaseName,
        manager.helmChartPath,
        '--namespace',
        manager.namespace,
        '-f',
        '-',
      ],
      {
        input: YAML.stringify(values),
        encoding: 'utf-8',
      },
    );
    expect(renderedManifest).to.include('HYP_KEY_CELESTIA:');
    expect(renderedManifest).to.include('HYP_KEY_KYVE:');
    expect(renderedManifest).to.include('RPC_URL_CELESTIA:');
    expect(renderedManifest).to.include('RPC_URL_KYVE:');
    expect(renderedManifest).to.include(
      'key: hyperlane-mainnet3-celestia-key-deployer',
    );
    expect(renderedManifest).to.include('key: mainnet3-rpc-endpoints-celestia');
  });

  it('rejects Cosmos role addresses whose Bech32 prefix does not match the chain', async () => {
    const envConfig = getEnvironmentConfig('mainnet3');
    const baseConfig = getKeyFunderConfig(envConfig);
    const agentConfig = getAgentConfig(Contexts.Hyperlane, 'mainnet3');
    const wrongPrefixAddr = bytesToAddressCosmos(
      new Uint8Array(20).fill(0x24),
      'kyve',
    );

    const manager = new KeyFunderHelmManager(
      {
        ...baseConfig,
        cosmosRoleAddresses: {
          celestia: {
            [Contexts.Hyperlane]: { [Role.Relayer]: wrongPrefixAddr },
          },
        },
      },
      agentConfig,
      'test-registry-commit',
    );

    let caughtError: unknown;
    try {
      await manager.helmValues();
    } catch (error) {
      caughtError = error;
    }

    expect(caughtError).to.be.instanceOf(Error);
    expect((caughtError as Error).message).to.include(
      'has Bech32 prefix "kyve", expected "celestia"',
    );
  });

  it('rejects non-EVM sweep override addresses on EVM chains', async () => {
    const envConfig = getEnvironmentConfig('mainnet3');
    const baseConfig = getKeyFunderConfig(envConfig);
    const agentConfig = getAgentConfig(Contexts.Hyperlane, 'mainnet3');
    const cosmosSweepAddr = bytesToAddressCosmos(
      new Uint8Array(20).fill(0x25),
      'celestia',
    );

    const manager = new KeyFunderHelmManager(
      {
        ...baseConfig,
        sweepEnabled: true,
        sweepOverrides: {
          ...baseConfig.sweepOverrides,
          ethereum: {
            sweepAddress: cosmosSweepAddr,
            targetMultiplier: 1.5,
            triggerMultiplier: 2.0,
          },
        },
      },
      agentConfig,
      'test-registry-commit',
    );

    let caughtError: unknown;
    try {
      await manager.helmValues();
    } catch (error) {
      caughtError = error;
    }

    expect(caughtError).to.be.instanceOf(Error);
    expect((caughtError as Error).message).to.include(
      `Invalid EVM sweep address "${cosmosSweepAddr}" for chain ethereum`,
    );
  });
});
