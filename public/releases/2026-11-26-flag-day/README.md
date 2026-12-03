# Bloch PoS node — 2026-11-26 (flag-day release, activation at epoch 10400)

This directory contains the Linux x86-64 node binary built from commit
`e757a42b266eb692fcb07c2ade2398069451929b` in the canonical release container
(`deploy/pos-release/Dockerfile`, `scripts/build-pos-release-container.sh`).

Binary SHA-256:

```text
74b9d34312eb91780b5709b787e9dbdf90b8308ca85aca52eba95af2cff2bbf0
```

Verify the signed checksum before installing:

```bash
minisign -Vm SHA256SUMS -p bloch-release-20260922.pub
sha256sum --check SHA256SUMS
./bloch-pos --version
```

The expected version is:

```text
bloch-pos-node 0.1.0-mainnet (e757a42b266eb692fcb07c2ade2398069451929b)+ws-release-anchor (Genesis-4, block version 0xb10c0005)
source-digest sha3-256:757ac92b18e5841dfd8e744406e996c45a83ccf4709b67b2a000dd61a6b542f0 (409 files, 12244544 bytes) commit-source:asserted tree:asserted-clean
```

**Flag-day release. Mandatory for every node before epoch 10400
(2026-12-07 10:51:19 UTC, first slot 332800).** Upgrade no later than epoch
10220 (2026-12-05 10:51 UTC). Three consensus rules activate together at
epoch 10400. Until that
epoch this release follows exactly the same chain as `4d1217c2` and `4cd9b887`:
a full replay of mainnet history (255,761 blocks, head slot 300373)
reproduces the canonical chain bit for bit, with the same head and the same
state root as `4d1217c2` (`f827bbb63928dab89ab9f31bd777327f2f882cc94a480bfd63705a05bc396b57`). From the activation epoch on, a node
that does not run this release follows a different chain.

Upgrade in place: it replaces `4cd9b887` (and `4d1217c2`) with the same data
directory, the same flags and the same keys. Keep the validator's signing
record (slashing-protection file) with the data directory, as always.

**The three rules that activate together**

- **Seed look-ahead.** The committee and proposer seed of an epoch is taken
  one epoch earlier than today. Trailing proposers of an epoch stop
  influencing the next epoch's duties; the duty schedule becomes public two
  epochs ahead instead of one. It does not remove the last-revealer bias.
- **Transaction-count bound.** A block may carry at most 4,096 transactions.
  Staking transactions are already metered; this adds only the count bound.
  No new fee.
- **Network-bound static-key signatures.** A validator that signs with its
  static key (no KES key registered) signs a message bound to the network
  domain and its validator index. KES signatures are unchanged. Software
  outside this repository that verifies static-key duty signatures (light
  clients, bridges, indexers) must carry the rule before activation.

Nothing else changes: transfers, deposits, withdrawals, fees, wallet signing,
the wire format of every transaction and every KES signature stay as they are.

**Also in this release** (none of it changes which blocks or transactions are
valid):

- Opt-in RPC and metrics access controls, all off by default:
  `--rpc-read-only`, `--rpc-api-key-file`, `--rpc-rate-limit`,
  `--metrics-token-file` (guards `/metrics`; `/health` stays open for
  watchdogs). A malformed value now stops the boot instead of being ignored;
  key and token files readable by group or others are refused. The listeners
  are still plain HTTP; keep them on loopback or behind TLS.
- A time budget on proposal building, signer fault counters, and boot
  warnings for non-loopback plain meshes and for libp2p plans (whose key
  exchange is not post-quantum).
- Key hygiene in the post-quantum signing code (wiped buffers; signatures are
  byte-identical to the previous release).
- Wallet library: signatures are verified before release, never made inside a
  seeded RNG scope; new keyfiles have a key-derivation floor (existing ones
  still load); signing refuses on platforms whose Falcon signer is not
  reviewed for constant time unless the consumer opts in
  (`allow-unvetted-signing-arch`); the CLI refuses plain-HTTP RPC to a
  non-loopback host unless `--allow-insecure-rpc` is given.
- Operator tooling: the rollback package assembler accepts the release-anchor
  build identity, so a rollback package of an anchored release can be built.

**Rollback.** Rolling back to an earlier release is possible only before
epoch 10400. After it, a node on the previous release cannot follow the
chain. Operators who rely on a rollback package must apply it before the
activation epoch or not at all.

**Release checkpoint.** Unchanged: the baked weak-subjectivity checkpoint is
epoch 8742 (block
`7f13dd9b095e0574c67703feae3da23f0e55ea3127e6a51e725a5eaaf7e627ff`). Fresh
installs accept it until 2026-12-11 10:19 UTC.

**Dependencies:** no new external crate. `Cargo.lock` gains two dependency
edges between already-locked crates; no version changes.

**After upgrading**, check that your node's height and finalized epoch match
the network's. A node left on an older release after epoch 10400 keeps
building its own branch: `apply refused` counts and `behind_by_slots` can stay
low, so compare height and finalized epoch with peers, and watch for
`finality stall` warnings and `NotInCommittee` rejections.

**Known open items.** No third-party audit has been completed.

