use std::{
    sync::OnceLock,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use ethers::types::H256;
use eyre::{ensure, Result};
use hyperlane_core::address_to_bytes;
use sea_orm::{ConnectionTrait, DatabaseConnection, DbBackend, Statement, TransactionTrait, Value};

use super::source::{Contracts, Event, Header};

mod batch;
mod snapshot;
use batch::{event_row, header_row, insert_batch, Table};

#[derive(Debug, Clone)]
pub(super) struct State {
    pub indexed: u64,
    pub hash: H256,
    pub confirmed: u64,
    pub head: u64,
    pub halted: bool,
}

pub(super) struct Store {
    pub db: DatabaseConnection,
    pub domain: u32,
}

fn sql(query: impl Into<String>, values: Vec<Value>) -> Statement {
    Statement::from_sql_and_values(DbBackend::Postgres, query, values)
}
fn number(value: u64) -> Result<Value> {
    Ok(i64::try_from(value)?.into())
}
fn bytes(hash: H256) -> Value {
    hash.as_bytes().to_vec().into()
}
fn signed(value: u32) -> i32 {
    i32::from_ne_bytes(value.to_ne_bytes())
}

// Match the 1,000-confirmation budget in scraper-proxy's
// src/scraperdb/scraperdb.service.ts (MAX_CONFIRMATIONS); review both when raising it.
// Websocket requests are uncapped and may lack a live-start checkpoint beyond
// this window. Keep its preceding checkpoint for sparse native heights too.
pub(super) const CHECKPOINT_HISTORY_BLOCKS: u64 = 1_000;

const EVENTS: [(&str, &str, &str); 4] = [
    (
        "raw_message_dispatch",
        "origin_domain",
        "origin_block_height",
    ),
    ("delivered_message", "domain", "block_number"),
    ("gas_payment", "domain", "block_number"),
    ("merkle_tree_insertion", "domain", "block_number"),
];

impl Store {
    pub async fn claim(&self, lease: Duration) -> Result<()> {
        let result = self.db.execute(sql(
            "UPDATE scraper_head SET writer_id=$2,writer_lease_until=clock_timestamp()+make_interval(secs=>$3) WHERE domain=$1 AND (writer_id=$2 OR writer_lease_until IS NULL OR writer_lease_until<clock_timestamp())",
            vec![self.domain(), writer_id().into(), lease.as_secs_f64().into()],
        )).await?;
        ensure!(
            result.rows_affected() == 1,
            "Another near-head writer owns this domain"
        );
        Ok(())
    }
    fn domain(&self) -> Value {
        signed(self.domain).into()
    }

    pub async fn state(&self) -> Result<Option<State>> {
        self.db.query_one(sql(
            "SELECT indexed_height,indexed_hash,confirmed_height,head_height,halted FROM scraper_head WHERE domain=$1",
            vec![self.domain()],
        )).await?.map(|row| Ok(State {
            indexed: u64::try_from(row.try_get::<i64>("", "indexed_height")?)?,
            hash: H256::from_slice(&row.try_get::<Vec<u8>>("", "indexed_hash")?),
            confirmed: u64::try_from(row.try_get::<i64>("", "confirmed_height")?)?,
            head: u64::try_from(row.try_get::<i64>("", "head_height")?)?,
            halted: row.try_get("", "halted")?,
        })).transpose()
    }

    /// A linked WebSocket header changes eligibility, never indexed history.
    pub async fn advance_head(&self, expected: &State, height: u64, lease: Duration) -> Result<()> {
        let result = self.db.execute(sql(
            "UPDATE scraper_head SET head_height=greatest(head_height,$2),updated_at=clock_timestamp(),writer_lease_until=CASE WHEN writer_lease_until>clock_timestamp()+make_interval(secs=>$6/2) THEN writer_lease_until ELSE clock_timestamp()+make_interval(secs=>$6) END WHERE domain=$1 AND indexed_height=$3 AND indexed_hash=$4 AND writer_id=$5 AND healthy AND NOT halted",
            vec![self.domain(), number(height)?, number(expected.indexed)?, bytes(expected.hash), writer_id().into(), lease.as_secs_f64().into()],
        )).await?;
        ensure!(
            result.rows_affected() == 1,
            "Header observation changed or is unhealthy"
        );
        Ok(())
    }

    pub async fn confirmation_checkpoint(
        &self,
        after: u64,
        through: u64,
    ) -> Result<Option<Header>> {
        self.db.query_one(sql(
            "SELECT height,hash,extract(epoch FROM timestamp)::bigint AS timestamp FROM scraper_checkpoint WHERE domain=$1 AND height>$2 AND height<=$3 ORDER BY height DESC LIMIT 1",
            vec![self.domain(), number(after)?, number(through)?],
        )).await?.map(|row| Ok(Header {
            height: u64::try_from(row.try_get::<i64>("", "height")?)?,
            timestamp: u64::try_from(row.try_get::<i64>("", "timestamp")?)?,
            hash: H256::from_slice(&row.try_get::<Vec<u8>>("", "hash")?),
            parent: H256::zero(), // Not persisted or used by confirmation.
        })).transpose()
    }

    /// Only empty domains can start automatically. Neither stored maxima nor the
    /// shared legacy cursor prove that all four streams completed a cutover.
    pub async fn anchor_height(&self, index_from: u64) -> Result<u64> {
        if let Some(row) = self
            .db
            .query_one(sql(
                "SELECT start_height FROM scraper_head WHERE domain=$1",
                vec![self.domain()],
            ))
            .await?
        {
            return Ok(u64::try_from(row.try_get::<i64>("", "start_height")?)?);
        }
        self.ensure_empty_history(&self.db).await?;
        Ok(index_from.saturating_sub(1))
    }

    async fn ensure_empty_history<C: ConnectionTrait>(&self, db: &C) -> Result<()> {
        let row = db.query_one(sql(
            "SELECT EXISTS(SELECT 1 FROM block WHERE domain=$1) OR EXISTS(SELECT 1 FROM scraper_checkpoint WHERE domain=$1) OR EXISTS(SELECT 1 FROM raw_message_dispatch WHERE origin_domain=$1) OR EXISTS(SELECT 1 FROM delivered_message WHERE domain=$1) OR EXISTS(SELECT 1 FROM gas_payment WHERE domain=$1) OR EXISTS(SELECT 1 FROM merkle_tree_insertion WHERE domain=$1) AS has_history",
            vec![self.domain()],
        )).await?.ok_or_else(|| eyre::eyre!("Missing legacy history check"))?;
        ensure!(
            !row.try_get::<bool>("", "has_history")?,
            "Existing legacy history requires an explicit cutover; stop legacy writers and follow docs/scraper/near-head.md before initializing scraper_head"
        );
        Ok(())
    }

    pub async fn initialize(&self, anchor: &Header, contracts: &Contracts) -> Result<()> {
        let tx = self.db.begin().await?;
        tx.execute(sql(
            "SELECT pg_advisory_xact_lock($1)",
            vec![i64::from(self.domain).into()],
        ))
        .await?;
        let previous = tx.query_one(sql("SELECT start_height,mailbox,merkle_tree_hook,interchain_gas_paymaster FROM scraper_head WHERE domain=$1 FOR UPDATE", vec![self.domain()])).await?;
        if let Some(row) = previous {
            ensure!(
                row.try_get::<i64>("", "start_height")? == i64::try_from(anchor.height)?
                    && row.try_get::<Vec<u8>>("", "mailbox")?
                        == address_to_bytes(&contracts.mailbox)
                    && row.try_get::<Vec<u8>>("", "merkle_tree_hook")?
                        == address_to_bytes(&contracts.hook)
                    && row.try_get::<Vec<u8>>("", "interchain_gas_paymaster")?
                        == address_to_bytes(&contracts.paymaster),
                "Near-head boundary or contracts changed; restore the original configuration"
            );
        } else {
            // Recheck after RPC preflight: another writer may have stored history
            // since anchor selection. Existing domains require operator cutover.
            self.ensure_empty_history(&tx).await?;
            tx.execute(sql(
                "INSERT INTO scraper_head(domain,start_height,indexed_height,indexed_hash,head_height,confirmed_height,mailbox,merkle_tree_hook,interchain_gas_paymaster) VALUES($1,$2,$2,$3,$2,$2,$4,$5,$6)",
                vec![self.domain(), number(anchor.height)?, bytes(anchor.hash), address_to_bytes(&contracts.mailbox).into(), address_to_bytes(&contracts.hook).into(), address_to_bytes(&contracts.paymaster).into()],
            )).await?;
            tx.execute(sql(
                "INSERT INTO scraper_checkpoint(domain,hash,height,timestamp) VALUES($1,$2,$3,to_timestamp($4::bigint) AT TIME ZONE 'UTC')",
                vec![self.domain(), bytes(anchor.hash), number(anchor.height)?, number(anchor.timestamp)?],
            )).await?;
        }
        tx.commit().await?;
        self.prepare_snapshot().await
    }

    pub async fn validate_contracts(&self, contracts: &Contracts) -> Result<()> {
        let row = self
            .db
            .query_one(sql(
                "SELECT mailbox,merkle_tree_hook,interchain_gas_paymaster FROM scraper_head WHERE domain=$1",
                vec![self.domain()],
            ))
            .await?
            .ok_or_else(|| eyre::eyre!("Missing near-head configuration"))?;
        ensure!(
            row.try_get::<Vec<u8>>("", "mailbox")? == address_to_bytes(&contracts.mailbox)
                && row.try_get::<Vec<u8>>("", "merkle_tree_hook")?
                    == address_to_bytes(&contracts.hook)
                && row.try_get::<Vec<u8>>("", "interchain_gas_paymaster")?
                    == address_to_bytes(&contracts.paymaster),
            "Near-head contracts changed; restore the original configuration"
        );
        Ok(())
    }

    pub async fn validate_checkpoints(&self) -> Result<()> {
        let row = self.db.query_one(sql(
            "SELECT EXISTS(SELECT 1 FROM scraper_checkpoint c WHERE c.domain=h.domain AND c.height=h.confirmed_height) AS confirmed_exists, EXISTS(SELECT 1 FROM scraper_checkpoint c WHERE c.domain=h.domain AND c.height=h.indexed_height AND c.hash=h.indexed_hash) AS indexed_matches, NOT EXISTS(SELECT 1 FROM scraper_checkpoint c WHERE c.domain=h.domain AND c.height>h.indexed_height) AS no_stale_suffix FROM scraper_head h WHERE h.domain=$1",
            vec![self.domain()],
        )).await?.ok_or_else(|| eyre::eyre!("Missing checkpoint validation"))?;
        ensure!(
            row.try_get::<bool>("", "confirmed_exists")?
                && row.try_get::<bool>("", "indexed_matches")?
                && row.try_get::<bool>("", "no_stale_suffix")?,
            "Near-head checkpoints are out of sync; stop old scraper writers and repair scraper_checkpoint before restarting"
        );
        Ok(())
    }

    pub async fn hash(&self, height: u64) -> Result<Option<H256>> {
        self.db
            .query_one(sql(
                "SELECT hash FROM scraper_checkpoint WHERE domain=$1 AND height=$2",
                vec![self.domain(), number(height)?],
            ))
            .await?
            .map(|row| Ok(H256::from_slice(&row.try_get::<Vec<u8>>("", "hash")?)))
            .transpose()
    }

    /// Next expected sequences for all four streams in durable history.
    pub async fn sequence_counts(&self) -> Result<[u32; 4]> {
        self.sequence_counts_through(None).await
    }

    /// Limit to published rows when replaying a potentially orphaned provisional suffix.
    pub(super) async fn sequence_counts_through(&self, through: Option<u64>) -> Result<[u32; 4]> {
        let row = self.db.query_one(sql(
            "SELECT
             coalesce((SELECT max(nonce::bigint & 4294967295)+1 FROM raw_message_dispatch
               WHERE origin_domain=h.domain AND origin_mailbox=h.mailbox AND ($2::bigint IS NULL OR origin_block_height IS NULL OR origin_block_height<=$2)),0) AS dispatches,
             coalesce((SELECT max(sequence)+1 FROM delivered_message
               WHERE domain=h.domain AND destination_mailbox=h.mailbox AND ($2 IS NULL OR block_number IS NULL OR block_number<=$2)),0) AS deliveries,
             coalesce((SELECT max(sequence)+1 FROM gas_payment
               WHERE domain=h.domain AND interchain_gas_paymaster=h.interchain_gas_paymaster AND ($2 IS NULL OR block_number IS NULL OR block_number<=$2)),0) AS payments,
             coalesce((SELECT max(leaf_index::bigint & 4294967295)+1 FROM merkle_tree_insertion
               WHERE domain=h.domain AND merkle_tree_hook=h.merkle_tree_hook AND ($2 IS NULL OR block_number IS NULL OR block_number<=$2)),0) AS insertions
             FROM scraper_head h WHERE h.domain=$1",
            vec![self.domain(), through.map(i64::try_from).transpose()?.into()],
        )).await?.ok_or_else(|| eyre::eyre!("Missing sequence counts"))?;
        Ok([
            u32::try_from(row.try_get::<i64>("", "dispatches")?)?,
            u32::try_from(row.try_get::<i64>("", "deliveries")?)?,
            u32::try_from(row.try_get::<i64>("", "payments")?)?,
            u32::try_from(row.try_get::<i64>("", "insertions")?)?,
        ])
    }

    /// A range may contain empty blocks whose headers were never fetched.
    pub async fn checkpoint(&self, through: u64) -> Result<u64> {
        let row = self.db.query_one(sql(
            "SELECT height FROM scraper_checkpoint WHERE domain=$1 AND height<=$2 ORDER BY height DESC LIMIT 1",
            vec![self.domain(), number(through)?],
        )).await?.ok_or_else(|| eyre::eyre!("Missing retained checkpoint"))?;
        Ok(u64::try_from(row.try_get::<i64>("", "height")?)?)
    }

    /// Newest retained checkpoint that can advance the confirmed frontier.
    pub async fn checkpoint_between(&self, after: u64, through: u64) -> Result<Option<u64>> {
        let row = self.db.query_one(sql(
            "SELECT max(height) AS height FROM scraper_checkpoint WHERE domain=$1 AND height>$2 AND height<=$3",
            vec![self.domain(), number(after)?, number(through)?],
        )).await?.ok_or_else(|| eyre::eyre!("Missing checkpoint result"))?;
        row.try_get::<Option<i64>>("", "height")?
            .map(u64::try_from)
            .transpose()
            .map_err(Into::into)
    }

    pub async fn pause(&self, halt: bool) -> Result<()> {
        let tx = self.db.begin().await?;
        let result = tx.execute(sql(
                "UPDATE scraper_head SET healthy=false,halted=halted OR $2 WHERE domain=$1 AND (writer_id IS NULL OR writer_id=$3)",
                vec![self.domain(), halt.into(), writer_id().into()],
            ))
            .await?;
        ensure!(
            result.rows_affected() == 1,
            "Another near-head writer owns this domain"
        );
        if halt {
            self.discard_snapshot(&tx).await?;
        }
        tx.commit().await?;
        Ok(())
    }

    async fn delete_suffix<C: ConnectionTrait>(&self, db: &C, after: u64) -> Result<()> {
        // Serialize against receipt inserts' FK locks before deleting transactions.
        db.query_all(sql(
            "SELECT 1 FROM block WHERE domain=$1 AND height>$2 FOR UPDATE",
            vec![self.domain(), number(after)?],
        ))
        .await?;
        for (table, domain, height) in EVENTS {
            db.execute(sql(
                format!("DELETE FROM {table} WHERE {domain}=$1 AND {height}>$2"),
                vec![self.domain(), number(after)?],
            ))
            .await?;
        }
        // Early transaction enrichment belongs to the same provisional fork.
        // References from canonical rows still stop rollback through FK checks.
        db.execute(sql(
            r#"DELETE FROM "transaction" t USING block b
               WHERE t.block_id=b.id AND b.domain=$1 AND b.height>$2"#,
            vec![self.domain(), number(after)?],
        ))
        .await?;
        db.execute(sql(
            "DELETE FROM block WHERE domain=$1 AND height>$2",
            vec![self.domain(), number(after)?],
        ))
        .await?;
        db.execute(sql(
            "DELETE FROM scraper_checkpoint WHERE domain=$1 AND height>$2",
            vec![self.domain(), number(after)?],
        ))
        .await?;
        Ok(())
    }

    pub async fn rewind_to_confirmed(&self, expected: &State) -> Result<()> {
        self.rewind(expected, None).await
    }

    /// Oldest retained checkpoint after the last stored event block. Ingestion
    /// records a block for every event. Never replay across the initial cutover.
    pub async fn empty_suffix_anchor(&self, through: u64) -> Result<Option<u64>> {
        let row = self.db.query_one(sql(
            "SELECT min(c.height) AS height FROM scraper_checkpoint c JOIN scraper_head h USING(domain)
             WHERE c.domain=$1 AND c.height<$2 AND c.height>=h.start_height AND c.height>=COALESCE(
               (SELECT max(height) FROM block WHERE domain=$1 AND height<=$2),h.start_height)",
            vec![self.domain(), number(through)?],
        )).await?.ok_or_else(|| eyre::eyre!("Missing checkpoint lookup"))?;
        row.try_get::<Option<i64>>("", "height")?
            .map(u64::try_from)
            .transpose()
            .map_err(Into::into)
    }

    /// A confirmed rewind is permitted only across an empty suffix, after the
    /// caller has located a missing sequence there on the canonical chain.
    pub async fn rewind(&self, expected: &State, empty_suffix: Option<&Header>) -> Result<()> {
        let tx = self.db.begin().await?;
        let row = tx.query_one(sql("SELECT indexed_hash,confirmed_height,halted,writer_id FROM scraper_head WHERE domain=$1 FOR UPDATE", vec![self.domain()])).await?.ok_or_else(|| eyre::eyre!("Missing head state"))?;
        ensure!(
            !row.try_get::<bool>("", "halted")?
                && row
                    .try_get::<Option<String>>("", "writer_id")?
                    .as_deref()
                    .is_none_or(|id| id == writer_id())
                && row.try_get::<Vec<u8>>("", "indexed_hash")? == expected.hash.as_bytes()
                && row.try_get::<i64>("", "confirmed_height")?
                    == i64::try_from(expected.confirmed)?,
            "Head state changed"
        );
        let through = if let Some(anchor) = empty_suffix {
            ensure!(
                expected.indexed == expected.confirmed && anchor.height < expected.confirmed,
                "Confirmed replay requires an empty suffix at the indexed tip"
            );
            let occupied = EVENTS
                .map(|(table, domain, height)| {
                    format!("EXISTS(SELECT 1 FROM {table} WHERE {domain}=$1 AND {height}>$2)")
                })
                .join(" OR ");
            let row = tx.query_one(sql(format!(
                "SELECT {occupied} AS occupied, EXISTS(SELECT 1 FROM scraper_checkpoint c JOIN scraper_head h USING(domain)
                 WHERE c.domain=$1 AND c.height=$2 AND c.hash=$3 AND c.height>=h.start_height) AS anchored,
                 EXISTS(SELECT 1 FROM merkle_tree_snapshot WHERE domain=$1) AS snapshot"
            ), vec![self.domain(), number(anchor.height)?, bytes(anchor.hash)])).await?
                .ok_or_else(|| eyre::eyre!("Missing replay boundary"))?;
            ensure!(
                row.try_get::<bool>("", "anchored")? && !row.try_get::<bool>("", "occupied")?,
                "Replay would cross published events or an unknown checkpoint"
            );
            if row.try_get::<bool>("", "snapshot")? {
                self.advance_snapshot(&tx, i64::try_from(expected.confirmed)?, anchor, false, true)
                    .await?;
            }
            // Only checkpoints move. Existing events, receipts and their cursors stay intact.
            tx.execute(sql(
                "DELETE FROM scraper_checkpoint WHERE domain=$1 AND height>$2",
                vec![self.domain(), number(anchor.height)?],
            ))
            .await?;
            anchor.height
        } else {
            self.delete_suffix(&tx, expected.confirmed).await?;
            expected.confirmed
        };
        let result = tx.execute(sql(
            "UPDATE scraper_head h SET confirmed_height=$2,indexed_height=$2,indexed_hash=c.hash,healthy=false,updated_at=clock_timestamp() FROM scraper_checkpoint c WHERE h.domain=$1 AND c.domain=h.domain AND c.height=$2",
            vec![self.domain(), number(through)?],
        )).await?;
        ensure!(result.rows_affected() == 1, "Missing confirmed checkpoint");
        tx.commit().await?;
        Ok(())
    }

    pub async fn observe(&self, expected: &State, ancestor: &Header, head: &Header) -> Result<()> {
        let tx = self.db.begin().await?;
        let row = tx.query_one(sql("SELECT indexed_hash,confirmed_height,halted,writer_id FROM scraper_head WHERE domain=$1 FOR UPDATE", vec![self.domain()])).await?.ok_or_else(|| eyre::eyre!("Missing head state"))?;
        ensure!(
            !row.try_get::<bool>("", "halted")?
                && row
                    .try_get::<Option<String>>("", "writer_id")?
                    .as_deref()
                    .is_none_or(|id| id == writer_id())
                && row.try_get::<Vec<u8>>("", "indexed_hash")? == expected.hash.as_bytes(),
            "Head state changed"
        );
        ensure!(
            i64::try_from(ancestor.height)? >= row.try_get::<i64>("", "confirmed_height")?,
            "Reorg crossed confirmed history"
        );
        if ancestor.hash != expected.hash {
            self.delete_suffix(&tx, ancestor.height).await?;
        }
        tx.execute(sql("UPDATE scraper_head SET indexed_height=$2,indexed_hash=$3,head_height=$4,healthy=true,updated_at=clock_timestamp() WHERE domain=$1", vec![self.domain(), number(ancestor.height)?, bytes(ancestor.hash), number(head.height)?])).await?;
        tx.commit().await?;
        Ok(())
    }

    pub async fn append(&self, expected: &State, blocks: &[(Header, Vec<Event>)]) -> Result<()> {
        self.append_checked(expected, blocks, None).await
    }

    /// A recovery replaces only provisional data. Normal confirmation publishes the
    /// verified replacement using the configured depth, cursor and snapshot machinery.
    pub(super) async fn append_checked(
        &self,
        expected: &State,
        blocks: &[(Header, Vec<Event>)],
        recovery_from: Option<H256>,
    ) -> Result<()> {
        let mut previous = recovery_from.unwrap_or(expected.hash);
        let mut height = if recovery_from.is_some() {
            expected.confirmed
        } else {
            expected.indexed
        };
        let mut batches =
            std::collections::BTreeMap::<Table, Vec<Vec<sea_orm::sea_query::SimpleExpr>>>::new();
        for (header, events) in blocks {
            ensure!(
                header.height > height
                    && header.height <= expected.head
                    && (header.height.checked_sub(1) != Some(height)
                        || header.parent.is_zero()
                        || header.parent == previous),
                "Invalid range checkpoint order"
            );
            let header_row = header_row(signed(self.domain), header)?;
            batches
                .entry(Table::Checkpoint)
                .or_default()
                .push(header_row.clone());
            if !events.is_empty() {
                batches.entry(Table::Block).or_default().push(header_row);
            }
            for event in events {
                ensure!(
                    event.block_number == header.height && event.block_hash == header.hash,
                    "Event disagrees with block header"
                );
                let (query, values) = event_row(signed(self.domain), header, event)?;
                batches.entry(query).or_default().push(values);
            }
            previous = header.hash;
            height = header.height;
        }
        let tx = self.db.begin().await?;
        let row = tx
            .query_one(sql(
                "SELECT indexed_height,indexed_hash,confirmed_height,healthy,halted,writer_id,writer_lease_until>clock_timestamp() AS leased FROM scraper_head WHERE domain=$1 FOR UPDATE",
                vec![self.domain()],
            ))
            .await?
            .ok_or_else(|| eyre::eyre!("Missing head state"))?;
        ensure!(
            (recovery_from.is_some() || row.try_get::<bool>("", "healthy")?)
                && !row.try_get::<bool>("", "halted")?
                && row
                    .try_get::<Option<String>>("", "writer_id")?
                    .as_deref()
                    .is_none_or(|id| id == writer_id())
                && row.try_get::<Vec<u8>>("", "indexed_hash")? == expected.hash.as_bytes(),
            "Head changed during log fetch"
        );
        if let Some(anchor) = recovery_from {
            let anchored = tx
                .query_one(sql(
                    "SELECT 1 FROM scraper_checkpoint WHERE domain=$1 AND height=$2 AND hash=$3",
                    vec![self.domain(), number(expected.confirmed)?, bytes(anchor)],
                ))
                .await?
                .is_some();
            ensure!(
                anchored
                    && row.try_get::<Option<String>>("", "writer_id")?.as_deref()
                        == Some(writer_id())
                    && row.try_get::<bool>("", "leased")?
                    && row.try_get::<i64>("", "indexed_height")?
                        == i64::try_from(expected.indexed)?
                    && row.try_get::<i64>("", "confirmed_height")?
                        == i64::try_from(expected.confirmed)?,
                "Recovery checkpoint or writer changed during verification"
            );
            if expected.indexed > expected.confirmed {
                self.delete_suffix(&tx, expected.confirmed).await?;
            }
            tx.execute(sql(
                "UPDATE scraper_head SET healthy=true,head_height=$2 WHERE domain=$1",
                vec![self.domain(), number(expected.head)?],
            ))
            .await?;
        }
        for (query, rows) in batches {
            insert_batch(&tx, query, &rows).await?;
        }
        tx.execute(sql(
            "UPDATE scraper_head SET indexed_height=$2,indexed_hash=$3,updated_at=clock_timestamp() WHERE domain=$1",
            vec![self.domain(), number(height)?, bytes(previous)],
        ))
        .await?;
        tx.commit().await?;
        Ok(())
    }

    /// Bound publication by event work, while allowing empty spans to advance at once.
    /// A single block can exceed the budget: its events must publish atomically.
    pub async fn confirmation_boundary(&self, after: u64, through: u64) -> Result<u64> {
        ensure!(after <= through, "Confirmation range regressed");
        // Each branch returns at most 1,001 rows via its domain/height range.
        // All branches use their domain/height range indexes.
        // Limit before UNION so the merge sorts at most 4,004 event heights;
        // counting the entire eligible backlog would defeat this work budget.
        let branches = EVENTS.iter().map(|(table, domain, height)| {
            format!("(SELECT {height} AS height FROM {table} WHERE {domain}=$1 AND {height}>$2 AND {height}<=$3 ORDER BY {height} LIMIT 1001)")
        }).collect::<Vec<_>>().join(" UNION ALL ");
        let row = self
            .db
            .query_one(sql(
                format!(
                    r#"
            WITH events AS (
                SELECT height FROM ({branches}) AS candidates ORDER BY height LIMIT 1001
            )
            SELECT CASE WHEN count(*)<=1000 THEN $3
                WHEN min(height)=max(height) THEN max(height)
                ELSE max(height)-1 END AS boundary FROM events
        "#
                ),
                vec![self.domain(), number(after)?, number(through)?],
            ))
            .await?
            .ok_or_else(|| eyre::eyre!("Missing confirmation boundary"))?;
        Ok(u64::try_from(row.try_get::<i64>("", "boundary")?)?)
    }

    pub async fn confirm(
        &self,
        expected: &State,
        boundary: &Header,
        lease: Duration,
    ) -> Result<[u64; 4]> {
        let through = boundary.height;
        ensure!(
            through <= expected.indexed,
            "Cannot confirm unindexed events"
        );
        if through <= expected.confirmed {
            return Ok([0; 4]);
        }
        let after = i64::try_from(expected.confirmed)?;
        let count_projection = EVENTS
            .iter()
            .map(|(table, domain, height)| {
                format!("(SELECT count(*) FROM {table} WHERE {domain}=$1 AND {height}>$2 AND {height}<=$3) AS {table}")
            })
            .collect::<Vec<_>>()
            .join(",");
        let tx = self.db.begin().await?;
        // Match append and rollback lock order: authorize the writer before
        // touching checkpoints, event cursors or the published snapshot.
        let row = tx.query_one(sql(
            "SELECT indexed_hash,head_height,confirmed_height,writer_id,healthy AND NOT halted AS ready FROM scraper_head WHERE domain=$1 FOR UPDATE",
            vec![self.domain()],
        )).await?.ok_or_else(|| eyre::eyre!("Missing head state"))?;
        ensure!(
            row.try_get::<bool>("", "ready")?
                && row
                    .try_get::<Option<String>>("", "writer_id")?
                    .as_deref()
                    .is_none_or(|id| id == writer_id())
                && row.try_get::<i64>("", "head_height")? >= i64::try_from(expected.head)?
                && row.try_get::<i64>("", "confirmed_height")? == after
                && row.try_get::<Vec<u8>>("", "indexed_hash")? == expected.hash.as_bytes(),
            "Confirmation observation changed"
        );
        insert_checkpoint(&tx, signed(self.domain), boundary).await?;
        tx.execute(sql(
            "SELECT assign_confirmed_gas_payment_cursors($1,$2,$3)",
            vec![self.domain(), after.into(), number(through)?],
        ))
        .await?;
        let count_row = tx
            .query_one(sql(
                format!("SELECT {count_projection}, EXISTS(SELECT 1 FROM merkle_tree_snapshot WHERE domain=$1) AS has_snapshot"),
                vec![self.domain(), after.into(), number(through)?],
            ))
            .await?
            .ok_or_else(|| eyre::eyre!("Missing confirmation counts"))?;
        let mut counts = [0; 4];
        for (index, (table, _, _)) in EVENTS.iter().enumerate() {
            counts[index] = u64::try_from(count_row.try_get::<i64>("", table)?)?;
        }

        let has_snapshot = count_row.try_get::<bool>("", "has_snapshot")?;
        let has_insertions = counts[3] > 0;
        if has_snapshot || has_insertions {
            self.advance_snapshot(&tx, after, boundary, has_insertions, has_snapshot)
                .await?;
        }
        tx.execute(sql(
            "DELETE FROM scraper_checkpoint WHERE domain=$1 AND height<(
                SELECT max(height) FROM scraper_checkpoint WHERE domain=$1 AND height<=$2
            )",
            vec![
                self.domain(),
                number(through.saturating_sub(CHECKPOINT_HISTORY_BLOCKS))?,
            ],
        ))
        .await?;
        let result = tx
            .execute(sql(
                "UPDATE scraper_head h SET confirmed_height=$2 FROM scraper_checkpoint c
             WHERE h.domain=$1 AND (c.domain,c.height,c.hash)=(h.domain,$2,$3)
               AND h.updated_at>clock_timestamp()-make_interval(secs=>$4)",
                vec![
                    self.domain(),
                    number(through)?,
                    bytes(boundary.hash),
                    lease.as_secs_f64().into(),
                ],
            ))
            .await?;
        ensure!(
            result.rows_affected() == 1,
            "Confirmation observation expired or checkpoint hash changed"
        );
        tx.commit().await?;
        Ok(counts)
    }
}

fn writer_id() -> &'static str {
    static ID: OnceLock<String> = OnceLock::new();
    ID.get_or_init(|| {
        let started = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        format!("{}-{started}", std::process::id())
    })
}

async fn insert_checkpoint<C: ConnectionTrait>(db: &C, domain: i32, h: &Header) -> Result<()> {
    db.execute(sql("INSERT INTO scraper_checkpoint(domain,hash,height,timestamp) VALUES($1,$2,$3,to_timestamp($4::bigint) AT TIME ZONE 'UTC') ON CONFLICT(domain,height) DO NOTHING", vec![domain.into(), bytes(h.hash), number(h.height)?, number(h.timestamp)?])).await?;
    Ok(())
}

#[cfg(test)]
mod tests;
