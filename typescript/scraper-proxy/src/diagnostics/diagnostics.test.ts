import assert from 'node:assert/strict';
import { it } from 'node:test';

import { DiagnosticsService } from './service.js';
import { reduceStatus, type ActivityRow } from './status.js';
import { Phase, VerificationOutcome } from './types.js';
import { DiagnosticsStream } from './stream.js';
import {
  parseExplorerDiagnostics,
  parseExplorerMessageIds,
} from '../live/protocol.js';
const parseDiagnostics = (url: string) => {
  const params = new URL(url, 'http://localhost').searchParams;
  return parseExplorerDiagnostics(params, parseExplorerMessageIds(params));
};

process.env.DATABASE_URL ??= 'postgresql://unused:unused@localhost/unused';
const id = `0x${'01'.repeat(32)}`;
const ism = `0x${'02'.repeat(32)}`;
function row(
  activity: ActivityRow['activity'],
  number = 1,
  relayer = 'relayer-a',
): ActivityRow {
  return {
    id: String(number),
    message_id: id,
    relayer,
    origin: 1,
    destination: 2,
    observed_at: '2026-11-05 00:00:00+00',
    received_at: '2026-11-05 00:00:01+00',
    version: 1,
    activity,
  };
}
void it('reduces only snapshot rows and leaves legacy per-event rows in history', () => {
  const later = '2026-11-06 00:00:00+00';
  const [legacy] = reduceStatus([
    row({ type: 'validator_set', ism, validators: ['a'], threshold: 1 }),
    { ...row({ type: 'delivered' }, 2), observed_at: later },
  ]);
  assert.equal(legacy?.phase, Phase.Unknown);
  assert.deepEqual(legacy?.modules, []);
  assert.equal(legacy?.observed_at, later);
  const module = { node_id: 'root', ism, children: [] };
  const anchor = row({
    type: 'snapshot',
    state: {
      phase: 'awaiting_signatures',
      tree_root: 'root',
      modules: [module],
    },
  });
  const [mixed] = reduceStatus([
    anchor,
    { ...row({ type: 'delivered' }, 2), observed_at: later },
  ]);
  assert.equal(mixed?.phase, Phase.AwaitingSignatures);
  assert.equal(mixed?.observed_at, anchor.observed_at);
  assert.equal(mixed?.modules[0]?.node_id, 'root');
  assert.equal(
    reduceStatus([row({ type: 'future_event' })])[0]?.phase,
    Phase.Unknown,
  );
  assert.equal(
    reduceStatus([{ ...anchor, version: 2 }])[0]?.phase,
    Phase.Unknown,
  );
});

void it('validates opt-in subscriptions and history bounds', async () => {
  assert.equal(parseDiagnostics('/messages'), false);
  assert.deepEqual(
    parseDiagnostics(`/messages?diagnostics=true&messageIds=${id},${id}`),
    true,
  );
  for (const url of [
    '/messages?diagnostics=2',
    '/messages?diagnostics=true',
    '/messages?diagnostics=true&messageIds=nope',
  ])
    assert.throws(() => parseDiagnostics(url));
  const db = new DiagnosticsService({
    query: async () => {
      throw new Error('Must not query');
    },
  });
  await assert.rejects(db.history('invalid'));
  await assert.rejects(db.history(id, undefined, 501));
  await assert.rejects(db.history(id, '9223372036854775808'));
});

