# Adding a miner

Open a pull request that adds one file per miner: `miners/testnet/<account>.json`. A bot verifies the miner live and comments on the PR within a few minutes. You don't need to run the miner yourself or sign anything. The checks make sure the entry is true.

## 1. Requirements for the miner

- Its session server is reachable over **HTTPS** at a stable origin: `https://host` or `https://host:port`, with no path.
- Its account is registered, active and calibrated on testnet.
- Its worker is running, so it publishes signed session offers.

## 2. Create the file

The easiest way is to give the helper your endpoint. It verifies the miner, reads the account from the miner's signed proof and writes the file:

```sh
npm ci
node scripts/new-entry.mjs https://miner.example.com
# ✓ https://miner.example.com is miner 5… serving qwen/qwen3-8b
# wrote miners/testnet/5….json: commit it and open a pull request
```

Or write `miners/testnet/<account>.json` by hand:

```json
{
  "account": "5…",
  "endpoint": "https://miner.example.com"
}
```

and check it with `node scripts/check-pr.mjs --local miners/testnet/<account>.json`.

## 3. Open the pull request

Add only entry files. The bot comments with the result, and re-runs on every push.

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

A PR that passes every check with no warnings gets the `registry:auto-merge-eligible` label. A miner that reports "not ready" (busy) is noted in the report but does not count as a warning.

A PR whose check fails gets the `registry:needs-changes` label. If it then has no push or comment for 7 days, it gets a reminder, and it is closed 7 days after that. Once the problem is fixed, open a new PR or ask us to reopen it.
