# @hyperlane-xyz/infra

Various scripts and utilities for managing and deploying Hyperlane infrastructure.

## Tips

- To enable more verbose logging, see the log env vars mentioned in the [root readme](../../README.md)
- To configure the local registry path, set the `REGISTRY_URI` env var

## Mainnet relayer placement

The [agent config](src/agents/index.ts) selects `relayer-pool-2` for all
`mainnet3` relayers. GKE manages the pool's autoscaling range (1–4 nodes).
Deploying agents through Helm leaves those bounds unchanged.

```text
Before (minimum 2, RC off)
+------------------+  +------------------+
| Node 1           |  | Node 2           |
| Standard relayer |  | Fastpath relayer |
+------------------+  +------------------+

After (minimum 1, RC off)
+------------------+
| Node 1           |
| Standard relayer |
| Fastpath relayer |
+------------------+

With RC (one possible placement)
+------------------+  +------------------+
| Node 1           |  | Node 2           |
| Standard relayer |  | RC relayer       |
| Fastpath relayer |  |                  |
+------------------+  +------------------+
```

Standard and Fastpath together request 10.05 vCPUs, including the standard
relayer's sidecar. RC adds 8.05 vCPUs, so all three pods exceed the 16 vCPUs
on one `e2-standard-16` node. GKE can add a node when RC is pending and
remove it after RC scales to zero. Kubernetes chooses the individual nodes.
When both relayers share a node, a node failure can interrupt both.

To check the bounds and placement, select the mainnet project in `gcloud`
and the `hyperlane-mainnet` context in `kubectl`, then run

```sh
gcloud container node-pools describe relayer-pool-2 \
  --cluster=hyperlane-mainnet --zone=us-east1-c --format='yaml(autoscaling)'
kubectl get nodes -l cloud.google.com/gke-nodepool=relayer-pool-2
kubectl -n mainnet3 get pods -l app.kubernetes.io/component=relayer -o wide
```