void it('paginates history and marks truncated snapshot state as partial', async () => {
  let parameters: unknown[] | undefined;
  let sql = '';
  const service = new DiagnosticsService({
    query: async (query, values) => {
      sql = query;
      parameters = values;
      return Array.from({ length: 101 }, (_, i) =>
        row(
          { type: 'progress', stage: 'prepare', outcome: 'started' },
          101 - i,
        ),
      );
    },
  });
  const page = await service.history(id, '102', 100);
  assert.equal(page.has_more, true);
  assert.equal(page.next_before_id, '2');
  assert.deepEqual(parameters, [id.slice(2), 101, '102']);
  assert.match(sql, /id < \$3::bigint/);
  const snapshot = (await service.snapshots([id]))[0];
  assert.equal(snapshot?.partial, true);
  assert.equal(snapshot?.activities[0]?.id, '2');
  assert.equal(snapshot?.activities.at(-1)?.id, '101');
  const broken = new DiagnosticsService({
    query: async () => {
      throw new Error('postgres://secret');
    },
  });
  await assert.rejects(
    broken.history(id),
    (error: Error) => error.message === 'Diagnostics temporarily unavailable',
  );
});

void it('exposes history and status in GraphQL, with explicit disabled errors', async () => {
  const { createScraperProxyApp } = await import('../module.js');
  const history = row({
    type: 'snapshot_update',
    state: {
      phase: 'preparing',
      checks: { prepare: 'started', gas_preflight: 'succeeded' },
      modules: [
        { node_id: 'root', ism, checks: { validator_set: 'succeeded' } },
      ],
    },
  });
  const diagnostics = new DiagnosticsService({
    query: async (sql) =>
      sql.includes('ORDER BY message_activity.id DESC')
        ? [history]
        : [
            row({
              type: 'snapshot',
              state: {
                phase: 'awaiting_signatures',
                tree_root: 'root',
                modules: [
                  {
                    node_id: 'root',
                    ism,
                    signatures: { collected: 2, threshold: 3, unavailable: [] },
                  },
                ],
              },
            }),
          ],
  });
  const app = await createScraperProxyApp(
    { query: async () => [] },
    { diagnostics },
  );
  const disabled = await createScraperProxyApp({ query: async () => [] });
  const query = `{ message_activity(message_id: "${id}", limit: 10) { has_more activities { id activity relayer observed_at received_at } }
    message_diagnostics(message_id: "${id}") { version partial relayers { phase modules { signatures { collected threshold } } } } }`;
  try {
    const result = await app.inject({
      method: 'POST',
      url: '/graphql',
      payload: { query },
    });
    assert.equal(result.json().errors, undefined, result.body);
    const { id, activity, relayer, observed_at, received_at } = history;
    assert.deepEqual(result.json().data.message_activity.activities, [
      { id, activity, relayer, observed_at, received_at },
    ]);
    assert.equal(
      result.json().data.message_diagnostics.relayers[0].modules[0].signatures
        .collected,
      2,
    );
    const unavailable = await disabled.inject({
      method: 'POST',
      url: '/graphql',
      payload: { query },
    });
    assert.equal(
      unavailable.json().errors[0].extensions.code,
      'DIAGNOSTICS_UNAVAILABLE',
    );
  } finally {
    await app.close();
    await disabled.close();
  }
});

