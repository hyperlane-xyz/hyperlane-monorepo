import assert from 'node:assert/strict';
import { it } from 'node:test';
import { connect } from 'node:net';
import { once } from 'node:events';

process.env.DATABASE_URL ??= 'postgresql://unused:unused@localhost/unused';

void it('serves GraphQL through Mercurius with compatibility validation', async () => {
  let queries = 0;
  const { createScraperProxyApp } = await import('./module.js');
  const app = await createScraperProxyApp(
    {
      async query<T extends Record<string, unknown>>(): Promise<T[]> {
        queries++;
        return [];
      },
    },
    { jit: 1 },
  );
  try {
    assert.equal(app.server.requestTimeout, 10_000);
    const response = await app.inject({
      headers: { origin: 'https://example.com' },
      method: 'POST',
      payload: {
        query:
          'query Domains($unused: String!, $missing: Int!) { domain(limit: 1) { id name } }',
        variables: { unused: 'legacy-client-variable' },
      },
      url: '/graphql',
    });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), { data: { domain: [] } });
    assert.equal(
      response.headers['access-control-allow-origin'],
      'https://example.com',
    );
    assert.equal(queries, 1);

    const getQuery = new URLSearchParams({
      query:
        'query Domains($unused: String!, $missing: Int!) { domain(limit: 1) { id name } }',
      variables: JSON.stringify({ unused: 'legacy-client-variable' }),
    });
    const getResponse = await app.inject({
      headers: { 'mercurius-require-preflight': 'true' },
      method: 'GET',
      url: `/graphql?${getQuery}`,
    });
    assert.equal(getResponse.statusCode, 200);
    assert.deepEqual(getResponse.json(), { data: { domain: [] } });
    assert.equal(queries, 2);

    const introspection = await app.inject({
      method: 'POST',
      payload: { query: '{ __schema { queryType { name } } }' },
      url: '/graphql',
    });
    assert.equal(introspection.statusCode, 400);
    assert.match(introspection.body, /Introspection is not allowed/);
  } finally {
    await app.close();
  }
});

void it('preserves case-insensitive and trailing-slash GraphQL routes', async () => {
  const { createScraperProxyApp } = await import('./module.js');
  const app = await createScraperProxyApp({
    async query<T extends Record<string, unknown>>(): Promise<T[]> {
      return [];
    },
  });
  try {
    for (const url of ['/graphql/', '/GraphQL']) {
      const response = await app.inject({
        method: 'POST',
        payload: { query: '{ domain(limit: 1) { id } }' },
        url,
      });
      assert.equal(response.statusCode, 200, url);
      assert.deepEqual(response.json(), { data: { domain: [] } });
    }
  } finally {
    await app.close();
  }
});

void it('preserves cached query and refresh semantics around Mercurius', async () => {
  let queries = 0;
  const { createScraperProxyApp } = await import('./module.js');
  const app = await createScraperProxyApp({
    async query<T extends Record<string, unknown>>(): Promise<T[]> {
      queries++;
      return [];
    },
  });
  const request = (refresh = false) =>
    app.inject({
      method: 'POST',
      payload: {
        query: `query @cached(ttl: 30, refresh: ${refresh}) { domain(limit: 1) { id } }`,
      },
      url: '/graphql',
    });
  try {
    const first = await request();
    const cached = await request();
    assert.equal(first.statusCode, 200);
    assert.equal(cached.statusCode, 200);
    assert.deepEqual(cached.json(), first.json());
    assert.equal(first.headers['cache-control'], 'max-age=30, public');
    assert.match(
      cached.headers['cache-control'] ?? '',
      /max-age=(?:30|29), public/,
    );
    assert.equal(queries, 1);

    const refreshed = await request(true);
    assert.equal(refreshed.statusCode, 200);
    assert.equal(queries, 2);
    assert.equal(refreshed.headers['cache-control'], 'max-age=30, public');
  } finally {
    await app.close();
  }
});

