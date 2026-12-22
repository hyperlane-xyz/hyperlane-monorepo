const TREE_PATH = '/repos/hyperlane-xyz/hyperlane-registry/git/trees/main';
const TREE_URL = `https://api.github.com${TREE_PATH}?recursive=true`;

export default {
  async fetch(request, env): Promise<Response> {
    if (new URL(request.url).pathname !== TREE_PATH) {
      return new Response('Origin not allowed', { status: 401 });
    }

    return fetch(TREE_URL, {
      method: 'GET',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'Hyperlane-Github-Proxy',
        'X-GitHub-Api-Version': '2022-11-28',
        Authorization: `Bearer ${env.GITHUB_API_KEY}`,
      },
    });
  },
} satisfies ExportedHandler<Env>;
