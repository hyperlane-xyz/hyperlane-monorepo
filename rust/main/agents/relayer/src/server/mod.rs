use std::collections::HashMap;
use std::env;
use std::sync::Arc;

use axum::Router;
use derive_new::new;
use tokio::sync::broadcast::Sender;
use tokio::sync::RwLock;

use hyperlane_base::db::HyperlaneRocksDB;
use hyperlane_core::HyperlaneDomain;
use lander::CommandEntrypoint;

use crate::merkle_tree::builder::MerkleTreeBuilder;
use crate::msg::gas_payment::GasPaymentEnforcer;
use crate::msg::op_queue::OpQueue;
use crate::msg::pending_message::MessageContext;
use crate::msg::runtime_denylist::RuntimeDenylist;

use crate::server::environment_variable::EnvironmentVariableApi;

pub const ENDPOINT_MESSAGES_QUEUE_SIZE: usize = 100;

pub mod environment_variable;
pub mod evm;
pub mod igp;
pub mod lander_transactions;
pub mod merkle_tree_insertions;
pub mod messages;
pub mod operations;
pub mod proofs;
pub mod runtime_denylist;

#[derive(new)]
pub struct Server {
    destination_chains: usize,
    #[new(default)]
    retry_transmitter: Option<Sender<operations::message_retry::MessageRetryRequest>>,
    #[new(default)]
    op_queues: Option<HashMap<u32, OpQueue>>,
    #[new(default)]
    dbs: Option<HashMap<u32, HyperlaneRocksDB>>,
    #[new(default)]
    gas_enforcers: Option<HashMap<HyperlaneDomain, Arc<RwLock<GasPaymentEnforcer>>>>,
    #[new(default)]
    // (origin, destination)
    msg_ctxs: HashMap<(u32, u32), Arc<MessageContext>>,
    #[new(default)]
    prover_syncs: Option<HashMap<u32, Arc<RwLock<MerkleTreeBuilder>>>>,
    #[new(default)]
    dispatcher_command_entrypoints: Option<HashMap<u32, Arc<dyn CommandEntrypoint>>>,
    #[new(default)]
    runtime_denylist: Option<Arc<RuntimeDenylist>>,
    #[new(default)]
    message_filters: operations::reprocess_message::MessageFilters,
}

impl Server {
    pub fn with_op_retry(
        mut self,
        transmitter: Sender<operations::message_retry::MessageRetryRequest>,
    ) -> Self {
        self.retry_transmitter = Some(transmitter);
        self
    }

    pub fn with_message_queue(mut self, op_queues: HashMap<u32, OpQueue>) -> Self {
        self.op_queues = Some(op_queues);
        self
    }

    pub fn with_dbs(mut self, db: HashMap<u32, HyperlaneRocksDB>) -> Self {
        self.dbs = Some(db);
        self
    }

    pub fn with_gas_enforcers(
        mut self,
        gas_enforcers: HashMap<HyperlaneDomain, Arc<RwLock<GasPaymentEnforcer>>>,
    ) -> Self {
        self.gas_enforcers = Some(gas_enforcers);
        self
    }

    pub fn with_msg_ctxs(mut self, msg_ctxs: HashMap<(u32, u32), Arc<MessageContext>>) -> Self {
        self.msg_ctxs = msg_ctxs;
        self
    }

    pub fn with_prover_sync(
        mut self,
        prover_syncs: HashMap<u32, Arc<RwLock<MerkleTreeBuilder>>>,
    ) -> Self {
        self.prover_syncs = Some(prover_syncs);
        self
    }

    pub fn with_dispatcher_command_entrypoints(
        mut self,
        entrypoints: HashMap<u32, Arc<dyn CommandEntrypoint>>,
    ) -> Self {
        self.dispatcher_command_entrypoints = Some(entrypoints);
        self
    }

    pub fn with_message_filters(
        mut self,
        filters: operations::reprocess_message::MessageFilters,
    ) -> Self {
        self.message_filters = filters;
        self
    }

    pub fn with_runtime_denylist(mut self, denylist: Arc<RuntimeDenylist>) -> Self {
        self.runtime_denylist = Some(denylist);
        self
    }

    // return a custom router that can be used in combination with other routers
    pub fn router(self) -> Router {
        let mut router = Router::new();

        if let Some(tx) = self.retry_transmitter {
            router = router.merge(
                operations::message_retry::ServerState::new(tx, self.destination_chains).router(),
            )
        }
        if let Some(op_queues) = self.op_queues {
            let priority_queues = op_queues
                .iter()
                .map(|(domain, queue)| (*domain, queue.queue.clone()))
                .collect();
            router =
                router.merge(operations::list_messages::ServerState::new(priority_queues).router());
            if let Some(dbs) = self.dbs.as_ref() {
                router = router.merge(
                    operations::reprocess_message::ServerState::new(
                        dbs.clone(),
                        op_queues.clone(),
                        self.msg_ctxs.clone(),
                    )
                    .with_filters(self.message_filters.clone())
                    .router(),
                );
            }
        }
        if let Some(dbs) = self.dbs.as_ref() {
            router = router
                .merge(messages::ServerState::new(dbs.clone()).router())
                .merge(merkle_tree_insertions::ServerState::new(dbs.clone()).router());
        }
        if let Some(gas_enforcers) = self.gas_enforcers {
            router = router.merge(igp::ServerState::new(gas_enforcers.clone()).router());
        }
        if let Some(prover_syncs) = self.prover_syncs {
            router = router.merge(proofs::ServerState::new(prover_syncs).router());
        }
        if let Some(denylist) = self.runtime_denylist {
            router = router.merge(runtime_denylist::ServerState::new(denylist).router());
        }
        if let Some(chains) = self.dispatcher_command_entrypoints {
            router = router
                .merge(evm::nonce::ServerState::new(chains.clone()).router())
                .merge(lander_transactions::ServerState::new(chains).router());
        }

        let expose_environment_variable_endpoint =
            env::var("HYPERLANE_RELAYER_ENVIRONMENT_VARIABLE_ENDPOINT_ENABLED")
                .is_ok_and(|v| v == "true");
        if expose_environment_variable_endpoint {
            router = router.merge(EnvironmentVariableApi::new().router());
        }

        router
    }
}
