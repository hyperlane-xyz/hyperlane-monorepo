use std::{io, path::Path};

use eyre::{bail, Result};
use hyperlane_core::{HyperlaneDomain, HyperlaneDomainProtocol, HyperlaneDomainTechnicalStack};
use lander::attempt_snapshot::read_attempt_snapshot;

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<()> {
    let args: Vec<_> = std::env::args().skip(1).collect();
    let [path, chain, domain_id, first_index, last_index] = args.as_slice() else {
        bail!("usage: export-lander-attempts SNAPSHOT_PATH CHAIN DOMAIN_ID FIRST_INDEX LAST_INDEX");
    };
    let domain = HyperlaneDomain::from_config(
        domain_id.parse()?,
        chain,
        HyperlaneDomainProtocol::Ethereum,
        HyperlaneDomainTechnicalStack::Other,
    )?;
    let snapshot = read_attempt_snapshot(
        Path::new(path),
        &domain,
        first_index.parse()?,
        last_index.parse()?,
    )
    .await?;
    serde_json::to_writer(io::stdout().lock(), &snapshot)?;
    Ok(())
}
