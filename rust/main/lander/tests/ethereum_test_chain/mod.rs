//! A local anvil chain with the Hyperlane core contracts deployed, shared by
//! the tests of one test binary.
//!
//! The core contracts are deployed the way the e2e harness deploys them
//! (`utils/run-locally/src/ethereum/mod.rs`): the TypeScript infra deploy
//! script (`scripts/deploy.ts`, behind `pnpm deploy-ism` and `pnpm deploy-core`)
//! for the `test` environment, then Multicall3 from the presigned transaction
//! the harness uses. The script writes the deployed addresses relative to its
//! working directory, so it runs in a temporary directory and leaves the
//! checkout's `config/environments/test` untouched. The `test` environment's
//! chains use `http://127.0.0.1:8545`, so there is one chain per test binary.
//! Tests isolate themselves with their own funded signers and unique message
//! nonces. Anvil is stopped when the last test using the chain drops its
//! handle, including when a test panics.
//!
//! Prerequisites: `anvil` and `node` on PATH, and an installed and built
//! monorepo (`pnpm install && pnpm build` at its root). The scripts come from
//! this repository's checkout, or from the directory `LANDER_TEST_MONOREPO_DIR`
//! names.

use std::{
    fs,
    net::TcpListener,
    ops::Deref,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{Arc, Mutex, PoisonError, Weak},
    time::{Duration, Instant},
};

use ethers::{
    contract::{abigen, MULTICALL_ADDRESS},
    middleware::SignerMiddleware,
    providers::{Http, Middleware, Provider},
    signers::{LocalWallet, Signer},
    types::{Bytes, H160 as EthersH160},
};
use hyperlane_core::H160;

abigen!(
    DeadlineRevertRecipient,
    "tests/fixtures/DeadlineRevertRecipient.json"
);

/// The port the `test` environment's chains use (`testChains` in the SDK).
const RPC_PORT: u16 = 8545;
/// Domain and chain id of the `test4` chain of the `test` environment, which
/// matches anvil's default chain id.
pub const LOCAL_DOMAIN: u32 = 31337;
const LOCAL_CHAIN: &str = "test4";

/// The e2e harness source carrying the presigned Multicall3 deployment.
const RUN_LOCALLY_MULTICALL: &str =
    include_str!("../../../utils/run-locally/src/ethereum/multicall.rs");
const SIGNED_MULTICALL_DEPLOYMENT: &str = "SIGNED_DEPLOY_MULTICALL_TX: &str = \"";
const MULTICALL_DEPLOYER: &str = "DEPLOYER_ADDRESS: H160 = H160([";

/// Where the deploy script writes the `test` environment's addresses, relative
/// to its working directory.
const DEPLOY_OUTPUT_DIR: &str = "config/environments/test";

/// Addresses on the shared local chain.
pub struct TestChain {
    pub rpc: String,
    pub mailbox: H160,
    /// A `DeadlineRevertRecipient`; see `tests/fixtures/DeadlineRevertRecipient.sol`.
    pub recipient: H160,
    anvil: Child,
}

impl Drop for TestChain {
    fn drop(&mut self) {
        let _ = self.anvil.kill();
        let _ = self.anvil.wait();
    }
}

static SHARED: Mutex<Weak<TestChain>> = Mutex::new(Weak::new());

/// A test's handle on the shared chain. The chain is started by the first
/// handle and stopped when the last one is dropped.
pub struct TestChainHandle(Option<Arc<TestChain>>);

impl Deref for TestChainHandle {
    type Target = TestChain;

    fn deref(&self) -> &TestChain {
        self.0.as_ref().expect("handle is live until dropped")
    }
}

impl Drop for TestChainHandle {
    fn drop(&mut self) {
        // Stop anvil under the lock, so a new chain cannot start on the port
        // while this one is shutting down.
        let _shared = SHARED.lock().unwrap_or_else(PoisonError::into_inner);
        self.0.take();
    }
}

/// Returns the shared chain, starting it if no test holds it.
pub fn test_chain() -> TestChainHandle {
    // Starting the chain holds the lock, so a poisoned lock means it failed.
    let mut shared = SHARED.lock().unwrap_or_else(|_| {
        panic!("the local chain failed to start in another test; see its output")
    });
    if let Some(chain) = shared.upgrade() {
        return TestChainHandle(Some(chain));
    }
    let chain = Arc::new(TestChain::start());
    *shared = Arc::downgrade(&chain);
    TestChainHandle(Some(chain))
}

