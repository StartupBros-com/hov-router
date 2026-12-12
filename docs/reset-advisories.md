# Codex reset announcements

**Overview → Pool capacity** and **Accounts** show one expandable reset notice. It highlights the next announced time or, if none is upcoming, the most recent past time. Expand it for sources, scope, other announcements and weekly readings. Accounts follows the current filter and hides the notice if no Codex accounts match. The announcement does not confirm eligibility or capacity. Router never changes account selection, cooldowns, forecasts, provider polling or outgoing notices based on it. Waiting before automatic use is a separate opt-in.

Off by default. Choose a local file or a signed HTTPS source, not both. Settings are server-only. Environment values override the corresponding JSON settings, including empty strings. Restart after changing them. An incomplete or conflicting source shows as unavailable without affecting routing.

## Before using a banked reset

When you choose **Use reset** on Overview or Accounts, Router compares the full windows on that account with the next relevant Codex announcement. The notice can help from publication until its expiry, at most 24 hours after the announced time. Refills can reach different logins hours apart. The announcement must precede the ordinary refill. A named plan must match. Unspecified plans or windows do not confirm eligibility.

**Wait for now** closes the dialog without sending or scheduling anything. **Use 1 reset** still works immediately. If automatic use is already on, closing the dialog does not pause it. When turning it on could spend a reset, **Keep off for now** leaves the switch off.

Router warns instead of suggesting a wait if a credit would expire before the announced time or within five minutes of that time or now, whichever is later. Automatic use allows another two minutes for a poll. It skips the comparison for stale data, unknown expiry, an unanswered automatic request or a rollover already seen for that account. No additional provider check runs.

## Wait before automatic use

In **Accounts → Details → Settings**, turn on **Use banked resets automatically** and choose when to spend. Change timing by turning it off and back on. The choice applies to one Router account. Manual use remains available; unanswered requests follow the usual retry rules.

- **Immediate** (default when enabling): use the normal weekly limit and scheduled refill checks.
- **Wait for announced refills**: conserve a banked reset from the first current, matching announcement. A fresh weekly poll showing room ends the wait for that login. Another login refilling does not end it. Unspecified plans or windows mean a possible match, not a promise. The account can remain unavailable for hours.
- **On demand**: require an actual request blocked by quota, even when there is no announcement. This can allow a reset during a rollout. It does not rescue or replay the failed request.

On demand uses a recent routing failure, not traffic volume or a generic 429. Router needs a known model on an otherwise eligible Codex login blocked only by its weekly limit and no successful fallback. It also needs a full reading with a fresh credit balance before and after that failure, for the same login and weekly window. A request cannot spend directly. Router keeps one such failure in memory for up to three minutes. The first eligible poll takes it; a reading showing room on an alternative, a restart or a settings change can discard it. This favors conserving credits over automatically recovering every failed request.

The rollout wait ends no later than the notice expiry or 24 hours after the announced time. That is a limit on waiting, not a claim that propagation finished. A correction can shorten the original deadline but cannot extend it. A fresh bulletin withdrawing the notice releases the hold. A temporary outage or restart keeps an existing deadline but cannot start one. Without a matching notice or a saved wait, the normal rules apply.

Router reserves seven minutes before credit expiry and skips the wait if that leaves too little time to reach the announced refill. Active purchased-credit drain or unknown expiry also bypasses waiting. An explicitly non-expiring credit can wait. Only a new qualifying weekly poll can start a redemption. No timer or announcement spends a credit.

## Local file