void it('serves typed progress with the same values over GraphQL and WebSocket', async () => {
  const { createScraperProxyApp } = await import('../module.js');
  const events = [
    row({
      type: 'snapshot',
      state: {
        phase: 'retrying',
        tree_root: 'root',
        failure: { stage: 'prepare', reason: 'rpc_error' },
        retry: {
          reason: 'ApplicationReport.ZeroAmount',
          count: 4294967295,
          next_attempt_at_millis: 1793868325894,
        },
        modules: [
          {
            node_id: 'root',
            ism,
            children: [],
            module_type: 'MessageIdMultisig',
            validators: ['a', 'b', 'c'],
            threshold: 3,
            verification: 'future_outcome',
            signatures: {
              collection_id: 'a',
              index: 4294967295,
              root: 'root',
              collected: 2,
              threshold: 3,
              unavailable: [{ validator: 'c', reason: 'missing' }],
            },
            offchain_read: {
              state: 'pending',
              attempt: 1,
              endpoint: null,
              http_status: 202,
            },
          },
        ],
      },
    }),
  ];
  const service = new DiagnosticsService({
    query: async () => [...events].reverse(),
  });
  const app = await createScraperProxyApp(
    { query: async () => [] },
    { diagnostics: service },
  );
  const stream = new DiagnosticsStream(service);
  const frames: Record<string, unknown>[] = [];
  try {
    const result = await app.inject({
      method: 'POST',
      url: '/graphql',
      payload: {
        query: `{
      message_diagnostics(message_id: "${id}") {
        version message_id partial
        relayers {
          relayer phase observed_at tree_root failure { stage reason }
          retry { reason count next_attempt_at_millis }
          modules {
            node_id ism observed_at children { node_id ism } modules module_type validators threshold verification
            signatures { collection_id index root collected threshold unavailable { validator reason } }
            offchain_read { state attempt endpoint http_status }
          }
        }
      }
    }`,
      },
    });
    assert.equal(result.json().errors, undefined, result.body);
    const snapshot = (await service.snapshots([id]))[0];
    assert(snapshot);
    assert.equal(
      snapshot.relayers[0]?.modules[0]?.verification,
      VerificationOutcome.Unknown,
    );
    // GraphQL selection excludes only raw history; progress is identical.
    assert.deepEqual(result.json().data.message_diagnostics, {
      version: snapshot.version,
      message_id: snapshot.message_id,
      partial: snapshot.partial,
      relayers: snapshot.relayers,
    });
    stream.subscribe('127.0.0.1', [id], (frame, complete) => {
      frames.push(frame);
      complete(true);
      return true;
    });
    await stream.flush();
    assert.deepEqual(frames, [{ type: 'diagnostics', data: snapshot }]);
  } finally {
    await stream.stop();
    await app.close();
  }
});

void it('keeps GraphQL progress enums aligned with the WebSocket contract', async () => {
  const { buildSchema, isEnumType } = await import('graphql');
  const { schema } = await import('../scraperdb/schema.js');
  const built = buildSchema(schema);
  for (const [name, values] of [
    ['RelayerPhase', Object.values(Phase)],
    ['VerificationOutcome', Object.values(VerificationOutcome)],
  ] satisfies [string, string[]][]) {
    const type = built.getType(name);
    assert(isEnumType(type));
    assert.deepEqual(
      type.getValues().map(({ name }) => name),
      values,
    );
  }
});

void it('streams the latest full snapshot and newest cumulative update', async () => {
  const snapshot = row({
    type: 'snapshot',
    state: { phase: 'awaiting_signatures', tree_root: ism, modules: [] },
  });
  const update = row(
    {
      type: 'snapshot_update',
      state: {
        phase: 'awaiting_signatures',
        tree_root: ism,
        modules: [],
        removed_modules: [],
      },
    },
    2,
  );
  const service = new DiagnosticsService({
    query: async () => [update, snapshot],
  });
  const [result] = await service.snapshots([id]);
  assert.deepEqual(result?.activities, [snapshot, update]);
  assert.equal(result?.partial, false);
  assert.equal(result?.relayers[0]?.phase, Phase.AwaitingSignatures);
});

