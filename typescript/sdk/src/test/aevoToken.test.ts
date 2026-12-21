import { rejects } from 'node:assert/strict';

import { expect } from 'chai';
import { Wallet, providers } from 'ethers';
import sinon from 'sinon';

import { deployAevoXERC20Token } from './aevoToken.js';

describe('deployAevoXERC20Token provider checks', () => {
  it('uses a JSON-RPC provider without requiring the SDK constructor', async () => {
    const send = sinon.stub().rejects(new Error('first RPC'));
    const provider = Object.assign(new providers.BaseProvider(31337), {
      send,
      getSigner: sinon.stub(),
    });
    const deployer = Wallet.createRandom().connect(provider);

    await rejects(deployAevoXERC20Token({ deployer }), /first RPC/);
    expect(send.firstCall.args[0]).to.equal('hardhat_setCode');
  });

  it('rejects a provider without getSigner before changing node state', async () => {
    const send = sinon.stub();
    const provider = Object.assign(new providers.BaseProvider(31337), { send });
    const deployer = Wallet.createRandom().connect(provider);

    await rejects(deployAevoXERC20Token({ deployer }), /JSON-RPC provider/);
    expect(send.called).to.be.false;
  });
});
