# Adding a miner

Open a pull request that adds one file per miner: `miners/testnet/<account>.json`. A bot verifies the miner live and comments on the PR within a few minutes. You don't need to run the miner yourself or sign anything. The checks make sure the entry is true.

## 1. Requirements for the miner

- Its session server is reachable over **HTTPS** at a stable origin: `https://host` or `https://host:port`, with no path.
- Its account is registered, active and calibrated on testnet.
- Its worker is running, so it publishes signed session offers.

## 2. Create the file

`miners/testnet/<account>.json`:

```json
{
  "account": "5…",
  "endpoint": "https://miner.example.com"
}
```

Don't know the account? Put any placeholder account in the file and run the local check. If the endpoint is a miner, the error message names the account it serves.

## 3. Check it locally (optional), then open the PR

```sh
npm ci
node scripts/check-pr.mjs --local miners/testnet/<account>.json
```

## What the bot checks

| Check | Fails when |
|---|---|
| Format | The file name is not the account, a field is unknown, or the endpoint is not `https://host[:port]` |
| Unique endpoint | Another entry already uses the endpoint |
| Session proof | The endpoint does not sign a fresh random challenge as this account on testnet |
| Key binding | The endpoint's session key is not in an offer signed by the account or in an on-chain channel. Usually this means the host runs an old worker, and the current worker is on another port |
| Staking | The account is not a registered, active miner |
| Calibration | The account has no calibration. An expired lease is only a warning |

**Changing an entry** is allowed for anyone, as long as the new content verifies.

**Removing an entry** is accepted only if the miner no longer verifies. Miners that keep failing are removed automatically after 7 daily checks in a row.

A PR that passes every check with no warnings gets the `registry:auto-merge-eligible` label.
