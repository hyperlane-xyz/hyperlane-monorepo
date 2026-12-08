import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { expect } from 'chai';

const cli = fileURLToPath(new URL('../../cli.ts', import.meta.url));

describe('status JSON CLI startup', function () {
  this.timeout(30_000);

  function invoke(...args: string[]) {
    return spawnSync(process.execPath, ['--import', 'tsx/esm', cli, ...args], {
      encoding: 'utf8',
      env: { ...process.env, CI: '1', HYPERLANE_SKIP_VERSION_CHECK: '1' },
      input: '',
      timeout: 20_000,
    });
  }

  it('rejects JSON plus relay without startup output or a key prompt', () => {
    const result = invoke('status', '--json', '--origin', 'ethereum', '--id', '0x01', '--relay');
    expect(result.error).to.equal(undefined);
    expect(result.status).to.equal(1);
    expect(result.stdout).to.equal('');
    expect(result.stderr).to.include('cannot be combined with --relay');
  });

  it('rejects missing JSON identifiers without printing the startup banner', () => {
    const result = invoke('status', '--json', '--origin', 'ethereum');
    expect(result.error).to.equal(undefined);
    expect(result.status).to.equal(1);
    expect(result.stdout).to.equal('');
    expect(result.stderr).to.include('--id or --dispatchTx');
  });
});