void it('rejects malformed variables when the response cache is warm', async () => {
  let queries = 0;
  const { createScraperProxyApp } = await import('./module.js');
  const app = await createScraperProxyApp({
    async query<T extends Record<string, unknown>>(): Promise<T[]> {
      queries++;
      return [];
    },
  });
  const query = 'query @cached(ttl: 30) { domain(limit: 1) { id } }';
  const request = (variables: unknown) =>
    app.inject({
      method: 'POST',
      payload: { query, variables },
      url: '/graphql',
    });
  try {
    const first = await request({});
    const cached = await request({});
    assert.equal(first.statusCode, 200);
    assert.equal(cached.statusCode, 200);
    assert.deepEqual(cached.json(), first.json());
    assert.equal(queries, 1);

    for (const malformed of ['{}', 1, true, []]) {
      const response = await request(malformed);
      assert.equal(response.statusCode, 400);
      assert.match(response.body, /variables must be object,null/);
      assert.equal(response.json().data, null);
      assert.equal(queries, 1);
    }

    const malformedGet = await app.inject({
      headers: { 'mercurius-require-preflight': 'true' },
      method: 'GET',
      url: `/graphql?${new URLSearchParams({ query, variables: 'not-json' })}`,
    });
    assert.equal(malformedGet.statusCode, 400);
    assert.equal(queries, 1);

    const duplicateDirective = await request(undefined);
    assert.equal(duplicateDirective.statusCode, 200);
    assert.equal(queries, 1);
    const duplicate = await app.inject({
      method: 'POST',
      payload: {
        query:
          'query @cached(ttl: 30) @cached(ttl: 30) { domain(limit: 1) { id } }',
      },
      url: '/graphql',
    });
    assert.equal(duplicate.statusCode, 400);
    assert.match(
      duplicate.json().errors[0].message,
      /directive "@cached" can only be used once/i,
    );
    assert.equal(queries, 1);
  } finally {
    await app.close();
  }
});

void it('serializes the production query surface consistently', async () => {
  const db = {
    async query(sql: string): Promise<Record<string, unknown>[]> {
      if (sql.startsWith('EXPLAIN'))
        return [{ 'QUERY PLAN': [{ Plan: { 'Total Cost': 1 } }] }];
      return [
        {
          count: 1,
          delivery_latency: null,
          delivery_occurred_at: '2026-09-14T12:00:00.000Z',
          destination_tx_gas_used: '123.45',
          id: 1,
          msg_id: `0x${'11'.repeat(32)}`,
          name: 'ethereum',
          nonce: 42,
        },
      ];
    },
  };
  const { createScraperProxyApp } = await import('./module.js');
  const app = await createScraperProxyApp(db, { jit: 1 });
  const operations = [
    {
      expected: { domain: [{ id: 1, name: 'ethereum' }] },
      query: '{ domain(limit: 1) { id name } }',
    },
    {
      expected: { domain_by_pk: { id: 1, name: 'ethereum' } },
      query:
        'query Domain($id: Int!, $unused: String) { domain_by_pk(id: $id) { id name } }',
      variables: { id: 1, unused: 'legacy-client-variable' },
    },
    {
      expected: {
        result: {
          aggregate: { count: 1 },
          nodes: [
            {
              delivery_latency: null,
              delivery_occurred_at: '2026-09-14T12:00:00.000Z',
              destination_tx_gas_used: '123.45',
              id: 1,
              msg_id: `0x${'11'.repeat(32)}`,
              nonce: 42,
            },
          ],
        },
      },
      query:
        '{ result: message_view_aggregate(where: {origin_tx_hash: {_eq: "0x11"}}, limit: 1) { aggregate { count } nodes { id msg_id nonce delivery_latency delivery_occurred_at destination_tx_gas_used } } }',
    },
    {
      expected: { raw_message_dispatch: [{ id: 1 }] },
      query: '{ raw_message_dispatch(limit: 1) { id } }',
    },
  ];
  try {
    for (const operation of operations) {
      const actual = await app.inject({
        method: 'POST',
        payload: { query: operation.query, variables: operation.variables },
        url: '/graphql',
      });
      assert.equal(actual.statusCode, 200);
      assert.deepEqual(actual.json().data, operation.expected);
    }
  } finally {
    await app.close();
  }
});

