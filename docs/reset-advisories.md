# Local Codex reset announcements

An operator can display an announced reset in **Overview → Pool capacity** before the provider changes the scheduled refill. The announcement does not confirm eligibility or capacity. Router never changes account selection, cooldowns, forecasts, polling, banked-reset actions or outgoing notices based on this file.

1. Prepare a complete JSON bulletin on the server. Use a trusted local directory. Router does not authenticate the publisher. The example below is synthetic: replace the URL and times with the actual source and current dates.
2. Set `HOV_ROUTER_RESET_ADVISORIES_FILE=/absolute/path/codex.json` or set `reset_advisories_file` in `hov-router.json`. The environment takes precedence. Restart Router after changing the path. [Docker instructions](docker.md#build-and-run-with-plain-docker).
3. Replace the file atomically to update it. The server checks at startup and every 30 seconds. Overview refreshes independently every 30 seconds while open. Inspect the [current snapshot](api-http.md#get-apireset-advisories) to distinguish disabled, unavailable, stale and empty.

Unset both settings or set the environment value to an empty string to turn it off. No service, account or internet connection is needed for this feature. The dashboard contacts its own server only. Opening the original source link is optional.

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

Router keeps a revision number and digest per input path in `reset-advisories-<path digest>.json` beside its configuration. Keep that directory writable and persistent. A restart with the same path and state rejects an earlier revision even after withdrawal. A new installation or a new input path has no prior revision. No announcement history or account data goes into this sidecar.
