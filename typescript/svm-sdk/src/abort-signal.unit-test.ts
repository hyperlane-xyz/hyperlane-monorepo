import { expect } from 'chai';
import { afterEach, describe, it } from 'mocha';
import sinon from 'sinon';

import { createTimeoutSignal } from './abort-signal.js';

describe('createTimeoutSignal parent composition', () => {
  it('aborts the signal when the parent aborts mid-flight', () => {
    const parent = new AbortController();
    const { signal, dispose } = createTimeoutSignal(60_000, parent.signal);
    expect(signal.aborted).to.equal(false);

    parent.abort();
    expect(signal.aborted).to.equal(true);
    dispose();
  });

  it('aborts immediately when the parent is already aborted', () => {
    const parent = new AbortController();
    parent.abort();
    const { signal, dispose } = createTimeoutSignal(60_000, parent.signal);
    expect(signal.aborted).to.equal(true);
    dispose();
  });

  it('carries the parent abort reason through unchanged', () => {
    const parent = new AbortController();
    const reason = new Error('caller aborted');
    const { signal, dispose } = createTimeoutSignal(60_000, parent.signal);

    parent.abort(reason);
    expect(signal.reason).to.equal(reason);
    dispose();
  });

  it('carries the reason of an already-aborted parent through unchanged', () => {
    const parent = new AbortController();
    const reason = new Error('caller aborted');
    parent.abort(reason);
    const { signal, dispose } = createTimeoutSignal(60_000, parent.signal);

    expect(signal.reason).to.equal(reason);
    dispose();
  });

  it('stops tracking the parent after dispose', () => {
    const parent = new AbortController();
    const { signal, dispose } = createTimeoutSignal(60_000, parent.signal);
    dispose();

    parent.abort();
    expect(signal.aborted).to.equal(false);
  });
});

describe('createTimeoutSignal timeout', () => {
  afterEach(() => {
    sinon.restore();
  });

  it('aborts once the timeout elapses and clears its timer on dispose', async () => {
    const clock = sinon.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout'],
    });
    const { signal, dispose } = createTimeoutSignal(20_000);

    await clock.tickAsync(19_999);
    expect(signal.aborted).to.equal(false);
    await clock.tickAsync(1);
    expect(signal.aborted).to.equal(true);

    dispose();
    expect(clock.countTimers()).to.equal(0);
  });

  it('never aborts once disposed before the timeout', async () => {
    const clock = sinon.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout'],
    });
    const { signal, dispose } = createTimeoutSignal(20_000);

    dispose();
    expect(clock.countTimers()).to.equal(0);
    await clock.tickAsync(20_001);
    expect(signal.aborted).to.equal(false);
  });
});