void it('counts aggregate nodes unless the implicit page limit may hide rows', async () => {
  const { createScraperProxyApp } = await import('./module.js');
  const calls: string[] = [];
  const app = await createScraperProxyApp({
    async query(sql, values = []) {
      const total = values[0] === '0x01' ? 501 : 1;
      const count = Math.min(total, Number(values[1] ?? total));
      if (sql.startsWith('SELECT COUNT')) {
        calls.push('count');
        return [{ count }];
      }
      calls.push('nodes');
      return Array.from({ length: count }, (_, id) => ({ id }));
    },
  });
  try {
    for (const { tx, limit, total, countOnly, reads } of [
      { tx: '0x01', limit: 0, total: 0, reads: ['nodes'] },
      { tx: '0x01', limit: 500, total: 500, reads: ['nodes'] },
      { tx: '0x01', limit: null, total: 501, reads: ['nodes', 'count'] },
      { tx: '0x02', limit: null, total: 1, reads: ['nodes'] },
      {
        tx: '0x01',
        limit: null,
        total: 501,
        countOnly: true,
        reads: ['count'],
      },
    ]) {
      calls.length = 0;
      const query = `query Page($limit: Int, $tx: bytea!) {
        message_view_aggregate(where: {origin_tx_hash: {_eq: $tx}}, limit: $limit) {
          aggregate { count }
          ${countOnly ? '' : 'nodes { id }'}
        }
      }`;
      const response = await app.inject({
        method: 'POST',
        url: '/graphql',
        payload: { query, variables: { limit, tx } },
      });
      const result = response.json().data.message_view_aggregate;
      assert.equal(
        result.nodes?.length,
        countOnly ? undefined : Math.min(total, 500),
      );
      assert.equal(result.aggregate.count, total);
      assert.deepEqual(calls, reads);
    }
  } finally {
    await app.close();
  }
});

void it('bounds concurrent pathological GraphQL requests', async () => {
  const { MAX_ACTIVE_REQUESTS } = await import('./scraperdb/graphql.js');
  let started = 0;
  let release: (() => void) | undefined;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { createScraperProxyApp } = await import('./module.js');
  const app = await createScraperProxyApp({
    async query<T extends Record<string, unknown>>(): Promise<T[]> {
      started++;
      await blocked;
      return [];
    },
  });
  const operation = {
    method: 'POST' as const,
    payload: { query: '{ domain(limit: 1) { id } }' },
    url: '/graphql',
  };
  try {
    const active = Array.from({ length: MAX_ACTIVE_REQUESTS }, () =>
      app.inject(operation),
    );
    while (started < MAX_ACTIVE_REQUESTS) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    const rejected = await app.inject(operation);
    assert.equal(rejected.statusCode, 503);
    assert.equal(rejected.headers['retry-after'], '1');
    assert.equal((await app.inject({ url: '/metrics' })).statusCode, 200);

    assert(release);
    release();
    const completed = await Promise.all(active);
    assert(completed.every(({ statusCode }) => statusCode === 200));
    assert.equal((await app.inject(operation)).statusCode, 200);
  } finally {
    release?.();
    await app.close();
  }
});

