## OffchainLookup server

# CCIP-Server (OffchainLookup)

A lightweight Fastify server for CCIP Read/Write commitments, using Zod validation and Prisma for persistence.

## Prerequisites

- Node.js >=20
- pnpm or npm
- SQLite (for local development)
- A GCP (or other) SQL database URL for production

## Setup

1. **Install dependencies**

   ```bash
   cd typescript/ccip-server
   pnpm install    # or `npm install`
   ```

2. **Configure environment variables**  
   Copy the example and edit as needed:

   ```bash
   cp .env.example .env
   ```

   Edit `.env` for local development:

   ```env
   # Use SQLite file for dev
   DATABASE_URL="file:./dev.db"

   # Optional: override default registries (comma-separated)
   REGISTRY_URI="https://raw.githubusercontent.com/hyperlane-xyz/registry/main"
   ```

   For production, set `DATABASE_URL` to your hosted SQL (Postgres/MySQL) connection string, and point `REGISTRY_URI` at your private registry(s).

3. **Generate Prisma client & run migrations**

   ```bash
   npx prisma generate
   npx prisma migrate dev --name init
   ```

4. **(Optional) Launch Prisma Studio**
   ```bash
   npm run prisma:studio
   ```
   Browse and inspect the SQLite file at `http://localhost:5555`.

## Running the Server

- **Development (auto-reload)**

  ```bash
  pnpm dev     # runs `tsx watch src/server.ts`
  ```

- **Production**

  ```bash
  # Apply migrations without prompts
  NODE_ENV=production \
  DATABASE_URL="<YOUR_PROD_URL>" \
    npx prisma migrate deploy

  # Start the compiled server
  NODE_ENV=production pnpm start
  ```

## Testing

- `pnpm test` runs the unit tests.
- `pnpm check` type-checks the sources and the tests not excluded in
  `tsconfig.test.json`.
- `pnpm test:e2e` runs the end-to-end tests against the HTTP server and a
  `postgres:17-alpine` container started with testcontainers, so Docker must be
  running. It applies the Prisma migrations and needs no other service.

## API Routes

Commitment calldata reads require signed requests from a configured service address.
See [CCS authentication and rollout](./CCS_AUTH.md) for EVM signing on both EVM/SVM reads, whitelist
configuration, and compatibility with the existing EVM reveal endpoint.
`GET /calldata/:commitment` is disabled by default while the Sealevel reveal flow is
redesigned; set `CCS_CALLDATA_LOOKUP_ENABLED=true` to register it.
`CCS_AUTH_MAX_AGE_SECONDS` sets how old, in decimal seconds from 10 to 120, a signed reveal
lookup may be (default 30); any other value fails startup. The minimum covers the
relayer's 5 second signature reuse.

- `POST /calls`  
  Submit a new commitment payload. Validated via Zod; persists to the database.

  Config-based registration defaults to `interchainAccountRouter`. When using
  another deployment, supply `localRouter` (origin) and `routerOverride`
  (destination), for example the registry's `interchainAccountRouterV3` pair.
  Alternatively, supply `commitmentDispatchTx` using the legacy receipt-based
  registration shape. Compare the response's `ica` with the intended account.

