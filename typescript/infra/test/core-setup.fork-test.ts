import { expect } from 'chai';
import { providers, utils } from 'ethers';
import { MultiProvider } from '@hyperlane-xyz/sdk';

import { DEPLOYER } from '../config/environments/mainnet3/owners.js';
import { getChain } from '../config/registry.js';
import { CoreSetup, provisionCore } from '../scripts/keys/core-setup.js';

// Local Anvil forks of Ethereum (18545) and Base (18546). No live signer.
(process.env.CORE_FORK_TEST === '1' ? describe : describe.skip)(
  'core provisioning on Base',
  function () {
    this.timeout(240000);
    const provider = new providers.JsonRpcProvider('http://127.0.0.1:18546');
    const ethereum = new providers.JsonRpcProvider('http://127.0.0.1:18545');
    const multiProvider = new MultiProvider({
      base: {
        ...getChain('base'),
        blockExplorers: [],
        blocks: { confirmations: 1 },
      },
      ethereum: {
        ...getChain('ethereum'),
        blockExplorers: [],
        blocks: { confirmations: 1 },
      },
    });
    const setup: CoreSetup = {
      chain: 'base',
      recoveryKey: utils.getAddress(
        '0x1111111111111111111111111111111111111111',
      ),
    };
    let snapshot: string;
    before(async () => {
      for (const fork of [provider, ethereum])
        expect(await fork.send('web3_clientVersion', [])).to.match(/anvil/i);
      snapshot = await provider.send('evm_snapshot', []);
      await provider.send('anvil_impersonateAccount', [DEPLOYER]);
      await provider.send('anvil_setBalance', [
        DEPLOYER,
        '0x56BC75E2D63100000',
      ]);
      multiProvider.setProviders({ base: provider, ethereum });
      multiProvider.setSigner('base', provider.getSigner(DEPLOYER));
    });
    after(async () => {
      if (snapshot) {
        await provider.send('anvil_stopImpersonatingAccount', [DEPLOYER]);
        await provider.send('evm_revert', [snapshot]);
      }
    });
    it('provisions the DAO ISM, both ICAs and both controllers once', async () => {
      const writes: CoreSetup[] = [];
      const save = (state: CoreSetup) => writes.push({ ...state });
      await provisionCore(multiProvider, setup, 'accounts', save);
      await provisionCore(multiProvider, setup, 'controllers', save);
      expect(setup.regularIca).not.to.equal(setup.awIca);
      expect(setup.coreConfig).not.to.equal(setup.coreUpgrade);
      expect(writes).to.have.length(7);
      const before = await provider.getTransactionCount(DEPLOYER);
      await provisionCore(multiProvider, setup, 'accounts', save);
      await provisionCore(multiProvider, setup, 'controllers', save);
      expect(writes).to.have.length(7);
      expect(await provider.getTransactionCount(DEPLOYER)).to.equal(before);
    });
  },
);