void it('applies cumulative node updates to their anchor rather than previous updates', () => {
  const root = { node_id: 'root', ism, children: [] };
  const other = { node_id: 'other', ism: 'other-ism', children: [] };
  const anchor = row({
    type: 'snapshot',
    state: {
      phase: 'preparing',
      tree_root: 'root',
      modules: [root, other],
    },
  });
  const changed = row(
    {
      type: 'snapshot_update',
      state: {
        phase: 'awaiting_signatures',
        tree_root: 'root',
        modules: [{ ...root, verified: 1 }],
        removed_modules: ['other'],
        retry: {
          reason: 'AwaitingValidatorSignatures',
          count: 1,
          next_attempt_at_millis: 123,
        },
      },
    },
    2,
  );
  const [first] = reduceStatus([anchor, changed]);
  assert.equal(first?.phase, Phase.AwaitingSignatures);
  assert.equal(first?.modules.length, 1);
  assert.equal(first?.modules[0]?.verified, 1);
  assert.equal(first?.retry?.count, 1);
  // No changed nodes means the latest state equals the anchor, not update 2.
  const restored = row(
    {
      type: 'snapshot_update',
      state: {
        phase: 'delivered',
        tree_root: 'root',
        modules: [],
        removed_modules: [],
        retry: null,
      },
    },
    3,
  );
  const [last] = reduceStatus([anchor, changed, restored]);
  assert.equal(last?.phase, Phase.Delivered);
  assert.equal(last?.modules.length, 2);
  assert.equal(last?.modules[0]?.verified, undefined);
  assert.equal(last?.retry, null);
  assert.equal(reduceStatus([changed])[0]?.phase, Phase.Unknown);
});

void it('keeps snapshot anchors and same-address nodes isolated by reporter and node ID', () => {
  const node = { node_id: 'root/0', ism, children: [] };
  const [first, second] = reduceStatus([
    row({
      type: 'snapshot',
      state: {
        phase: 'preparing',
        tree_root: 'root',
        modules: [node, { ...node, node_id: 'root/1' }],
      },
    }),
    row(
      {
        type: 'snapshot',
        state: { phase: 'delivered', tree_root: null, modules: [] },
      },
      2,
      'relayer-b',
    ),
    row(
      {
        type: 'snapshot_update',
        state: {
          phase: 'retrying',
          tree_root: 'root',
          modules: [{ ...node, verified: 1 }],
          removed_modules: ['root/1'],
        },
      },
      3,
    ),
  ]);
  assert.equal(first?.phase, Phase.Retrying);
  assert.equal(first?.modules.length, 1);
  assert.equal(first?.modules[0]?.node_id, 'root/0');
  assert.equal(second?.phase, Phase.Delivered);
  assert.deepEqual(second?.modules, []);
});

void it('serves producer snapshots through GraphQL and WebSocket without inventing omitted counters', async () => {
  const { createScraperProxyApp } = await import('../module.js');
  const events = [
    row({
      type: 'snapshot',
      state: {
        phase: 'awaiting_signatures',
        tree_root: 'root',
        modules: [
          {
            node_id: 'root',
            ism,
            children: [],
            selected_children: [],
            signatures: {
              index: 3,
              root: 'checkpoint-root',
              collected: 1,
              signers: [
                {
                  validator: 'validator-a',
                  location: 's3://validator-bucket/us-east-1/checkpoints',
                },
              ],
              threshold: 2,
              unavailable: [],
            },
            offchain_read: {
              state: 'pending',
              observed_at_millis: 1_700_000_000_000,
              endpoint: 0,
              http_status: 202,
              hostname: 'lookup.example',
              url_template: 'https://lookup.example/proof/{data}',
            },
          },
        ],
      },
    }),
  ];
  const service = new DiagnosticsService({ query: async () => events });
  const app = await createScraperProxyApp(
    { query: async () => [] },
    { diagnostics: service },
  );
  const stream = new DiagnosticsStream(service);
  const frames: Record<string, unknown>[] = [];
  try {
    const response = await app.inject({
      method: 'POST',
      url: '/graphql',
      payload: {
        query: `{
      message_diagnostics(message_id: "${id}") { relayers {
        phase tree_root modules { node_id ism children { node_id ism } selected_children
          signatures { collection_id collected signers { validator location } threshold }
          offchain_read { state attempt observed_at_millis hostname url_template }
        }
      }}
    }`,
      },
    });
    assert.equal(response.json().errors, undefined, response.body);
    const [progress] = response.json().data.message_diagnostics.relayers;
    assert.equal(progress.phase, Phase.AwaitingSignatures);
    assert.equal(progress.tree_root, 'root');
    assert.equal(progress.modules[0].signatures.collection_id, null);
    assert.equal(progress.modules[0].signatures.collected, 1);
    assert.deepEqual(progress.modules[0].signatures.signers, [
      {
        validator: 'validator-a',
        location: 's3://validator-bucket/us-east-1/checkpoints',
      },
    ]);
    assert.equal(progress.modules[0].offchain_read.attempt, null);
    assert.equal(
      progress.modules[0].offchain_read.observed_at_millis,
      1_700_000_000_000,
    );
    assert.equal(progress.modules[0].offchain_read.hostname, 'lookup.example');
    assert.equal(
      progress.modules[0].offchain_read.url_template,
      'https://lookup.example/proof/{data}',
    );
    stream.subscribe('127.0.0.1', [id], (frame, complete) => {
      frames.push(frame);
      complete(true);
      return true;
    });
    await stream.flush();
    assert.deepEqual(frames, [
      { type: 'diagnostics', data: (await service.snapshots([id]))[0] },
    ]);
  } finally {
    await stream.stop();
    await app.close();
  }
});

