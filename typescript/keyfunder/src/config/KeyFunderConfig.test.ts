import { expect } from 'chai';
import fs from 'fs';
import os from 'os';
import path from 'path';
import sinon from 'sinon';

import { KeyFunderConfigLoader } from './KeyFunderConfig.js';
import { resolveBridgeStateFilePath } from './resolveBridgeStateFile.js';
import {
  ArbitrumOrbitBridgeMode,
  BridgeStack,
  OpStackBridgeMode,
} from './types.js';

describe('KeyFunderConfigLoader', () => {
  let fsExistsStub: sinon.SinonStub;
  let fsReadFileStub: sinon.SinonStub;

  beforeEach(() => {
    fsExistsStub = sinon.stub(fs, 'existsSync');
    fsReadFileStub = sinon.stub(fs, 'readFileSync');
  });

  afterEach(() => {
    sinon.restore();
  });

  describe('load', () => {
    it('should load valid config from file', () => {
      const configYaml = `
version: "1"
roles:
  hyperlane-relayer:
    address: "0x74cae0ecc47b02ed9b9d32e000fd70b9417970c5"
chains:
  ethereum:
    balances:
      hyperlane-relayer: "0.5"
`;
      fsExistsStub.returns(true);
      fsReadFileStub.returns(configYaml);

      const loader = KeyFunderConfigLoader.load('/path/to/config.yaml');

      expect(loader.config.version).to.equal('1');
      expect(loader.config.roles['hyperlane-relayer'].address).to.equal(
        '0x74cae0ecc47b02ed9b9d32e000fd70b9417970c5',
      );
      expect(loader.config.chains.ethereum.balances).to.deep.equal({
        'hyperlane-relayer': '0.5',
      });
    });

    it('should throw if file does not exist', () => {
      fsExistsStub.returns(false);

      expect(() => KeyFunderConfigLoader.load('/nonexistent.yaml')).to.throw(
        'Config file not found',
      );
    });

    it('should throw on invalid config', () => {
      const invalidYaml = `
version: "2"
roles: {}
chains: {}
`;
      fsExistsStub.returns(true);
      fsReadFileStub.returns(invalidYaml);

      expect(() => KeyFunderConfigLoader.load('/path/to/config.yaml')).to.throw(
        'Invalid keyfunder config',
      );
    });
  });

  describe('fromObject', () => {
    it('should create loader from valid object', () => {
      const config = {
        version: '1' as const,
        roles: {
          'hyperlane-relayer': {
            address: '0x74cae0ecc47b02ed9b9d32e000fd70b9417970c5',
          },
        },
        chains: {
          ethereum: {
            balances: {
              'hyperlane-relayer': '0.5',
            },
          },
        },
      };

      const loader = KeyFunderConfigLoader.fromObject(config);
      expect(loader.config.chains.ethereum.balances).to.deep.equal({
        'hyperlane-relayer': '0.5',
      });
    });

    it('should throw on invalid object', () => {
      const config = {
        version: '2',
        roles: {},
        chains: {},
      };

      expect(() => KeyFunderConfigLoader.fromObject(config as never)).to.throw(
        'Invalid keyfunder config',
      );
    });
  });

  describe('getConfiguredChains', () => {
    it('should return all chain names', () => {
      const config = {
        version: '1' as const,
        roles: {},
        chains: {
          ethereum: {},
          arbitrum: {},
          polygon: {},
        },
      };

      const loader = KeyFunderConfigLoader.fromObject(config);
      const chains = loader.getConfiguredChains();

      expect(chains).to.have.members(['ethereum', 'arbitrum', 'polygon']);
    });
  });

  describe('getRequiredSignerChains', () => {
    it('includes active destinations and their bridge origins while skipping retired origins on skipped destinations', () => {
      const loader = KeyFunderConfigLoader.fromObject({
        version: '1',
        roles: {
          relayer: {
            address: '0x74cae0ecc47b02ed9b9d32e000fd70b9417970c5',
          },
        },
        chainsToSkip: ['retiredrollup', 'ethereum'],
        chains: {
          ethereum: {
            balances: { relayer: '1' },
          },
          retiredrollup: {
            balances: { relayer: '0.5' },
            bridge: {
              stack: BridgeStack.OpStack,
              originChain: 'retiredl1',
              mode: OpStackBridgeMode.OptimismPortal,
              bridgeContract: '0x3333333333333333333333333333333333333333',
            },
          },
          mode: {
            balances: { relayer: '0.5' },
            bridge: {
              stack: BridgeStack.OpStack,
              originChain: 'ethereum',
              mode: OpStackBridgeMode.OptimismPortal,
              bridgeContract: '0x3333333333333333333333333333333333333333',
            },
          },
          xai: {
            balances: { relayer: '1' },
            bridge: {
              stack: BridgeStack.ArbitrumOrbit,
              originChain: 'arbitrum',
              mode: ArbitrumOrbitBridgeMode.RetryableTicket,
              inboxAddress: '0x5555555555555555555555555555555555555555',
            },
          },
        },
      });

      expect(loader.getChainsToProcess()).to.deep.equal(['mode', 'xai']);
      expect(loader.getRequiredSignerChains()).to.deep.equal([
        'mode',
        'xai',
        'ethereum',
        'arbitrum',
      ]);
    });
  });

  describe('resolveBridgeStateFilePath', () => {
    it('rejects empty KEYFUNDER_BRIDGE_STATE_FILE and accepts valid explicit paths', () => {
      sinon.restore();
      const tmpRoot = fs.mkdtempSync(
        path.join(os.tmpdir(), 'keyfunder-state-path-'),
      );
      try {
        const stateDir = path.join(tmpRoot, 'state');
        const otherDir = path.join(tmpRoot, 'ephemeral');
        fs.mkdirSync(stateDir, { recursive: true });
        fs.mkdirSync(otherDir, { recursive: true });

        const loader = KeyFunderConfigLoader.fromObject({
          version: '1',
          roles: {},
          chains: {},
        });

        expect(() =>
          resolveBridgeStateFilePath({
            config: loader.config,
            configFile: path.join(tmpRoot, 'keyfunder.yaml'),
            envBridgeStateFile: '   ',
          }),
        ).to.throw(
          'KEYFUNDER_BRIDGE_STATE_FILE environment variable must not be empty when set',
        );

        expect(
          resolveBridgeStateFilePath({
            config: loader.config,
            configFile: path.join(tmpRoot, 'keyfunder.yaml'),
            envBridgeStateFile: '/state/bridge-state.json',
          }),
        ).to.equal('/state/bridge-state.json');

        const conflictingLoader = KeyFunderConfigLoader.fromObject({
          version: '1',
          roles: {},
          bridgeStateFile: path.join(otherDir, 'ephemeral-state.json'),
          chains: {},
        });
        expect(() =>
          resolveBridgeStateFilePath({
            config: conflictingLoader.config,
            configFile: path.join(tmpRoot, 'keyfunder.yaml'),
            envBridgeStateFile: path.join(stateDir, 'bridge-state.json'),
          }),
        ).to.throw('Conflicting bridge state file configuration');
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    });

    it('rejects symlink escapes, symlinked parent escapes for non-existent files, relative traversals, and unresolvable parents', () => {
      sinon.restore();
      const tmpRoot = fs.mkdtempSync(
        path.join(os.tmpdir(), 'keyfunder-symlink-guard-'),
      );
      try {
        const stateDir = path.join(tmpRoot, 'state');
        const outsideDir = path.join(tmpRoot, 'outside');
        fs.mkdirSync(stateDir, { recursive: true });
        fs.mkdirSync(outsideDir, { recursive: true });
        const realStateDir = fs.realpathSync(stateDir);

        // Create `/state/link -> /outside` symlink inside the state volume
        const escapeSubdirLink = path.join(stateDir, 'link');
        fs.symlinkSync(outsideDir, escapeSubdirLink);

        // Create an equivalent symlink `/state-alias -> /state` pointing to the same real directory
        const stateAliasLink = path.join(tmpRoot, 'state-alias');
        fs.symlinkSync(stateDir, stateAliasLink);

        // 1. `/state/link/../bridge.json` resolves via OS symlink traversal to `/tmp/bridge.json` (tmpRoot/bridge.json),
        //    NOT `/state/bridge.json`: must fail both conflict comparison AND expectedStateDir containment!
        const yamlStateLoader = KeyFunderConfigLoader.fromObject({
          version: '1',
          roles: {},
          bridgeStateFile: path.join(stateDir, 'bridge.json'),
          chains: {},
        });
        expect(() =>
          resolveBridgeStateFilePath({
            config: yamlStateLoader.config,
            configFile: path.join(tmpRoot, 'keyfunder.yaml'),
            envBridgeStateFile: `${escapeSubdirLink}/../bridge.json`,
          }),
        ).to.throw('Conflicting bridge state file configuration');

        const plainLoader = KeyFunderConfigLoader.fromObject({
          version: '1',
          roles: {},
          chains: {},
        });
        expect(() =>
          resolveBridgeStateFilePath({
            config: plainLoader.config,
            configFile: path.join(tmpRoot, 'keyfunder.yaml'),
            envBridgeStateFile: `${escapeSubdirLink}/../bridge.json`,
            expectedStateDir: stateDir,
          }),
        ).to.throw('escaping expected directory');

        // 2. Non-existent nested file inside symlinked parent directory (`/state/link/uncreated/bridge.json`)
        //    must resolve through the symlink to `outsideDir/uncreated/bridge.json` and be rejected!
        expect(() =>
          resolveBridgeStateFilePath({
            config: plainLoader.config,
            configFile: path.join(tmpRoot, 'keyfunder.yaml'),
            envBridgeStateFile: path.join(
              escapeSubdirLink,
              'uncreated-subdir',
              'bridge.json',
            ),
            expectedStateDir: stateDir,
          }),
        ).to.throw('escaping expected directory');

        // 3. Direct symbolic link at the state-file target itself (`lstatSync().isSymbolicLink()`) is rejected!
        const outsideFile = path.join(outsideDir, 'target.json');
        fs.writeFileSync(outsideFile, '{}');
        const symlinkedStateFile = path.join(stateDir, 'symlink-state.json');
        fs.symlinkSync(outsideFile, symlinkedStateFile);

        expect(() =>
          resolveBridgeStateFilePath({
            config: plainLoader.config,
            configFile: path.join(tmpRoot, 'keyfunder.yaml'),
            envBridgeStateFile: symlinkedStateFile,
          }),
        ).to.throw('must not be a symbolic link');

        // 4. Relative `..` traversal escaping `expectedStateDir` and `..` across non-existent directories are rejected!
        expect(() =>
          resolveBridgeStateFilePath({
            config: plainLoader.config,
            configFile: path.join(tmpRoot, 'keyfunder.yaml'),
            envBridgeStateFile: `${stateDir}/../outside/bridge.json`,
            expectedStateDir: stateDir,
          }),
        ).to.throw('escaping expected directory');

        expect(() =>
          resolveBridgeStateFilePath({
            config: plainLoader.config,
            configFile: path.join(tmpRoot, 'keyfunder.yaml'),
            envBridgeStateFile: `${stateDir}/does-not-exist/../bridge.json`,
          }),
        ).to.throw('Cannot traverse ".." across non-existent directory');

        // 5. Unresolvable parent directory when reconciling env vs YAML is rejected instead of lexically matching!
        const missingDirLoader = KeyFunderConfigLoader.fromObject({
          version: '1',
          roles: {},
          bridgeStateFile: path.join(tmpRoot, 'missing-mount', 'bridge.json'),
          chains: {},
        });
        expect(() =>
          resolveBridgeStateFilePath({
            config: missingDirLoader.config,
            configFile: path.join(tmpRoot, 'keyfunder.yaml'),
            envBridgeStateFile: path.join(
              tmpRoot,
              'missing-mount',
              'bridge.json',
            ),
          }),
        ).to.throw('Cannot resolve parent directory');

        // 6. Equivalent symlinked mount + `.` segment resolves to the exact canonical file path!
        const resolvedCanonical = resolveBridgeStateFilePath({
          config: yamlStateLoader.config,
          configFile: path.join(tmpRoot, 'keyfunder.yaml'),
          envBridgeStateFile: `${stateAliasLink}/./bridge.json`,
          expectedStateDir: stateDir,
        });
        expect(resolvedCanonical).to.equal(
          path.join(realStateDir, 'bridge.json'),
        );
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    });
  });

  describe('getChainsToProcess', () => {
    it('should exclude skipped chains', () => {
      const config = {
        version: '1' as const,
        roles: {},
        chains: {
          ethereum: {},
          arbitrum: {},
          polygon: {},
        },
        chainsToSkip: ['polygon'],
      };

      const loader = KeyFunderConfigLoader.fromObject(config);
      const chains = loader.getChainsToProcess();

      expect(chains).to.have.members(['ethereum', 'arbitrum']);
      expect(chains).to.not.include('polygon');
    });

    it('should return all chains when none skipped', () => {
      const config = {
        version: '1' as const,
        roles: {},
        chains: {
          ethereum: {},
          arbitrum: {},
        },
      };

      const loader = KeyFunderConfigLoader.fromObject(config);
      const chains = loader.getChainsToProcess();

      expect(chains).to.have.members(['ethereum', 'arbitrum']);
    });
  });
});
