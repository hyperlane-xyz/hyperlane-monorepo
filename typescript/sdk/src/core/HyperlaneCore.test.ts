import { expect } from 'chai';
import sinon from 'sinon';

import { MultiProvider } from '../providers/MultiProvider.js';

import { HyperlaneCore } from './HyperlaneCore.js';

describe('HyperlaneCore', () => {
  describe('fromEnvironment', () => {
    // eslint-disable-next-line jest/expect-expect -- testing factory doesn't throw
    it('creates an object for testnet', async () => {
      const multiProvider = MultiProvider.createTestMultiProvider();
      HyperlaneCore.fromAddressesMap({ test1: {} }, multiProvider);
    });
  });
  describe('onDispatch', () => {
    function makeMailbox() {
      return {
        filters: { Dispatch: () => ({ topics: ['Dispatch'] }) },
        on: sinon.stub(),
        off: sinon.stub(),
      };
    }

    it('removes only listeners registered by its own subscription', () => {
      const mailbox = makeMailbox();
      const core: HyperlaneCore = Object.assign(
        Object.create(HyperlaneCore.prototype),
        {
          contractsMap: { test1: { mailbox } },
          logger: { debug: () => {} },
        },
      );
      const first = core.onDispatch(async () => {});
      const second = core.onDispatch(async () => {});
      expect(mailbox.on.callCount).to.equal(2);

      first.removeHandler();
      expect(mailbox.off.callCount).to.equal(1);
      expect(mailbox.off.firstCall.args[0]).to.equal(mailbox.on.firstCall.args[0]);
      expect(mailbox.off.firstCall.args[1]).to.equal(mailbox.on.firstCall.args[1]);
      expect(mailbox.off.firstCall.args[1]).not.to.equal(
        mailbox.on.secondCall.args[1],
      );

      first.removeHandler();
      expect(mailbox.off.callCount).to.equal(1);

      second.removeHandler();
      expect(mailbox.off.callCount).to.equal(2);
      expect(mailbox.off.secondCall.args[0]).to.equal(mailbox.on.secondCall.args[0]);
      expect(mailbox.off.secondCall.args[1]).to.equal(mailbox.on.secondCall.args[1]);
    });

    it('supports partial cleanup without affecting other chains', () => {
      const first = makeMailbox();
      const second = makeMailbox();
      const core: HyperlaneCore = Object.assign(
        Object.create(HyperlaneCore.prototype),
        {
          contractsMap: { test1: { mailbox: first }, test2: { mailbox: second } },
          logger: { debug: () => {} },
        },
      );
      const subscription = core.onDispatch(async () => {}, ['test1', 'test2']);
      subscription.removeHandler(['test1']);
      expect(first.off.callCount).to.equal(1);
      expect(second.off.callCount).to.equal(0);

      subscription.removeHandler();
      expect(first.off.callCount).to.equal(1);
      expect(second.off.callCount).to.equal(1);
    });
  });

});
