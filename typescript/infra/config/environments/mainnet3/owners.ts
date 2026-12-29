import { ChainMap, OwnableConfig } from '@hyperlane-xyz/sdk';
import { Address, mustGet } from '@hyperlane-xyz/utils';

import { GovernanceType } from '../../../src/governanceTypes.js';

import { ethereumChainNames } from './chains.js';
import { awIcasLegacy } from './governance/ica/_awLegacy.js';
import { regularIcasLegacy } from './governance/ica/_regularLegacy.js';
import { regularIcas } from './governance/ica/regular.js';
import { awSafes } from './governance/safe/aw.js';
import { regularSafes } from './governance/safe/regular.js';
import { TimelockPurpose } from './governance/timelock/core.js';
import { getGovernanceTimelocks } from './governance/utils.js';

// Explicit activation. Predeploying another controller must not change ownership.
export const upgradeTimelocks: ChainMap<Address | undefined> = {
  arbitrum: mustGet(
    getGovernanceTimelocks(
      GovernanceType.AbacusWorks,
      TimelockPurpose.CoreUpgrade,
    ),
    'arbitrum',
  ),
};

export const timelocks: ChainMap<Address> = {
  ...upgradeTimelocks,
  ethereum: '0x59cf937Ea9FA9D7398223E3aA33d92F7f5f986A2', // symbiotic network timelock
};

export const icaOwnerChain = 'ethereum';
export const DEPLOYER = '0xa7ECcdb9Be08178f896c26b7BbD8C3D4E844d9Ba';

// Dedicated Haggis deployer key (GCP secret `mainnet3-haggis-deployer-key`).
// Staging routes are owned by this address so Haggis can iterate on them without
// governance, using the same key it deploys and runs `warp apply` with.
export const HAGGIS_DEPLOYER = '0x22EA0e66c9aFe2879135f4d16B5627454C53877e';

// Dedicated Turnkey pauser: pause() can be signed solo by services, unpause()
// requires rootUser approval. Any pausable module owned by this address is covered.
export const PAUSER = '0x60Cc386C85717CB51C2827A75e14826883dF5da4';

// Celestia multisig that owns the eden core deployment.
// IGP/oracle ownership stays with the deployer.
export const EDEN_CORE_OWNER = '0x260eDfa1d9f7Ec832E079f90c043360d394d2ce4';

export const ethereumChainOwners: ChainMap<OwnableConfig> = Object.fromEntries(
  ethereumChainNames.map((local) => {
    const owner =
      regularSafes[local] ??
      regularIcas[local] ??
      regularIcasLegacy[local] ??
      awIcasLegacy[local] ??
      awSafes[local] ??
      DEPLOYER;

    return [
      local,
      {
        owner,
        ownerOverrides: {
          proxyAdmin: upgradeTimelocks[local] ?? owner,
          validatorAnnounce: DEPLOYER, // unused
          testRecipient: DEPLOYER,
          fallbackRoutingHook: DEPLOYER,
        },
      },
    ];
  }),
);

export const chainOwners: ChainMap<OwnableConfig> = {
  ...ethereumChainOwners,
  solanamainnet: {
    // Squads multisig
    owner: 'BNGDJ1h9brgt6FFVd8No1TVAH48Fp44d7jkuydr1URwJ',
  },
  eclipsemainnet: {
    // Squads multisig
    owner: 'E4TncCw3WMqQZbkACVcomX3HqcSzLfNyhTnqKN1DimGr',
  },
  paradex: {
    owner: '0x41e326bf455461926b9c334d02039cb0d4f09698c5158ef8d939b33b240a0e0',
  },
  kyve: {
    owner: 'TODO: configure kyve owner',
  },
  sonicsvm: {
    // Will move to a Squads once it's live
    owner: '9bRSUPjfS3xS6n5EfkJzHFTRDa4AHLda8BU2pP4HoWnf',
  },
  starknet: {
    owner: '0x06aE465e0c05735820a75500c40CB4dAbBe46eBF1F1665f9ba3f9a7Dcc78a6D1',
  },
  solaxy: {
    owner: '9bRSUPjfS3xS6n5EfkJzHFTRDa4AHLda8BU2pP4HoWnf',
  },
  celestia: {
    owner: 'TODO: configure celestia owner',
  },
  radix: {
    owner: 'account_rdx1280taxhhnuek02y59yapsg4kjtux954qkyufpwmy4dlfcxdrjzr7fj',
  },
  aleo: {
    owner: 'TODO: configure aleo owner',
  },
};
