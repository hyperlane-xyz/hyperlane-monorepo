import { SELF } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';

describe('GitHub registry proxy', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    '/favicon.ico',
    '/repos/custom-hyperlane-xyz/hyperlane-registry/git/trees/main',
    '/repos/hyperlane-xyz/hyperlane-registry/git/trees/dev',
    '/repos/hyperlane-xyz/hyperlane-registry/git/trees/main/',
    '/repos/hyperlane-xyz/hyperlane-registry/git/trees/main%2F',
  ])('rejects %s without contacting GitHub', async (path) => {
    const upstream = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('unexpected fetch'));
    const response = await SELF.fetch(`https://example.com${path}`);

    expect(response.status).toBe(401);
    expect(await response.text()).toBe('Origin not allowed');
    expect(upstream).not.toHaveBeenCalled();
  });

  it('forwards allowlisted requests to the GitHub API with the API key', async () => {
    // Build the response inside the worker's request, as workerd requires.
    const upstream = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => new Response('{"tree":[]}'));

    const results = await SELF.fetch(
      'https://example.com/repos/hyperlane-xyz/hyperlane-registry/git/trees/main?recursive=false&extra=1',
      { method: 'POST', headers: { Authorization: 'Bearer client' } },
    );

    expect(results.status).toBe(200);
    expect(await results.text()).toBe('{"tree":[]}');
    expect(upstream).toHaveBeenCalledOnce();
    const [url, init] = upstream.mock.calls[0];
    expect(init?.method).toBe('GET');
    expect(url).toBe(
      'https://api.github.com/repos/hyperlane-xyz/hyperlane-registry/git/trees/main?recursive=true',
    );
    expect(new Headers(init?.headers).get('Authorization')).toBe(
      'Bearer test-key',
    );
  });
});