1. Prepare a complete JSON bulletin on the server. Use a trusted local directory. Router does not authenticate the publisher. The example below is synthetic: replace the URL and times with the actual source and current dates.
2. Set `HOV_ROUTER_RESET_ADVISORIES_FILE=/absolute/path/codex.json` or set `reset_advisories_file` in `hov-router.json`. The environment takes precedence. Restart Router after changing the path. [Docker instructions](docker.md#build-and-run-with-plain-docker).
3. Replace the file atomically to update it. The server checks at startup and every 30 seconds. Overview and Accounts refresh the notice every 30 seconds while open. Inspect the [current snapshot](api-http.md#get-apireset-advisories) to distinguish disabled, unavailable, stale and empty.

File mode needs no service, account or internet connection. In either mode, the dashboard contacts its own server only. Opening the original source link is optional.

## Signed HTTPS

Set `HOV_ROUTER_RESET_ADVISORIES_URL` to a fixed HTTPS URL without credentials, query or fragment. Set `HOV_ROUTER_RESET_ADVISORIES_PUBLIC_KEY` to the publisher's Ed25519 public key in SPKI DER, encoded as unpadded base64url. Obtain this pin independently of the download. The corresponding JSON keys are `reset_advisories_url` and `reset_advisories_public_key`. Never install a private key on Router.

The server checks at startup and approximately every five minutes with jitter, backs off on failures and honors `Retry-After` on 429/503. A GET has a five-second deadline, follows no redirects and sends no account data, installation ID, cookies or cache validators. The host can see the requesting IP address and timing. The publisher cannot change routing, spend credits or access local observations. A signature establishes who published the bulletin, not whether a provider will honor it.

Publish a static JSON object with exactly two fields: `payload` and `signature`, both unpadded base64url. `payload` encodes the exact UTF-8 bytes of the version 1 document below, with `validUntil` at most **30 minutes** after `issuedAt`. Sign the UTF-8 string `hov-router/reset-advisories/v1` followed by one LF byte (`0x0a`) followed by the raw payload bytes using Ed25519. Do not reserialize before verification. The entire envelope must fit in 64 KiB. Refresh it before expiry, even if the set hasn't changed. Use a separate public key pin for a different publisher.

## Local weekly observations

Router compares announcements with existing Codex subscription usage polls and its weekly ledger. It refreshes this local comparison every 30 seconds, without requesting extra readings. A scheduled refill is separate from an early change to a weekly window. A known redemption attempt or a redeemed credit disappearing, including on another login for the same account, can mark an early change as a **possible banked-reset redemption**. Late evidence can update that label. No label establishes the cause of a reset.

The comparison requires fresh, continuous readings from the same login and plan. A lower usage percentage, request headers alone, or a moving idle-zero reset time cannot prove a rollover. **Unconfirmed** means insufficient evidence. **No change seen** means Router saw the same weekly reset time across the announcement. A full account with a usable banked reset may show how its expiry and scheduled refill compare with the announcement.

After a restart, Router waits for a fresh weekly reading from the same account, login and plan before showing a previously verified rollover. It checks the original ledger entries, current announcement scope and redemption records again. It cannot join readings across a restart, recover an event it never verified, or reconstruct a login from historical usage alone.

For a file-backed database, Router caches up to 200 verified transitions in `<database path>.reset-observations.json` beside the database. The private cache contains timestamps, fingerprints and whether Router saw redemption evidence, not credentials or account names. If that evidence is missing on restart, the observation stays unconfirmed until Router can verify it again. Router ignores evidence older than 48 hours and prunes it on the next weekly comparison. If the cache is missing or unreadable, live comparisons still work. No observations go to the publisher.

## Version 1

```json
{
  "version": 1,
  "sequence": 1,
  "issuedAt": "2030-01-15T12:00:00Z",
  "validUntil": "2030-01-16T06:00:00Z",
  "advisories": [
    {
      "id": "example-1",
      "kind": "reset_announced",
      "product": "codex",
      "sourceUrl": "https://example.org/announcements/1",
      "announcedAt": "2030-01-15T11:59:00Z",
      "plans": null,
      "windows": null,
      "timing": "by",
      "sourceZone": "-08:00",
      "expectedAt": "2030-01-16T04:00:00Z",
      "expiresAt": "2030-01-16T05:00:00Z"
    }
  ]
}
```

Use exactly the fields above. Maximum 64 KiB of UTF-8 JSON, 32 entries. A single invalid entry rejects the update.

- `sequence` is a positive safe integer. Increase it for **every** change, including a new validity period. Equal sequences require identical file bytes.
- All timestamps are UTC (`Z`), with seconds and optionally three millisecond digits. `issuedAt` must not be in the future. `validUntil` is at most seven days later. A notice disappears at the earlier of its own expiry and the file expiry.
- Keep a unique, stable `id` per event (1–128 ASCII letters, digits, `.`, `_`, `:` or `-`). Use the original public HTTPS source URL (up to 2,048 characters, no credentials, query or fragment). `announcedAt` is the source statement time, no later than `issuedAt`.
- Only prospective Codex reset announcements qualify. Exclude credit grants, redemption reminders, promotions, observed rollovers and completed resets. Keep the original `timing` (`by`, `around` or `at`) and the source's UTC offset **at the expected time** (`±HH:MM`). `expectedAt` must follow `announcedAt`. `expiresAt` must be after `expectedAt` and no more than 24 hours later. After the announced time the dashboard reports that the time passed, not that a reset occurred.
- Use `null` for unknown plans or windows, never to mean everyone. Otherwise supply nonempty arrays of distinct names. Windows are `five_hour` and/or `seven_day`. Include up to 16 plans, each 1–48 characters starting with an ASCII letter or digit and containing only letters, digits, spaces, `.`, `+`, `_` or `-`.

## Corrections and withdrawal

Publish a higher sequence with the same event ID and revised facts to correct a notice. Omit the ID to withdraw it, or use `"advisories": []` to withdraw everything. Removing the file clears the display on the next read. A malformed update leaves the previous notice marked stale until its original expiry. An offline copy cannot learn of a withdrawal until it receives the update.

Router keeps a revision number and payload digest per input path or URL/key pair in `reset-advisories-<source digest>.json` beside its configuration. Keep that directory writable and persistent. A restart with the same source and state rejects an earlier revision even after withdrawal. A new installation, input path, URL or pin has no prior revision. No announcement history or account data goes into this sidecar. If a remote refresh fails, the last accepted set is marked stale only until its original expiry. Restarting requires a fresh successful read.
