# Changelog

## [9.3.0](https://github.com/StartupBros-com/hov-router/compare/v9.2.0...v9.3.0) (2027-01-02)


### Features

* **agy-adapter:** start without dcg where hov-guard checks agy's commands ([#1417](https://github.com/StartupBros-com/hov-router/issues/1417)) ([df37d71](https://github.com/StartupBros-com/hov-router/commit/df37d710d7c013bc1f9655973ba4d4d6d910d35a))
* **deploy:** keep the port open through most updates ([#1428](https://github.com/StartupBros-com/hov-router/issues/1428)) ([461e958](https://github.com/StartupBros-com/hov-router/commit/461e958758f972a8c5b04a308f2285536e4fe821)), refs [#1101](https://github.com/StartupBros-com/hov-router/issues/1101)


### Bug Fixes

* **alerts:** report an early weekly reset when it arrives, not when an account is next used ([#1421](https://github.com/StartupBros-com/hov-router/issues/1421)) ([2160b9a](https://github.com/StartupBros-com/hov-router/commit/2160b9a75ef37a06628bcbc839d72d73dc068d4b))
* **deps:** build with Bun 1.4.4 to fix its brotli decoder ([#1429](https://github.com/StartupBros-com/hov-router/issues/1429)) ([e38fd00](https://github.com/StartupBros-com/hov-router/commit/e38fd002f4f06e8d63a9a21bced6f717491561ed)), refs [#1385](https://github.com/StartupBros-com/hov-router/issues/1385)
* **guard:** close a finished request's connection during a shutdown ([#1431](https://github.com/StartupBros-com/hov-router/issues/1431)) ([88745b3](https://github.com/StartupBros-com/hov-router/commit/88745b3c5fe24cb24cff0ca6ab682a7092c496f3)), refs [#1101](https://github.com/StartupBros-com/hov-router/issues/1101)
* **guard:** end dashboard feeds on a stop or a swap ([#1430](https://github.com/StartupBros-com/hov-router/issues/1430)) ([e4ffae5](https://github.com/StartupBros-com/hov-router/commit/e4ffae52c8d51e51e072db8c6981d0e49bdd1909)), refs [#1101](https://github.com/StartupBros-com/hov-router/issues/1101)
* **proxy:** keep a session on its chosen route when Claude Code counts tokens or compacts ([#1423](https://github.com/StartupBros-com/hov-router/issues/1423)) ([1d46411](https://github.com/StartupBros-com/hov-router/commit/1d464119176cf16c30544d7a29d563b58c12d106)), refs [#1135](https://github.com/StartupBros-com/hov-router/issues/1135)
* **responses:** stop Codex CLI on the request that spends the last account ([#1414](https://github.com/StartupBros-com/hov-router/issues/1414)) ([4ebde3d](https://github.com/StartupBros-com/hov-router/commit/4ebde3d180f819807f94856a4613f98d7dc92b32))
* **routing:** keep each session's chosen route through any restart ([#1424](https://github.com/StartupBros-com/hov-router/issues/1424)) ([979f46b](https://github.com/StartupBros-com/hov-router/commit/979f46bf733d4baa807ff5975eda3d3dd1ec8930)), refs [#1135](https://github.com/StartupBros-com/hov-router/issues/1135)

## [9.2.0](https://github.com/StartupBros-com/hov-router/compare/v9.1.0...v9.2.0) (2026-12-27)


### Features

* record the project and the whole session id of every Claude Code request ([#1378](https://github.com/StartupBros-com/hov-router/issues/1378)) ([4561bfe](https://github.com/StartupBros-com/hov-router/commit/4561bfeed57bac218056b15d66a95bd6eac40dd6))
* **telemetry:** save which trace a request belongs to beside its cost ([#1375](https://github.com/StartupBros-com/hov-router/issues/1375)) ([253d246](https://github.com/StartupBros-com/hov-router/commit/253d24656d005b1c5f11a15dc4e3ea31cd6418dd))


### Bug Fixes

* **accounts:** warn before a Claude login ends ([#1403](https://github.com/StartupBros-com/hov-router/issues/1403)) ([e195c0f](https://github.com/StartupBros-com/hov-router/commit/e195c0fde4b68c1f59f7fb0076ddd94df14ba471))
* **agy-adapter:** pass the two switches that let hov-guard check agy's commands instead of dcg ([#1372](https://github.com/StartupBros-com/hov-router/issues/1372)) ([f8d4ec4](https://github.com/StartupBros-com/hov-router/commit/f8d4ec4838445d1351eaf33dae9ad00b02a023d1))
* **agy-adapter:** start again when the self-check was killed, instead of staying down ([#1380](https://github.com/StartupBros-com/hov-router/issues/1380)) ([d920372](https://github.com/StartupBros-com/hov-router/commit/d92037280800228719fb4cb31fb09088b1bdc88b))
* **codex:** advertise Codex CLI 0.180.0 when no version is configured ([#1391](https://github.com/StartupBros-com/hov-router/issues/1391)) ([f43b3c5](https://github.com/StartupBros-com/hov-router/commit/f43b3c5393e03cdea3ff1e608dd0521c7e3ae530))
* **codex:** follow what Codex and Claude Code really send ([#1397](https://github.com/StartupBros-com/hov-router/issues/1397)) ([e3bb96f](https://github.com/StartupBros-com/hov-router/commit/e3bb96fff09aa026750d45ffa593f96e7341abfb))
* **codex:** keep Agent and Task for main conversations ([#1376](https://github.com/StartupBros-com/hov-router/issues/1376)) ([755b7d8](https://github.com/StartupBros-com/hov-router/commit/755b7d86dc715c74fdd01ec9230b44b4a96edab0)), refs [#380](https://github.com/StartupBros-com/hov-router/issues/380)
* **codex:** send Codex CLI's own history and controls to Codex accounts ([#1390](https://github.com/StartupBros-com/hov-router/issues/1390)) ([84f80ef](https://github.com/StartupBros-com/hov-router/commit/84f80ef0e72f536b0b322a03e38714b3e330c27b))
* **dashboard:** date filter, Primary badge, combo edits, and a bad payload key stops startup ([#1393](https://github.com/StartupBros-com/hov-router/issues/1393)) ([b0c258f](https://github.com/StartupBros-com/hov-router/commit/b0c258f1a642956e14d7e07da7888f38e7409fba))
* **deploy:** restart the whole Router only for files the running guard uses ([#1366](https://github.com/StartupBros-com/hov-router/issues/1366)) ([632bf79](https://github.com/StartupBros-com/hov-router/commit/632bf79291b09cf0e9cf9b7f54e312d6209968ca))
* **openai-formats:** keep upstream error reasons and name a full context ([#1399](https://github.com/StartupBros-com/hov-router/issues/1399)) ([29ead0c](https://github.com/StartupBros-com/hov-router/commit/29ead0c411c0c8288986b88f6b3a98169a0d8026))
* **pricing:** charge one-hour cache writes at their own rate ([#1404](https://github.com/StartupBros-com/hov-router/issues/1404)) ([e2ec67b](https://github.com/StartupBros-com/hov-router/commit/e2ec67bd9bcfdca34d557cb91be412e02690f15c))
* **pricing:** value new Claude releases from the model catalogue ([#1394](https://github.com/StartupBros-com/hov-router/issues/1394)) ([0ecec6c](https://github.com/StartupBros-com/hov-router/commit/0ecec6ca2075786a508818fc784dd990ccb93370))
* **profiles:** preserve explicit Codex Responses effort ([#1036](https://github.com/StartupBros-com/hov-router/issues/1036)) ([599fe9f](https://github.com/StartupBros-com/hov-router/commit/599fe9ffb5164b93d90aa0f20bd7806e72643945))
* **providers:** send images and name dropped documents on translated routes ([#1401](https://github.com/StartupBros-com/hov-router/issues/1401)) ([bf47ff5](https://github.com/StartupBros-com/hov-router/commit/bf47ff51dba0fd386aa373cd6bb4622008318a13))
* **proxy:** fail over from a Claude account that needs verification or an API key without credit ([#1395](https://github.com/StartupBros-com/hov-router/issues/1395)) ([1dd905e](https://github.com/StartupBros-com/hov-router/commit/1dd905eae6a29b5b2651c9c297909f0a01dccd91))
* **proxy:** hold a Claude login when response headers report a full window ([#1396](https://github.com/StartupBros-com/hov-router/issues/1396)) ([1b7170f](https://github.com/StartupBros-com/hov-router/commit/1b7170f9f8619c020327ce2c26ebeae7c0d262b9))
* **proxy:** move on from a Claude login whose organization is disabled ([#1402](https://github.com/StartupBros-com/hov-router/issues/1402)) ([019dc56](https://github.com/StartupBros-com/hov-router/commit/019dc5698ca3427905b39c7badf6f0114ec7f92e))
* **release:** draft a release even when main moved during its checks ([#1365](https://github.com/StartupBros-com/hov-router/issues/1365)) ([005de3f](https://github.com/StartupBros-com/hov-router/commit/005de3ffe09f4c745cded583b6c887de54e36d89))
* **responses:** report usage, cut-offs and errors correctly on translated routes ([#1400](https://github.com/StartupBros-com/hov-router/issues/1400)) ([e795710](https://github.com/StartupBros-com/hov-router/commit/e7957101fb68804b5b72e37a4d07f51b31cb5995))
* **responses:** show the model the images a tool returns on translated routes ([#1392](https://github.com/StartupBros-com/hov-router/issues/1392)) ([111ded6](https://github.com/StartupBros-com/hov-router/commit/111ded6001c7eae7fcb787fa7788ae5b4b36f5b0))
* **responses:** tell Codex CLI when usage returns instead of retrying a spent pool ([#1389](https://github.com/StartupBros-com/hov-router/issues/1389)) ([6e801e1](https://github.com/StartupBros-com/hov-router/commit/6e801e1278eea54303c70679cbba0c54a3746d44))
* **routing:** guard five account-selection failure paths ([#1398](https://github.com/StartupBros-com/hov-router/issues/1398)) ([ea4fce2](https://github.com/StartupBros-com/hov-router/commit/ea4fce23da7883f99c5ff3744af64faa68c0765c))
* **server:** stop refusing requests past 167 a minute ([#1371](https://github.com/StartupBros-com/hov-router/issues/1371)) ([ff1be7c](https://github.com/StartupBros-com/hov-router/commit/ff1be7c362a05a6afa6219dd7761efd2bb00162c))


### Improvements

* **dashboard:** share the per-model analytics series pivot ([#485](https://github.com/StartupBros-com/hov-router/issues/485)) ([6241d15](https://github.com/StartupBros-com/hov-router/commit/6241d1525571f6fc589f80f70c19c597ef6de890))
* **proxy:** stop renaming stream pings for Claude Code ([#1379](https://github.com/StartupBros-com/hov-router/issues/1379)) ([c5abeec](https://github.com/StartupBros-com/hov-router/commit/c5abeec4b99a829b6d7546312efb56d410863c6d))
* remove the unused skill elision setting ([#1377](https://github.com/StartupBros-com/hov-router/issues/1377)) ([3da5c19](https://github.com/StartupBros-com/hov-router/commit/3da5c192d53264a42b7de7a7d23cfab88e238c3a)), refs [#245](https://github.com/StartupBros-com/hov-router/issues/245)


### Performance Improvements

* **ci:** split the test suite over 8 machines ([#1367](https://github.com/StartupBros-com/hov-router/issues/1367)) ([ef37ea9](https://github.com/StartupBros-com/hov-router/commit/ef37ea9d94487ad81a480ce8c0df78499adf4696))
* **database:** resolve external Codex accounts without scanning every window per row ([#1388](https://github.com/StartupBros-com/hov-router/issues/1388)) ([79af60b](https://github.com/StartupBros-com/hov-router/commit/79af60b08fc63ded9e9531b589c891a5e6236e79))

## [9.1.0](https://github.com/StartupBros-com/hov-router/compare/v9.0.1...v9.1.0) (2026-12-22)


### Features

* **alerts:** alert when a provider keeps rejecting an account's API key ([#1357](https://github.com/StartupBros-com/hov-router/issues/1357)) ([ac28144](https://github.com/StartupBros-com/hov-router/commit/ac281446ce398916b8ef3e2a280741bf2314f439))
* **guard:** change the upstream permit limit while the guard runs ([#1348](https://github.com/StartupBros-com/hov-router/issues/1348)) ([e85d26c](https://github.com/StartupBros-com/hov-router/commit/e85d26cd17de4a72351be999de180da43f579cc7))


### Bug Fixes

* **agy-adapter:** a full Router restart no longer stops running agy turns ([#1349](https://github.com/StartupBros-com/hov-router/issues/1349)) ([e71b49f](https://github.com/StartupBros-com/hov-router/commit/e71b49fdc1623fc818edaed1a7b4cbbea6287a64))
* **agy-adapter:** keep a turn through a restart when the Router runs on its default port ([#1359](https://github.com/StartupBros-com/hov-router/issues/1359)) ([2ef1d55](https://github.com/StartupBros-com/hov-router/commit/2ef1d550be10f71993dd333b689bb6917b3f2268))
* **agy-adapter:** resend messages a restart catches waiting, and name a bad policy file ([#1355](https://github.com/StartupBros-com/hov-router/issues/1355)) ([722b30e](https://github.com/StartupBros-com/hov-router/commit/722b30ea7ef70fff5230a8154349f14e07c989c0))
* **routing:** restore account pins and model routes newest first after a restart ([#1347](https://github.com/StartupBros-com/hov-router/issues/1347)) ([d15bcc7](https://github.com/StartupBros-com/hov-router/commit/d15bcc7597f7ee904d3ef049f27f9d9a0c09469f))

## [9.0.1](https://github.com/StartupBros-com/hov-router/compare/v9.0.0...v9.0.1) (2026-12-22)


### Bug Fixes

* **agy-adapter:** let a restart drain running turns, and give a typed continue 4 hours ([#1337](https://github.com/StartupBros-com/hov-router/issues/1337)) ([59776df](https://github.com/StartupBros-com/hov-router/commit/59776df6ab6e6bc7a495edf10c2aa7c1379f03a9))
* **proxy:** exclude late event separators from generation time ([#1336](https://github.com/StartupBros-com/hov-router/issues/1336)) ([26a1f49](https://github.com/StartupBros-com/hov-router/commit/26a1f49cb66ab99c014496ff5bf51567057e68f2)), refs [#1332](https://github.com/StartupBros-com/hov-router/issues/1332)

## [9.0.0](https://github.com/StartupBros-com/hov-router/compare/v8.4.0...v9.0.0) (2026-12-21)


### ⚠ BREAKING CHANGES

* **alerts:** Replaces the `alerts` and `cache_health_state` SQLite tables with the `incidents` table, updates `GET /api/alerts` and `/api/alerts/config` payloads to the stateful incident and `ruleOverrides` contract, and changes generic non-Discord webhook payloads to `{ "type": "incident", "event": "opened" | "updated" | "resolved", "incident": { ... } }`. Legacy alert config keys remain inert on disk.

### Features

* **accounts:** show each account's subscription renewal date ([#1275](https://github.com/StartupBros-com/hov-router/issues/1275)) ([a768177](https://github.com/StartupBros-com/hov-router/commit/a7681774e66978bde33141f07dd8845fac1f54c4))
* **agy-adapter:** continue long turns past the Router's response cap ([#1222](https://github.com/StartupBros-com/hov-router/issues/1222)) ([107f240](https://github.com/StartupBros-com/hov-router/commit/107f240b4444c3991a2ade4f770962116e01aee8))
* **agy-adapter:** let running turns finish before a stop ([#1224](https://github.com/StartupBros-com/hov-router/issues/1224)) ([20dc42c](https://github.com/StartupBros-com/hov-router/commit/20dc42c0b6cf9ac9a2c3cfb2cf5243b83989ebf8))
* **agy-adapter:** modular host refactor, -32002 self-healing, loopback /health, and runtime hygiene ([#1219](https://github.com/StartupBros-com/hov-router/issues/1219)) ([9356c03](https://github.com/StartupBros-com/hov-router/commit/9356c036f4fe9d0d2c1f61420143bd2147197505)), refs [#1216](https://github.com/StartupBros-com/hov-router/issues/1216) [#1177](https://github.com/StartupBros-com/hov-router/issues/1177)
* **alerts:** replace event-log alerts with stateful incident engine ([#1204](https://github.com/StartupBros-com/hov-router/issues/1204)) ([a580cce](https://github.com/StartupBros-com/hov-router/commit/a580cce1907ca8e195df54ac4a5f9d0ce18bdcda))
* **codex:** optionally wait for an announced refill before automatic reset use ([#1260](https://github.com/StartupBros-com/hov-router/issues/1260)) ([0f4f620](https://github.com/StartupBros-com/hov-router/commit/0f4f620ddd233466d8e5e84d2c4ccba6aa75cca6)), refs [#1259](https://github.com/StartupBros-com/hov-router/issues/1259)
* **codex:** pick family defaults by model line instead of catalog slot ([#1305](https://github.com/StartupBros-com/hov-router/issues/1305)) ([330d4cd](https://github.com/StartupBros-com/hov-router/commit/330d4cda82626f4823ae729f0926db23daf8dc98))
* **codex:** protect banked resets during staggered rollouts and support demand-only use ([#1262](https://github.com/StartupBros-com/hov-router/issues/1262)) ([a85fd33](https://github.com/StartupBros-com/hov-router/commit/a85fd334a6d00a624319a2831e9caabcd11026fb))
* **core,proxy,agy-adapter:** unified 2-layer Claude Code taxonomy and safe fork distiller ([#1218](https://github.com/StartupBros-com/hov-router/issues/1218)) ([e9ea1bd](https://github.com/StartupBros-com/hov-router/commit/e9ea1bdfa5c4c0611993f4e00cc6b34b4b6674fe)), refs [#1216](https://github.com/StartupBros-com/hov-router/issues/1216)
* **dashboard:** compare Codex refill timing before spending a banked reset ([#1257](https://github.com/StartupBros-com/hov-router/issues/1257)) ([1e03c82](https://github.com/StartupBros-com/hov-router/commit/1e03c82481546b7ae170ca76ca9b846cad3cbef9))
* **dashboard:** condense Codex reset notices and show them on Accounts ([#1248](https://github.com/StartupBros-com/hov-router/issues/1248)) ([0ee65dd](https://github.com/StartupBros-com/hov-router/commit/0ee65ddc64d7a866eb9f3f5f68e96131769778c0)), refs [#1233](https://github.com/StartupBros-com/hov-router/issues/1233)
* **dashboard:** show local Codex reset announcements beside scheduled refills ([#1227](https://github.com/StartupBros-com/hov-router/issues/1227)) ([8f54c61](https://github.com/StartupBros-com/hov-router/commit/8f54c6164414b89babe21c6f8f9ce9402d1dfc30)), refs [#1225](https://github.com/StartupBros-com/hov-router/issues/1225)
* **dashboard:** verify signed Codex announcements and compare weekly resets ([#1230](https://github.com/StartupBros-com/hov-router/issues/1230)) ([e72cc6f](https://github.com/StartupBros-com/hov-router/commit/e72cc6f1f78cb0d6d5d8a0a4b6ef318e502b162f))
* **proxy:** dedicated compactModel side-request lane and recency-aware fork_compact distiller ([#1226](https://github.com/StartupBros-com/hov-router/issues/1226)) ([6f03a5d](https://github.com/StartupBros-com/hov-router/commit/6f03a5d78716a0051704d7c13b710dc6c1ea44f0))
* **proxy:** export linked request and HTTP attempt spans on loopback ([#1322](https://github.com/StartupBros-com/hov-router/issues/1322)) ([063d174](https://github.com/StartupBros-com/hov-router/commit/063d174808d0df87d445cbf50287b747fc0006fe))
* **proxy:** resolve Anthropic family aliases to the newest active model from the live catalog or models.dev ([#1304](https://github.com/StartupBros-com/hov-router/issues/1304)) ([5e2ffc1](https://github.com/StartupBros-com/hov-router/commit/5e2ffc12696460a5164274502d656a0990df339b))
* **proxy:** say why a pinned request was refused in its trace ([#1334](https://github.com/StartupBros-com/hov-router/issues/1334)) ([82c86a4](https://github.com/StartupBros-com/hov-router/commit/82c86a4778ab4a5605ece8f3219bb4c2dbdd2af3))


### Bug Fixes

* **agy-adapter:** handle post-compaction continuation shapes and strip fork_compact thinking/effort ([#1220](https://github.com/StartupBros-com/hov-router/issues/1220)) ([bc52540](https://github.com/StartupBros-com/hov-router/commit/bc52540b9be2807c0572cdda47fe9195c8d2adb9))
* **agy-adapter:** judge a path by every reading and keep the guard's own files out of reach ([#1291](https://github.com/StartupBros-com/hov-router/issues/1291)) ([4b53a0b](https://github.com/StartupBros-com/hov-router/commit/4b53a0b913d4f5cfccee737c6bd0cb7bdd72c1b0))
* **agy-adapter:** keep typed words between reminder tags that make no block ([#1319](https://github.com/StartupBros-com/hov-router/issues/1319)) ([9c44c50](https://github.com/StartupBros-com/hov-router/commit/9c44c50b636f383082d14faad425832513510eeb))
* **agy-adapter:** keep typed words lost to an idle stop or a tag mention ([#1315](https://github.com/StartupBros-com/hov-router/issues/1315)) ([346ed3b](https://github.com/StartupBros-com/hov-router/commit/346ed3be6147fbda0425f1cf76537c723e241903))
* **agy-adapter:** remember a late sandbox-bypass flag; latch suspension only on agy's own notice ([#1314](https://github.com/StartupBros-com/hov-router/issues/1314)) ([75bd8c3](https://github.com/StartupBros-com/hov-router/commit/75bd8c32d29fcd87425d724812bd3d25c085b059))
* **agy-adapter:** send a repeated message as a new prompt after a compaction ([#1292](https://github.com/StartupBros-com/hov-router/issues/1292)) ([0224c20](https://github.com/StartupBros-com/hov-router/commit/0224c20412c21394e2dddfbaacf44c65c2d0ee15)), refs [#1288](https://github.com/StartupBros-com/hov-router/issues/1288)
* **agy-adapter:** silence-gated SSE liveness, active-tool heartbeats, and transcript-based precompact origin ([#1217](https://github.com/StartupBros-com/hov-router/issues/1217)) ([02e8b8c](https://github.com/StartupBros-com/hov-router/commit/02e8b8cca52db68f02b5bf65fe967140d2495ca6)), refs [#1216](https://github.com/StartupBros-com/hov-router/issues/1216)
* **agy-adapter:** wait for this compaction's own boundary before reading it as /compact ([#1228](https://github.com/StartupBros-com/hov-router/issues/1228)) ([8e4c7b0](https://github.com/StartupBros-com/hov-router/commit/8e4c7b0a70233329a1a02332a384eec1f7be29c4))
* **alerts,health:** include usage-window reset ETA in pool recovery and pool.exhausted ([#1210](https://github.com/StartupBros-com/hov-router/issues/1210)) ([c7025fc](https://github.com/StartupBros-com/hov-router/commit/c7025fcf6fd7b06c8e6ff120973e00af324225d7))
* **alerts:** prevent cold-cache pool.exhausted resolve churn after restart ([#1212](https://github.com/StartupBros-com/hov-router/issues/1212)) ([ee00a7d](https://github.com/StartupBros-com/hov-router/commit/ee00a7d0ad485d356a67e35f544473026dba966b))
* **codex:** retain last known reset balances and skip expired credits ([#1258](https://github.com/StartupBros-com/hov-router/issues/1258)) ([a59066a](https://github.com/StartupBros-com/hov-router/commit/a59066a5a684dcd06a3eaeb3815f87a0df6a98ab))
* **core:** drop a reminder block whole when its own text holds a reminder tag ([#1320](https://github.com/StartupBros-com/hov-router/issues/1320)) ([fc1019b](https://github.com/StartupBros-com/hov-router/commit/fc1019b312ac7c31b9965e53c21bf42eb7af6ebf))
* **database:** keep existing alert history when upgrading to incidents ([#1333](https://github.com/StartupBros-com/hov-router/issues/1333)) ([479ef09](https://github.com/StartupBros-com/hov-router/commit/479ef0997d770e067e64d0043f083d5e1962b84d)), refs [#1202](https://github.com/StartupBros-com/hov-router/issues/1202)
* **deploy:** restart the Antigravity adapter when a deploy changes its code ([#1306](https://github.com/StartupBros-com/hov-router/issues/1306)) ([9909558](https://github.com/StartupBros-com/hov-router/commit/99095580d7b306bddf48479531a74d20d4bb433b))
* **openai-formats:** enforce streaming terminal evidence contract and align SSE/request fast paths ([#1276](https://github.com/StartupBros-com/hov-router/issues/1276)) ([8c5bcdc](https://github.com/StartupBros-com/hov-router/commit/8c5bcdc0eead34c927e7f79745145ec0d24f9e4a))
* **pricing:** CF_PRICING_OFFLINE skips the NanoGPT fetch; keep tests off pricing hosts ([#1329](https://github.com/StartupBros-com/hov-router/issues/1329)) ([79c304d](https://github.com/StartupBros-com/hov-router/commit/79c304d9b1f45b64e29066a6bedfe8a44c371233))
* **proxy:** preserve usage across multiline streamed events ([#1324](https://github.com/StartupBros-com/hov-router/issues/1324)) ([d414039](https://github.com/StartupBros-com/hov-router/commit/d414039dd78e226e265722745f5ddaf20bd81776))
* **proxy:** route compaction by purpose and reserve destination context ([#1252](https://github.com/StartupBros-com/hov-router/issues/1252)) ([d362359](https://github.com/StartupBros-com/hov-router/commit/d3623592dd7ff05c882d6e154c40e3fe8d91e4e3))
* **proxy:** send a Sonnet child on another family's line pool to the newest Sol ([#1299](https://github.com/StartupBros-com/hov-router/issues/1299)) ([cc4164b](https://github.com/StartupBros-com/hov-router/commit/cc4164bf440c61e4aeba721c179297e5dd062359))
* resolve 7 verified security, provider, proxy, and database audit bugs ([#1209](https://github.com/StartupBros-com/hov-router/issues/1209)) ([c95a552](https://github.com/StartupBros-com/hov-router/commit/c95a552b4596c9c864ed88009f3369f42fb73695))
* **responses-adapter:** carry late developer/system messages forward instead of rejecting ([#1307](https://github.com/StartupBros-com/hov-router/issues/1307)) ([2fcd97a](https://github.com/StartupBros-com/hov-router/commit/2fcd97a2b18bf66c2c4d32ed810ef38770337a99))
* **route-profiles:** lanes written as a family name follow a new release without a restart ([#1308](https://github.com/StartupBros-com/hov-router/issues/1308)) ([40f4a0a](https://github.com/StartupBros-com/hov-router/commit/40f4a0a2d1416f89e8f7a9393d8af5e950954d7c))
* **server:** retain verified Codex weekly resets across restarts ([#1255](https://github.com/StartupBros-com/hov-router/issues/1255)) ([2994f27](https://github.com/StartupBros-com/hov-router/commit/2994f27ef46e699d2f78b55397a84ed2444b3100)), refs [#1254](https://github.com/StartupBros-com/hov-router/issues/1254)


### Performance Improvements

* **database,api,dashboard:** optimize SQLite off-thread workers, snapshot/analytics queries, rollout scanner, and dashboard ([e1927aa](https://github.com/StartupBros-com/hov-router/commit/e1927aa3d7b7f541e3123d0f487cdee5949a34e6)), refs [#1265](https://github.com/StartupBros-com/hov-router/issues/1265)
* **deploy:** parse the effective systemd environment once per check ([#1251](https://github.com/StartupBros-com/hov-router/issues/1251)) ([53d0b59](https://github.com/StartupBros-com/hov-router/commit/53d0b5974b0843f8b1696248d115d1e3a23605f2))
* **deploy:** use one receipt checker per backend handoff ([#1253](https://github.com/StartupBros-com/hov-router/issues/1253)) ([40f9821](https://github.com/StartupBros-com/hov-router/commit/40f982139c5f3be3a2f16f6c93d668b69b8d43a7))
* eliminate redundant SSE parsing, Codex trace re-serialization, pricing clones, and incident write storms ([df84ab1](https://github.com/StartupBros-com/hov-router/commit/df84ab1c2f1f2aec415f83c8a3367f0409ff7bd9)), refs [#1265](https://github.com/StartupBros-com/hov-router/issues/1265)
* **guard:** eliminate per-request guard I/O, Nagle stalls, and Web stream bridges ([d33aab6](https://github.com/StartupBros-com/hov-router/commit/d33aab6eff46703a1a73bd28a2a387d08483b25a)), refs [#1265](https://github.com/StartupBros-com/hov-router/issues/1265)
* **proxy,server,database:** unify Anthropic SSE pipeline onto one stream with zero-alloc delta fast path ([4ae2537](https://github.com/StartupBros-com/hov-router/commit/4ae25379698558253dbfe499e107b0b00afb5a18)), refs [#1265](https://github.com/StartupBros-com/hov-router/issues/1265)
* **proxy:** eliminate redundant request-body parses, clones, and per-leaf bounded JSON serialization ([b6474ae](https://github.com/StartupBros-com/hov-router/commit/b6474aec75824bc7db84ab0dbae7e4940b417d84)), refs [#1265](https://github.com/StartupBros-com/hov-router/issues/1265)
* **server:** eliminate background SQLite scans, full Codex stat sweeps, and idle writer polling ([af3f02b](https://github.com/StartupBros-com/hov-router/commit/af3f02bea8f82723cb906995622328c6d692db4f))

## [8.4.0](https://github.com/StartupBros-com/hov-router/compare/v8.3.0...v8.4.0) (2026-12-10)


### Features

* **agy-adapter:** add --no-sandbox and --trust-hooks options ([#1185](https://github.com/StartupBros-com/hov-router/issues/1185)) ([b0730ca](https://github.com/StartupBros-com/hov-router/commit/b0730ca87857dc5769cf2f6a766ae28dd3b9cb11))
* **agy-adapter:** clamp effort to the active model's offered thought levels ([#1186](https://github.com/StartupBros-com/hov-router/issues/1186)) ([6a49377](https://github.com/StartupBros-com/hov-router/commit/6a493770c5960529b7488988b549d41c2cf505ce)), refs [#1177](https://github.com/StartupBros-com/hov-router/issues/1177)
* **agy-adapter:** forward base64 image blocks over ACP with size guard ([#1187](https://github.com/StartupBros-com/hov-router/issues/1187)) ([4afcd0b](https://github.com/StartupBros-com/hov-router/commit/4afcd0be13ad0f9706836dba0e37db074ab76d8a))
* **agy-adapter:** hand off prior turns via TMPDIR file on mid-chat /model switch ([#1188](https://github.com/StartupBros-com/hov-router/issues/1188)) ([b83bdb9](https://github.com/StartupBros-com/hov-router/commit/b83bdb9ce5c618cb21b558c84e634f6c05f83156))
* **agy-adapter:** remote compaction recovery, goal-anchored handoff, and richer /compact digest ([#1193](https://github.com/StartupBros-com/hov-router/issues/1193)) ([d0aebe4](https://github.com/StartupBros-com/hov-router/commit/d0aebe4fdf818853d02cfc5daef611c3442e0807))
* **providers:** translate output_config.format json_schema for OpenAI and Codex ([#1199](https://github.com/StartupBros-com/hov-router/issues/1199)) ([5b7a169](https://github.com/StartupBros-com/hov-router/commit/5b7a1698917db9f2fbc69a8a50669f8a1f73bb52))
* **routing:** serve an adapter route's Claude Code helper requests on a stock model ([#1179](https://github.com/StartupBros-com/hov-router/issues/1179)) ([ea73a29](https://github.com/StartupBros-com/hov-router/commit/ea73a29bffcbcdc17c84e95ed4b10f4958a2e414)), refs [#1178](https://github.com/StartupBros-com/hov-router/issues/1178) [#1162](https://github.com/StartupBros-com/hov-router/issues/1162)
* **routing:** split sideRequests into helperModel and agentModel with shared wire classifier ([#1200](https://github.com/StartupBros-com/hov-router/issues/1200)) ([1b2c757](https://github.com/StartupBros-com/hov-router/commit/1b2c757f02c2f79432c7253a3c5099b7ae0cbbbe))


### Bug Fixes

* **agy-adapter,proxy:** respect x-should-retry: false on reset-less 529s ([#1201](https://github.com/StartupBros-com/hov-router/issues/1201)) ([affa763](https://github.com/StartupBros-com/hov-router/commit/affa76391e0cfb768e8941f4ffb46543125b4ee5)), refs [#1196](https://github.com/StartupBros-com/hov-router/issues/1196)
* **agy-adapter:** drop ultracode's workflow manual behind its loaded-skill block ([#1180](https://github.com/StartupBros-com/hov-router/issues/1180)) ([ccb8610](https://github.com/StartupBros-com/hov-router/commit/ccb861018da7952277114b8aa2ef6f4085fd8306))
* **agy-adapter:** fold merged prior-model tool_result blocks into handoff on /model switch ([#1192](https://github.com/StartupBros-com/hov-router/issues/1192)) ([1f1d8fa](https://github.com/StartupBros-com/hov-router/commit/1f1d8faffe20f1fa7963c7af82bee09c640937ef))
* **agy-adapter:** harden merged-turn recap, return-gap handoff, and concurrent permission asks ([#1190](https://github.com/StartupBros-com/hov-router/issues/1190)) ([f2005e3](https://github.com/StartupBros-com/hov-router/commit/f2005e3e64d395dfa7d0108aee458810c75a4714))
* **agy-adapter:** replay pre-dispatch errors on non-streaming fallback and harden local recaps ([#1195](https://github.com/StartupBros-com/hov-router/issues/1195)) ([ec922c7](https://github.com/StartupBros-com/hov-router/commit/ec922c70c5b5284c2cdcfd7c6bb16caa4fc04e9d))

## [8.3.0](https://github.com/StartupBros-com/hov-router/compare/v8.2.0...v8.3.0) (2026-12-09)


### Features

* **agy-adapter:** launcher that runs the adapter from the deployed build ([#1154](https://github.com/StartupBros-com/hov-router/issues/1154)) ([6c4c5fd](https://github.com/StartupBros-com/hov-router/commit/6c4c5fd5850ec45e3bc40bae5883918dc1361eb7)), refs [#1148](https://github.com/StartupBros-com/hov-router/issues/1148)
* **agy-adapter:** report agy's real token usage ([#1161](https://github.com/StartupBros-com/hov-router/issues/1161)) ([7667ae6](https://github.com/StartupBros-com/hov-router/commit/7667ae6eef812bd49b16f95ec03ab37ac901ae10)), refs [#1160](https://github.com/StartupBros-com/hov-router/issues/1160)
* **antigravity:** product adapter for agy behind Router ([#1149](https://github.com/StartupBros-com/hov-router/issues/1149)) ([8f9239a](https://github.com/StartupBros-com/hov-router/commit/8f9239a94e90f7d73418db55b7d66c82a21f67ec)), refs [#1148](https://github.com/StartupBros-com/hov-router/issues/1148)


### Bug Fixes

* **accounts:** honour paused at creation for every API-key provider ([#1152](https://github.com/StartupBros-com/hov-router/issues/1152)) ([d0da784](https://github.com/StartupBros-com/hov-router/commit/d0da784247d1808b42d972c98d2b25971a3dfe49))
* **agy-adapter:** admit headless claude -p turns; refuse subagents by Claude Code's own markers ([#1158](https://github.com/StartupBros-com/hov-router/issues/1158)) ([4f46562](https://github.com/StartupBros-com/hov-router/commit/4f465623076afafaa054cf3d08425deb7d56c5f2))
* **agy-adapter:** answer the adapter's own refusals with 409 and no retry ([#1173](https://github.com/StartupBros-com/hov-router/issues/1173)) ([5c3a89e](https://github.com/StartupBros-com/hov-router/commit/5c3a89e6e8dfc669ded152e1ff31eef743d94a7d)), refs [#1160](https://github.com/StartupBros-com/hov-router/issues/1160)
* **agy-adapter:** answer the away recap locally and drop ultracode's workflow attachment ([#1163](https://github.com/StartupBros-com/hov-router/issues/1163)) ([3a23190](https://github.com/StartupBros-com/hov-router/commit/3a231906609a35f2771550614efe8f2bc455db1a)), refs [#1162](https://github.com/StartupBros-com/hov-router/issues/1162)
* **agy-adapter:** classify agy failures, hold a model on quota, stop on suspension ([#1167](https://github.com/StartupBros-com/hov-router/issues/1167)) ([4539920](https://github.com/StartupBros-com/hov-router/commit/4539920cfe3ead5acee6ebae332989e54dbea933))
* **agy-adapter:** open agy sessions one at a time and escape typed slash commands ([#1164](https://github.com/StartupBros-com/hov-router/issues/1164)) ([f48bcc4](https://github.com/StartupBros-com/hov-router/commit/f48bcc4985fb6dfc3b019863cc45f7438368e19a))
* **agy-adapter:** refuse manage_swarm alongside swarm ([#1157](https://github.com/StartupBros-com/hov-router/issues/1157)) ([7e1e2fd](https://github.com/StartupBros-com/hov-router/commit/7e1e2fdf5612fd5c24c19399e8149622a737f9a0)), refs [#1148](https://github.com/StartupBros-com/hov-router/issues/1148)
* **agy-adapter:** show agy's thoughts as thinking blocks and each tool as one finished line ([#1168](https://github.com/StartupBros-com/hov-router/issues/1168)) ([9c380a4](https://github.com/StartupBros-com/hov-router/commit/9c380a454ed0c134315c37476560093375f2ad2e)), refs [#1162](https://github.com/StartupBros-com/hov-router/issues/1162)
* **agy-adapter:** show the permission card's command and names as written ([#1171](https://github.com/StartupBros-com/hov-router/issues/1171)) ([0b678fa](https://github.com/StartupBros-com/hov-router/commit/0b678fa96964b2c25f0ca0e2267f7852d4d6841e)), refs [#1162](https://github.com/StartupBros-com/hov-router/issues/1162)
* **pricing:** price first-party models from their vendor's own catalogue section ([#1151](https://github.com/StartupBros-com/hov-router/issues/1151)) ([16b438a](https://github.com/StartupBros-com/hov-router/commit/16b438af51b87d186b86c4c1201471cd23136ed1)), refs [#1150](https://github.com/StartupBros-com/hov-router/issues/1150)
* **proxy:** remove unsigned thinking before a Claude account sees it ([#1165](https://github.com/StartupBros-com/hov-router/issues/1165)) ([8c403ba](https://github.com/StartupBros-com/hov-router/commit/8c403ba9997618a8930790b383680828f6e7336f))
* **proxy:** stop retries on a forced account benched until a far provider reset ([#1174](https://github.com/StartupBros-com/hov-router/issues/1174)) ([6a60db4](https://github.com/StartupBros-com/hov-router/commit/6a60db423148a2c4601c8c79f54a0498ee406c12)), refs [#1166](https://github.com/StartupBros-com/hov-router/issues/1166)

## [8.2.0](https://github.com/StartupBros-com/hov-router/compare/v8.1.0...v8.2.0) (2026-12-08)


### Features

* **openai-compatible:** run Gemini through Google's OpenAI-compatible endpoint ([#1133](https://github.com/StartupBros-com/hov-router/issues/1133)) ([9aec4c8](https://github.com/StartupBros-com/hov-router/commit/9aec4c806d8b479e5658ebd8a6187d432a35a003)), refs [#1132](https://github.com/StartupBros-com/hov-router/issues/1132)


### Improvements

* **providers:** share the identical lone-surrogate and scalar-boundary checks ([#1137](https://github.com/StartupBros-com/hov-router/issues/1137)) ([2070355](https://github.com/StartupBros-com/hov-router/commit/2070355c860d452088240376d8baa3dda04a07aa)), refs [#1136](https://github.com/StartupBros-com/hov-router/issues/1136)

## [8.1.0](https://github.com/StartupBros-com/hov-router/compare/v8.0.0...v8.1.0) (2026-12-05)


### Features

* **auth:** allow verified Tailscale dashboard access ([#1068](https://github.com/StartupBros-com/hov-router/issues/1068)) ([7d27f6d](https://github.com/StartupBros-com/hov-router/commit/7d27f6d9158c14a3c3e735019a0cf32cab78a861))
* **banked-resets:** use a banked reset automatically once a Codex account's weekly window is full ([#1115](https://github.com/StartupBros-com/hov-router/issues/1115)) ([dd658e2](https://github.com/StartupBros-com/hov-router/commit/dd658e25bc8fd11d769906624e5220021060d33b))
* **cli:** write a router key into Claude Code's settings ([#1081](https://github.com/StartupBros-com/hov-router/issues/1081)) ([fbadba8](https://github.com/StartupBros-com/hov-router/commit/fbadba8035e0a878e502d039d0a9635a1430809b))
* **dashboard:** link the key dialog to the Tailscale dashboard ([#1079](https://github.com/StartupBros-com/hov-router/issues/1079)) ([cebb1b1](https://github.com/StartupBros-com/hov-router/commit/cebb1b1873899d44f97eae73a4dd91accd7dcae9))
* **guard:** hand off compatible serving-worker upgrades ([#1107](https://github.com/StartupBros-com/hov-router/issues/1107)) ([7888735](https://github.com/StartupBros-com/hov-router/commit/7888735cf1196f650b98d41483297a13babed841)), refs [#1101](https://github.com/StartupBros-com/hov-router/issues/1101)


### Bug Fixes

* **api:** answer every unmatched /api path in the router instead of proxying it ([#1090](https://github.com/StartupBros-com/hov-router/issues/1090)) ([da018cf](https://github.com/StartupBros-com/hov-router/commit/da018cf1fc49e9914862ede1c68446a11ff1f7c8)), refs [#1054](https://github.com/StartupBros-com/hov-router/issues/1054)
* **auth:** count each proxied request once in API key usage ([#1077](https://github.com/StartupBros-com/hov-router/issues/1077)) ([65809e2](https://github.com/StartupBros-com/hov-router/commit/65809e2ee7cc36a8bb33fac22fef541e82658d02))
* **billing:** hold on the stored switch, not a snapshot taken at selection ([#1089](https://github.com/StartupBros-com/hov-router/issues/1089)) ([e1563bf](https://github.com/StartupBros-com/hov-router/commit/e1563bfe849cb27188fa97f1381067039c192448)), refs [#895](https://github.com/StartupBros-com/hov-router/issues/895)
* **dashboard:** fail the compile when a prediction state is added unlabelled ([#1094](https://github.com/StartupBros-com/hov-router/issues/1094)) ([73cc14a](https://github.com/StartupBros-com/hov-router/commit/73cc14a7e049058041d700d2f51aec9ece1bacaa))
* **deploy:** count only pin backups toward the keep limit and prune each with its snapshot ([#1118](https://github.com/StartupBros-com/hov-router/issues/1118)) ([0f3d642](https://github.com/StartupBros-com/hov-router/commit/0f3d6420362c89206876ab520303adf2136ba17b)), refs [#1111](https://github.com/StartupBros-com/hov-router/issues/1111)
* **deploy:** cut the old guard after a 300 s drain on a full-restart deploy ([#1104](https://github.com/StartupBros-com/hov-router/issues/1104)) ([6e272f5](https://github.com/StartupBros-com/hov-router/commit/6e272f5567ebb75a86a4272c1e3a4431def42cc6)), refs [#1101](https://github.com/StartupBros-com/hov-router/issues/1101)
* **deploy:** keep only the pin backup this deploy's rollback restores and remove orphaned snapshots ([#1119](https://github.com/StartupBros-com/hov-router/issues/1119)) ([41944bc](https://github.com/StartupBros-com/hov-router/commit/41944bc00e4eacd33c3282dbd1341e462ffda529)), refs [#1111](https://github.com/StartupBros-com/hov-router/issues/1111)
* **deploy:** keep only the running build and the build its rollback restores ([#1122](https://github.com/StartupBros-com/hov-router/issues/1122)) ([0536ede](https://github.com/StartupBros-com/hov-router/commit/0536ede8e5d90f72c4faebcdda780d74e37c1279)), refs [#1111](https://github.com/StartupBros-com/hov-router/issues/1111)
* **deploy:** restore bootstrap receipt and pin together ([18186bf](https://github.com/StartupBros-com/hov-router/commit/18186bfc30296f654a306869c111dee42fc3c9c2)), refs [#1101](https://github.com/StartupBros-com/hov-router/issues/1101)
* **deploy:** stop treating the release manifest as a runtime input ([#1123](https://github.com/StartupBros-com/hov-router/issues/1123)) ([aa6bcf6](https://github.com/StartupBros-com/hov-router/commit/aa6bcf673e2a2c2b7f0ba06efcc5f5f00536cd78))
* **effort:** accept ultra where the routed model's catalog advertises it ([#1100](https://github.com/StartupBros-com/hov-router/issues/1100)) ([00b778d](https://github.com/StartupBros-com/hov-router/commit/00b778de18642c79088bf38075254e4d7a4b3481))
* **guard:** send the browser's Host to the backend on a signed hop ([#1103](https://github.com/StartupBros-com/hov-router/issues/1103)) ([10e92df](https://github.com/StartupBros-com/hov-router/commit/10e92df2ca2db07d7a8d83afb7c9cc739e502d7b)), refs [#1099](https://github.com/StartupBros-com/hov-router/issues/1099)
* **guard:** share queue slots fairly across sessions and stop mislabelling client cancels ([#1097](https://github.com/StartupBros-com/hov-router/issues/1097)) ([aea8fb5](https://github.com/StartupBros-com/hov-router/commit/aea8fb55c95c793e8e062720fa86a71e2c2ff0ba))
* **http:** log an unhandled error's name and message instead of an empty object ([#1093](https://github.com/StartupBros-com/hov-router/issues/1093)) ([52242ff](https://github.com/StartupBros-com/hov-router/commit/52242ff9a642ecc214cde3c914442422e0893717))
* **public-value:** serve verified timer replacement after roster wait ([#1011](https://github.com/StartupBros-com/hov-router/issues/1011)) ([8d746a9](https://github.com/StartupBros-com/hov-router/commit/8d746a9f35b8ad5317d011c31f58198489d68c03))
* refuse storage copy fallbacks during migration ([#1071](https://github.com/StartupBros-com/hov-router/issues/1071)) ([ad8be0c](https://github.com/StartupBros-com/hov-router/commit/ad8be0cb442ae4cd85015867542faddb7836d332)), refs [#1056](https://github.com/StartupBros-com/hov-router/issues/1056)
* **routing:** a count_tokens call answered locally is not refused on spent capacity ([#1091](https://github.com/StartupBros-com/hov-router/issues/1091)) ([1d28894](https://github.com/StartupBros-com/hov-router/commit/1d2889462f944f08eb82fb80bceaf64813045903))
* **routing:** follow current Codex families without release lists ([b22084a](https://github.com/StartupBros-com/hov-router/commit/b22084a4d4158046cb2e2351fddb9fdd5b40c2b2)), refs [#1108](https://github.com/StartupBros-com/hov-router/issues/1108)
* **routing:** follow current Codex families without release lists ([#1109](https://github.com/StartupBros-com/hov-router/issues/1109)) ([b22084a](https://github.com/StartupBros-com/hov-router/commit/b22084a4d4158046cb2e2351fddb9fdd5b40c2b2))
* **routing:** keep Responses traffic off Anthropic logins with no refresh token ([#1096](https://github.com/StartupBros-com/hov-router/issues/1096)) ([ac5ee2a](https://github.com/StartupBros-com/hov-router/commit/ac5ee2a8ccb27c41a1243b7e62bbe2131d3688c1))
* **routing:** make the hosted replay scan exact so long plain conversations are not refused ([#1088](https://github.com/StartupBros-com/hov-router/issues/1088)) ([a24c170](https://github.com/StartupBros-com/hov-router/commit/a24c17049158591731e8b60e80ff9fe0d37babd4)), refs [#431](https://github.com/StartupBros-com/hov-router/issues/431)


### Security

* a Tailscale login cannot obtain an admin key or a heap snapshot ([#1085](https://github.com/StartupBros-com/hov-router/issues/1085)) ([7689dad](https://github.com/StartupBros-com/hov-router/commit/7689dad1e9bfb1d8b47c373087287f2c47371ce4)), refs [#1084](https://github.com/StartupBros-com/hov-router/issues/1084)
* **auth:** a plain-HTTP Origin counts as same-origin only at an IP address or localhost ([#1102](https://github.com/StartupBros-com/hov-router/issues/1102)) ([beea7bb](https://github.com/StartupBros-com/hov-router/commit/beea7bb2a21c78a87442cd4b34974a197cf6a99e)), refs [#1099](https://github.com/StartupBros-com/hov-router/issues/1099)
* **auth:** a router with no keys refuses cross-site browser requests and heap snapshots ([#1092](https://github.com/StartupBros-com/hov-router/issues/1092)) ([7503377](https://github.com/StartupBros-com/hov-router/commit/75033779796198d45183e6c9bb30634768121da0))


### Performance Improvements

* **database:** cover usage-window valuation with an index ([#1073](https://github.com/StartupBros-com/hov-router/issues/1073)) ([8f869a5](https://github.com/StartupBros-com/hov-router/commit/8f869a5ca2f536056da1206bdd6160a5f0893385)), refs [#959](https://github.com/StartupBros-com/hov-router/issues/959)

## [8.0.0](https://github.com/StartupBros-com/hov-router/compare/v7.0.0...v8.0.0) (2026-11-27)


### ⚠ BREAKING CHANGES

* HoV Router reads only HOV_ROUTER_* variables, x-hov-router-* headers, ~/.config/hov-router and hov-router.service. An install that still uses a better-ccflare name stops at startup until it is renamed; docs/hov-router-migration.md "Renamed in 8.0.0" covers the move.

### Improvements

* rename internal workspaces and in-binary names to HoV Router names ([#1057](https://github.com/StartupBros-com/hov-router/issues/1057)) ([6370cc6](https://github.com/StartupBros-com/hov-router/commit/6370cc6a40147a5e7a7af23e44886e7988373b53))
* rename the host-facing better-ccflare names to HoV Router names ([2ac73a4](https://github.com/StartupBros-com/hov-router/commit/2ac73a4ad7468f3140f6f1fad47674ef51dc8bb7))

## [7.0.0](https://github.com/StartupBros-com/hov-router/compare/v6.4.0...v7.0.0) (2026-11-26)


### ⚠ BREAKING CHANGES

* remove legacy headers, the muse-spark route and pre-6.0 upgrade readers ([#1051](https://github.com/StartupBros-com/hov-router/issues/1051))
* retire legacy model-mapping formats, the max mode alias and the 5h rate-limit reason ([#1045](https://github.com/StartupBros-com/hov-router/issues/1045))
* **api:** GET /api/cache-parity no longer reports the removed Codex levers. policy and driftReport.declaredDefaults drop cacheKeySessionPercent, cacheKeyContinuityPercent, cacheKeyPrefixShardPercent, codexSettleMs, pacingBypassPercent, explicitBreakpointPercent, explicitBreakpointSuppressedScopes, turnStatePercent, turnStateObserveOnly and webSocketPercent, and backendCapability drops explicitBreakpoint. GET /api/debug/cache-pacing drops codex_settle_ms.
* **api:** the alert routes moved from /api/insights/alerts to /api/alerts (GET and POST /api/alerts, GET /api/alerts/config, POST /api/alerts/acknowledge-all, POST /api/alerts/<id>, GET /api/alerts/stream and POST /api/alerts/stream/token), and GET /api/insights/cache-parity moved to GET /api/cache-parity. The old paths answer 410 Gone naming the new ones. An nginx config that matches insights/alerts in its event-stream location needs the new path.
* **alerts:** the anomaly alert sweep is removed. ALERT_ANOMALY_ENABLED, ALERT_ANOMALY_INTERVAL_MINUTES, ALERT_ANOMALY_BASELINE_WINDOW_MINUTES, ALERT_ANOMALY_LOOP_MIN_REQUESTS and the alert_anomaly_* config keys are ignored, and the alert settings returned by GET /api/insights/alerts/config and POST /api/insights/alerts no longer include anomalyEnabled, anomalyIntervalMinutes, anomalyBaselineWindowMinutes or loopMinRequests.
* **dashboard:** the dashboard's Insights page is removed and its alert list moved to the new Alerts page. GET /api/insights/cache, /api/insights/context and /api/insights/anomalies answer 410 Gone; use GET /api/analytics?modelBreakdown=true for cache hit rates.
* **public-value:** serve the public subscription value feed as schema version 2 only ([#1007](https://github.com/StartupBros-com/hov-router/issues/1007))

### Features

* **dashboard:** replace the Insights page with an Alerts page ([#1015](https://github.com/StartupBros-com/hov-router/issues/1015)) ([c7ff0d7](https://github.com/StartupBros-com/hov-router/commit/c7ff0d75b78b5017164032d90d770a56c96a3e18))
* **public-value:** serve the public subscription value feed as schema version 2 only ([#1007](https://github.com/StartupBros-com/hov-router/issues/1007)) ([53a45a6](https://github.com/StartupBros-com/hov-router/commit/53a45a6e12ee9aa076860130a3175daae8731198))
* **public-value:** store each published account's plan and send it in the value feed ([#1008](https://github.com/StartupBros-com/hov-router/issues/1008)) ([d76ec51](https://github.com/StartupBros-com/hov-router/commit/d76ec51774a94be6fea1697274e7bf2974637622))


### Bug Fixes

* **codex:** serve the Codex CLI its own model catalog on /v1/models ([#1032](https://github.com/StartupBros-com/hov-router/issues/1032)) ([68aaddb](https://github.com/StartupBros-com/hov-router/commit/68aaddb34640b2efbaa397ebaf7fa688eb1412f0))
* **codex:** stop forwarding the Responses Lite header, and name rejected fields ([#1022](https://github.com/StartupBros-com/hov-router/issues/1022)) ([db71c92](https://github.com/StartupBros-com/hov-router/commit/db71c925ea00c5b0eeeb984160e855189108d075))
* **dashboard:** count only operator actions as needing attention on Accounts, and trim its controls ([#1023](https://github.com/StartupBros-com/hov-router/issues/1023)) ([4ce8cb5](https://github.com/StartupBros-com/hov-router/commit/4ce8cb56cbbcefa508c8d52cedf0586288b7346a)), refs [#1013](https://github.com/StartupBros-com/hov-router/issues/1013)
* **dashboard:** name a 402 as Payment required on Accounts and count it as needing attention ([#1029](https://github.com/StartupBros-com/hov-router/issues/1029)) ([b952515](https://github.com/StartupBros-com/hov-router/commit/b95251522b15e3b33eabb6b8a62c0dc277efc842)), refs [#1025](https://github.com/StartupBros-com/hov-router/issues/1025)
* **dashboard:** show Clear cooldown as the standard small outline button ([#1035](https://github.com/StartupBros-com/hov-router/issues/1035)) ([c468753](https://github.com/StartupBros-com/hov-router/commit/c46875358855a56128960de84f28c6a7b70d93f9)), refs [#890](https://github.com/StartupBros-com/hov-router/issues/890)
* **database:** run the requests list, usage-window list and cache-health state reads off the main thread ([#1038](https://github.com/StartupBros-com/hov-router/issues/1038)) ([0844352](https://github.com/StartupBros-com/hov-router/commit/084435293ebf678ee26be552bd497680b516c0bd)), refs [#1013](https://github.com/StartupBros-com/hov-router/issues/1013)
* **http-api:** keep the accounts page answering when the database reader is slow ([#1019](https://github.com/StartupBros-com/hov-router/issues/1019)) ([5adaf09](https://github.com/StartupBros-com/hov-router/commit/5adaf09e16c5e2a482cd6a59e2902092e662bccc)), refs [#1013](https://github.com/StartupBros-com/hov-router/issues/1013)
* **http-api:** keep the public value feed up when the reader is slow ([#1010](https://github.com/StartupBros-com/hov-router/issues/1010)) ([fcc2c09](https://github.com/StartupBros-com/hov-router/commit/fcc2c092bb2ea31ac433d2ca12b13d63d2cdcd9c))
* **http-api:** log slow public value feed builds at warn so production records them ([#1021](https://github.com/StartupBros-com/hov-router/issues/1021)) ([aa3a407](https://github.com/StartupBros-com/hov-router/commit/aa3a4073a23202eec66016465b8c4454c88f50ab))
* **public-value:** rebuild the feed ahead of expiry so requests never wait ([#994](https://github.com/StartupBros-com/hov-router/issues/994)) ([3191e2f](https://github.com/StartupBros-com/hov-router/commit/3191e2fd2b8a249c28630f49a3bdd99867853e7c)), refs [#993](https://github.com/StartupBros-com/hov-router/issues/993)
* remove obsolete automation and routing restrictions ([#1017](https://github.com/StartupBros-com/hov-router/issues/1017)) ([7f6e093](https://github.com/StartupBros-com/hov-router/commit/7f6e093c6fd47a5652839259820cd8d6bf96905c)), refs [#1014](https://github.com/StartupBros-com/hov-router/issues/1014)
* **responses:** keep a tool output given as content parts ([#1026](https://github.com/StartupBros-com/hov-router/issues/1026)) ([28d70bc](https://github.com/StartupBros-com/hov-router/commit/28d70bc902a205f51a00e3d20e47d08fdfc1ba44))


### Improvements

* **alerts:** remove the dormant anomaly alert sweep ([#1024](https://github.com/StartupBros-com/hov-router/issues/1024)) ([c1af265](https://github.com/StartupBros-com/hov-router/commit/c1af265eaaaec16f226d0349df1bdb4fd38d06f1))
* **api:** move the alert and cache-parity routes off /api/insights ([#1027](https://github.com/StartupBros-com/hov-router/issues/1027)) ([8b037e2](https://github.com/StartupBros-com/hov-router/commit/8b037e22199b805a8b3474ff7e0e8efb5840201a))
* **api:** remove the fixed Codex lever fields from cache parity ([#1037](https://github.com/StartupBros-com/hov-router/issues/1037)) ([040ac86](https://github.com/StartupBros-com/hov-router/commit/040ac86107cf7a7beff2e6884ea8e3b128740347))
* **database:** name main-thread reads and require a lane for off-thread ones ([#1044](https://github.com/StartupBros-com/hov-router/issues/1044)) ([e73b583](https://github.com/StartupBros-com/hov-router/commit/e73b5837ac5d806ad682554160f695728e62ea5b)), refs [#1042](https://github.com/StartupBros-com/hov-router/issues/1042)
* remove legacy headers, the muse-spark route and pre-6.0 upgrade readers ([#1051](https://github.com/StartupBros-com/hov-router/issues/1051)) ([643d8d6](https://github.com/StartupBros-com/hov-router/commit/643d8d693ef6304667f35334ba0a7f9a9f5e16ed))
* remove legacy readers and dead code that nothing calls ([#1050](https://github.com/StartupBros-com/hov-router/issues/1050)) ([734594a](https://github.com/StartupBros-com/hov-router/commit/734594a109513a383dd112f1c3e74388b953914e))
* remove upgrade leftovers that nothing reads ([#1043](https://github.com/StartupBros-com/hov-router/issues/1043)) ([e47cfd4](https://github.com/StartupBros-com/hov-router/commit/e47cfd4305658641df6a91df6a7e301cd6f43abd))
* retire legacy model-mapping formats, the max mode alias and the 5h rate-limit reason ([#1045](https://github.com/StartupBros-com/hov-router/issues/1045)) ([5cbe074](https://github.com/StartupBros-com/hov-router/commit/5cbe07409f40d86578c85934532f41ab00cddea9))


### Performance Improvements

* **database:** read the startup usage-window scans on the bulk lane ([#1046](https://github.com/StartupBros-com/hov-router/issues/1046)) ([09b6000](https://github.com/StartupBros-com/hov-router/commit/09b600037e790461f9ed06f2f2a9835241a34420))
* **database:** run the two background usage_windows scans on the bulk reader ([#1003](https://github.com/StartupBros-com/hov-router/issues/1003)) ([2674d45](https://github.com/StartupBros-com/hov-router/commit/2674d456a48f4d0975b021c08745a1e06de79191)), refs [#991](https://github.com/StartupBros-com/hov-router/issues/991)

## [6.4.0](https://github.com/StartupBros-com/hov-router/compare/v6.3.0...v6.4.0) (2026-11-22)


### Features

* **dashboard:** Route Lanes page to edit /model lanes live ([#975](https://github.com/StartupBros-com/hov-router/issues/975)) ([5267d72](https://github.com/StartupBros-com/hov-router/commit/5267d72eb592e44624bde1dbdc986c42f75ff43a)), refs [#971](https://github.com/StartupBros-com/hov-router/issues/971)
* **proxy:** title /model picker rows with the served model alone ([#979](https://github.com/StartupBros-com/hov-router/issues/979)) ([2e9cf9f](https://github.com/StartupBros-com/hov-router/commit/2e9cf9f2cfb05b1860d8b6d7573f63a426ab9c06)), refs [#978](https://github.com/StartupBros-com/hov-router/issues/978)
* **route-profiles:** store route lanes in the database and edit them live through the API ([#973](https://github.com/StartupBros-com/hov-router/issues/973)) ([6437124](https://github.com/StartupBros-com/hov-router/commit/64371248f2fc74c77fa31eac343fb93461624ea9)), refs [#971](https://github.com/StartupBros-com/hov-router/issues/971)


### Bug Fixes

* **logging:** put values in log messages instead of printf placeholders ([#987](https://github.com/StartupBros-com/hov-router/issues/987)) ([51597b0](https://github.com/StartupBros-com/hov-router/commit/51597b057ef63b90cb451da5b8399964e0765989))
* **pricing:** price Claude Mythos 5.2 at Fable 5.2's list rates ([#982](https://github.com/StartupBros-com/hov-router/issues/982)) ([e64adc9](https://github.com/StartupBros-com/hov-router/commit/e64adc9108bf509305ddcfad2c48e7ff0e0b07c7))


### Security

* drop the client's x-api-key on OpenAI-compatible upstreams ([1688672](https://github.com/StartupBros-com/hov-router/commit/1688672780a6ad58a5c079286fc3e55978680fff))
* keep authentication exemptions on the API routes they name ([#980](https://github.com/StartupBros-com/hov-router/issues/980)) ([a27681d](https://github.com/StartupBros-com/hov-router/commit/a27681d468f98dd7004be8ec17c3abcae20f972e))
* refuse a header pin whose provider the request excludes ([1688672](https://github.com/StartupBros-com/hov-router/commit/1688672780a6ad58a5c079286fc3e55978680fff))
* return health entries, not account rows, on the re-auth route ([1688672](https://github.com/StartupBros-com/hov-router/commit/1688672780a6ad58a5c079286fc3e55978680fff))

## [6.3.0](https://github.com/StartupBros-com/hov-router/compare/v6.2.2...v6.3.0) (2026-11-22)


### Features

* **deploy:** a refused deploy names the session and checkout holding the lock ([#952](https://github.com/StartupBros-com/hov-router/issues/952)) ([a33f1ef](https://github.com/StartupBros-com/hov-router/commit/a33f1efc6bbe85d337c2d2fa41c71d4d8efd60f4))
* record limit points used and mid-window counter resets per usage window ([#958](https://github.com/StartupBros-com/hov-router/issues/958)) ([fe11913](https://github.com/StartupBros-com/hov-router/commit/fe119138bdde2b7ea509dd7c9c8e56f7fe0f6a03)), refs [#957](https://github.com/StartupBros-com/hov-router/issues/957)
* **route-profiles:** let an account-pinned route profile name the Mythos family ([#956](https://github.com/StartupBros-com/hov-router/issues/956)) ([0774c21](https://github.com/StartupBros-com/hov-router/commit/0774c216243c73eff300ad7fca183b9b004bd18c)), refs [#954](https://github.com/StartupBros-com/hov-router/issues/954)
* **route-profiles:** let an exact profile name a model family instead of a version ([#955](https://github.com/StartupBros-com/hov-router/issues/955)) ([f00934e](https://github.com/StartupBros-com/hov-router/commit/f00934e8d74b95c39ab240db983f0ccd10903bbe)), refs [#954](https://github.com/StartupBros-com/hov-router/issues/954)
* **route-profiles:** load route profiles from a file at backend start so edits deploy without a full restart ([#962](https://github.com/StartupBros-com/hov-router/issues/962)) ([e9e3801](https://github.com/StartupBros-com/hov-router/commit/e9e3801b45d4b0409d20cd381c8cdeca6f6fd467)), refs [#960](https://github.com/StartupBros-com/hov-router/issues/960) [#954](https://github.com/StartupBros-com/hov-router/issues/954)


### Bug Fixes

* **database:** count unattributed scanner events without a full report ([#926](https://github.com/StartupBros-com/hov-router/issues/926)) ([e657667](https://github.com/StartupBros-com/hov-router/commit/e6576671ac9dd99c6bbfcbf96d127634f7451c8e))
* **deploy:** name the Bun to put on PATH when the toolchain check refuses ([#942](https://github.com/StartupBros-com/hov-router/issues/942)) ([649433d](https://github.com/StartupBros-com/hov-router/commit/649433dbff71d1d75df0238e6f3c4c1d0349fdc8))
* show Anthropic refused while the usage check is refused, and alert recovery from it ([#943](https://github.com/StartupBros-com/hov-router/issues/943)) ([3892f18](https://github.com/StartupBros-com/hov-router/commit/3892f180c6ae876124a20cf7e5d31f5056990cea)), refs [#941](https://github.com/StartupBros-com/hov-router/issues/941)


### Performance Improvements

* **database:** a reader lane holds new workers while a timed-out one is still running ([#968](https://github.com/StartupBros-com/hov-router/issues/968)) ([f41d3f4](https://github.com/StartupBros-com/hov-router/commit/f41d3f4b36dcb3f1a87fc51d5bef2fe04c05975d))
* **database:** reads never move to the main thread; a faulting reader cools down and recovers ([#963](https://github.com/StartupBros-com/hov-router/issues/963)) ([a3050ec](https://github.com/StartupBros-com/hov-router/commit/a3050ecee2c18e7c47c58c0d2e4d3b3ee73b2de5))

## [6.2.2](https://github.com/StartupBros-com/hov-router/compare/v6.2.1...v6.2.2) (2026-11-21)


### Bug Fixes

* **dashboard:** say "No account served it" instead of "Unauthenticated" in Recent Errors ([#936](https://github.com/StartupBros-com/hov-router/issues/936)) ([d63f06d](https://github.com/StartupBros-com/hov-router/commit/d63f06d9f293dac08cf585e99d941d7402752f4c))
* match AWS profile names literally and stop the GHCR link check backtracking ([#929](https://github.com/StartupBros-com/hov-router/issues/929)) ([34100e0](https://github.com/StartupBros-com/hov-router/commit/34100e075bf2b5e1bcd68aa9f0bd2d0093edddbc)), refs [#928](https://github.com/StartupBros-com/hov-router/issues/928)
* **proxy:** tell clients to stop retrying a pinned route spent until a far reset ([#934](https://github.com/StartupBros-com/hov-router/issues/934)) ([92b8bb7](https://github.com/StartupBros-com/hov-router/commit/92b8bb761f0dc7a05c54a0ce907d83eb502e46b8)), refs [#627](https://github.com/StartupBros-com/hov-router/issues/627)

## [6.2.1](https://github.com/StartupBros-com/hov-router/compare/v6.2.0...v6.2.1) (2026-11-21)


### Bug Fixes

* **dashboard:** drop a stale Provider warning once its reset has passed ([#914](https://github.com/StartupBros-com/hov-router/issues/914)) ([79f2222](https://github.com/StartupBros-com/hov-router/commit/79f2222fccb66caac044b9d5b870c291a7c3f9c6))
* **dashboard:** finish the Recent Errors copy corrections the code check called for ([#925](https://github.com/StartupBros-com/hov-router/issues/925)) ([c692744](https://github.com/StartupBros-com/hov-router/commit/c6927441ff9c8d7d102d677d8a583633124180d4)), refs [#918](https://github.com/StartupBros-com/hov-router/issues/918)
* **dashboard:** give Recent Errors and Routing attempts plain titles for router codes ([#922](https://github.com/StartupBros-com/hov-router/issues/922)) ([435217b](https://github.com/StartupBros-com/hov-router/commit/435217b3d20e2453c35ad7a1fe6fdadde03c0f6f)), refs [#918](https://github.com/StartupBros-com/hov-router/issues/918)
* **dashboard:** show Near weekly limit from the usage poll, not a stale header ([#920](https://github.com/StartupBros-com/hov-router/issues/920)) ([a5450e9](https://github.com/StartupBros-com/hov-router/commit/a5450e9af07c9edac545525db1d1310a71f72e27)), refs [#917](https://github.com/StartupBros-com/hov-router/issues/917)
* **proxy:** stop retrying a windowless 429 on the other subscription accounts ([#919](https://github.com/StartupBros-com/hov-router/issues/919)) ([ed8b005](https://github.com/StartupBros-com/hov-router/commit/ed8b0055e4a61a282522f27315f7f0de59001ff0)), refs [#916](https://github.com/StartupBros-com/hov-router/issues/916)

## [6.2.0](https://github.com/StartupBros/hov-router/compare/v6.1.0...v6.2.0) (2026-11-20)


### Features

* alert when Anthropic refuses an account's organization, and when it accepts it again ([#878](https://github.com/StartupBros/hov-router/issues/878)) ([605ca64](https://github.com/StartupBros/hov-router/commit/605ca64c3bdd6b98f62092cda023fdca2f359f22)), refs [#877](https://github.com/StartupBros/hov-router/issues/877)
* **dashboard:** put Agents, API Keys, Combos and Settings on the UI kit ([#852](https://github.com/StartupBros/hov-router/issues/852)) ([c0726c7](https://github.com/StartupBros/hov-router/commit/c0726c757c45eaeadb6b38a7bd19aaf72e52afab)), refs [#850](https://github.com/StartupBros/hov-router/issues/850)
* show Claude extra usage and hold logins off it with the switch on ([#879](https://github.com/StartupBros/hov-router/issues/879)) ([4463907](https://github.com/StartupBros/hov-router/commit/446390748ba63c7f56b230ed5d2ed4ede2e5d9fb)), refs [#876](https://github.com/StartupBros/hov-router/issues/876)


### Bug Fixes

* **accounts:** show the last stored Claude usage while the live reading is missing ([#900](https://github.com/StartupBros/hov-router/issues/900)) ([fd7b994](https://github.com/StartupBros/hov-router/commit/fd7b99429b9c482a24d987a46a9605cc33918499)), refs [#872](https://github.com/StartupBros/hov-router/issues/872)
* **dashboard:** clear the display leftovers from the UI kit PRs ([#855](https://github.com/StartupBros/hov-router/issues/855)) ([ec18a47](https://github.com/StartupBros/hov-router/commit/ec18a47e1faa70803c9a8965e4b0a9e3c576a5aa)), refs [#853](https://github.com/StartupBros/hov-router/issues/853)
* **dashboard:** draw light-mode text in the foreground colour instead of orange ([#902](https://github.com/StartupBros/hov-router/issues/902)) ([c3d7999](https://github.com/StartupBros/hov-router/commit/c3d79994ea4a404fc5fb19936ec44e8102a33648)), refs [#700](https://github.com/StartupBros/hov-router/issues/700)
* **dashboard:** draw text on the orange fills in black ([#860](https://github.com/StartupBros/hov-router/issues/860)) ([4cd7dbb](https://github.com/StartupBros/hov-router/commit/4cd7dbb777247ae6d1cfd179b2a48aec6e435968)), refs [#853](https://github.com/StartupBros/hov-router/issues/853)
* **dashboard:** filter the Requests date range by the exact local times it shows ([#847](https://github.com/StartupBros/hov-router/issues/847)) ([a6e2594](https://github.com/StartupBros/hov-router/commit/a6e25945ae4eab62d4513a4fc42d0d63fcfeebdc))
* **dashboard:** keep charts, labels and tables readable on phones and tablets ([#873](https://github.com/StartupBros/hov-router/issues/873)) ([d535f22](https://github.com/StartupBros/hov-router/commit/d535f22d9e78608a553e70a6a5489a720b5199cf))
* **dashboard:** keep every Accounts row action in one place ([#896](https://github.com/StartupBros/hov-router/issues/896)) ([9b882c6](https://github.com/StartupBros/hov-router/commit/9b882c61f0fb3ed6b0fb2b1653a633a769190d89))
* **dashboard:** label the Combos add-slot fields, reorder combo members by keyboard, and unnest the agent tool checkboxes ([#901](https://github.com/StartupBros/hov-router/issues/901)) ([a73a360](https://github.com/StartupBros/hov-router/commit/a73a3603d3f6c82b088f8ba3470ebdd2a68bbe37))
* **dashboard:** refresh usage from the Accounts row and keep Clear cooldown beside its status ([#892](https://github.com/StartupBros/hov-router/issues/892)) ([1bfcb34](https://github.com/StartupBros/hov-router/commit/1bfcb34a3d6fab2abe8ed618f269be6485186d21)), refs [#890](https://github.com/StartupBros/hov-router/issues/890)
* **dashboard:** say a spent model family once, on the Accounts status line ([#897](https://github.com/StartupBros/hov-router/issues/897)) ([0ca34cd](https://github.com/StartupBros/hov-router/commit/0ca34cd58066c1974634a2d3e44148f0b333109a))
* **dashboard:** say a spent window once on the Accounts row ([#887](https://github.com/StartupBros/hov-router/issues/887)) ([1724ce2](https://github.com/StartupBros/hov-router/commit/1724ce29ccb3cad0e8567405b91125d184b7f40f))
* **dashboard:** show extra usage on an Accounts row only when it reads on ([#883](https://github.com/StartupBros/hov-router/issues/883)) ([5d5239b](https://github.com/StartupBros/hov-router/commit/5d5239b4e572a8744da96f0c3357c358aaf19eaf)), refs [#876](https://github.com/StartupBros/hov-router/issues/876)
* **dashboard:** show stored payloads for failed requests and keep chart tooltips on narrow screens ([#863](https://github.com/StartupBros/hov-router/issues/863)) ([15a2209](https://github.com/StartupBros/hov-router/commit/15a2209b14d80ad4082daff7a00c7957ea839302)), refs [#858](https://github.com/StartupBros/hov-router/issues/858)
* name an Anthropic org refusal on the account card and stop usage checks restarting the usage lockout ([#871](https://github.com/StartupBros/hov-router/issues/871)) ([a977510](https://github.com/StartupBros/hov-router/commit/a97751054f819afa47f19697d724ab03f471d217))
* **pricing:** value GPT-6.2 Astra and Sol usage ([4c6dfed](https://github.com/StartupBros/hov-router/commit/4c6dfed026262ba995e081fa604ee08d87637245)), refs [#884](https://github.com/StartupBros/hov-router/issues/884)
* **pricing:** value GPT-6.2 Astra and Sol usage ([#885](https://github.com/StartupBros/hov-router/issues/885)) ([4c6dfed](https://github.com/StartupBros/hov-router/commit/4c6dfed026262ba995e081fa604ee08d87637245))
* read the runner's millisecond clock from bash, not uutils date ([#881](https://github.com/StartupBros/hov-router/issues/881)) ([7d49d16](https://github.com/StartupBros/hov-router/commit/7d49d1650bc00cc9b227f9216564b35783ed3d00)), refs [#880](https://github.com/StartupBros/hov-router/issues/880)
* refresh Accounts token marks, routing notices and model lists without a reload ([#868](https://github.com/StartupBros/hov-router/issues/868)) ([ebe2535](https://github.com/StartupBros/hov-router/commit/ebe25357c533bbf8f9bcafc3f1e3ae80048ec3ab)), refs [#866](https://github.com/StartupBros/hov-router/issues/866)
* the runner no longer blocks its next start after a lost stop, or waits on a helper for good ([#865](https://github.com/StartupBros/hov-router/issues/865)) ([451917f](https://github.com/StartupBros/hov-router/commit/451917f536d73ce4179f1d09f867265712fc5bec)), refs [#859](https://github.com/StartupBros/hov-router/issues/859) [#861](https://github.com/StartupBros/hov-router/issues/861)

## [6.1.0](https://github.com/StartupBros/hov-router/compare/v6.0.0...v6.1.0) (2026-11-16)


### Features

* **dashboard:** forecast each Overview pool as a runway, split by provider ([#845](https://github.com/StartupBros/hov-router/issues/845)) ([17f53d7](https://github.com/StartupBros/hov-router/commit/17f53d77a28bfbe9923fcc5d0ed28b70094fb417)), refs [#842](https://github.com/StartupBros/hov-router/issues/842) [#823](https://github.com/StartupBros/hov-router/issues/823)

## [6.0.0](https://github.com/StartupBros/hov-router/compare/v5.1.0...v6.0.0) (2026-11-15)


### ⚠ BREAKING CHANGES

* the Auto quality lane is removed. Requests for claude-bccf-quality-* models fail with 400 quality_route_retired, /v1/quality-routing/* answers 410 Gone, and --quality-routing-* commands exit 2. Move clients to a stock model or a route profile before upgrading; see docs/hov-router-migration.md.

### Features

* **dashboard:** page header and shared loading, error and empty states on every page ([#831](https://github.com/StartupBros/hov-router/issues/831)) ([772a576](https://github.com/StartupBros/hov-router/commit/772a576d55320e06a018a97111bf660da3856cf1)), refs [#830](https://github.com/StartupBros/hov-router/issues/830) [#823](https://github.com/StartupBros/hov-router/issues/823)
* **dashboard:** stat tiles, chart colour tokens and neutral pool bars on Overview, Analytics and Insights ([#836](https://github.com/StartupBros/hov-router/issues/836)) ([48f5e7e](https://github.com/StartupBros/hov-router/commit/48f5e7e1b92136efbf19df26e63ad8007a97fcc6)), refs [#835](https://github.com/StartupBros/hov-router/issues/835) [#823](https://github.com/StartupBros/hov-router/issues/823)
* **dashboard:** status pills, labelled filter chips, one timestamp format and 44 px controls on Requests and Logs ([#834](https://github.com/StartupBros/hov-router/issues/834)) ([0680d4f](https://github.com/StartupBros/hov-router/commit/0680d4f5152e1d075dcc7e5175725c3a15cb089f)), refs [#833](https://github.com/StartupBros/hov-router/issues/833) [#823](https://github.com/StartupBros/hov-router/issues/823)
* **dashboard:** status pills, state blocks, touch sizes and shared reset times on Accounts ([#829](https://github.com/StartupBros/hov-router/issues/829)) ([8b59b26](https://github.com/StartupBros/hov-router/commit/8b59b26a59d37b1278cc58d3ca5373eb2bcb83af)), refs [#823](https://github.com/StartupBros/hov-router/issues/823) [#821](https://github.com/StartupBros/hov-router/issues/821)
* **dashboard:** steer load from the Accounts page with pace ticks, groups and provider marks ([#822](https://github.com/StartupBros/hov-router/issues/822)) ([386e021](https://github.com/StartupBros/hov-router/commit/386e021a0cb60221bd0b0a3ca576972dd64018cf)), refs [#821](https://github.com/StartupBros/hov-router/issues/821) [#766](https://github.com/StartupBros/hov-router/issues/766)
* remove the Auto quality lane ([b7ab849](https://github.com/StartupBros/hov-router/commit/b7ab849db8393763ffe794934fdd1725b9d1da01))


### Bug Fixes

* **dashboard:** list accounts in routing order and stop inventing quota rows ([#819](https://github.com/StartupBros/hov-router/issues/819)) ([9aeb7a5](https://github.com/StartupBros/hov-router/commit/9aeb7a53261f76f2b7005691af47a4a796fbf2ba)), refs [#808](https://github.com/StartupBros/hov-router/issues/808) [#766](https://github.com/StartupBros/hov-router/issues/766)
* **dashboard:** replace defensive account status copy ([#815](https://github.com/StartupBros/hov-router/issues/815)) ([6a2cee0](https://github.com/StartupBros/hov-router/commit/6a2cee0fd3c16396586751e3d784f51db97f2f6a)), refs [#808](https://github.com/StartupBros/hov-router/issues/808) [#766](https://github.com/StartupBros/hov-router/issues/766)
* keep serving and starting when the disk is full ([#837](https://github.com/StartupBros/hov-router/issues/837)) ([e43c894](https://github.com/StartupBros/hov-router/commit/e43c8941304dc0feecb4d3d01baef4eaafc62db0))
* **logger:** count log lines lost in flight when the log file write fails ([#838](https://github.com/StartupBros/hov-router/issues/838)) ([40e2ae6](https://github.com/StartupBros/hov-router/commit/40e2ae62c476cc99f997ad5dc72a42f116ce1d41)), refs [#827](https://github.com/StartupBros/hov-router/issues/827)
* **runner:** keep a stop that lands mid-start from holding every later start ([#840](https://github.com/StartupBros/hov-router/issues/840)) ([67820d9](https://github.com/StartupBros/hov-router/commit/67820d9b2419cf079ef7600abce7f50509d30923)), refs [#827](https://github.com/StartupBros/hov-router/issues/827)
* **runner:** keep restarting the stack when the disk is full ([#839](https://github.com/StartupBros/hov-router/issues/839)) ([1a0cd61](https://github.com/StartupBros/hov-router/commit/1a0cd6137d70f0442c58ad3125cff1fe1f06d5f8))
* **usage:** record xAI requests as plan billing, from one per-provider default ([#828](https://github.com/StartupBros/hov-router/issues/828)) ([5471334](https://github.com/StartupBros/hov-router/commit/5471334ade6ea80769853c4d4850bda11c0a1285))


### Security

* warn at startup when listening beyond loopback with no API key ([#826](https://github.com/StartupBros/hov-router/issues/826)) ([7535ddc](https://github.com/StartupBros/hov-router/commit/7535ddc4515ead7cf81a590214f6733be95cc468))


### Improvements

* **proxy:** remove the dead Auto catalog-evidence code ([#841](https://github.com/StartupBros/hov-router/issues/841)) ([d1c5944](https://github.com/StartupBros/hov-router/commit/d1c5944747d1bf2f56151c0a63617e17c3337b0c)), refs [#824](https://github.com/StartupBros/hov-router/issues/824)

## [5.1.0](https://github.com/StartupBros/hov-router/compare/v5.0.1...v5.1.0) (2026-11-14)


### Features

* **dashboard:** expand account details inline with tabs ([#806](https://github.com/StartupBros/hov-router/issues/806)) ([c0970ca](https://github.com/StartupBros/hov-router/commit/c0970cadd703025bccd9fdf1b379e3cbc04b1307)), refs [#766](https://github.com/StartupBros/hov-router/issues/766)
* **dashboard:** make Accounts scan-first and responsive ([#767](https://github.com/StartupBros/hov-router/issues/767)) ([58ce8fe](https://github.com/StartupBros/hov-router/commit/58ce8fee4adef7e42fab13907a383229cf1ee428)), refs [#766](https://github.com/StartupBros/hov-router/issues/766)
* **dashboard:** simplify account comparison and quota hierarchy ([#805](https://github.com/StartupBros/hov-router/issues/805)) ([02e45b1](https://github.com/StartupBros/hov-router/commit/02e45b1cd6bb308a01197e25569a7cdd49b186bf))
* **dashboard:** stack account quotas and add reset-aware sorting ([#802](https://github.com/StartupBros/hov-router/issues/802)) ([d0d52e2](https://github.com/StartupBros/hov-router/commit/d0d52e23ca52d358d44cfe770937291f3b01be15))


### Bug Fixes

* **dashboard:** align account status, usage and action feedback ([#810](https://github.com/StartupBros/hov-router/issues/810)) ([ab9d505](https://github.com/StartupBros/hov-router/commit/ab9d50591516f584c4ed58a329e64ace3fc45e5a))
* **dashboard:** clarify account usage and control labels ([#807](https://github.com/StartupBros/hov-router/issues/807)) ([32c1a79](https://github.com/StartupBros/hov-router/commit/32c1a79715a4fb6e584cb3ebb19cc9840185e557)), refs [#766](https://github.com/StartupBros/hov-router/issues/766)
* **dashboard:** restore account status colors and icons ([#811](https://github.com/StartupBros/hov-router/issues/811)) ([949e17f](https://github.com/StartupBros/hov-router/commit/949e17fbe92f89c765513448a8aac3e77f89b9e7)), refs [#808](https://github.com/StartupBros/hov-router/issues/808) [#766](https://github.com/StartupBros/hov-router/issues/766)
* **external-usage:** skip Codex sessions that ran through the router ([#804](https://github.com/StartupBros/hov-router/issues/804)) ([f96efb5](https://github.com/StartupBros/hov-router/commit/f96efb5ce66ec661d13016484be63744f4a69507))
* **usage:** keep one writer for a request's token counts ([#803](https://github.com/StartupBros/hov-router/issues/803)) ([900eb55](https://github.com/StartupBros/hov-router/commit/900eb55213093316147b7d7d4fb3e4c4d7ad7f87))

## [5.0.1](https://github.com/StartupBros/hov-router/compare/v5.0.0...v5.0.1) (2026-11-11)


### Bug Fixes

* **codex:** pause an account whose token refresh OpenAI refuses ([#795](https://github.com/StartupBros/hov-router/issues/795)) ([b469b65](https://github.com/StartupBros/hov-router/commit/b469b65533107fa5ab94cde3fbd744af2b1059ea))


### Improvements

* drop the startup warning for retired Codex settings after 5.0.0 ([#792](https://github.com/StartupBros/hov-router/issues/792)) ([0c1d86c](https://github.com/StartupBros/hov-router/commit/0c1d86cfc641dd8e6d8f731d4bbfec24c5839026)), refs [#749](https://github.com/StartupBros/hov-router/issues/749)

## [5.0.0](https://github.com/StartupBros/hov-router/compare/v4.0.0...v5.0.0) (2026-11-10)


### ⚠ BREAKING CHANGES

* `POST /api/accounts/:id/auto-refresh`, `POST /api/accounts/:id/model-fallbacks`, `GET /api/system/info` and `GET /api/workspaces` answer 410 Gone. Account API responses no longer include `autoRefreshEnabled`. Send fallbacks as arrays to `POST /api/accounts/:id/model-mappings`, and read workspaces from `GET /api/agents`.
* remove the Default Agent Model setting ([#743](https://github.com/StartupBros/hov-router/issues/743))

### Features

* alert on model catalogue gaps and fix the Sonnet 5.5 cache-read rate ([#778](https://github.com/StartupBros/hov-router/issues/778)) ([04b2cfb](https://github.com/StartupBros/hov-router/commit/04b2cfbd1af96b9d7a1f9ced5e72c156fefe30c9))
* register Claude Fable 5.2 and route the fable family to it ([#771](https://github.com/StartupBros/hov-router/issues/771)) ([d9bb16c](https://github.com/StartupBros/hov-router/commit/d9bb16c4e684b8668df96e63820fa63e865d36c9))


### Bug Fixes

* answer 410 for the removed cache-diagnosis route and list every ignored 5.0.0 setting ([#790](https://github.com/StartupBros/hov-router/issues/790)) ([2fe372d](https://github.com/StartupBros/hov-router/commit/2fe372dca6e26f0706255f575bc1970284a82649)), refs [#788](https://github.com/StartupBros/hov-router/issues/788)
* **codex:** delete Codex trace files past a retention window ([#750](https://github.com/StartupBros/hov-router/issues/750)) ([6742e36](https://github.com/StartupBros/hov-router/commit/6742e369a451cd4781aa10fdd8f555665e034172))
* correct docs and CLI output that cite commands, flags and routes that do not exist ([#741](https://github.com/StartupBros/hov-router/issues/741)) ([42e471f](https://github.com/StartupBros/hov-router/commit/42e471f9bd02f88f5adcc06be0b687bcf99e7fa7))
* **dashboard:** show session-id attributions as sessions, not agents ([#742](https://github.com/StartupBros/hov-router/issues/742)) ([f274365](https://github.com/StartupBros/hov-router/commit/f274365da3be6312cb737a6a754c33a22ee24b20))
* **deploy:** continue a backend handoff the server accepted without replying ([#744](https://github.com/StartupBros/hov-router/issues/744)) ([e890326](https://github.com/StartupBros/hov-router/commit/e890326f2dfe88b6c88501a8fa208308509a1fda)), refs [#743](https://github.com/StartupBros/hov-router/issues/743)
* **deploy:** start a backend handoff only after the deploy acknowledges the prepared reply ([#746](https://github.com/StartupBros/hov-router/issues/746)) ([16097e5](https://github.com/StartupBros/hov-router/commit/16097e55ae271e7c4042ecb8efbe74f3fc892247)), refs [#745](https://github.com/StartupBros/hov-router/issues/745)
* **docker:** give the container time to finish in-flight responses on stop ([#761](https://github.com/StartupBros/hov-router/issues/761)) ([f9b3b37](https://github.com/StartupBros/hov-router/commit/f9b3b37238e948a9682a2b74a5e47b10cb3c4ea6))
* let Use reset redeem any held banked reset, as the Codex CLI does ([#773](https://github.com/StartupBros/hov-router/issues/773)) ([73bf389](https://github.com/StartupBros/hov-router/commit/73bf3897f6e03a75af90ab8b185cb2e452e24d04)), refs [#772](https://github.com/StartupBros/hov-router/issues/772)
* price GPT-6 usage from the era floor and add gpt-6.1-terra ([#779](https://github.com/StartupBros/hov-router/issues/779)) ([afa76a8](https://github.com/StartupBros/hov-router/commit/afa76a8ff9c25785f1456005eb01b4c1a2e3491a))
* **proxy:** date a thinking turn's tokens per second from its block start ([#758](https://github.com/StartupBros/hov-router/issues/758)) ([a08864a](https://github.com/StartupBros/hov-router/commit/a08864ae8caad8035e150e8d74bce9ffd12d80bd))
* **proxy:** date tokens per second from when generation began ([#755](https://github.com/StartupBros/hov-router/issues/755)) ([cc80516](https://github.com/StartupBros/hov-router/commit/cc80516b09148f780da24d1587d9b505e2b3b533))
* **proxy:** prime cold catalog-role pools for inherited stock-model children ([#770](https://github.com/StartupBros/hov-router/issues/770)) ([7aa8b6d](https://github.com/StartupBros/hov-router/commit/7aa8b6d55f701e4ef36a68834b7b7a9c1d9814f0)), refs [#768](https://github.com/StartupBros/hov-router/issues/768)
* **proxy:** restore route-profile session bindings at startup ([#769](https://github.com/StartupBros/hov-router/issues/769)) ([650a671](https://github.com/StartupBros/hov-router/commit/650a6712812cd2b5559125521dd03d0b85b96a28)), refs [#768](https://github.com/StartupBros/hov-router/issues/768)
* **proxy:** stop flush-length windows and Codex reasoning from inflating tokens per second ([#760](https://github.com/StartupBros/hov-router/issues/760)) ([d992207](https://github.com/StartupBros/hov-router/commit/d99220729f9346a4fe1e955d583ec808dd380ea3)), refs [#643](https://github.com/StartupBros/hov-router/issues/643)
* record why a forwarded upstream request failed, and show its model ([#757](https://github.com/StartupBros/hov-router/issues/757)) ([d9e79a8](https://github.com/StartupBros/hov-router/commit/d9e79a8e47c4e4f4c1f8f51cd9bc4fc0e2c7577e))
* **runner:** reap an owned helper only when the stop signal reached it ([#765](https://github.com/StartupBros/hov-router/issues/765)) ([6eddaab](https://github.com/StartupBros/hov-router/commit/6eddaab2d4212af44123f233fb77a92d606efff7))
* show banked resets as a held count and Use reset, without OpenAI's applicable count ([#775](https://github.com/StartupBros/hov-router/issues/775)) ([7da6a9d](https://github.com/StartupBros/hov-router/commit/7da6a9dfacd8206761f2a8d3c39f84e34232d503)), refs [#772](https://github.com/StartupBros/hov-router/issues/772)
* wait for a just-created release draft before failing the coordinator readback ([#785](https://github.com/StartupBros/hov-router/issues/785)) ([9041a9a](https://github.com/StartupBros/hov-router/commit/9041a9ad519904f6a38da986ff4e10379cdbc78f)), refs [#784](https://github.com/StartupBros/hov-router/issues/784)


### Improvements

* **database:** delete the adapter's no-op transaction() ([#759](https://github.com/StartupBros/hov-router/issues/759)) ([884ecb8](https://github.com/StartupBros/hov-router/commit/884ecb827674626eb6c8ea71fb4dbcd78915d8a0))
* delete the Codex HTTP turn-state replay ([#736](https://github.com/StartupBros/hov-router/issues/736)) ([ae31d54](https://github.com/StartupBros/hov-router/commit/ae31d544829016bd1c87566b6266eda87a961202))
* drop the unused Codex cache parity floor ([#737](https://github.com/StartupBros/hov-router/issues/737)) ([4df7c76](https://github.com/StartupBros/hov-router/commit/4df7c7607139b14d3a5bd3ecb162f90f3bd18278))
* drop unused workspace deps and auto-refresh-named leftovers ([#748](https://github.com/StartupBros/hov-router/issues/748)) ([c4884bc](https://github.com/StartupBros/hov-router/commit/c4884bc84e879324a0292cb113c6a621b4074f8e))
* make Codex cache-key continuity always-on and retire dormant canaries ([#735](https://github.com/StartupBros/hov-router/issues/735)) ([3e4c8f2](https://github.com/StartupBros/hov-router/commit/3e4c8f2705bb7cf6ffa82e141cf2ddd23b4c4f00))
* remove dead code inherited from upstream ([#753](https://github.com/StartupBros/hov-router/issues/753)) ([be43006](https://github.com/StartupBros/hov-router/commit/be43006a34e140ec376ae817238d60501a1a14d2))
* remove dead inherited code with no callers ([#731](https://github.com/StartupBros/hov-router/issues/731)) ([efd3205](https://github.com/StartupBros/hov-router/commit/efd32050800997aedc8f59909bb437cab98c5ac6)), refs [#725](https://github.com/StartupBros/hov-router/issues/725)
* remove exported helpers nothing calls ([#739](https://github.com/StartupBros/hov-router/issues/739)) ([eabd4a5](https://github.com/StartupBros/hov-router/commit/eabd4a535d04afd793a0cb3f61f3399c18944db6))
* remove the Codex WebSocket transport ([#734](https://github.com/StartupBros/hov-router/issues/734)) ([cc4d49b](https://github.com/StartupBros/hov-router/commit/cc4d49bed8bbc4e0a729c9bc533a555901fef9fc)), refs [#730](https://github.com/StartupBros/hov-router/issues/730)
* remove the Default Agent Model setting ([#743](https://github.com/StartupBros/hov-router/issues/743)) ([8ab8636](https://github.com/StartupBros/hov-router/commit/8ab8636f8c37f3b3bc06e7c2c3383bbd1453ec30))
* remove the deprecated API endpoints and the autoRefreshEnabled field ([#789](https://github.com/StartupBros/hov-router/issues/789)) ([1b113ef](https://github.com/StartupBros/hov-router/commit/1b113ef559a74cda68a29bd3e3cfac8036238893)), refs [#788](https://github.com/StartupBros/hov-router/issues/788) [#749](https://github.com/StartupBros/hov-router/issues/749)
* remove the inert probe-backoff tie-break ([#733](https://github.com/StartupBros/hov-router/issues/733)) ([5f55cd5](https://github.com/StartupBros/hov-router/commit/5f55cd561dfcadf76dda762ed1ef56d9130cf2d7)), refs [#725](https://github.com/StartupBros/hov-router/issues/725)
* remove the orphaned Ollama transformer and more test-only helpers ([#740](https://github.com/StartupBros/hov-router/issues/740)) ([4bd34d2](https://github.com/StartupBros/hov-router/commit/4bd34d2679bcfb79cf180327c3626e9468b515ca))
* round-5 teardown cleanup (dead code, fictional docs, replay fold, classifyNoExecution) ([#764](https://github.com/StartupBros/hov-router/issues/764)) ([f7c328e](https://github.com/StartupBros/hov-router/commit/f7c328ee60e7b60821008384ed484850bdaeb1d9))


### Performance Improvements

* **database:** drop four requests indexes no live query uses ([#763](https://github.com/StartupBros/hov-router/issues/763)) ([600c761](https://github.com/StartupBros/hov-router/commit/600c76146568dd481d0fcb311c5e849c779db25f))
* **database:** drop three indexes that wider indexes already cover ([#751](https://github.com/StartupBros/hov-router/issues/751)) ([8c070ee](https://github.com/StartupBros/hov-router/commit/8c070ee7907004a50eb6e71756041964b6d1ad98))

## [4.0.0](https://github.com/StartupBros/hov-router/compare/v3.7.1...v4.0.0) (2026-11-05)


### ⚠ BREAKING CHANGES

* PostgreSQL support is removed. A `DATABASE_URL` starting with `postgres://` or `postgresql://` is refused at startup; v3.7.1 is the last release with PostgreSQL support. See "PostgreSQL support removed" in docs/hov-router-migration.md.

### Features

* **database:** name the database worker threads after their lanes ([#716](https://github.com/StartupBros/hov-router/issues/716)) ([db9da86](https://github.com/StartupBros/hov-router/commit/db9da86dad899bd0da8442ec414dbda070264568)), refs [#709](https://github.com/StartupBros/hov-router/issues/709) [#712](https://github.com/StartupBros/hov-router/issues/712)
* deliver member notices to a receiver as signed events ([#720](https://github.com/StartupBros/hov-router/issues/720)) ([8a0e571](https://github.com/StartupBros/hov-router/commit/8a0e571dd2450fb2400893273ec2466ef124505f)), refs [#691](https://github.com/StartupBros/hov-router/issues/691)
* deploy origin/main from any checkout and report the restart verdict in --check ([#727](https://github.com/StartupBros/hov-router/issues/727)) ([f137b5b](https://github.com/StartupBros/hov-router/commit/f137b5b86fcad8a6cb57c179c23144d22a0fcacd))
* **deploy:** overlap backend handoff so new requests skip the drain ([#612](https://github.com/StartupBros/hov-router/issues/612)) ([6b27a65](https://github.com/StartupBros/hov-router/commit/6b27a655d5be6b075a66cec847ba209fa789a1f3))
* drop PostgreSQL support; SQLite is the only database ([#723](https://github.com/StartupBros/hov-router/issues/723)) ([b6f4c8b](https://github.com/StartupBros/hov-router/commit/b6f4c8b4f0f0ef2bd83c5b0b6599b535cfb44d4b))
* **health:** report per-provider upstream reachability ([#704](https://github.com/StartupBros/hov-router/issues/704)) ([b61f781](https://github.com/StartupBros/hov-router/commit/b61f78104b65e23a2c3d7e479817604592a64a55))
* keep session-affinity pins across proxy restarts ([#661](https://github.com/StartupBros/hov-router/issues/661)) ([9193caf](https://github.com/StartupBros/hov-router/commit/9193caf7106683c0b5f8e21124fa2e0ba951f5e7)), refs [#516](https://github.com/StartupBros/hov-router/issues/516)
* post banked-reset member notices to a separate webhook ([#708](https://github.com/StartupBros/hov-router/issues/708)) ([55cbd09](https://github.com/StartupBros/hov-router/commit/55cbd09eed3481c4ae799abb3fce1f1160b2c75f))
* **proxy:** accept former route-profile ids as aliases ([#649](https://github.com/StartupBros/hov-router/issues/649)) ([e43c224](https://github.com/StartupBros/hov-router/commit/e43c224e2905f16eac1121f700d5c52ebb319346)), refs [#648](https://github.com/StartupBros/hov-router/issues/648)
* **proxy:** label /model picker rows with the model each route serves ([#617](https://github.com/StartupBros/hov-router/issues/617)) ([447f7dc](https://github.com/StartupBros/hov-router/commit/447f7dc7f864e0593baf6456befb88c793f800bd))
* **proxy:** let a Codex route pool follow a model line, not a catalog slot ([#635](https://github.com/StartupBros/hov-router/issues/635)) ([470b9db](https://github.com/StartupBros/hov-router/commit/470b9db977934d36e287d035568e35212cb47e43))
* **proxy:** let WebSearch helpers use the Anthropic subscription pool ([#646](https://github.com/StartupBros/hov-router/issues/646)) ([f36a730](https://github.com/StartupBros/hov-router/commit/f36a7308e788e884a0a157025579ce18c007b3e5)), refs [#644](https://github.com/StartupBros/hov-router/issues/644)
* **proxy:** opt-in subscription WebSearch helpers for exact route profiles ([#645](https://github.com/StartupBros/hov-router/issues/645)) ([767d5b4](https://github.com/StartupBros/hov-router/commit/767d5b4a597d8ce46f070c953a29507a14454ef4))
* **proxy:** record the serving process start in each routing summary ([#657](https://github.com/StartupBros/hov-router/issues/657)) ([6f2a6eb](https://github.com/StartupBros/hov-router/commit/6f2a6ebfaf9889d73486a9ca3bfbed26e66abc96))
* redeem banked resets from the dashboard ([#707](https://github.com/StartupBros/hov-router/issues/707)) ([26a62b8](https://github.com/StartupBros/hov-router/commit/26a62b892e845973c0f1f5a5b8040e2743bcc5d6)), refs [#691](https://github.com/StartupBros/hov-router/issues/691)
* show banked Codex resets on accounts and a fleet summary ([#697](https://github.com/StartupBros/hov-router/issues/697)) ([906ce60](https://github.com/StartupBros/hov-router/commit/906ce6075f383beb48415f73ab74a56b5633cf8e)), refs [#691](https://github.com/StartupBros/hov-router/issues/691) [#688](https://github.com/StartupBros/hov-router/issues/688)


### Bug Fixes

* **agents:** keep name and description when editing a CRLF agent file ([#706](https://github.com/StartupBros/hov-router/issues/706)) ([50e7e26](https://github.com/StartupBros/hov-router/commit/50e7e2649be89cc09b244f4b8bcd8d1217c0e321))
* **agents:** load agent files with CRLF line endings ([#705](https://github.com/StartupBros/hov-router/issues/705)) ([c391be3](https://github.com/StartupBros/hov-router/commit/c391be3c09d2a2b4b9a00906a8fccddc20ba1433))
* **cli:** open the database with the server's config under --serve ([#624](https://github.com/StartupBros/hov-router/issues/624)) ([6771aa5](https://github.com/StartupBros/hov-router/commit/6771aa5261987cd39aea4198021d869251c7ad7c))
* **dashboard:** accessibility, contrast and copy pass across every page ([#690](https://github.com/StartupBros/hov-router/issues/690)) ([cd3fa7b](https://github.com/StartupBros/hov-router/commit/cd3fa7b6e288dadca87a18a406076f111a166138))
* **dashboard:** close the remaining accessibility gaps from the UI pass ([#699](https://github.com/StartupBros/hov-router/issues/699)) ([5d26b67](https://github.com/StartupBros/hov-router/commit/5d26b670ba7e1151a277d3e6945a007b88e329b2))
* **dashboard:** explain banked resets in plain words ([#702](https://github.com/StartupBros/hov-router/issues/702)) ([b866d22](https://github.com/StartupBros/hov-router/commit/b866d22645f28711ccef4da1ca362e45fe3c4d5f)), refs [#691](https://github.com/StartupBros/hov-router/issues/691)
* **dashboard:** keep account names whole on phone-width cards ([#703](https://github.com/StartupBros/hov-router/issues/703)) ([b25c5cd](https://github.com/StartupBros/hov-router/commit/b25c5cd63cb835b698c6ab954173a7836025d5ed))
* **dashboard:** report the later reset when both quota windows are spent ([#656](https://github.com/StartupBros/hov-router/issues/656)) ([a294b57](https://github.com/StartupBros/hov-router/commit/a294b57a158a0598f601e74e9cbd71f170254c08))
* **dashboard:** show a retrying "can't reach" view instead of an empty page ([#599](https://github.com/StartupBros/hov-router/issues/599)) ([56d6259](https://github.com/StartupBros/hov-router/commit/56d625900c4ea4f118cba23542a9d8419969410a)), refs [#598](https://github.com/StartupBros/hov-router/issues/598)
* **dashboard:** show the router's real health in System Status ([#701](https://github.com/StartupBros/hov-router/issues/701)) ([7763a40](https://github.com/StartupBros/hov-router/commit/7763a40138edaea20c55116072c497033ed53f70))
* **dashboard:** stop account rows overflowing the accounts page ([#687](https://github.com/StartupBros/hov-router/issues/687)) ([4c0f4af](https://github.com/StartupBros/hov-router/commit/4c0f4afa17a67f64a6b4a8cd68db5c518b1a0a39))
* **dashboard:** stop waiting on full statistics to load any page ([#601](https://github.com/StartupBros/hov-router/issues/601)) ([e7a5079](https://github.com/StartupBros/hov-router/commit/e7a50799f1aaa230e5bf33ba0880d53f705be66f)), refs [#480](https://github.com/StartupBros/hov-router/issues/480)
* **database:** give the accounts page its own off-thread reader ([#712](https://github.com/StartupBros/hov-router/issues/712)) ([337c80c](https://github.com/StartupBros/hov-router/commit/337c80cd96778962fa9008e34a37a7aa000fd163))
* **database:** make the maintenance tick refresh planner statistics ([#603](https://github.com/StartupBros/hov-router/issues/603)) ([c4276bd](https://github.com/StartupBros/hov-router/commit/c4276bd2278cb44799d794c2ad911eec9d7f0e17)), refs [#480](https://github.com/StartupBros/hov-router/issues/480)
* **database:** open maintenance-worker connections without creating the database file ([#674](https://github.com/StartupBros/hov-router/issues/674)) ([4fc370d](https://github.com/StartupBros/hov-router/commit/4fc370d718c22c2d9f0816542b9edf4b6f9fa3ce))
* **database:** pace retention sweeps so they stop freezing the event loop ([#619](https://github.com/StartupBros/hov-router/issues/619)) ([e052aa9](https://github.com/StartupBros/hov-router/commit/e052aa9079f4a8c0fc323132ca9becf6d62189a1))
* **database:** read window token totals from the account index ([#722](https://github.com/StartupBros/hov-router/issues/722)) ([2249d5a](https://github.com/StartupBros/hov-router/commit/2249d5a13bafb9fefadaa4c8edcab9c75ea7d5a6)), refs [#710](https://github.com/StartupBros/hov-router/issues/710)
* **guard:** answer dashboard reads during a deploy drain ([#605](https://github.com/StartupBros/hov-router/issues/605)) ([6fc0c4e](https://github.com/StartupBros/hov-router/commit/6fc0c4ec841817fbe6d1595c7722a21b78449688)), refs [#604](https://github.com/StartupBros/hov-router/issues/604)
* **guard:** reserve no body-reader budget for bodyless requests ([#615](https://github.com/StartupBros/hov-router/issues/615)) ([51c23ee](https://github.com/StartupBros/hov-router/commit/51c23ee9a357aa50c74d68c2e9c450923de697ba))
* name the installed command in runtime hints ([#632](https://github.com/StartupBros/hov-router/issues/632)) ([86a432d](https://github.com/StartupBros/hov-router/commit/86a432d1ae2ecb652cef646ee77cb036d85ec112)), refs [#584](https://github.com/StartupBros/hov-router/issues/584)
* **openai-formats:** keep translated streams alive during long tool calls ([#636](https://github.com/StartupBros/hov-router/issues/636)) ([da46c93](https://github.com/StartupBros/hov-router/commit/da46c93c1ef13c53654ae7740e7d585ccfb11162))
* port database, config, CLI and dashboard fixes from the fork network ([#683](https://github.com/StartupBros/hov-router/issues/683)) ([930c1fa](https://github.com/StartupBros/hov-router/commit/930c1faf6f264973a6108911276ea898d14275d7))
* port proxy and provider fixes from better-ccflare forks ([#682](https://github.com/StartupBros/hov-router/issues/682)) ([5a66cc6](https://github.com/StartupBros/hov-router/commit/5a66cc65b1fadc46cd0e855fbc8dd1d813fafb7d))
* **proxy:** keep the admitted model when Codex retries without cache_control ([#672](https://github.com/StartupBros/hov-router/issues/672)) ([e0b5a98](https://github.com/StartupBros/hov-router/commit/e0b5a98e126a464b71d77c87cf150e557081fec1)), refs [#670](https://github.com/StartupBros/hov-router/issues/670)
* **proxy:** keep usage state until every live-stream timer has fired ([#641](https://github.com/StartupBros/hov-router/issues/641)) ([a238c5d](https://github.com/StartupBros/hov-router/commit/a238c5d34ace3f7a1d8925fd60bae46b856f2d93)), refs [#634](https://github.com/StartupBros/hov-router/issues/634)
* **proxy:** name the vendor and say what each /model row does in plain words ([#630](https://github.com/StartupBros/hov-router/issues/630)) ([f37eac2](https://github.com/StartupBros/hov-router/commit/f37eac266871dff00d2d80d832ef0ff7ef4a4486))
* **proxy:** stop an empty exact-account header from failing quality routes ([#673](https://github.com/StartupBros/hov-router/issues/673)) ([2354bbf](https://github.com/StartupBros/hov-router/commit/2354bbf420966caf1e0ecb97666d059a809912f4))
* **proxy:** stop translated pings from extending the pre-commit idle deadline ([#639](https://github.com/StartupBros/hov-router/issues/639)) ([0377771](https://github.com/StartupBros/hov-router/commit/03777716b5f4f6640b8c0a0022ae00c870222917))
* **proxy:** tell clients not to retry force-route 503s that cannot clear ([#627](https://github.com/StartupBros/hov-router/issues/627)) ([c08b021](https://github.com/StartupBros/hov-router/commit/c08b0219976058219a87f30b2ca25d0e8b314832))
* **server:** name the SQL behind main-thread event-loop stalls ([#616](https://github.com/StartupBros/hov-router/issues/616)) ([f54b3f7](https://github.com/StartupBros/hov-router/commit/f54b3f702a6cc6f09e3e18a703b956880eeee638))
* **server:** say whether an event-loop stall was CPU, disk or swap ([#621](https://github.com/StartupBros/hov-router/issues/621)) ([39803c3](https://github.com/StartupBros/hov-router/commit/39803c3c404018427eedb28d2d1cb93a50eecbc0))


### Security

* owner-only database and config files, no credential headers in stored payloads ([#681](https://github.com/StartupBros/hov-router/issues/681)) ([f7a3b93](https://github.com/StartupBros/hov-router/commit/f7a3b93db1b9051b6975aacccb81613bfe02cfa6))


### Improvements

* **http-api:** share the event-bus SSE stream handler ([#652](https://github.com/StartupBros/hov-router/issues/652)) ([3cf1222](https://github.com/StartupBros/hov-router/commit/3cf1222c01fe0b7ed078c888775b8b8881214a74)), refs [#651](https://github.com/StartupBros/hov-router/issues/651)
* remove the auto-refresh window-opening probes ([#725](https://github.com/StartupBros/hov-router/issues/725)) ([e784510](https://github.com/StartupBros/hov-router/commit/e784510d88573fb4f069bee206e7b83840b11d4f))
* retire the wstack name from new builds and installs ([#610](https://github.com/StartupBros/hov-router/issues/610)) ([6a5fe8d](https://github.com/StartupBros/hov-router/commit/6a5fe8db96015c888fdd60aa8c559fc888b87513)), refs [#578](https://github.com/StartupBros/hov-router/issues/578)


### Performance Improvements

* **analytics:** read only the selected window for model performance ([#602](https://github.com/StartupBros/hov-router/issues/602)) ([6910a8b](https://github.com/StartupBros/hov-router/commit/6910a8b12f3ac5b525165186b2246a93860b6752)), refs [#480](https://github.com/StartupBros/hov-router/issues/480)
* **database:** commit SQLite writes on a worker thread ([#686](https://github.com/StartupBros/hov-router/issues/686)) ([2573e07](https://github.com/StartupBros/hov-router/commit/2573e07820951bfde10e0dd62f062d890ec8935c))
* **database:** keep the integrity-check schedule across backend restarts ([#628](https://github.com/StartupBros/hov-router/issues/628)) ([f46c460](https://github.com/StartupBros/hov-router/commit/f46c46006be27d39f087b28d4e116d844266c120))
* **database:** run the Codex attribution reads on the reader thread ([#625](https://github.com/StartupBros/hov-router/issues/625)) ([76bffae](https://github.com/StartupBros/hov-router/commit/76bffae2349b7e1077ac5061b12c567a8189b492))
* **database:** run the heavy dashboard and stats reads on a reader thread ([#623](https://github.com/StartupBros/hov-router/issues/623)) ([f43b1f8](https://github.com/StartupBros/hov-router/commit/f43b1f8e92bf8710454762264fa5799ec8b54d4d))
* **database:** run vacuum chunks at the configured synchronous mode ([#669](https://github.com/StartupBros/hov-router/issues/669)) ([9a316ef](https://github.com/StartupBros/hov-router/commit/9a316ef46f6bf216fb63099fe99dde2725001557))
* **http-api:** read stored Codex usage payloads on the reader thread ([#675](https://github.com/StartupBros/hov-router/issues/675)) ([2395c74](https://github.com/StartupBros/hov-router/commit/2395c7439391d60df18c4d4b85dc06968f44a578))

## [3.7.1](https://github.com/StartupBros/hov-router/compare/v3.7.0...v3.7.1) (2026-10-25)


### Bug Fixes

* **auth:** keep the router up when a key-usage write fails, and authenticate each request once ([#596](https://github.com/StartupBros/hov-router/issues/596)) ([eba1d16](https://github.com/StartupBros/hov-router/commit/eba1d16b28de2a45763a282dbc7ed81717fdea80))

## [3.7.0](https://github.com/StartupBros/hov-router/compare/v3.6.2...v3.7.0) (2026-10-25)


### Features

* **dashboard:** give HoV Router its own favicon and sidebar mark ([#592](https://github.com/StartupBros/hov-router/issues/592)) ([6f1b655](https://github.com/StartupBros/hov-router/commit/6f1b655cae18ccf9a540fb3e4e10538918e14a23)), refs [#584](https://github.com/StartupBros/hov-router/issues/584)
* **docker:** build HoV Router images from source ([#591](https://github.com/StartupBros/hov-router/issues/591)) ([6a76fc1](https://github.com/StartupBros/hov-router/commit/6a76fc190fc02e52b073388c4fd04020e993c288)), refs [#584](https://github.com/StartupBros/hov-router/issues/584)


### Bug Fixes

* name HoV Router in remaining runtime and dashboard messages ([#585](https://github.com/StartupBros/hov-router/issues/585)) ([c10f346](https://github.com/StartupBros/hov-router/commit/c10f34642f1ebdc5cc6f335f3e0cdebae60da102))

## [3.6.2](https://github.com/StartupBros/hov-router/compare/v3.6.1...v3.6.2) (2026-10-20)


### Bug Fixes

* **ci:** isolate verifier HOME from release assets ([a895cb3](https://github.com/StartupBros/hov-router/commit/a895cb3bb81bb0a72e9da49082ff857e4a4e3a45)), refs [#559](https://github.com/StartupBros/hov-router/issues/559)

## [3.6.1](https://github.com/StartupBros/hov-router/compare/v3.6.0...v3.6.1) (2026-10-20)


### Bug Fixes

* **ci:** allow validation to see unpublished release drafts ([bc74514](https://github.com/StartupBros/hov-router/commit/bc74514166c53a92e32106517a13f6e91862ad61))

## [3.6.0](https://github.com/StartupBros/hov-router/compare/v3.5.78...v3.6.0) (2026-10-20)


### chore

* prepare the first Router release ([eb5c918](https://github.com/StartupBros/hov-router/commit/eb5c9187e4bff4bff21c0ab35cce06cdc04588c7)), refs [#559](https://github.com/StartupBros/hov-router/issues/559)
