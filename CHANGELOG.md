## [1.7.2](https://github.com/gabros20/x-relay/compare/v1.7.1...v1.7.2) (2026-12-01)


### Bug Fixes

* **engine:** retry whoami on 404, report signer rejection instead of logged-out ([ea4228a](https://github.com/gabros20/x-relay/commit/ea4228a6b65009065812252b2c0669c831c5892c)), closes [#7](https://github.com/gabros20/x-relay/issues/7)
* **xctid:** select loading-x-anim frames by exact id ([6a4a8de](https://github.com/gabros20/x-relay/commit/6a4a8def4e4a3c7a80243b0c75a1a0fca583033c)), closes [#7](https://github.com/gabros20/x-relay/issues/7)

## [1.7.1](https://github.com/gabros20/x-relay/compare/v1.7.0...v1.7.1) (2026-11-04)


### Bug Fixes

* **doctor:** bootstrap check resolves the x-web signer chunk ([9ec0555](https://github.com/gabros20/x-relay/commit/9ec0555ef29d082a6293131e2073650f5e426349)), closes [#6](https://github.com/gabros20/x-relay/issues/6)
* **engine:** surface transaction-id failures from whoami; don't cache failed inits ([997c21c](https://github.com/gabros20/x-relay/commit/997c21cc65f70c1822cbce949c662220ad22e0c3)), closes [#6](https://github.com/gabros20/x-relay/issues/6)
* **xctid:** find the hash-named x-web signer chunk by content ([a674fcb](https://github.com/gabros20/x-relay/commit/a674fcb5421e3639a738bf56db8aae6e4ee0778d)), closes [#6](https://github.com/gabros20/x-relay/issues/6)

# [1.7.0](https://github.com/gabros20/x-relay/compare/v1.6.0...v1.7.0) (2026-10-29)


### Features

* **archive:** thread fields, merge keeps captured threads, thread capture core ([ad410e0](https://github.com/gabros20/x-relay/commit/ad410e0b72078f257b9120e3441c3c58270a0b09))
* **cli:** archive --threads, archive repair --threads, thread --self ([0d36984](https://github.com/gabros20/x-relay/commit/0d369842c0166619fec757ff20f204a8049dbe97))
* **engine:** selfThread — a post plus the author's own continuation ([819ab6c](https://github.com/gabros20/x-relay/commit/819ab6c51cf160a995179343ada1cede39897497))
* **mcp:** thread self, archive threads, archive-repair threads ([f140116](https://github.com/gabros20/x-relay/commit/f1401165732b8416ef2a7509918041e267358d9e))
* **parse:** reply ids, TimelineAddToModule items, self-thread page parsing ([7c99a32](https://github.com/gabros20/x-relay/commit/7c99a323df468516123287f48df17abebc33117a))

# [1.6.0](https://github.com/gabros20/x-relay/compare/v1.5.7...v1.6.0) (2026-10-28)


### Features

* **archive:** repair --media backfills video/GIF posters and durations ([5ee1373](https://github.com/gabros20/x-relay/commit/5ee1373ba8e183fd5a06033764475e0f46a2c6f1))
* **engine:** cookie-less syndication tweet fetch ([2228b1d](https://github.com/gabros20/x-relay/commit/2228b1d570138b5edc0c40127a551bddea9792f5))
* **mcp:** archive-repair tool for poster/duration backfill ([11cb3f7](https://github.com/gabros20/x-relay/commit/11cb3f7da637b6c89d6a88a99bb973cbb15e171f))

## [1.5.7](https://github.com/gabros20/x-relay/compare/v1.5.6...v1.5.7) (2026-09-25)


### Bug Fixes

* **xctid:** bootstrap from the x-web shell, indices from its sign.o chunk ([45a6280](https://github.com/gabros20/x-relay/commit/45a62808197bbc6194572739edbe9c1e76042098))

## [1.5.6](https://github.com/gabros20/x-relay/compare/v1.5.5...v1.5.6) (2026-09-25)


### Bug Fixes

* **xctid:** retry the bootstrap across X's per-request x-web rollout ([fe507eb](https://github.com/gabros20/x-relay/commit/fe507eb723543bb57e19ff59675e9fb7cb8ffe93))

## [1.5.5](https://github.com/gabros20/x-relay/compare/v1.5.4...v1.5.5) (2026-08-16)


### Bug Fixes

* **skill:** add YAML frontmatter to SKILL.md so agents can match it by intent ([7a96791](https://github.com/gabros20/x-relay/commit/7a96791707507709eb99f3e41a9f88891060cb98))

## [1.5.4](https://github.com/gabros20/x-relay/compare/v1.5.3...v1.5.4) (2026-07-27)


### Bug Fixes

* **parse:** drop X's related-tweets module from thread replies ([2c61283](https://github.com/gabros20/x-relay/commit/2c6128346a2690149950d24516af5a5e31e9cdee))
* **parse:** filter timeline entries by exclusion, not by an accept-list ([5827398](https://github.com/gabros20/x-relay/commit/5827398abdfba1bd58fea88c4202e4b24b1542f4)), closes [#4](https://github.com/gabros20/x-relay/issues/4)

## [1.5.3](https://github.com/gabros20/x-relay/compare/v1.5.2...v1.5.3) (2026-07-27)


### Bug Fixes

* **parse:** collect thread replies from conversationthread entries ([9127816](https://github.com/gabros20/x-relay/commit/9127816bd2ff569687475680fc05bd2cd6852178)), closes [#4](https://github.com/gabros20/x-relay/issues/4)

## [1.5.2](https://github.com/gabros20/x-relay/compare/v1.5.1...v1.5.2) (2026-07-27)


### Bug Fixes

* **batch:** persist the archive after every query, not once at the end ([4cd6732](https://github.com/gabros20/x-relay/commit/4cd673289b1519d0412e7be2a86aba20b19a9098)), closes [#5](https://github.com/gabros20/x-relay/issues/5)
* **thread:** follow the conversation cursor instead of reading page 1 only ([7c9cbd0](https://github.com/gabros20/x-relay/commit/7c9cbd0be52226adb72121e9ed8eaefd7869e715)), closes [#4](https://github.com/gabros20/x-relay/issues/4)

## [1.5.1](https://github.com/gabros20/x-relay/compare/v1.5.0...v1.5.1) (2026-07-23)


### Bug Fixes

* **xctid:** bootstrap txid from legacy shell paths, not the migrated root ([1b6c798](https://github.com/gabros20/x-relay/commit/1b6c798085afd8d0cc5f6f98daf2372740d74149))

# [1.5.0](https://github.com/gabros20/x-relay/compare/v1.4.0...v1.5.0) (2026-07-03)


### Bug Fixes

* **batch:** loud invalid dedupe sort, per-query error messages, merge-into-existing coverage ([f40a1d7](https://github.com/gabros20/x-relay/commit/f40a1d7d57c0cee2a8c0c0b5e4ed763398de762b))
* **cli:** only force-entry when import.meta.main is undefined; test cleanup ([ec06533](https://github.com/gabros20/x-relay/commit/ec06533942a8d30d35f73ff964b6bc1df7aef6cb))
* **cli:** robust main-module detection via realpath; never silently exit under npm bin symlink ([07e364a](https://github.com/gabros20/x-relay/commit/07e364a62fed9b9b541ca2309d8e9ea57ac015a6))
* **doctor:** bound live checks with a timeout; cover entry symlink detail ([a1cb016](https://github.com/gabros20/x-relay/commit/a1cb0166e8e41185560b428e8ca596d2c6085949))
* **search:** reject empty --fields; cover fields+sort combination ([70855b3](https://github.com/gabros20/x-relay/commit/70855b34ebe0b8eed14c06d96c41f214ce6e8319))
* **sync:** document --max in usage string ([2f8eb6c](https://github.com/gabros20/x-relay/commit/2f8eb6c45c471befc3141f5e3a3491af71a43411))
* **thread:** reject unparseable tweet references with INVALID_INPUT instead of empty results ([e1cef51](https://github.com/gabros20/x-relay/commit/e1cef51d831f7f8c65dc99bb2f6b688f2fa03620))


### Features

* **batch:** serialized multi-query batch with dedupe, stderr progress and --quiet ([43e5049](https://github.com/gabros20/x-relay/commit/43e5049a3a06a463e17cd89dd38b3a7353d1a7e9))
* **doctor:** environment, cookie, auth and search diagnostics command ([eed3d9f](https://github.com/gabros20/x-relay/commit/eed3d9f0358784050f71732d97ef02aaea5c694c))
* **engine:** surface rateLimited status and retryAfterMs in error envelope ([92a06b7](https://github.com/gabros20/x-relay/commit/92a06b779969f52af04fb78f8f84dca507891a0e))
* **ids:** classify tweet-reference inputs to enable strict validation ([56a6701](https://github.com/gabros20/x-relay/commit/56a6701a1194e4288425e29a988446723cf47ced))
* **mcp:** expose archive and whoami tools ([0b43b81](https://github.com/gabros20/x-relay/commit/0b43b81f8de232d430f4a7e3b964c9e9b01327ad))
* **search:** --sort engagement, --compact and --fields output modes ([b7bae10](https://github.com/gabros20/x-relay/commit/b7bae1064748f529fbdba6a47ce3a999ca0c8574))
* **search:** add engagement scoring, compact and field-projection helpers ([47dd509](https://github.com/gabros20/x-relay/commit/47dd509dc0f557c71a44d75e78050d413f3b3fa9))

# [1.4.0](https://github.com/gabros20/x-relay/compare/v1.3.0...v1.4.0) (2026-06-14)


### Bug Fixes

* **T8:** quote attachment_url parity — /i/status/<id> not /i/web/status/<id> ([c9315d8](https://github.com/gabros20/x-relay/commit/c9315d8072a08316617019781adb213d4d87995a))


### Features

* **archive:** add archiveSearch and archiveList engine methods + runners (T2) ([b1958d0](https://github.com/gabros20/x-relay/commit/b1958d0359c5c50405c3f9d5e188592b25c417a3))
* **archive:** full-fidelity bookmark archive branch ([56314df](https://github.com/gabros20/x-relay/commit/56314dfb165c85a0f3f1fc79671bae426e8a6a10))
* **archive:** T1 — archive user <handle> [--replies] and archive my-posts ([dde5d01](https://github.com/gabros20/x-relay/commit/dde5d01a6f7cca6d21b8b259ca6449d756f4cc88))
* **T10:** retweet / unretweet / delete / follow / unfollow write commands ([34ef699](https://github.com/gabros20/x-relay/commit/34ef699834cfe59a984e21a3965a1196beb6a592))
* **T12:** add image attachments to post/reply/quote via chunked media upload ([3aa5ac0](https://github.com/gabros20/x-relay/commit/3aa5ac04c5a53c952be3d11fc9eb166ec055a08a))
* **T3:** --since archive post-filter + whoami/status command ([09cbf4d](https://github.com/gabros20/x-relay/commit/09cbf4df676db72f2b1096d4e9e4a7e1ef3a81d4))
* **T4:** likes capability — research command + archive target ([81ada14](https://github.com/gabros20/x-relay/commit/81ada1403d68d41c5dd7269678e69421d5456521))
* **T5:** feed capability — research command + archive target ([1062307](https://github.com/gabros20/x-relay/commit/10623075e91ab6698f3fde0ea16bdfd4e650c389))
* **T6:** bookmark folders — list, per-folder timeline, and folder archive ([d28e638](https://github.com/gabros20/x-relay/commit/d28e6383f32d729f7b9356905476d8d5851faea4))
* **T7:** write foundation — POST GraphQL + CSRF + v1.1 REST + confirm guard ([14b4b48](https://github.com/gabros20/x-relay/commit/14b4b48ee4d44729863bcf1a5c3c0148777dc219))
* **T8:** post / reply / quote write commands via CreateTweet ([52cde83](https://github.com/gabros20/x-relay/commit/52cde837a741dcb627f0ccb965d9dc162042d82d))
* **T9:** like / unlike / bookmark / unbookmark reversible write toggles ([b9cf16f](https://github.com/gabros20/x-relay/commit/b9cf16fa1802da4d809026eba3a5f2e7b7ee58cf))

# [1.3.0](https://github.com/gabros20/x-relay/compare/v1.2.0...v1.3.0) (2026-06-05)


### Features

* **engine:** account pool + proxy rotation ([12e01c5](https://github.com/gabros20/x-relay/commit/12e01c521b42ce131461dce876be22908ad5ac5d))
* **engine:** communities — feed + info ([4e0c05f](https://github.com/gabros20/x-relay/commit/4e0c05f148850f0a838638d4d2fe45285708236a))

# [1.2.0](https://github.com/gabros20/x-relay/compare/v1.1.0...v1.2.0) (2026-06-04)


### Features

* add 10 read endpoints (timelines, engagement graph, trends, article, media) ([cd23305](https://github.com/gabros20/x-relay/commit/cd2330590581e97b43bf1a930c8cea84f7166dc8))

# [1.1.0](https://github.com/gabros20/x-relay/compare/v1.0.0...v1.1.0) (2026-06-04)


### Features

* **engine:** cold-start retry hardening + me() handle auto-detect ([9cbab77](https://github.com/gabros20/x-relay/commit/9cbab77a1554111ba2fe8304676f22cacf48a315))

# 1.0.0 (2026-06-04)


### Features

* **cache:** incremental local cache for bookmarks + posts (Phase 3) ([1cf0bea](https://github.com/gabros20/x-relay/commit/1cf0beaf63f448e411a91ace34b557797326ebc6))
* **cli:** commands, registry-driven CLI, MCP shim, funnel SKILL ([0e2fd55](https://github.com/gabros20/x-relay/commit/0e2fd55ceb78d7ce58ff89ae574fdef19e540ee7))
* **engine:** add ops config, auth headers, and response parser ([6c40bbc](https://github.com/gabros20/x-relay/commit/6c40bbc54b9f79f75967310878ab2f99cc96792f))
* **engine:** add resilient client + Engine wiring ([496ca3f](https://github.com/gabros20/x-relay/commit/496ca3ffe5311236c4c0de860534dd9d5916bc14))
* **engine:** automatic browser cookie extraction (macOS Keychain) ([0132775](https://github.com/gabros20/x-relay/commit/0132775fecb273394ed6dc34efa2489b8234088a))
* **engine:** vendor + port x-client-transaction-id generator ([bbc7261](https://github.com/gabros20/x-relay/commit/bbc7261b6269e9322d8f98d2b3c49e33a2068de4))