void it('rejects batch and oversized request bodies', async () => {
  const { createScraperProxyApp } = await import('./module.js');
  const app = await createScraperProxyApp({
    async query<T extends Record<string, unknown>>(): Promise<T[]> {
      return [];
    },
  });
  try {
    const batched = await app.inject({
      method: 'POST',
      payload: [{ query: '{ domain { id } }' }, { query: '{ domain { id } }' }],
      url: '/graphql',
    });
    assert.equal(batched.statusCode, 400);

    const oversized = await app.inject({
      headers: { 'content-type': 'application/json' },
      method: 'POST',
      payload: JSON.stringify({
        query: `#${'x'.repeat(102_400)}\n{ domain { id } }`,
      }),
      url: '/graphql',
    });
    assert.equal(oversized.statusCode, 413);

    const excessiveTokens = await app.inject({
      method: 'POST',
      payload: {
        query: `{ __typename } ${Array.from(
          { length: 1_500 },
          (_, index) => `fragment F${index} on query_root { __typename }`,
        ).join(' ')}`,
      },
      url: '/graphql',
    });
    assert.equal(excessiveTokens.statusCode, 400);
    assert.ok(
      excessiveTokens.body.includes('more than 10000 tokens') ||
        excessiveTokens.body.includes('more that 10000 tokens'),
      excessiveTokens.body,
    );

    // Unused fragments escape the operation walk; the size check sees them
    // before graphql-js validation (quadratic in same-named fields) runs.
    for (const query of [
      `{ domain(limit: 1) { ${'id '.repeat(9_000)} } }`,
      `query @cached(ttl: 5) { domain(limit: 1) { id } } fragment F on domain { ${'id '.repeat(9_000)} }`,
    ]) {
      const oversizedDocument = await app.inject({
        method: 'POST',
        payload: { query },
        url: '/graphql',
      });
      assert.equal(oversizedDocument.statusCode, 400);
      assert.deepEqual(
        oversizedDocument
          .json()
          .errors.map(({ message }: { message: string }) => message),
        ['GraphQL query fields exceeds maximum of 250'],
      );
    }
  } finally {
    await app.close();
  }
});

void it('preserves the CSRF request contract', async () => {
  let queries = 0;
  const { createScraperProxyApp } = await import('./module.js');
  const app = await createScraperProxyApp({
    async query<T extends Record<string, unknown>>(): Promise<T[]> {
      queries++;
      return [];
    },
  });
  const url = `/graphql?query=${encodeURIComponent('{ domain { id } }')}`;
  try {
    const unsafe = await app.inject({ method: 'GET', url });
    assert.equal(unsafe.statusCode, 400);
    assert.match(unsafe.body, /Cross-Site Request Forgery/);

    for (const header of [
      'x-apollo-operation-name',
      'apollo-require-preflight',
      'x-mercurius-operation-name',
      'mercurius-require-preflight',
    ]) {
      const safe = await app.inject({
        headers: { [header]: 'Domains' },
        method: 'GET',
        url,
      });
      assert.equal(safe.statusCode, 200);
      assert.deepEqual(safe.json(), { data: { domain: [] } });
    }

    for (const contentType of [
      'text/plain',
      'application/x-www-form-urlencoded',
    ]) {
      const simplePost = await app.inject({
        headers: { 'content-type': contentType },
        method: 'POST',
        payload: 'query={domain{id}}',
        url: '/graphql',
      });
      assert.equal(simplePost.statusCode, 400);
      assert.match(simplePost.body, /Cross-Site Request Forgery/);
    }

    const graphqlPost = await app.inject({
      headers: { 'content-type': 'application/graphql' },
      method: 'POST',
      payload: '{ domain { id } }',
      url: '/graphql',
    });
    assert.equal(graphqlPost.statusCode, 200);
    assert.deepEqual(graphqlPost.json(), { data: { domain: [] } });

    const preflight = await app.inject({
      headers: {
        'access-control-request-headers': 'mercurius-require-preflight',
        'access-control-request-method': 'GET',
        origin: 'https://example.com',
      },
      method: 'OPTIONS',
      url: '/graphql',
    });
    assert.equal(preflight.statusCode, 204);
    assert.match(
      preflight.headers['access-control-allow-headers'] ?? '',
      /mercurius-require-preflight/i,
    );

    const cachedUrl = `/graphql?query=${encodeURIComponent('query @cached(ttl: 30) { domain { id } }')}`;
    const cachedOperation = {
      headers: { 'mercurius-require-preflight': 'true' },
      method: 'GET' as const,
      url: cachedUrl,
    };
    await app.inject(cachedOperation);
    await app.inject(cachedOperation);
    assert.equal(queries, 6);
  } finally {
    await app.close();
  }
});

