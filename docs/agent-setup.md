# Set up Router with an agent

For a coding agent with computer and terminal access, helping a human connect Claude Code to HoV Router. Choose client-only or new-host setup **before installing anything**. Installation commands live in the [technical reference](reference.md), not here. Finish with a working client request and matching dashboard evidence, directly or with the owner's help; otherwise name the evidence or human step still needed.

Use `hov-router`. Release 8.0.0 installs only that command and reads only HoV Router names for storage, settings and headers; an install from before 8.0.0 moves its storage first ([Renamed in 8.0.0](hov-router-migration.md#renamed-in-800)). The public home is `StartupBros-com/hov-router`, repository ID `1278801682` ([repository move](hov-router-migration.md#repository-move)). Use the current home in guide, clone, download, and support URLs. A new clone uses git's default directory, `hov-router`; leave an existing clone's directory name as it is. Release 3.7.0 and later report `HoV Router` under any command name. The earlier 3.6.2 release still reports its original product name; it is the same product, so preserve its [historical verification pins](hov-router-releases.md#verify-the-historical-362-release). HoV Router and hovstack are independent House of Vibe projects; no hovstack installation is needed.

## 1. Choose the setup path

Inspect the intended Claude Code client, its OS, and relevant non-secret settings narrowly. Determine the intended server's owner, origin (scheme, hostname, port), and purpose from known configuration or the human. Do not scan the LAN or tailnet for servers, enumerate credential stores, or dump environment variables, account databases, or client configuration into chat. If ownership or purpose is unclear, stop for clarification rather than taking over a server.

- **Existing local or shared server:** use [Shared client only](#shared-client-only). One central Router can serve many clients over Tailscale. Do not assume this computer needs to host another instance.
- **New local host:** inspect server OS/architecture, installed tools, command locations, and local listening ports. Use a separate installation and private state with an unused loopback port. Keep existing executables, services, account data, client settings, and login intact. Continue at [Install without replacing anything](#2-install-without-replacing-anything).

Ask only for choices inspection cannot resolve. Autostart, shell-profile edits, system services, remote exposure, and existing-server changes require a separate decision. Read [migration and rollback](hov-router-migration.md#renamed-in-800) before changing an existing command selection.

### Shared client only

1. Confirm the existing Router origin and approved use with its owner. For a remote Router, use the supplied private Tailscale name/address, not localhost or a guessed port; for an existing local Router, retain its confirmed loopback origin. Confirm this client can reach that origin over the intended private connection; if not, report the reachability blocker without changing the server, firewall, or tailnet policy. Tailscale membership is network access, not Router authentication.
2. Confirm the owner's authentication requirements and intended account/model route. Reuse an already-working configured Router authentication arrangement; do not request disclosure, replacement, or rotation of an existing key. Only if a key is missing or needed for a protected Router, have the owner supply an inference-scoped Router key privately, not a provider credential or admin key. Never put it in chat or captured logs. The owner retains provider sign-in, account creation, routing changes, and server administration. If access or the route needs changing, stop for that separate owner action.
3. Skip sections 2–4 entirely. Do not install a Router executable, create local Router state or a database, log in to a provider, create accounts, change routing, or start/stop/restart any Router process. Client OS compatibility is separate from server distribution support; neither a macOS nor a Windows client needs a matching Router binary. Private native test builds do not establish public release availability.
4. Continue at [Connect Claude Code and prove the route](#5-connect-claude-code-and-prove-the-route), preserving saved settings and any working OAuth login. Use the confirmed origin for the client and `/dashboard`. Remote dashboard data may require admin privileges: do not give an inference client an admin key merely to open it. Ask the owner to check the matching request instead, and report verification as pending until that evidence arrives.
5. [Hand back the setup](#6-hand-back-a-usable-setup) with client launch and rollback instructions only. Disconnecting a client must not stop or reconfigure the shared server.

## 2. Install without replacing anything

**New hosts only.** Shared clients skip directly to [client configuration](#5-connect-claude-code-and-prove-the-route).

- **Linux x86_64:** follow [the verified binary installation](reference.md#install-the-linux-x86_64-release) for the current release. If the host already has an earlier binary install, this is an upgrade, and the release that step 1 looks up can be several breaking versions newer: run `hov-router --version` (or the binary's full path with `--version`), read [what changed since that version](reference.md#upgrade-an-earlier-binary-install), and tell the user what will change for them before you switch anything. Then use the upgrade block instead of the PATH block. The install block checks the download's checksum before it can run; offer [signed provenance verification](hov-router-releases.md#optional-consumer-provenance-verification) before the first run; it needs `curl`, a current GitHub CLI and network access, but no GitHub login. Stop on a failed download or verification. Existing paths are intentionally refused, not overwritten. [PATH aliases](reference.md#optional-add-commands-to-path) are optional; using the full executable path is enough.
- **Source build:** follow [Install from source](reference.md#install-from-source), including Git, Node.js, and pinned Bun 1.4.2. It uses a POSIX shell on Linux/macOS or WSL on Windows. Linux x86_64 is the tested source-install platform; don't claim other platforms were verified. Router has no native Windows/macOS/ARM binary or npm/container distribution. The manual's upstream recipes install upstream, not Router.

For the isolated setup below, use the verified binary or a current source build. Both read the HoV Router host and private storage overrides. Migrate an existing pre-8.0.0 install before starting the new executable ([Renamed in 8.0.0](hov-router-migration.md#renamed-in-800)).

Record the selected executable's path and version. Keep the previous command path for rollback.

## 3. Open the right dashboard

For a new instance, create a fresh user-private state directory (mode `0700`) and choose absolute `HOV_ROUTER_CONFIG_PATH` and `HOV_ROUTER_DB_PATH` paths inside it. Use those same paths for every local CLI invocation and the server. A different port alone does not isolate account storage.

Launch from a clean nested working directory, with a controlled environment: retain only needed tool paths and explicit settings. Exclude ambient `DATABASE_URL`, provider credentials, and inherited Router overrides. Check for `.env` files in the working directory, `../../.env`, and executable directory without reading their contents; choose clean locations rather than modifying someone else's files. Bun source commands also need dotenv autoload disabled. This prevents an unrelated database or deployment configuration being selected.

Use [Start the local server](reference.md#start-the-local-server), adding the explicit private config/database paths and the selected unused port. Set `HOV_ROUTER_HOST=127.0.0.1`. Leave the process running for the human; record how to stop only this new process. Open `/dashboard` on that origin and confirm it is the intended instance. An empty account pool can report an unhealthy `/health`; a visible dashboard or health response alone is not completed setup.

For this new host, use **one origin everywhere**: dashboard, client base URL, and CLI `--api-url` for routing/account review. The server defaults to `8080`, while management commands default to `8788`. `--api-url` accepts loopback origins without paths and applies only to routing/account review; local account operations still need matching state paths. Shared clients must not use these local management commands against an unrelated instance.

## 4. Let the human connect an account

**New hosts only.** Shared clients use the owner's existing accounts and routing; they do not repeat provider setup.

In **Accounts > Add Account**, choose the intended provider and follow its authentication flow. Hand browser sign-in and MFA to the human. Have them enter credentials directly in the appropriate secure UI or interactive prompt, never in chat, captured logs, or command arguments.

For **OpenAI-Compatible**, enter the intended endpoint, have the human supply its credential if required, select **Discover models**, choose the **Sonnet Model** mapping, select **Review routing**, acknowledge **I reviewed these routing changes**, then **Create account**. Use the provider's own authentication steps for other account types. Review which accounts/models will be eligible before sending a request. Confirm whether the selected route costs money and get the human's approval before paid usage or overages; if pricing is unclear, pause the request.

For CLI account setup instead, read [First-time Setup](cli.md#first-time-setup) and the [provider modes](cli.md#account-management). Keep the explicit server origin and matching local storage settings. A failed post-create routing review does not undo creation or previously applied routing changes: retain the printed account ID and inspect it rather than create a duplicate.

**Router authentication is separate from provider credentials.** If the human chooses to protect this Router, use the dashboard's API Keys controls. The first active Router key must be an admin key; keep it private. The CLI alternative `--generate-api-key <name>` defaults the first key to admin, with `--admin` as its explicit flag, not `--role`. Key output is secret, so leave that interactive step to the human rather than capturing it. Later inference clients can use appropriately scoped Router keys. Do not expose an unprotected server beyond loopback.

Continue when the account exists and the intended routing review is complete. Waiting for sign-in is a legitimate pause, not a successful installation claim.

### Check extra usage on each Claude login

When extra usage is on at Anthropic, Anthropic bills a Claude login's requests past a spent plan limit. The router never changes that setting. Its **Don’t use extra usage on this login** switch stops the router sending the login a request once it learns that a limit is spent; it is best effort, because Anthropic can bill a request before the router learns.

After each Claude login is signed in, and before its first request:

1. Read the login from `GET /api/accounts` on the confirmed origin ([fields](api-http.md#get-apiaccounts)). `extraUsage.state` is `on`, `off` or `unknown`, and `extraUsage.readingAt` is the time of the usage reading it comes from.
2. Only when `extraUsage.readingAt` is `null`, call `POST /api/accounts/<id>/refresh-usage` once ([route](api-http.md#post-apiaccountsaccountidrefresh-usage)). A reply with `cacheRefreshed: true` means a reading arrived, so read the login again. Do not call it for a login that already has a reading, or call it again: it drops the cached reading and the router's per-model limit markers.
3. If the state is `on`, tell the member in one sentence that Anthropic bills this login's requests past a plan limit, and ask whether to turn on **Don’t use extra usage on this login**. Turn the switch on only when the member says yes, through `POST /api/accounts/<id>/auto-pause-on-overage` with `{"enabled": 1}` ([route](api-http.md#post-apiaccountsaccountidauto-pause-on-overage)) or the switch under the login's **Details > Settings** on the **Accounts** page. Otherwise leave it off.
4. If the state is `unknown`, or still has no reading after the refresh, report the state as not yet known, never as off, and point the member to the login's **Details > Settings** on the **Accounts** page, which shows the state once a reading arrives. The row itself shows an **Extra usage on** pill only while the state reads on, plus a short line such as "Opus held until 3:00 PM" for each hold.
5. If the state is `off`, report it.

Ask the member before turning the switch off and before resuming a held login, too. On a shared router, only report the state to the owner, whose switch it is. A 401 or 403 from `GET /api/accounts` means this client cannot read accounts: report the state as not yet known and ask the owner.

## 5. Connect Claude Code and prove the route

Read [Configure Claude SDK](reference.md#configure-claude-sdk) and select the authentication branch that matches the existing client and Router. Prefer a session-scoped `ANTHROPIC_BASE_URL` using the confirmed origin, leaving saved settings and login untouched.

An existing OAuth login and a new `ANTHROPIC_AUTH_TOKEN` conflict. Don't blindly execute the manual's logout alternative. For a protected Router, the client needs a valid **Router** key, not a provider credential: explain the API-key branch and have the human choose it before changing authentication. Reuse working Router authentication; only if a key is needed, have them supply it privately in the client session. If that would displace a working login, pause for their decision and agree on how to restore it. For a deliberately selected Codex client, use [its separate configuration and restrictions](reference.md#codex-cli-as-a-client); it is not a substitute for testing Anthropic OAuth through Claude Code.

Before sending, confirm the selected route's cost and get approval for paid usage or overages; for a Claude login, [check its extra usage](#check-extra-usage-on-each-claude-login) first. If pricing is unclear, pause.

For Anthropic-backed accounts, send a small request from **Claude Code itself**: an interactive session or a headless `claude -p`, using the intended model and configured gateway. For a tiny tool-free print-mode check, use `--tools ""`, `--max-turns 1`, and `--no-session-persistence`. Do not use `--bare` if the check needs native OAuth/keychain login or saved gateway settings. Never probe these subscription accounts using raw curl, an SDK script, or another non-Claude-Code client, directly or through Router. Non-Anthropic local/synthetic checks are not proof of Anthropic OAuth success.

Match the client request to the dashboard's **Requests** entry by time and request details, with owner assistance if access is restricted. Confirm the intended account, actual model, successful status, and completed stream, not just HTTP 200. If the client succeeds but the owner has not supplied matching evidence, report client success with route verification pending. A health check, account listing, routing preview, or truncated stream is insufficient. If it failed, use [troubleshooting](troubleshooting.md) and report the observed failure without silently switching providers or enabling paid overages.

### Claude automation and credentials

Provider guidance checked November 24, 2026:

- Claude Code documents [print mode for automation](https://code.claude.com/docs/en/headless.md). [Anthropic's plan guidance](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan) says its June 15 update paused proposed SDK changes: individual Agent SDK, `claude -p`, and third-party app usage still draw from subscription limits. The October 7 plan API credits are separate and use a linked Console API key.
- [Claude Code's credential rules](https://code.claude.com/docs/en/legal-and-compliance.md) distinguish individual use and hosting unmodified Claude Code with each user signing into their own account from offering Claude.ai login in another app. Developers must not collect, store, or intermediate users' personal-plan credentials or route requests on their behalf through those credentials. Subscription billing does not authorize pooling accounts for others.
- [OpenClaw's provider guide](https://docs.openclaw.ai/providers/anthropic) distinguishes the native Claude Code backend, where the CLI owns login, from setup-token compatibility and API keys. A client accepting a token is not provider authorization to use it.

These sources describe upstream billing and integration conditions; they do not relax this repository's [subscription-account usage rule](../AGENTS.md). Traffic to its Claude subscription accounts must originate from the unmodified Claude Code binary, including when a program runs that binary. An SDK script or third-party harness must not call those accounts directly. No paid overage is authorized.

## 6. Hand back a usable setup

Show the dashboard URL and report:

- Setup type (shared client or new host), client launch command, and confirmed server origin/owner. Record the Router executable path/version only for a new host; client-only setup adds no local Router installation.
- How to start the client again and restore prior client settings/login. Only for a new host, include how to stop the process you started and restore prior Router command selection; never stop the shared server.
- Which settings or files changed, including private state paths for a new host but no secrets. For client-only setup, confirm no local Router state or server configuration was changed.
- The account/model and request outcome actually verified, with any verification limits.
- Any remaining human action, such as sign-in or supplying access to the matching Requests entry.

A waiting human step stays open. Once the request and dashboard checks pass, the human should be able to launch the same setup without repeating installation.