impl TestChain {
    fn start() -> Self {
        let monorepo = monorepo_dir();
        check_prerequisites(&monorepo);
        if TcpListener::bind(("127.0.0.1", RPC_PORT)).is_err() {
            panic!(
                "port {RPC_PORT} is in use. The `test` environment's chains use \
                 http://127.0.0.1:{RPC_PORT}; stop the process listening on it"
            );
        }
        let anvil = Command::new("anvil")
            .args(["--port", &RPC_PORT.to_string(), "--silent"])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("start anvil");
        let mut chain = TestChain {
            rpc: format!("http://127.0.0.1:{RPC_PORT}"),
            mailbox: H160::zero(),
            recipient: H160::zero(),
            anvil,
        };
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("runtime");
        let provider = Provider::<Http>::try_from(chain.rpc.as_str()).expect("provider");
        let chain_id = runtime.block_on(wait_until_ready(&provider, &mut chain.anvil));
        assert_anvil_running(&mut chain.anvil);
        assert_eq!(
            chain_id,
            u64::from(LOCAL_DOMAIN),
            "the node on port {RPC_PORT} reports chain id {chain_id}, expected {LOCAL_DOMAIN}"
        );

        let started = Instant::now();
        chain.mailbox = deploy_core_contracts(&monorepo);
        runtime.block_on(async {
            deploy_multicall(&provider).await;
            chain.recipient = deploy_recipient(&provider).await;
            for address in [
                EthersH160(chain.mailbox.0),
                MULTICALL_ADDRESS,
                EthersH160(chain.recipient.0),
            ] {
                let code = provider.get_code(address, None).await.expect("code");
                assert!(!code.is_empty(), "no contract at {address:?}");
            }
            // The deployments above used automatic mining; the tests rely on
            // chain time advancing with one block per second.
            provider
                .request::<_, ()>("evm_setIntervalMining", [1])
                .await
                .expect("set interval mining");
            wait_until_mining_in_real_time(&provider).await;
        });
        // Another process may take the port between the free-port check and
        // anvil binding it; the RPC then answers from that process while the
        // spawned anvil fails to bind and exits. By now it has had time to.
        assert_anvil_running(&mut chain.anvil);
        println!(
            "local chain ready in {:?}: mailbox {:?}, recipient {:?}",
            started.elapsed(),
            chain.mailbox,
            chain.recipient
        );
        chain
    }
}

/// The monorepo checkout, as an absolute path: the deploy script runs in
/// another working directory.
fn monorepo_dir() -> PathBuf {
    let dir = match std::env::var_os("LANDER_TEST_MONOREPO_DIR") {
        Some(dir) => PathBuf::from(dir),
        None => Path::new(env!("CARGO_MANIFEST_DIR")).join("../../.."),
    };
    dir.canonicalize()
        .unwrap_or_else(|err| panic!("monorepo directory {}: {err}", dir.display()))
}

fn check_prerequisites(monorepo: &Path) {
    for (tool, purpose) in [
        ("anvil", "runs the local chain"),
        ("node", "runs the TypeScript deploy script"),
    ] {
        let found = Command::new(tool)
            .arg("--version")
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|status| status.success());
        assert!(found, "`{tool}` is not on PATH; it {purpose}");
    }
    for built in [
        "typescript/infra/node_modules/.bin/tsx",
        "typescript/sdk/dist",
        "solidity/dist",
    ] {
        assert!(
            monorepo.join(built).exists(),
            "{} is missing. Run `pnpm install && pnpm build` in {}, or set \
             LANDER_TEST_MONOREPO_DIR to an installed and built checkout",
            monorepo.join(built).display(),
            monorepo.display()
        );
    }
}

