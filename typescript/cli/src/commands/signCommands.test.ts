import { expect } from 'chai';
import fs from 'fs';
import os from 'os';
import path from 'path';

import {
  CONDITIONAL_SIGN_COMMANDS,
  SIGN_COMMANDS,
  isSignCommand,
} from './signCommands.js';

describe('signCommands', () => {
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