void it('returns useful GraphQL parse, validation, and execution errors', async () => {
  const { graphqlErrors } = await import('./metrics.js');
  const before = (await graphqlErrors.get()).values[0].value;
  const { createScraperProxyApp } = await import('./module.js');
  const app = await createScraperProxyApp({
    async query<T extends Record<string, unknown>>(): Promise<T[]> {
      throw new Error('database unavailable');
    },
  });
  const request = (query: string) =>
    app.inject({ method: 'POST', payload: { query }, url: '/graphql' });
  try {
    const parsed = await request('{');
    assert.equal(parsed.statusCode, 400);
    assert.match(parsed.json().errors[0].message, /Syntax Error/);

    const validated = await request('{ missing_field }');
    assert.equal(validated.statusCode, 400);
    assert.match(validated.json().errors[0].message, /Cannot query field/);

    const executed = await request('{ domain(limit: 1) { id } }');
    assert.equal(executed.statusCode, 200);
    assert.equal(executed.json().errors[0].message, 'database unavailable');
    assert.equal((await graphqlErrors.get()).values[0].value - before, 3);
  } finally {
    await app.close();
  }
});

void it('does not cache pathological resolver failures', async () => {
  let queries = 0;
  const { createScraperProxyApp } = await import('./module.js');
  const app = await createScraperProxyApp({
    async query<T extends Record<string, unknown>>(): Promise<T[]> {
      queries++;
      if (queries === 1) throw new Error('database unavailable');
      return [];
    },
  });
  const operation = {
    method: 'POST' as const,
    payload: {
      query: 'query @cached(ttl: 30) { domain(limit: 1) { id } }',
    },
    url: '/graphql',
  };
  try {
    const failed = await app.inject(operation);
    assert.equal(failed.headers['cache-control'], 'no-store');
    assert.match(failed.body, /database unavailable/);
    const succeeded = await app.inject(operation);
    assert.deepEqual(succeeded.json(), { data: { domain: [] } });
    assert.equal(queries, 2);
  } finally {
    await app.close();
  }
});

