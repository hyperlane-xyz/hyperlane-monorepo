use std::collections::HashMap;
use std::{sync::Arc, time::Duration};

use prometheus::Registry;
use tokio::sync::RwLock;

use hyperlane_base::{
    cache::{LocalCache, MeteredCache, OptionalCache},
    db::HyperlaneRocksDB,
    settings::{ChainConf, ChainConnectionConf, Settings},
    CoreMetrics,
};
use hyperlane_core::{HyperlaneDomain, KnownHyperlaneDomain, H256};
use hyperlane_test::mocks::{MockMailboxContract, MockValidatorAnnounceContract};

use crate::{
    merkle_tree::builder::MerkleTreeBuilder,
    metrics::message_submission::MessageSubmissionMetrics,
    msg::{
        db_loader::tests::DummyApplicationOperationVerifier,
        gas_payment::GasPaymentEnforcer,
        metadata::{
            BaseMetadataBuilder, DefaultIsmCache, IsmAwareAppContextClassifier,
            IsmCachePolicyClassifier,
        },
        pending_message::MessageContext,
    },
};

pub fn dummy_chain_conf(domain: &HyperlaneDomain) -> ChainConf {
    ChainConf {
        domain: domain.clone(),
        signer: Default::default(),
        ccs_signer: None,
        identity: None,
        submitter: Default::default(),
        estimated_block_time: Duration::from_secs_f64(1.1),
        reorg_period: Default::default(),
        addresses: Default::default(),
        connection: ChainConnectionConf::Ethereum(hyperlane_ethereum::ConnectionConf {
            rpc_connection: hyperlane_ethereum::RpcConnectionConf::Http {
                url: "http://example.com".parse::<url::Url>().unwrap().into(),
            },
            transaction_overrides: Default::default(),
            op_submission_config: Default::default(),
            consider_null_transaction_receipt: false,
            fallback_hedge: None,
            mev_submission: None,
            shared_fallback_client: Default::default(),
        }),
        metrics_conf: Default::default(),
        index: Default::default(),
        confirmations: Default::default(),
        chain_id: Default::default(),
        ignore_reorg_reports: false,
        native_token: Default::default(),
    }
}

pub fn dummy_metadata_builder(
    origin_domain: &HyperlaneDomain,
    destination_domain: &HyperlaneDomain,
    db: &HyperlaneRocksDB,
    cache: OptionalCache<MeteredCache<LocalCache>>,
) -> BaseMetadataBuilder {
    let mut settings = Settings::default();
    let domains = HashMap::from([
        (origin_domain.name().to_string(), origin_domain.clone()),
        (
            destination_domain.name().to_string(),
            destination_domain.clone(),
        ),
    ]);
    settings.domains = domains;
    settings
        .chains
        .insert(origin_domain.clone(), dummy_chain_conf(origin_domain));
    settings.chains.insert(
        destination_domain.clone(),
        dummy_chain_conf(destination_domain),
    );
    let destination_chain_conf = settings.chain_setup(destination_domain).unwrap();
    let core_metrics = CoreMetrics::new("dummy_relayer", 37582, Registry::new()).unwrap();
    let default_ism_getter = DefaultIsmCache::new(Arc::new(
        MockMailboxContract::new_with_default_ism(H256::zero()),
    ));
    BaseMetadataBuilder::new(
        origin_domain.clone(),
        destination_chain_conf.clone(),
        Arc::new(RwLock::new(MerkleTreeBuilder::new())),
        Arc::new(MockValidatorAnnounceContract::default()),
        false,
        Arc::new(core_metrics),
        cache,
        Default::default(),
        db.clone(),
        IsmAwareAppContextClassifier::new(default_ism_getter.clone(), vec![].into()),
        IsmCachePolicyClassifier::new(default_ism_getter, Default::default()),
        Default::default(),
        None,
        false,
    )
}

pub fn dummy_submission_metrics() -> MessageSubmissionMetrics {
    let core_metrics = CoreMetrics::new("dummy_relayer", 37582, Registry::new()).unwrap();
    MessageSubmissionMetrics::new(
        &core_metrics,
        &HyperlaneDomain::Known(KnownHyperlaneDomain::Ethereum),
        &HyperlaneDomain::Known(KnownHyperlaneDomain::Arbitrum),
    )
}

pub fn dummy_message_context(
    base_metadata_builder: Arc<BaseMetadataBuilder>,
    db: &HyperlaneRocksDB,
    cache: OptionalCache<MeteredCache<LocalCache>>,
) -> MessageContext {
    MessageContext {
        destination_mailbox: Arc::new(MockMailboxContract::new_with_default_ism(H256::zero())),
        origin_db: Arc::new(db.clone()),
        cache,
        metadata_builder: base_metadata_builder,
        origin_gas_payment_enforcer: Arc::new(RwLock::new(GasPaymentEnforcer::new([], db.clone()))),
        transaction_gas_limit: Default::default(),
        metrics: dummy_submission_metrics(),
        application_operation_verifier: Arc::new(DummyApplicationOperationVerifier {}),
        origin_sender_check: None,
    }
}
