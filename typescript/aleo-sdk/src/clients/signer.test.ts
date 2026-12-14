import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect } from 'chai';

import { TokenType } from '@hyperlane-xyz/provider-sdk/warp';

import { hyp_synthetic } from '../artifacts.js';
import {
  TEST_ALEO_CHAIN_METADATA,
  TEST_ALEO_PRIVATE_KEY,
} from '../testing/constants.js';

import { AleoSigner } from './signer.js';

describe('Aleo warp deployment', () => {
  async function signerWithDeployedPrograms() {
    const signer = await AleoSigner.connectWithSigner(
      TEST_ALEO_CHAIN_METADATA,
      TEST_ALEO_PRIVATE_KEY,
    );
    signer.getAleoClient().getProgram = async () => hyp_synthetic;
    return signer;
  }

  it('reuses a deployed program with the selected suffix', async () => {
    const signer = await signerWithDeployedPrograms();
    const suffix = await signer.getWarpTokenSuffix(
      TokenType.collateral,
      'usdc',
    );
    const programs = await signer.deployProgram(
      'hyp_collateral',
      'core',
      suffix,
    );
    expect(programs.hyp_collateral).to.equal('test_hyp_warp_token_usdc.aleo');
  });

  it('reuses the deployed program named by a compiled override', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'aleo-override-'));
    const previous = process.env['ALEO_HYP_SYNTHETIC'];
    try {
      const file = join(directory, 'route.aleo');
      writeFileSync(
        file,
        hyp_synthetic.replaceAll('hyp_synthetic.aleo', 'route.aleo'),
      );
      process.env['ALEO_HYP_SYNTHETIC'] = file;
      const signer = await signerWithDeployedPrograms();
      const suffix = await signer.getWarpTokenSuffix(
        TokenType.synthetic,
        'usdc',
      );
      const programs = await signer.deployProgram(
        'hyp_synthetic',
        'core',
        suffix,
      );
      expect(programs.hyp_synthetic).to.equal('route.aleo');
    } finally {
      if (previous === undefined) delete process.env['ALEO_HYP_SYNTHETIC'];
      else process.env['ALEO_HYP_SYNTHETIC'] = previous;
      rmSync(directory, { recursive: true });
    }
  });
});
