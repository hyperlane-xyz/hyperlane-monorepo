import { rejects } from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect } from 'chai';

import { Modules } from '../scripts/agent-utils.js';
import { runCoreIsms } from '../scripts/core-ism.js';
import { getCheckDeployArgs } from '../scripts/check/check-utils.js';
import { routeAction } from '../src/govern/core-ism.js';

describe('core ISM governance', () => {
  it('only appends missing origins on an incremental router', () => {
    expect(routeAction(true, [1], [1, 2], [])).to.equal('append');
    expect(routeAction(true, [2, 1], [1, 2], [])).to.equal('none');
  });
  it('replaces a mutable router even with identical routes', () => {
    expect(routeAction(false, [1], [1], [])).to.equal('replace');
  });
  it('routes mixed additions and edits through the timelock', () => {
    expect(routeAction(true, [1], [1, 2], [1])).to.equal('replace');
  });
  it('never silently drops an enrolled origin', () => {
    for (const incremental of [true, false])
      expect(() => routeAction(incremental, [1, 2], [2], [])).to.throw(
        'drop enrolled origins: 1',
      );
  });
  it('rejects transaction exports that alias the setup record', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'core-ism-'));
    try {
      const coreSetup = path.join(dir, 'setup.json');
      const link = path.join(dir, 'link.json');
      const alias = path.join(dir, 'alias.json');
      fs.writeFileSync(coreSetup, '{}');
      fs.symlinkSync(coreSetup, link);
      fs.linkSync(coreSetup, alias);
      for (const output of [coreSetup, link, alias]) {
        await rejects(
          runCoreIsms(
            {
              environment: 'mainnet3',
              module: Modules.CORE,
              chains: ['base'],
              coreSetup,
            },
            'check',
            output,
          ),
          /separate transaction output file/,
        );
      }
    } finally {
      fs.rmSync(dir, { recursive: true });
    }
  });
  it('rejects direct governance and conflicting previews', () => {
    const parse = (...args: string[]) =>
      getCheckDeployArgs()
        .exitProcess(false)
        .showHelpOnFail(false)
        .parseSync([
          '-e',
          'mainnet3',
          '-m',
          'core',
          '-c',
          'base',
          '--coreSetup',
          'base.json',
          ...args,
        ]);
    expect(() => parse('--govern')).to.throw('--coreSetup');
    expect(() => parse('--coreShadow', 'shadow.json')).to.throw('--coreSetup');
    expect(parse('--transactionsFile', 'calls.json').transactionsFile).to.equal(
      'calls.json',
    );
  });
});