void it('keeps incomplete uploads outside GraphQL execution admission', async () => {
  const { createScraperProxyApp } = await import('./module.js');
  const { MAX_ACTIVE_REQUESTS } = await import('./scraperdb/graphql.js');
  const app = await createScraperProxyApp({
    async query<T extends Record<string, unknown>>(): Promise<T[]> {
      return [];
    },
  });
  const sockets = [];
  try {
    await app.listen({ port: 0, host: '127.0.0.1' });
    const address = app.server.address();
    assert(address && typeof address !== 'string');
    for (let i = 0; i < MAX_ACTIVE_REQUESTS; i++) {
      const socket = connect(address.port, '127.0.0.1');
      sockets.push(socket);
      await new Promise<void>((resolve) => socket.once('connect', resolve));
      socket.write(
        'POST /graphql HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{',
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
    const healthy = await app.inject({
      method: 'POST',
      url: '/graphql',
      payload: { query: '{ domain(limit: 1) { id } }' },
    });
    assert.equal(healthy.statusCode, 200);
  } finally {
    sockets.forEach((socket) => socket.destroy());
    await app.close();
  }
});

void it(
  'bounds near-limit uploads and recovers capacity after cancellation and parsing errors',
  { timeout: 10_000 },
  async () => {
    const { createScraperProxyApp } = await import('./module.js');
    const { MAX_ACTIVE_UPLOADS } = await import('./scraperdb/graphql.js');
    let queries = 0;
    const app = await createScraperProxyApp({
      async query<T extends Record<string, unknown>>(): Promise<T[]> {
        queries++;
        return [];
      },
    });
    const sockets = [];
    const healthy = () =>
      app.inject({
        method: 'POST',
        url: '/graphql',
        payload: { query: '{ domain(limit: 1) { id } }' },
      });
    try {
      await app.listen({ port: 0, host: '127.0.0.1' });
      const address = app.server.address();
      assert(address && typeof address !== 'string');
      const payload = Buffer.alloc(102_399, ' ');
      payload[0] = '{'.charCodeAt(0);
      for (let i = 0; i < MAX_ACTIVE_UPLOADS; i++) {
        const socket = connect(address.port, '127.0.0.1');
        sockets.push(socket);
        await once(socket, 'connect');
        socket.write(
          'POST /GraphQL/ HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: 102400\r\n\r\n',
        );
        socket.write(payload);
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
      // Excess near-limit uploads receive an error and a closed connection.
      for (let i = 0; i < 4; i++) {
        const socket = connect(address.port, '127.0.0.1');
        sockets.push(socket);
        await once(socket, 'connect');
        let response = '';
        socket.on('data', (chunk) => {
          response += chunk.toString();
        });
        socket.on('error', (error) => {
          assert.equal(error.message, 'read ECONNRESET');
        });
        const closed = new Promise<void>((resolve) =>
          socket.once('close', () => resolve()),
        );
        socket.write(
          'POST /graphql HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: 102400\r\n\r\n',
        );
        socket.write(payload);
        await closed;
        assert.match(response, /HTTP\/1.1 503/);
        assert.match(response, /connection: close/i);
      }
      assert.equal((await healthy()).statusCode, 503);
      assert.equal(queries, 0);
      const withoutUpload = await app.inject({
        method: 'GET',
        headers: { 'mercurius-require-preflight': 'true' },
        url: `/graphql?${new URLSearchParams({ query: '{ domain(limit: 1) { id } }' })}`,
      });
      assert.equal(withoutUpload.statusCode, 200);

      // Completing an invalid body releases its upload slot despite parser failure.
      const parsed = once(sockets[0], 'data');
      sockets[0].write(']');
      await parsed;
      assert.equal((await healthy()).statusCode, 200);

      // Aborted uploads also return capacity; completed requests can reuse it.
      sockets.forEach((socket) => socket.destroy());
      await new Promise((resolve) => setTimeout(resolve, 25));
      for (let i = 0; i < MAX_ACTIVE_UPLOADS + 1; i++) {
        assert.equal((await healthy()).statusCode, 200);
      }
    } finally {
      sockets.forEach((socket) => socket.destroy());
      await app.close();
    }
  },
);

void it('rejects unsupported history reads before accessing PostgreSQL', async () => {
  let calls = 0;
  const { createScraperProxyApp } = await import('./module.js');
  const app = await createScraperProxyApp(
    {
      async query() {
        calls++;
        return [];
      },
    },
    { jit: 1 },
  );
  try {
    for (const operation of [
      '{ message_view(where: {is_delivered: {_eq: true}}, limit: 1) { id } }',
      '{ message_view(confirmations: 0, where: {_or: [{is_provisional: {_eq: true}}, {is_delivered: {_eq: false}}]}) { id } }',
      '{ message_view_aggregate(where: {_or: [{id: {_eq: "1"}}, {}]}) { nodes { id } aggregate { count } } }',
      '{ message_view_aggregate(where: {msg_id: {_eq: null}}) { nodes { id } } }',
      '{ message_view(where: {total_payment: {_gt: "0"}}) { id } }',
      '{ message_view(order_by: {nonce: desc}) { id } }',
      '{ message_view(order_by: {send_occurred_at: desc}) { id } }',
      '{ message_view(distinct_on: [sender]) { id } }',
      '{ raw_message_dispatch(where: {msg_body: {_eq: "hello"}}) { id } }',
      '{ raw_message_dispatch(offset: 1) { id } }',
    ]) {
      const response = await app.inject({
        method: 'POST',
        url: '/graphql',
        payload: { query: operation },
      });
      assert(response.json().errors?.length, operation);
      assert.equal(calls, 0);
    }
  } finally {
    await app.close();
  }
});

void it('preserves Explorer 500-row pending pages, transaction pages and the domain catalog', async () => {
  const { createScraperProxyApp } = await import('./module.js');
  const limits: unknown[] = [];
  const domains = Array.from({ length: 207 }, (_, id) => ({ id }));
  const app = await createScraperProxyApp({
    async query(sql, values = []) {
      if (sql.startsWith('EXPLAIN'))
        return [{ 'QUERY PLAN': [{ Plan: { 'Total Cost': 1 } }] }];
      limits.push(values.at(-1));
      return sql.includes('FROM "domain"') ? domains : [];
    },
  });
  try {
    const response = await app.inject({
      method: 'POST',
      url: '/graphql',
      payload: {
        query: `query {
          pendingCandidates: message_view(order_by: {id: desc}, limit: 500) { id is_delivered }
          transactionMessages: message_view(where: {origin_tx_hash: {_eq: "\\\\x${'ab'.repeat(32)}"}}, order_by: {nonce: asc}, limit: 500) { id }
          domain { id }
        }`,
      },
    });
    assert.equal(response.json().errors, undefined);
    assert.deepEqual(response.json().data.domain, domains);
    assert.deepEqual(limits, [500, 500, 500]);
  } finally {
    await app.close();
  }
});

void it('checks bound variable values and fails closed on over-budget or missing plans', async () => {
  const { createScraperProxyApp } = await import('./module.js');
  const plans = [100_001, undefined, 1];
  const calls: string[] = [];
  const app = await createScraperProxyApp(
    {
      async query(sql, values) {
        calls.push(sql);
        assert.deepEqual(values, ['\\x01', 1]);
        if (sql.startsWith('EXPLAIN (FORMAT JSON)')) {
          const cost = plans.shift();
          return cost === undefined
            ? []
            : [{ 'QUERY PLAN': [{ Plan: { 'Total Cost': cost } }] }];
        }
        return [{ id: '123', is_delivered: true }];
      },
    },
    { jit: 1 },
  );
  try {
    const query =
      'query($sender: bytea!){ message_view(where: {sender: {_eq: $sender}}, limit: 1) { id is_delivered } }';
    for (let i = 0; i < 3; i++) {
      const res = await app.inject({
        method: 'POST',
        url: '/graphql',
        payload: { query, variables: { sender: '\\x01' } },
      });
      if (i < 2) assert.match(res.json().errors[0].message, /planning budget/);
      else
        assert.deepEqual(res.json().data.message_view, [
          { id: '123', is_delivered: true },
        ]);
    }
    assert.equal(calls.length, 4);
    assert.equal(calls[2], 'EXPLAIN (FORMAT JSON) ' + calls[3]);
  } finally {
    await app.close();
  }
});

void it('runs exact identifier lookups without a plan estimate', async () => {
  const { createScraperProxyApp } = await import('./module.js');
  const calls: string[] = [];
  const app = await createScraperProxyApp({
    async query(sql) {
      calls.push(sql);
      // Any estimate is over budget, so only lookups can succeed.
      if (sql.startsWith('EXPLAIN'))
        return [{ 'QUERY PLAN': [{ Plan: { 'Total Cost': 100_001 } }] }];
      return sql.includes('COUNT(*)') ? [{ count: 0 }] : [];
    },
  });
  const hash = `"\\\\x${'ab'.repeat(32)}"`;
  const cases: [string, boolean][] = [
    [
      `{ message_view(where: {msg_id: {_eq: ${hash}}}, limit: 1) { id } }`,
      true,
    ],
    ['{ message_view(where: {id: {_eq: 7}}) { id } }', true],
    [
      `{ message_view(where: {_and: [{send_occurred_at: {_is_null: false}}, {origin_tx_hash: {_eq: ${hash}}}]}, order_by: {nonce: asc}, limit: 500) { id } }`,
      true,
    ],
    [
      `{ message_view(where: {destination_tx_hash: {_eq: ${hash}}, sender: {_in: [${hash}]}}) { id } }`,
      true,
    ],
    [
      `{ message_view_aggregate(where: {msg_id: {_eq: ${hash}}}) { aggregate { count } nodes { id } } }`,
      true,
    ],
    [
      `{ a: message_view(where: {msg_id: {_eq: ${hash}}}) { id } b: message_view(where: {msg_id: {_eq: ${hash}}}) { id } c: message_view(where: {msg_id: {_eq: ${hash}}}) { id } }`,
      true,
    ],
    // Lists, OR branches, absent values and other columns keep the estimate.
    [`{ message_view(where: {msg_id: {_in: [${hash}]}}) { id } }`, false],
    [
      `{ message_view(where: {_or: [{msg_id: {_eq: ${hash}}}, {sender: {_eq: ${hash}}}]}) { id } }`,
      false,
    ],
    [
      'query($id: bytea) { message_view(where: {msg_id: {_eq: $id}}) { id } }',
      false,
    ],
    [`{ message_view(where: {sender: {_eq: ${hash}}}) { id } }`, false],
    [`{ raw_message_dispatch(where: {msg_id: {_eq: ${hash}}}) { id } }`, false],
  ];
  try {
    for (const [query, lookup] of cases) {
      calls.length = 0;
      const res = await app.inject({
        method: 'POST',
        url: '/graphql',
        payload: { query },
      });
      if (lookup) {
        assert.equal(res.json().errors, undefined, query);
        assert(calls.length > 0, query);
        assert(!calls.some((sql) => sql.startsWith('EXPLAIN')), query);
      } else {
        assert.match(res.json().errors[0].message, /planning budget/, query);
      }
    }
  } finally {
    await app.close();
  }
});

void it('charges lookups to the operation budget', async () => {
  const { createScraperProxyApp } = await import('./module.js');
  const { LOOKUP_PLAN_COST } = await import('./scraperdb/scraperdb.service.js');
  let reads = 0;
  const app = await createScraperProxyApp({
    async query(sql) {
      if (sql.startsWith('EXPLAIN')) {
        // Two sender reads and one recipient read leave LOOKUP_PLAN_COST - 1.
        const cost = sql.includes('"sender"')
          ? 99_800
          : 250_000 - 2 * 99_800 - LOOKUP_PLAN_COST + 1;
        return [{ 'QUERY PLAN': [{ Plan: { 'Total Cost': cost } }] }];
      }
      reads++;
      return [];
    },
  });
  const hash = `"\\\\x${'ab'.repeat(32)}"`;
  try {
    const heavy = `a: message_view(where: {sender: {_eq: ${hash}}}) { id }
      b: message_view(where: {sender: {_eq: ${hash}}}) { id }
      c: message_view(where: {recipient: {_eq: ${hash}}}) { id }`;
    const cases: [string, boolean][] = [
      ['', false],
      [`d: message_view(where: {msg_id: {_eq: ${hash}}}) { id }`, true],
    ];
    for (const [lookup, rejected] of cases) {
      reads = 0;
      const result = await app.inject({
        method: 'POST',
        url: '/graphql',
        payload: { query: `{ ${heavy} ${lookup} }` },
      });
      assert.equal(
        result.json().errors?.[0].message.includes('operation exceeds') ??
          false,
        rejected,
      );
      // Whichever statement is admitted last is rejected.
      assert.equal(reads, 3);
    }
  } finally {
    await app.close();
  }
});

void it('shares the history budget across aliases and resets it on the next request', async () => {
  const { createScraperProxyApp } = await import('./module.js');
  let reads = 0;
  const app = await createScraperProxyApp({
    async query(sql) {
      if (sql.startsWith('EXPLAIN'))
        return [{ 'QUERY PLAN': [{ Plan: { 'Total Cost': 100_000 } }] }];
      reads++;
      return [];
    },
  });
  try {
    for (let i = 1; i <= 2; i++) {
      const result = await app.inject({
        method: 'POST',
        url: '/graphql',
        payload: {
          query:
            '{ a: message_view { id } b: message_view { id } c: message_view { id } }',
        },
      });
      assert.match(result.json().errors[0].message, /operation exceeds/);
      assert.equal(reads, i * 2);
    }
  } finally {
    await app.close();
  }
});
