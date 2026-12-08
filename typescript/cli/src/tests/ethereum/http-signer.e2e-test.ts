import { expect } from 'chai';
import { Wallet, ethers } from 'ethers';
import { rmSync } from 'node:fs';
import { $ } from 'zx';

import { HttpServer } from '@hyperlane-xyz/http-registry-server';
import { FileSystemRegistry } from '@hyperlane-xyz/registry/fs';
import { ProtocolType, assert } from '@hyperlane-xyz/utils';

import { writeYamlOrJson } from '../../utils/files.js';
import { LocalWalletSignerBackend } from '../helpers/http-signer-backends.js';
import { localTestRunCmdPrefix } from './commands/helpers.js';

import {
  ANVIL_KEY,
  CHAIN_NAME_2,
  DEFAULT_E2E_TEST_TIMEOUT,
  REGISTRY_PATH,
  TEMP_PATH,
} from './consts.js';

const TOKEN = 'ab'.repeat(32);

describe('HTTP signer Anvil e2e', function () {
  this.timeout(DEFAULT_E2E_TEST_TIMEOUT);

  let server: HttpServer;
  const previousToken = process.env.HYP_HTTP_SIGNER_TOKEN;
  const transactionsPath = `${TEMP_PATH}/http-signer-transactions.json`;
  const receiptsPath = `${TEMP_PATH}/http-signer-receipts`;

  afterEach(async () => {
    await server?.stop();
    rmSync(transactionsPath, { force: true });
    rmSync(receiptsPath, { recursive: true, force: true });
    if (previousToken === undefined) delete process.env.HYP_HTTP_SIGNER_TOKEN;
    else process.env.HYP_HTTP_SIGNER_TOKEN = previousToken;
  });

  it('populates, remotely signs, broadcasts, and confirms a real transaction', async () => {
    process.env.HYP_HTTP_SIGNER_TOKEN = TOKEN;
    const registry = new FileSystemRegistry({ uri: REGISTRY_PATH });
    const metadata = await registry.getMetadata();
    const wallet = new Wallet(ANVIL_KEY);
    const backend = new LocalWalletSignerBackend(wallet);
    server = await HttpServer.create(async () => registry, {
      signerToken: TOKEN,
      signers: { [ProtocolType.Ethereum]: backend },
    });
    const listener = await server.start('0');
    const address = listener.address();
    assert(
      typeof address === 'object' && address !== null,
      'Expected signer server TCP address',
    );
    const port = address.port;
    const serverUrl = `http://127.0.0.1:${port}`;
    const signerUrl = `${serverUrl}#${wallet.address}`;

    const recipient = Wallet.createRandom().address;
    const chainMetadata = metadata[CHAIN_NAME_2];
    const rpcUrl = chainMetadata.rpcUrls[0];
    assert(rpcUrl, `Expected an RPC URL for ${CHAIN_NAME_2}`);
    const provider = new ethers.providers.JsonRpcProvider(rpcUrl.http);
    const value = ethers.BigNumber.from(12_345);
    const balanceBefore = await provider.getBalance(recipient);
    writeYamlOrJson(
      transactionsPath,
      [
        {
          chainId: chainMetadata.chainId,
          to: recipient,
          value: value.toString(),
          data: '0x',
        },
      ],
      'json',
    );

    const result = await $`${localTestRunCmdPrefix()} hyperlane submit \
      --registry ${serverUrl} \
      --transactions ${transactionsPath} \
      --receipts ${receiptsPath} \
      --key ${signerUrl} \
      --verbosity debug \
      --yes`;

    expect(result.exitCode).to.equal(0);
    expect(result.stdout).to.include('Submission complete');
    expect(
      (await provider.getBalance(recipient)).eq(balanceBefore.add(value)),
    ).to.equal(true);
  });
});
