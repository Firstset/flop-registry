# Agent notes

Open registry of verified FLOP miner endpoints. Read README.md for the design and CONTRIBUTING.md for the submission policy.

- `lib/verify.mjs` holds every check; scripts are thin wrappers. Keep verification local: FLOP services (mailbox, FLOPScan) may only relay data that is verified here.
- Entries are `account` + `endpoint` (+ optional `source`, `references`). Do not add fields about who operates a miner.
- `scripts/check-pr.mjs` runs under `pull_request_target`: never execute or check out PR code.
- Changing the entry schema, the snapshot format or the `exports` in package.json is a breaking change: bump `schemaVersion`/version and tag.
- `data/` is scratch output; never commit it. The snapshot is published to the `data` branch by `.github/workflows/daily.yml`.
- Network calls: the public RPC (`wss://testnet.flop.network`) drops connections occasionally; miners time out often. Long runs (full verify, discovery) take 10–20 minutes.