- `POST /getCallsFromRevealMessage`
  CCIP-Read endpoint (uses ABI handler) to fetch & re-encode calls for a reveal message.

  Relayers include `origin_tx_hash`, the transaction that dispatched the reveal,
  in the authenticated request, signed with the framed (v2) format together with
  `message_id` and `issued_at` (see [CCS authentication](./CCS_AUTH.md)); a
  signed `message_id` that is not the reveal's id returns 403. After the relayer authorization and the check
  that the reveal's origin is the stored commitment's origin, handling depends
  on the reveal's origin protocol:

  - EVM: a 32-byte hash is required; a missing, null or empty hash fails
    authentication (401), and a signed hash of another length returns 400.
    Calls are resolved from the commitment dispatched alongside the reveal.
    The server checks that
    - the reveal was dispatched between ICA routers from the registry
      (`interchainAccountRouter` and `interchainAccountRouterV3`), and
    - the reveal is in the hinted transaction's mailbox events, with the
      commitment dispatched before it, and the ICA the dispatched routers
      derive for that commitment, or the ICA that any registry router version
      derives for the same owner and user salt, equals the stored ICA. The
      latter covers registrations made without router overrides.

    The ICA of the dispatched router pair is served, which can differ from the
    stored one. A reveal that fails these checks gets HTTP 403.

  - Sealevel: not served (HTTP 403) unless `CCS_SEALEVEL_REVEALS_ENABLED=true`,
    in which case the signed hash is not used and the stored commitment ICA is
    served once the destination router and `sender` checks below pass. Keep the
    flag unset in production until the Sealevel reveal flow is redesigned.
  - Any other or unknown origin protocol returns 500.

  For EVM origins, the request's signed `sender` must be a CCIP-read ISM of
  the reveal's ISM tree on its destination, walked from the mailbox's recipient
  ISM for a registry ICA router; otherwise the reveal gets HTTP 403. The walk's
  limits match the relayer's: ISMs beyond its depth and count limits are not
  walked. Unlike the relayer, it does not read the modules of an aggregation
  ISM that lists more than 100. The walk stops once it finds `sender`, so a
  failed RPC read elsewhere in the tree only matters (as
  `Chain read is pending`) when `sender` is not found. The same check runs for
  Sealevel-origin reveals but does not bind them: their ISM field is chosen by
  the request.

  An EVM-origin reveal is served only once its paired commitment message is
  delivered on the destination mailbox.

  Reads do not modify stored commitments. States that resolve shortly get HTTP
  500 with a pending `error` that the relayer retries quickly:
  - `Commitment upload is pending`: no stored record yet.
  - `Origin transaction receipt is pending`: no receipt for the hinted
    transaction yet.
  - `Commitment delivery is pending`: the paired commitment message of an
    EVM-origin reveal is not delivered on the destination yet.
  - `Chain read is pending`: a failing RPC, including a candidate ICA whose
    chain read failed when none of the others match.

  A candidate the chain answers as underivable
  (e.g. a router without salted accounts) does not match, and a reveal whose
  dispatched routers the chain answers as unable to derive the ICA gets HTTP 403. For a destination without `interchainAccountRouter`, only the dispatched
  routers' ICA is checked. Existing records with incorrect addresses still need
  a one-time database repair for `GET /calls/:commitment` and, when enabled,
  Sealevel reads. Re-registration must identify the same router pair: stale
  config that derives a different ICA still returns 409. A separate ICA router
  deployment is only served if the registry CCS reads lists its routers
  (otherwise run its own CCS). CCS fails to start if that registry lists no ICA
  routers, or lists a chain with ICA routers but no mailbox. Origin mailboxes
  are read from the registry addresses.

### Wormhole VAA lookup

Enable the module with `ENABLED_MODULES=wormhole` and configure:

```env
HYPERLANE_EXPLORER_URL=https://explorer-api.hyperlane.xyz/graphql
# Wormholescan-compatible base URLs, queried in parallel.
WORMHOLE_VAA_URLS=https://api.wormholescan.io
# Optional: WORMHOLE_VAA_TIMEOUT_MS, WORMHOLE_VAA_MAX_BYTES,
# WORMHOLE_VAA_MAX_ATTEMPTS, WORMHOLE_VAA_RETRY_DELAY_MS
```

The CCIP `sender` identifies the destination combined hook/ISM. The server
discovers its origin peer, Wormhole Core contracts, and Wormhole chain IDs from
reciprocal on-chain enrollment. RPC URLs come from the Hyperlane registry
selected by `REGISTRY_URI`; no deployment-address mapping is required. The
module exposes the CCIP-read endpoints:

- `GET /wormhole/getWormholeVaa/:sender/:callData.json`
- `POST /wormhole/getWormholeVaa`

The service finds the one Core publication for the message in the origin
receipt and queries every endpoint in `WORMHOLE_VAA_URLS` in parallel, returning
the first VAA whose locator, emitter, nonce, consistency level and payload
match the publication. While any endpoint reports the VAA as pending, it
retries every endpoint with backoff, up to `WORMHOLE_VAA_MAX_ATTEMPTS` rounds.
If no endpoint matches, the request fails with a pending error when any endpoint
had no VAA yet. Otherwise it returns HTTP 500 with `Internal server error` and
logs each endpoint's failure. The destination contract repeats all security
checks; the server is untrusted availability infrastructure.

### LayerZero V2 packet lookup

Enable the module with `ENABLED_MODULES=layerzero` and configure:

```env
HYPERLANE_EXPLORER_URL=https://explorer-api.hyperlane.xyz/graphql
```

The CCIP `sender` identifies the destination combined hook/ISM. The server
discovers its origin peer, Mailboxes, Endpoint V2 contracts, and LayerZero
domain IDs from reciprocal on-chain enrollment. RPC URLs come from the
Hyperlane registry selected by `REGISTRY_URI`; no deployment-address mapping is
required. The module exposes the CCIP-read endpoints:

- `GET /layerzero/getLayerZeroPacket/:sender/:callData.json`
- `POST /layerzero/getLayerZeroPacket`

The service finds the exact `PacketSent` event in the Hyperlane dispatch
receipt, validates every pathway and payload field, resolves the current receive
library from Endpoint state, and simulates `commitVerification`
before returning `(receiveLibrary, packet)`.
The destination contract repeats all security checks; the server is untrusted
availability infrastructure.

## Notes

- SQLite is recommended only for local dev. In production, Prisma will use whatever database is specified by `DATABASE_URL`.
- The server automatically initializes Hyperlane registry and providers via `REGISTRY_URI`.
