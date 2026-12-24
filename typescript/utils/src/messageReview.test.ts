import { expect } from 'chai';

import { reviewPackedMessage } from './messageReview.js';
import { formatMessage, messageId } from './messages.js';

describe('reviewPackedMessage', () => {
  const sender = '0x' + '11'.repeat(32);
  const recipient = '0x' + '22'.repeat(32);
  const message = formatMessage(3, 7, 1, sender, 2, recipient, '0xabcd');
  const policy = {
    version: 3,
    origin: 1,
    destination: 2,
    sender,
    recipient,
    maxBodyBytes: 2,
    expectedMessageId: messageId(message),
  };

  it('checks actual bytes and exact reviewed digest', () => {
    const result = reviewPackedMessage(message, policy);
    expect(result.id).to.equal(policy.expectedMessageId);
    expect(result.bodyBytes).to.equal(2);
    expect(result.parsed.nonce).to.equal(7);
  });

  it('rejects wrong route, recipient, body size and invalid policy', () => {
    expect(() => reviewPackedMessage(message, { ...policy, destination: 9 })).to.throw();
    expect(() => reviewPackedMessage(message, { ...policy, recipient: sender })).to.throw();
    expect(() => reviewPackedMessage(message, { ...policy, maxBodyBytes: 1 })).to.throw();
    expect(() => reviewPackedMessage(message, { ...policy, origin: -1 })).to.throw();
    expect(() => reviewPackedMessage(message, { ...policy, version: 4 })).to.throw();
  });

  it('rejects truncated input and changed payloads', () => {
    expect(() => reviewPackedMessage('0x1234', policy)).to.throw();
    expect(() => reviewPackedMessage(message + 'f', policy)).to.throw();
    const changed = formatMessage(3, 7, 1, sender, 2, recipient, '0xabce');
    expect(() => reviewPackedMessage(changed, policy)).to.throw('Packed message changed since review');
  });
});
