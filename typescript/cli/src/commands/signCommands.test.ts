import { expect } from 'chai';
import fs from 'fs';
import os from 'os';
import path from 'path';
import sinon from 'sinon';

import { MultiProtocolProvider, MultiProvider } from '@hyperlane-xyz/sdk';
import { PartialRegistry } from '@hyperlane-xyz/registry';
import { ProtocolType, rootLogger } from '@hyperlane-xyz/utils';

import { resolveChains } from '../context/strategies/chain/chainResolver.js';
import { runWarpRouteDuster } from '../duster/runner.js';

import {
  CONDITIONAL_SIGN_COMMANDS,
  SIGN_COMMANDS,
  isSignCommand,
} from './signCommands.js';

describe('signCommands', () => {
  afterEach(() => {
    sinon.restore();
  });

  describe('isSignCommand', () => {
    it('returns true for commands in SIGN_COMMANDS', () => {
      for (const cmd of SIGN_COMMANDS) {
        expect(isSignCommand({ _: [cmd] })).to.be.true;
      }
    });

    it('returns true for subcommands in SIGN_COMMANDS', () => {
      for (const cmd of SIGN_COMMANDS) {
        expect(isSignCommand({ _: ['parent', cmd] })).to.be.true;
      }
    });

    it('returns false for non-sign commands', () => {
      expect(isSignCommand({ _: ['read'] })).to.be.false;
      expect(isSignCommand({ _: ['config'] })).to.be.false;
      expect(isSignCommand({ _: ['help'] })).to.be.false;
    });

    describe('conditional sign commands', () => {
      it('status command returns false without --relay flag', () => {
        expect(isSignCommand({ _: ['status'] })).to.be.false;
        expect(isSignCommand({ _: ['status'], relay: false })).to.be.false;
      });

      it('status command returns true with --relay flag', () => {
        expect(isSignCommand({ _: ['status'], relay: true })).to.be.true;
      });

      it('status subcommand returns false without --relay flag', () => {
        expect(isSignCommand({ _: ['parent', 'status'] })).to.be.false;
        expect(isSignCommand({ _: ['parent', 'status'], relay: false })).to.be
          .false;
      });

      it('status subcommand returns true with --relay flag', () => {
        expect(isSignCommand({ _: ['parent', 'status'], relay: true })).to.be
          .true;
      });

      it('warp duster subcommand requires signing keys unless --dry-run or config dryRun is set', () => {
        expect(isSignCommand({ _: ['warp', 'duster'] })).to.be.true;
        expect(isSignCommand({ _: ['warp', 'dust'] })).to.be.true;
        expect(isSignCommand({ _: ['warp', 'duster'], dryRun: false })).to.be
          .true;
        expect(isSignCommand({ _: ['warp', 'duster'], dryRun: true })).to.be
          .false;
        expect(isSignCommand({ _: ['warp', 'dust'], dryRun: true })).to.be
          .false;

        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sign-duster-'));
        try {
          const dryCfg = path.join(tmpDir, 'dry.yaml');
          fs.writeFileSync(dryCfg, 'dryRun: true\n');
          expect(isSignCommand({ _: ['warp', 'duster'], config: dryCfg })).to.be
            .false;
        } finally {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        }
      });

      it('logs caught config read errors instead of swallowing silently', () => {
        const debugSpy = sinon.spy(rootLogger, 'debug');
        const missingPath = path.join(
          os.tmpdir(),
          `nonexistent-duster-${Date.now()}.yaml`,
        );

        expect(isSignCommand({ _: ['warp', 'duster'], config: missingPath })).to
          .be.true;
        expect(debugSpy.calledOnce).to.be.true;
      });

      it('reuses a single captured config snapshot across signing check, chain resolution, and execution', async () => {
        const tmpDir = fs.mkdtempSync(
          path.join(os.tmpdir(), 'sign-duster-snapshot-'),
        );
        try {
          const cfgPath = path.join(tmpDir, 'duster.json');
          const routerAddress = '0x1111111111111111111111111111111111111111';
          fs.writeFileSync(
            cfgPath,
            JSON.stringify({
              dryRun: true,
              chains: {
                ethereum: {
                  routers: [routerAddress],
                },
              },
            }),
          );

          const metadata = {
            ethereum: {
              name: 'ethereum',
              chainId: 1,
              domainId: 1,
              protocol: ProtocolType.Ethereum,
              rpcUrls: [{ http: 'http://127.0.0.1:8545' }],
            },
          };
          const multiProvider = new MultiProvider(metadata);
          const provider = multiProvider.getProvider('ethereum');
          sinon.stub(provider, 'getBlockNumber').resolves(10);
          sinon.stub(provider, 'getLogs').resolves([]);

          const registry = new PartialRegistry({ chainMetadata: metadata });
          const context = {
            registry,
            chainMetadata: multiProvider.metadata,
            multiProvider,
            multiProtocolProvider: new MultiProtocolProvider(metadata),
            altVmProviders: {},
            altVmSigners: {},
            supportedProtocols: [ProtocolType.Ethereum],
            skipConfirmation: true,
          };

          const argv = {
            _: ['warp', 'duster'],
            config: cfgPath,
            context,
          };

          expect(isSignCommand(argv)).to.be.false;

          // Mutate the on-disk config to dryRun: false after isSignCommand ran
          fs.writeFileSync(
            cfgPath,
            JSON.stringify({
              dryRun: false,
              chains: {
                ethereum: {
                  routers: [routerAddress],
                },
              },
            }),
          );

          const chains = await resolveChains(argv);
          expect(chains).to.deep.equal(['ethereum']);
          expect(context).to.have.property('dusterConfigFile');

          // Execution still runs in dryRun mode using the initial snapshot (no signer required)
          const summary = await runWarpRouteDuster({
            context,
            configPath: cfgPath,
            once: true,
          });
          expect(summary?.totalFailed).to.equal(0);
        } finally {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        }
      });
    });
  });

  describe('CONDITIONAL_SIGN_COMMANDS', () => {
    it('includes status and duster commands', () => {
      expect(CONDITIONAL_SIGN_COMMANDS).to.include('status');
      expect(CONDITIONAL_SIGN_COMMANDS).to.include('duster');
      expect(CONDITIONAL_SIGN_COMMANDS).to.include('dust');
    });
  });
});