/// Waits until the node on the RPC port answers while the spawned anvil is
/// running, and returns the chain id it reports.
async fn wait_until_ready(provider: &Provider<Http>, anvil: &mut Child) -> u64 {
    let started = Instant::now();
    loop {
        assert_anvil_running(anvil);
        match provider.get_chainid().await {
            Ok(chain_id) => return chain_id.as_u64(),
            Err(err) => assert!(
                started.elapsed() < Duration::from_secs(30),
                "anvil did not start: {err}"
            ),
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

fn assert_anvil_running(anvil: &mut Child) {
    if let Some(status) = anvil.try_wait().expect("anvil status") {
        panic!("anvil exited ({status}); another process may be listening on port {RPC_PORT}");
    }
}

/// Waits for the first interval-mined block, which brings the latest block's
/// timestamp up to wall-clock time after the idle time of the deployments.
async fn wait_until_mining_in_real_time(provider: &Provider<Http>) {
    let started = Instant::now();
    loop {
        let latest = provider
            .get_block(ethers::types::BlockNumber::Latest)
            .await
            .expect("latest block")
            .expect("latest block exists")
            .timestamp
            .as_u64();
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("time")
            .as_secs();
        if latest.saturating_add(1) >= now {
            return;
        }
        assert!(
            started.elapsed() < Duration::from_secs(30),
            "anvil is not mining a block per second"
        );
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
}

/// Runs the infra deploy script for the ISM factories and then the core
/// contracts, as `pnpm deploy-ism` and `pnpm deploy-core` do, and returns the
/// local chain's Mailbox. The script runs in a temporary working directory,
/// which receives its address output; the core deployment reads the ISM
/// factory addresses from there too.
fn deploy_core_contracts(monorepo: &Path) -> H160 {
    let infra = monorepo.join("typescript/infra");
    let workdir = tempfile::tempdir().expect("deploy output directory");
    for module in ["ism", "core"] {
        let output = Command::new(infra.join("node_modules/.bin/tsx"))
            .arg("--tsconfig")
            .arg(infra.join("tsconfig.json"))
            .arg(infra.join("scripts/deploy.ts"))
            .args(["-e", "test", "-m", module])
            .current_dir(workdir.path())
            .output()
            .expect("run the deploy script");
        assert!(
            output.status.success(),
            "the {module} deployment of {} failed:\n{}\n{}",
            infra.join("scripts/deploy.ts").display(),
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
    }
    let core_addresses = workdir
        .path()
        .join(DEPLOY_OUTPUT_DIR)
        .join("core/addresses.json");
    let addresses: serde_json::Value = serde_json::from_slice(
        &fs::read(&core_addresses)
            .unwrap_or_else(|err| panic!("read {}: {err}", core_addresses.display())),
    )
    .expect("core addresses JSON");
    let mailbox = addresses[LOCAL_CHAIN]["mailbox"]
        .as_str()
        .unwrap_or_else(|| panic!("no {LOCAL_CHAIN} mailbox in {addresses}"));
    mailbox.parse().expect("mailbox address")
}

/// Returns the text between `prefix` and the next `terminator` in the e2e
/// harness's Multicall3 constants.
fn run_locally_constant(name: &str, prefix: &str, terminator: char) -> &'static str {
    let start = RUN_LOCALLY_MULTICALL
        .find(prefix)
        .map(|index| index + prefix.len())
        .unwrap_or_else(|| {
            panic!("utils/run-locally/src/ethereum/multicall.rs no longer defines {name}")
        });
    let length = RUN_LOCALLY_MULTICALL[start..]
        .find(terminator)
        .unwrap_or_else(|| panic!("unexpected format of {name}"));
    &RUN_LOCALLY_MULTICALL[start..start + length]
}

/// Deploys Multicall3 at its canonical address with the presigned transaction
/// the e2e harness uses.
async fn deploy_multicall(provider: &Provider<Http>) {
    let signed: Bytes = run_locally_constant(
        "SIGNED_DEPLOY_MULTICALL_TX",
        SIGNED_MULTICALL_DEPLOYMENT,
        '"',
    )
    .parse()
    .expect("SIGNED_DEPLOY_MULTICALL_TX is hex");
    let deployer_bytes = run_locally_constant("DEPLOYER_ADDRESS", MULTICALL_DEPLOYER, ']')
        .split(',')
        .map(str::trim)
        .filter(|byte| !byte.is_empty())
        .map(|byte| {
            u8::from_str_radix(byte.trim_start_matches("0x"), 16).expect("DEPLOYER_ADDRESS byte")
        })
        .collect::<Vec<_>>();
    let deployer = EthersH160::from_slice(&deployer_bytes);
    provider
        .request::<_, ()>(
            "anvil_setBalance",
            (deployer, ethers::types::U256::exp10(18)),
        )
        .await
        .expect("fund Multicall3 deployer");
    provider
        .send_raw_transaction(signed)
        .await
        .expect("send Multicall3 deployment")
        .await
        .expect("Multicall3 deployment receipt")
        .expect("Multicall3 deployment mined");
}

async fn deploy_recipient(provider: &Provider<Http>) -> H160 {
    let chain_id = provider.get_chainid().await.expect("chain id").as_u64();
    let wallet = LocalWallet::new(&mut rand::thread_rng()).with_chain_id(chain_id);
    provider
        .request::<_, ()>(
            "anvil_setBalance",
            (wallet.address(), ethers::types::U256::exp10(18)),
        )
        .await
        .expect("fund recipient deployer");
    let client = Arc::new(SignerMiddleware::new(provider.clone(), wallet));
    DeadlineRevertRecipient::deploy(client, ())
        .expect("recipient deployment")
        .send()
        .await
        .expect("deploy recipient")
        .address()
        .0
        .into()
}
