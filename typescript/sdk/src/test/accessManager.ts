import { ContractFactory, Signer } from 'ethers';

import { IAccessManager, IAccessManager__factory } from '@hyperlane-xyz/core';
import { Address } from '@hyperlane-xyz/utils';

import { ACCESS_MANAGER_CREATION_CODE } from './accessManagerCode.js';

/**
 * Deploys an OpenZeppelin v5 AccessManager from its recorded creation code, as
 * `@hyperlane-xyz/core` does not ship one.
 */
export async function deployTestAccessManager(
  signer: Signer,
  initialAdmin: Address,
): Promise<IAccessManager> {
  const factory = new ContractFactory(
    [...IAccessManager__factory.abi, 'constructor(address initialAdmin)'],
    ACCESS_MANAGER_CREATION_CODE,
    signer,
  );
  const contract = await factory.deploy(initialAdmin);
  await contract.deployed();
  return IAccessManager__factory.connect(contract.address, signer);
}