void it('truncates interleaved reporters as complete snapshot groups', async () => {
  const rows: ActivityRow[] = [];
  for (let index = 0; index < 51; index++) {
    const state = { phase: 'preparing', tree_root: null, modules: [] };
    const reporter = `relayer-${index}`;
    rows.push(row({ type: 'snapshot', state }, index + 1, reporter));
    rows.push(
      row(
        {
          type: 'snapshot_update',
          state: { ...state, phase: 'delivered', removed_modules: [] },
        },
        index + 52,
        reporter,
      ),
    );
  }
  const service = new DiagnosticsService({
    query: async () => rows.sort((a, b) => Number(b.id) - Number(a.id)),
  });
  const [snapshot] = await service.snapshots([id]);
  assert(snapshot);
  assert.equal(snapshot.partial, true);
  assert.equal(snapshot.activities.length, 100);
  assert.equal(snapshot.relayers.length, 50);
  assert(
    snapshot.relayers.every((relayer) => relayer.phase === Phase.Delivered),
  );
  for (const update of snapshot.activities.filter(
    (row) => row.activity.type === 'snapshot_update',
  )) {
    assert(
      snapshot.activities.some(
        (row) =>
          row.relayer === update.relayer && row.activity.type === 'snapshot',
      ),
    );
  }
});

void it('omits a reporter when its newest legacy event does not fit with its baseline', async () => {
  const state = { phase: 'preparing', tree_root: null, modules: [] };
  const rows: ActivityRow[] = [
    row({ type: 'snapshot', state }, 1, 'older-reporter'),
    row(
      {
        type: 'snapshot_update',
        state: { ...state, phase: 'ready_to_submit', removed_modules: [] },
      },
      2,
      'older-reporter',
    ),
    row({ type: 'delivered' }, 3, 'older-reporter'),
  ];
  for (let index = 0; index < 49; index++) {
    const reporter = `relayer-${index}`;
    rows.push(row({ type: 'snapshot', state }, 4 + index * 2, reporter));
    rows.push(
      row(
        {
          type: 'snapshot_update',
          state: { ...state, phase: 'delivered', removed_modules: [] },
        },
        5 + index * 2,
        reporter,
      ),
    );
  }
  const service = new DiagnosticsService({
    query: async () => rows.sort((a, b) => Number(b.id) - Number(a.id)),
  });
  const [snapshot] = await service.snapshots([id]);
  assert(snapshot);
  assert.equal(snapshot.partial, true);
  assert.equal(snapshot.activities.length, 98);
  assert.equal(snapshot.relayers.length, 49);
  assert(
    snapshot.activities.every(
      (activity) => activity.relayer !== 'older-reporter',
    ),
  );
  assert(
    snapshot.relayers.every((relayer) => relayer.phase === Phase.Delivered),
  );
});
