# BTCBOXCDT AI 協作規則（2026-11-23 更新）

> 本文件是目前整合分支的有效協作規則。若舊 issue、舊測試、舊交接文件與本文衝突，以使用者在 2026-11-23 明確確認的產品要求及本文件為準；不得用過期說明阻止已確認功能。

## 1. 當前工作狀態
- Repository: `avali9308-code/btcboxcdt`
- 整合分支：`integration/btcbox-acceptance-20261123`
- 整合 PR：#102（目標 `main`）
- 本階段：處理既有整合缺陷、CI 失敗、說明文件過期及驗收；不是新增產品功能階段。
- PR 未通過必要 CI、review 和驗收前不得合併。
- 不得由本階段觸發正式環境部署、正式資料庫遷移或正式資料修改。生產環境有真實使用者。

## 2. 產品功能邊界（不可用舊文件反向封鎖）
### 認證
以下方式均屬於允許的產品能力，不能以「Google-only」「retired email auth」等舊註記禁用：
1. Google 登入。
2. 電子郵件註冊（須完成 Supabase 郵箱確認及 BTCBOX 帳戶初始化）。
3. 電子郵件 + 密碼登入。
4. 忘記密碼、郵件重設密碼及重新登入。
5. Google 與電子郵件相同時，必須連到同一 Supabase 身份及同一 BTCBOX 帳戶，不得建立重複帳戶或分裂會話。
6. 已有 Google 帳戶可在同一身份上設定郵件密碼；不得建立第二個 auth.users 身份。
7. 錢包登入如現有配置啟用則保留，不得因修復郵件認證而移除。

認證測試必須驗證真實流程及安全邊界；不能只測按鈕存在，也不能把註冊、登入或恢復改成禁止請求以令 CI 通過。郵箱註冊走 Supabase 公開 Auth `signUp` 並使用 `emailRedirectTo` 回到 `/auth/react-callback?intent=register`；確認後由 `/api/supabase-login` 驗證 Supabase identity 並初始化 BTCBOX 帳戶。舊 `/api/register` 直寫路徑保持 fail-closed，不可使用 service-role 繞過郵件確認。

### 訪客與資金安全
- 未登入可瀏覽首頁、公開行情、交易預覽、公開公告及客服說明。
- 個人資產、私人客服對話及真實資金/下單操作必須有服務端身份及權限驗證。
- 未登入不能出現虛構資產或 10,000 USDT 等演示餘額。
- 不得把紙面/演示資料當成真實帳戶資料。
- 不得以修改測試的方式放寬服務端授權或資金保護。

### 產品入口
交易中心保持 Spot / Seconds / Contract / Earn 四個產品入口；不得擅自改成 Futures 或移除入口。顯示文案以當前產品定義及字典為準，測試應驗證正確產品名稱。

## 3. 分工與協作
- 1號 AI：Core/backend 主責。
- 2號 AI：Web App + Admin Panel 主責；本對話助手目前執行 2號工作。
- 3號 AI：架構、API contract、跨模組整合。
- 路由問題目前由其他 AI 處理。2號 AI 不得重複修改路由實作；如發現路由接口問題，記錄並交接。
- 各角色可在授權範圍內實際檢查、修改、測試及提交，但不得直接改動正式環境。
- 跨模組變更先核對接口及負責人，不覆蓋其他角色已完成的有效修復。

## 4. 本階段變更規則
- 優先修復已存在的問題，不藉機擴大範圍。
- 不刪除測試來消除 CI 失敗；只有測試明確過時且已有正確替代覆蓋時，才可修訂測試。
- Playwright 必須在 `npm run build` 後使用 `npm run preview` 驗收 production bundle；不得改回 `vite dev`，因開發模式會啟用 `DEV_OPEN_ACCOUNT_PAGES`，繞過正式環境帳戶頁登入門檻。
- 前端 CI 必須執行 `npm run check:i18n`，驗證 7 份啟用字典及保留的越南語舊字典。
- 每個修復需對應根因、修改檔案、驗證方式及結果。
- 修改測試時須說明它驗證的是產品行為、fixture 還是測試工具；不能弱化核心安全驗收。
- 更新文件時，將舊的相反要求明確標記為已廢止/被取代，避免後續 AI 或自動檢查沿用。
- 不刪除歷史分支，不直接修改 `main`。

## 5. 合併與部署閘門
PR #102 只有在下列項目全部完成後才可提出合併：
- 前端 lint、build、單元測試及 Playwright desktop/mobile 必要測試通過。
- 後端測試、PostgreSQL schema CI、Change Guard 通過。
- Codex review / PR review 中的有效問題已處理。
- 認證、資產、充值/提現、訂單、客服隔離及管理員操作完成交叉核對。
- 遷移順序與執行方式經審查，且不會自動對正式資料庫執行。
- 使用者明確同意合併；正式部署及正式遷移另行確認。

## 6. 交接格式
每次交接必須列出：
1. 已完成檔案及具體改動。
2. 未完成項目與原因。
3. 測試/CI 證據（run、job、commit、結果）。
4. 跨模組接口不一致、衝突、重複代碼及安全風險。
5. 下一責任人及下一步。


## 2026-11-23 authentication and CI acceptance notes
- Email signup must use Supabase Auth confirmation and then `/api/supabase-login`; never bypass confirmation with the legacy `/api/register` route.
- Supabase links identities with the same verified email. For an existing Google account, add an email password to that same Supabase user via `updateUser({ password })`; do not create a second BTCBOX account. The backend must keep the same Supabase UUID mapping.
- Auth rate-limit errors (`over_email_send_rate_limit`) must be translated to a clear wait/check-inbox message. Do not disable email confirmation or raise live rate limits just to make tests pass.
- Read-only Supabase log audit on 2026-11-23 found 7 confirmation-mail send events and 18 email-send rate-limit events (13 confirmation, 5 recovery). No Supabase settings were changed.
- Feature branches run the full frontend/backend checks through their PR; push-triggered CI is restricted to `main` to avoid running the same suite twice for each PR commit.


## 2026-11-29 Assets responsive acceptance follow-up

### Coordination and historical refs
- The requested ref `chore/shared-ai-coordination` was checked first; GitHub branch search returned no matching branch and fetching `docs/AI_COORDINATION.md` at that ref returned 404. The current authoritative coordination file was read from `main`, blob `0ae2655558aaf361e15ace049645ffddb48d80ac`.
- PR #67 is CLOSED / MERGED. Exact head: `c53fa948a599b560c1319726adfb57be6828b0fa`; merge commit: `fbf301f88c5c19db94ea1546c590667a8818e842`. The requested branch `integration/btcbox-mainline-consolidation-20261108` is no longer listed. Do not describe PR #67 as Draft or attempt to reverse its merged state.
- Latest main at the start of this run: `7d62bb388fa7fddd2b79146d32c6846f0996b553`.
- Prior PR #146 remains open / Draft at `3967f079ba980d7eb98f90c54b1e7e69563ad8d9`, based on `d4a4b63e63fa9fe2be08bf4d6f34f219832ff7df`; it is 3 commits ahead / 10 behind current main and GitHub reports mergeable=false. Do not merge this stale candidate.

### Exact PR #146 CI and failure evidence
For PR #146 exact head `3967f079ba980d7eb98f90c54b1e7e69563ad8d9`:
- Backend CI run `46101673076`: PASS; build, backend tests, backend/frontend integration tests, fail-closed deployment preflight, unified output checks all passed.
- Change Guard run `46101673082`: PASS.
- Frontend CI run `46101673088`: FAIL, job `140845286506`. Lint, locale, visual-standard, exact-decimal, production build, and Chromium installation passed; production-bundle critical SPA/responsive E2E failed.
- Job log proves the 414px Assets Withdraw label had scrollWidth 56px and clientWidth 55px; Deposit, Convert and Earn fit. The same 414px assertion failed in the mobile fixed-width and desktop continuous-responsive projects; 68 tests passed, 2 failed. This is a real 1px text-clipping regression, not an infrastructure failure.
- The old PR #146 branch used a flex-growing/truncating label and is now stale relative to main. Do not copy its old AssetsPage styling over the newer main fix.

### Mainline root-cause fix already present
- Main commit `7d62bb388fa7fddd2b79146d32c6846f0996b553` changes all four Assets action labels to `shrink-0 whitespace-nowrap`, preventing the Withdraw label from flex-shrinking. The current main AssetsPage retains the two-column layout below 400px and four-column layout from 400px.
- This fixes the specific source-level flex-shrink cause identified in PR #146's exact CI log. It does not by itself constitute fresh exact-head Playwright proof.
- For the latest main SHA, the available commit-workflow query returned no PR-triggered workflow runs; combined commit status reports Vercel success only. Do not infer GitHub Actions success from that status.

### AI 2 follow-up test-only branch and PR
- New branch `integration/btcbox-assets-hit-area-20261129` was created directly from main SHA `7d62bb388fa7fddd2b79146d32c6846f0996b553`.
- Test-only commit: `5138d2e8fc0dc6dd6d9935e00fe919daa6bc2586`, file `frontend/e2e/responsive-visual-qa.spec.ts`.
- The existing assertions remain: label text must fit, action links must remain inside the grid, and the layout must stay 2 columns below 400px / 4 columns from 400px. Added client/scroll width and bounding-box diagnostics plus an explicit 44px minimum link hit-area assertion. No test was removed or weakened.
- Draft PR #148: https://github.com/avali9308-code/btcboxcdt/pull/148. It is test-only; no AssetsPage, API, SQL, route, Auth, balance, or trading-layout change is included.
- No local npm/Playwright run was performed. Exact-head PR CI must provide the verification. The coordination-document update is a separate commit on the same branch; the final PR head must be read from GitHub after that commit.

### Cross-team risks and next actions
- Perpetual close-position replay ordering (full close / partial fill) and dedicated shared rate limiting remain API/DB-owner work; AI 2 does not edit route or SQL implementation.
- Admin Perpetual market configuration still needs a cross-owner request_id, canonical hash, exact replay and atomic audit/upsert contract.
- Core/Backend owner still needs to document `FINANCIAL_PERPETUAL_WORKERS_READY=0` as the fail-closed default.
- Hosted Supabase schema parity, real staging Email/Google auth, SMTP behavior, Worker deployment/monitoring, and independent visual owner sign-off remain NOT VERIFIED.
- Next: verify all Actions on PR #148's final exact head, especially production-bundle fixed-width and continuous responsive tests and the 44px hit-area assertion; inspect route tests and screenshots; keep PR #148 Draft pending owner review and all release gates.
- No PR merge, production deployment, Vercel mutation, hosted Supabase write/DDL/RLS/Auth/flag change, database reset, real financial operation, real user/session inspection, or locked Spot trading-page layout change was performed.


## 2026-11-29 latest-main SQL/API contract recheck

Source revisions read from main:
- `backend/api-core.js`: blob `b0caa4ef227c44faffb1031d69700fbb58c46653`.
- `backend/supabase/sql/0041_perpetual_contract_v1.sql`: blob `b54d6a03a8396896421b68be483e8f2931a69502`.
- `backend/supabase/sql/0051_perpetual_market_min_notional_v1.sql`: blob `1624ac7570ca065cac981af4a78729dfba6b96b8`.
- `frontend/src/lib/api.ts`: blob `1c774ab2cfd71c33c437750371f8378788f772cb`.
- `frontend/src/features/admin/AdminPage.tsx`: blob `59a5e3805718e6f448edc78782f9d6ebbc78fd80`.
- `backend/.env.example`: blob `18292ce49bb3a11e3e3e855b5744348ab9f082dd`.

### Perpetual close-position authorization, idempotency and rate limiting
- Auth/fail-closed gates are present in `backend/api-core.js:3668-3676`: the route requires an authenticated user, rejects frozen accounts, requires `perpetualEngineEnabled()`, validates symbol and client_order_id, and scopes the position read/RPC to `user.uid`.
- The API then reads the current position at line 3677 and returns `NO_POSITION` at line 3678 before calling the idempotent RPC. It derives the RPC quantity from the current position at lines 3679-3686. Therefore a full-close retry can be rejected before SQL replay; after a partial fill, a retry can send a changed quantity and fail the existing request-payload comparison.
- No `rateCheckShared` call exists in this close-position route. The shared policy map at `api-core.js:966-984` has `spot_order` and `spot_cancel`, but no dedicated close-position scope.
- SQL itself is materially stronger than the API call order: migration 0041 uses a user/client-order advisory lock and unique `(user_id, client_order_id)`; duplicate lookup occurs before market/risk validation and compares symbol, type, side, leverage, quantity, `reduce_only`, `close_position`, and price (`0041:473-530`). The SQL source-contract test checks the close/reduce flags, but it does not establish route-level full-close/partial-fill replay behavior.
- Owner proposal: move replay resolution ahead of the position pre-read (or introduce a stable close-intent RPC that atomically locks/reads the position and resolves replay); preserve original request quantity/hash for retries; add a dedicated shared close rate-limit policy and route-level tests for concurrent, full-close, and partial-fill retries. Keep failures closed if shared rate limiting is unavailable. Route/SQL implementation remains Core/API/DB owner scope, not AI 2.

### Admin Perpetual market configuration contract
- UI retains a `system_config.write` permission guard at `AdminPage.tsx:1407-1409`; backend independently enforces the same permission at `api-core.js:5333-5335`. Backend keeps the market status hardcoded to `paused` at line 5355, so this endpoint is configuration/prewarm, not trading activation.
- The frontend API type at `api.ts:1646-1647` accepts the Perpetual market body without `request_id`; the Admin save handler at `AdminPage.tsx:1407+` does not create/persist a Perpetual request id. This differs from Spot's `request_id`/replay contract.
- Backend currently validates, writes an audit entry, saves local state, flushes audit, and only then performs a REST upsert (`api-core.js:5370-5384`). There is no canonical request hash or exact replay contract for this operation. A retry after timeout can repeat the audit attempt; an upsert failure can leave an audit entry for an unsuccessful config write.
- Owner proposal: UI/API/DB jointly define a persisted request_id, canonical payload hash, exact replay response, mismatch rejection, and atomic audit+upsert RPC. Do not add a frontend-only field or bypass `system_config.write`.

### Worker readiness and fail-closed behavior
- `perpetualEngineEnabled()` at `api-core.js:464-470` requires engine enabled, `FINANCIAL_PERPETUAL_WORKERS_READY === '1'`, and `financialWritesEnabled()`. The close route fails closed when that combined gate is false.
- `backend/.env.example` documents `FINANCIAL_PERPETUAL_ENGINE_ENABLED=0` but omits `FINANCIAL_PERPETUAL_WORKERS_READY=0`. Core/Backend owner should add the explicit default-off example and deployment preflight coverage; no runtime or hosted flag was changed.
- No evidence in this run establishes hosted schema parity, staging Email/Google authentication, or actual funding/liquidation Worker deployment/monitoring.


## 2026-11-30 current exact-head status (supersedes stale status entries above)

### Authority and repository refs
- The requested branch `chore/shared-ai-coordination` was checked first and does not exist (GitHub returned 404 for the ref). The latest available coordination document was read from `main`, blob `0ae2655558aaf361e15ace049645ffddb48d80ac`; it still records the 2026-11-23 ownership split: AI 1 Core/backend, AI 2 Web App/Admin, AI 3 architecture/API contract/integration. Route implementation remains outside AI 2 ownership.
- Current `main` HEAD at this run: `9bca99dc449b5adb62ff312b783c77442c40f853` (commit message: remove misleading preview and inactive transfer UI).
- PR #67 is CLOSED / MERGED, exact head `c53fa948a599b560c1319726adfb57be6828b0fa`, merge commit `fbf301f88c5c19db94ea1546c590667a8818e842`. Its exact-head Backend CI `42498936887`, PostgreSQL Schema CI `42498936856`, and Frontend CI `42498936859` all passed. Do not describe #67 as Draft or attempt to change its merged state.
- PR #102 is also CLOSED / MERGED (head `92a32c2d2c40ad8bfd1d53785411d4cdc67424ca`, merge commit `f6d62d21e94a234044221320158eeab0d230e1f4`). The old top-level work-state entry naming #102 as the active PR is historical and superseded.
- The requested branch `integration/btcbox-mainline-consolidation-20261108` is absent from the current branch search. Do not recreate it or assume it is current.
- Active Assets acceptance candidate remains Draft PR #148 on `integration/btcbox-assets-hit-area-20261129`. Its exact head before this documentation refresh is `1d24128724925d9ac310f59ac3db558ee33ea3db`; compare against current main `9bca99dc449b5adb62ff312b783c77442c40f853` reports 3 commits ahead / 28 behind, with GitHub `mergeable=true`. PR has no submitted reviews. Keep it Draft.

### PR #148 exact-head verification
For exact head `1d24128724925d9ac310f59ac3db558ee33ea3db`:
- Backend CI run `46220485240`: PASS; backend tests, backend/frontend integration tests, fail-closed preflight and output checks all passed.
- Change Guard run `46220485287`: PASS.
- Frontend CI run `46220485335`: PASS; lint, locale validation, visual-standard check, exact-decimal checks, production build, Chromium install, production-bundle critical SPA route/responsive Playwright, and responsive screenshot upload all passed.
- The Frontend run's single build job `141213808318` reports the production-bundle Playwright step and screenshot upload as successful. This is automated technical evidence, not independent owner visual acceptance.
- No PostgreSQL Schema CI run was returned for this exact PR head. Do not infer hosted schema parity from the passing backend/frontend workflows.
- PR #148 changes only `frontend/e2e/responsive-visual-qa.spec.ts` and this coordination document. The test adds label client/scroll-width diagnostics, action/grid bounds, and a 44px minimum hit-area assertion; existing text-fit and 2-column-below-400px / 4-column-from-400px assertions remain. No production UI, API, route, SQL, Auth, balance, or Spot trading layout change is included.

### Current main exact-head Actions and blocking Backend CI
For exact main SHA `9bca99dc449b5adb62ff312b783c77442c40f853`, the GitHub Actions query returned three runs:
- Backend CI `46320790655`: FAIL (job `141528201102`).
- Change Guard `46320790593`: PASS.
- Scheduled mirror sync `46347640833`: PASS; this is a scheduled mirror task, not a product acceptance workflow.
- No Frontend CI or PostgreSQL Schema CI run was returned for this exact main SHA. PR #148's passing Frontend run is for its own exact head, not for main `9bca99...`.

Backend job `141528201102` ran 783 tests: 780 passed, 3 failed. The job log gives these exact failures:
1. `backend/tests/bank-withdrawal-manual-payout.test.js:11`: `ReferenceError: test is not defined`. The file imports assert/fs/path but does not import `test` from `node:test`. Proposed Core/Backend owner fix: add the missing test-runner import; do not change product behavior to address this harness error.
2. `backend/tests/shared-rate-limit.test.js:31-40`: expected shared-limiter call-site count 21, actual 22. Read-only source inspection of `backend/api-core.js` blob `8676140b32b5589a10f9eb2416b6f3591466b6b7` found 22 `await rateCheckShared(...)` call sites. The existing test's per-policy checks must remain; Core/Backend owner should reconcile the explicit call-site inventory/count with the current 22 call sites rather than deleting a limiter check or weakening policy assertions.
3. `backend/tests/withdrawal-manual-payout.test.js:64`: a raw contiguous-string assertion fails because the current Pages.tsx comment wraps the sentence after “this” onto the next comment line (“exact request ID”). The successful-POST handling remains present in `frontend/src/features/pages/Pages.tsx` blob `47b51b9f5ea0d857225aff4c0d7ec144a306de5c`. Proposed test fix: normalize whitespace before asserting or use a whitespace-tolerant regex / behavioral source assertions; do not alter the successful withdrawal flow just to satisfy a formatting-sensitive comment assertion.
- These failures are in Core/Backend-owned test files and backend test harness. AI 2 did not modify them. Backend owner should fix and rerun Backend CI on a new exact main/PR head; until then main is not CI-clean.

### Current Assets responsive source and next actions
- Current main `frontend/src/features/assets/AssetsPage.tsx` blob `5ce57e9cd8875ed2f2d0a99d35c5cc6b8b0efec0` retains a 2-column grid below 400px and 4-column grid from 400px; all four action labels use `shrink-0 whitespace-nowrap`, and the action Buttons use `min-h-11` (44px). The earlier 414px Withdraw label flex-shrink regression was addressed on main; do not reintroduce the old flex styling.
- Current main `frontend/e2e/responsive-visual-qa.spec.ts` blob `cbbc5349fd6cff33e0dbff3c51774790e353ffdc` still checks label fit and grid containment but does not assert the 44px hit area. PR #148 adds that missing assertion and passed its exact-head production-bundle Playwright run.
- Next: Core/Backend owner fixes the three main CI failures above and provides a clean exact-head Backend run. AI 2 keeps PR #148 Draft and requests owner review after the base is CI-clean; do not merge. If main advances materially again, re-check the PR's diff/mergeability before any approval.
- Remaining release blockers: hosted Supabase schema parity, real staging Email/Google auth and SMTP behavior, Worker deployment/monitoring, Perpetual close-position full/partial retry contract, Admin Perpetual request-id/hash/replay contract, explicit Worker readiness example, and independent visual owner sign-off remain NOT VERIFIED or require owner work as documented above.
- No PR merge, production deployment, Vercel mutation, hosted Supabase write/DDL/RLS/Auth/flag change, database reset, real financial operation, real user/session inspection, or locked Spot trading-page layout change was performed.


## 2026-11-30 PR #148 refresh: exact-head CI findings and localization correction

- PR #148 head before this refresh: `ca1bebd88ca6d183ccb705aa0a8478462d933717`. Exact-head runs: Frontend `46350149602` FAIL, Backend `46350149615` FAIL, Change Guard `46350149617` PASS. The earlier pre-documentation head `1d24128724925d9ac310f59ac3db558ee33ea3db` had all three PR workflows PASS; those results do not apply to `ca1beb...`.
- Frontend job `141621560798` failed at `npm run check:i18n` before visual checks, build, and production-bundle Playwright. It reported duplicate `Next funding` keys in `en.json` and `zh-CN.json`, missing `Next funding` in es/pt/it/de/vi, and 10 unregistered static bank-withdrawal strings used by the current customer UI.
- Root cause: `ContractPage.tsx` uses `t("Next funding")`; the bank-withdrawal flow in `Pages.tsx` uses the 10 English source strings now listed below. The enabled dictionaries and preserved Vietnamese legacy dictionary had not been updated together. This is a frontend localization completeness failure, not evidence of a live bank payout failure.
- AI 2 correction in this integration update: remove the duplicate `Next funding` entries from English and Simplified Chinese; add the missing `Next funding` translations to Spanish, Portuguese, Italian, German, and Vietnamese; add all 10 bank-withdrawal source keys to all eight locale dictionaries (en, ja, zh-CN, es, pt, it, de, vi). No API, route, SQL, Auth, balance, payout, or trading-page behavior is changed.
- New source keys: `This bank withdrawal request was already received and confirmed.`; `Bank withdrawal request submitted. Staff will review it and complete the bank payout manually.`; `Bank withdrawal result is unconfirmed. Keep the same request ID and check your withdrawal history before retrying.`; `Bank card withdrawal`; `Withdraw USDT to a saved bank account. No blockchain transfer is used; staff complete the bank payout manually after approval.`; `No saved bank account.`; `Add bank account`; `Bank payout fee`; `Submit bank withdrawal`; `Bank withdrawal status is being confirmed. Re-enter your fund password and, if enabled, your 2FA code, then retry.`
- The responsive E2E update remains limited to `frontend/e2e/responsive-visual-qa.spec.ts`: retain label fit/grid containment and 2/4-column breakpoints, add diagnostic widths/bounds and require each action link to be at least 44px high. The test is applied to the latest main file rather than copying an older branch version.
- The exact main SHA remains `9bca99dc449b5adb62ff312b783c77442c40f853`. Its Backend CI failure is separately recorded above and remains Core/Backend-owned: missing `node:test` import in `bank-withdrawal-manual-payout.test.js`, 21-vs-22 shared-rate-limit call-site assertion, and a formatting-sensitive comment assertion in `withdrawal-manual-payout.test.js`. AI 2 does not modify those backend-owned tests.
- Next: verify Frontend `check:i18n`, build, and production-bundle route/responsive Playwright on the refreshed exact PR head; Core/Backend owner fixes and reruns Backend CI. Keep PR #148 Draft until both suites, any required schema checks, and owner review are complete.


### Refreshed integration commit and pre-CI validation
- Integration refresh commit: `e1d5a59e02c72217d3b1a2fe6df8bb5bda3b701f`. It is a two-parent merge commit with latest main `9bca99dc449b5adb62ff312b783c77442c40f853` first and prior PR branch head `ca1bebd88ca6d183ccb705aa0a8478462d933717` second. The branch is now 6 commits ahead / 0 behind main; the previous 28-commit lag is removed without discarding the PR's work.
- Files changed by the refreshed tree: `frontend/e2e/responsive-visual-qa.spec.ts`, eight locale JSON dictionaries, and `docs/AI_COORDINATION.md`. No application source component, backend route, SQL migration, or production configuration changed.
- Pre-CI structural validation of the eight locale blobs: each JSON parses; each has exactly 1,922 unique keys; all eight key sets match; all ten bank-withdrawal strings and `Next funding` exist in every dictionary; no duplicate keys remain. This is a source-level validation, not a substitute for the repository CI.
- Exact-head Actions for `e1d5a59e02c72217d3b1a2fe6df8bb5bda3b701f` were started as PR runs: Frontend `46350939252`, Backend `46350939924`, Change Guard `46350939288`. Their initial status was IN_PROGRESS; no result is claimed until completed.


## 2026-11-30 exact-head acceptance result and refreshed API/SQL evidence

### PR #148 current code/test head
- Exact code/test head verified: `e086c52301a17b70aeb4e1e6c5b4644a4e900e28`; latest main `9bca99dc449b5adb62ff312b783c77442c40f853`.
- The PR base ref was explicitly refreshed to current `main` after detecting stale PR base metadata (`7d62bb...`). Raw PR files now match the current-main compare: exactly 10 files (coordination doc, responsive E2E spec, and eight locale dictionaries); no backend implementation or backend test file is in the current diff. Compare is 7 ahead / 0 behind; GitHub reports mergeable=true. PR #148 remains OPEN / Draft / unmerged and has no submitted reviews.
- Exact-head Actions for `e086c52301a17b70aeb4e1e6c5b4644a4e900e28`:
  - Frontend CI `46351029395`: PASS, job `141624346833`.
  - Backend CI `46351029407`: FAIL, job `141624346959`.
  - Change Guard `46351029390`: PASS, job `141624346971`.
  - No PostgreSQL Schema CI run was returned for this exact head.
- Frontend job passed lint, all locale dictionaries, visual-standard checks, exact-decimal tests, production build, Chromium install, production-bundle route/responsive Playwright, and screenshot upload. Playwright reported **70 passed**. The UI-standard check reported 36 routes and 42 viewport checks. Fixed-width route/responsive tests passed in mobile and desktop Chromium; dense continuous sweeps passed in desktop Chromium, while mobile continuous-sweep cases are intentionally skipped (the spec comment states independent touch-device coverage is supplied by the fixed-width mobile suite). This is automated technical evidence only; it is not independent visual owner sign-off.
- The locale correction removed the duplicate `Next funding` keys in en/zh-CN, filled the five missing translations, and registered all 10 bank-withdrawal UI strings across en/ja/zh-CN/es/pt/it/de/vi. The exact-head `check:i18n` step is now PASS.
- Backend CI repeats the same 3 Core/Backend-owned failures (780 passed / 3 failed): missing `node:test` import at `backend/tests/bank-withdrawal-manual-payout.test.js:11`; expected 21 vs actual 22 shared-limiter call sites at `backend/tests/shared-rate-limit.test.js:31-40`; and a line-wrap-sensitive source-comment assertion at `backend/tests/withdrawal-manual-payout.test.js:64`. The backend/frontend integration tests and fail-closed preflight were skipped because the backend test step failed first. AI 2 did not edit these files.

### Current-main Perpetual and Admin contract recheck
Source blobs read from current main `9bca99dc449b5adb62ff312b783c77442c40f853`:
- `backend/api-core.js`: `8676140b32b5589a10f9eb2416b6f3591466b6b7`.
- `backend/supabase/sql/0041_perpetual_contract_v1.sql`: `b54d6a03a8396896421b68be483e8f2931a69502`.
- `frontend/src/features/admin/AdminPage.tsx`: `3cc04948a182ea66fa49796b11a596023b869dd3`.
- `frontend/src/lib/api.ts`: `4e1cabbf219dd35a959d3be933031cb182cbdd7b`.
- `backend/.env.example`: `18292ce49bb3a11e3e3e855b5744348ab9f082dd`.

Perpetual close-position:
- Current API route is `backend/api-core.js:3801-3824`. It requires authenticated user, rejects frozen accounts, requires `perpetualEngineEnabled()`, validates symbol/client_order_id, and reads the position with a `user_id=eq.<user.uid>` filter.
- It still returns `NO_POSITION` at line 3810 before calling `perp_submit_order`; RPC quantity is derived from the current position at line 3817. Full-close retries can therefore be rejected before SQL replay, and partial-fill retries can send a changed quantity. No `rateCheckShared` call exists in this route.
- SQL `0041:473-530` still correctly locks by user/client_order_id and checks duplicate payload equality including `reduce_only` and `close_position`. This does not solve the API pre-read ordering gap. Core/API/DB owner proposal remains: resolve the stable client-order replay before mutable position pre-read (or use one atomic close-intent RPC), preserve original intent/hash, and add a dedicated fail-closed shared close limiter plus full-close, partial-fill, and concurrent retry tests.

Perpetual Admin market configuration:
- Frontend permission guard remains `AdminPage.tsx:1417-1419`; save payload at lines 1450-1460 still has no `request_id`.
- Client API `api.ts:1671-1672` accepts no request_id/hash/replay contract.
- Backend permission map grants `system_config.write`; route rechecks it at `api-core.js:5465-5467`, hardcodes `status='paused'` at line 5487, then performs audit/save/flush before REST upsert at lines 5510-5516. This is not an atomic audit+upsert replay contract.
- Owner proposal: Admin UI/API/DB jointly define persisted request_id, canonical payload hash, exact replay, mismatch rejection, and atomic audit+upsert. Do not add a frontend-only field.

Fail-closed worker readiness:
- `perpetualEngineEnabled()` at `api-core.js:464-470` requires engine enabled, `FINANCIAL_PERPETUAL_WORKERS_READY === '1'`, and `financialWritesEnabled()`.
- Current `backend/.env.example` still omits `FINANCIAL_PERPETUAL_WORKERS_READY=0`. Core/Backend owner should add the default-off example and keep the runtime gate closed until the worker supervisor is actually deployed and monitored.
- No hosted Supabase schema parity, live Email/Google staging authentication, actual worker deployment/monitoring, or live financial execution was verified.


## 2026-11-30 final PR #148 exact-head verification (11:17 +07:00)

### Authority and refs
- Checked `chore/shared-ai-coordination` first; GitHub returned 404 for the ref. The latest available coordination rules were read from `main`, `docs/AI_COORDINATION.md`, blob `0ae2655558aaf361e15ace049645ffddb48d80ac`. Ownership remains AI 1 Core/backend, AI 2 Web App/Admin, AI 3 architecture/API contract/integration; route implementation remains outside AI 2 ownership.
- PR #67 is CLOSED / MERGED, exact head `c53fa948a599b560c1319726adfb57be6828b0fa`, merge commit `fbf301f88c5c19db94ea1546c590667a8818e842`. Its exact-head Backend `42498936887`, PostgreSQL Schema `42498936856`, and Frontend `42498936859` runs were recorded as PASS. Do not describe #67 as Draft or attempt to reverse the merge.
- `integration/btcbox-mainline-consolidation-20261108` is absent from the branch search; do not recreate it.
- Current main/base: `9bca99dc449b5adb62ff312b783c77442c40f853`.
- Current PR #148 branch/head: `integration/btcbox-assets-hit-area-20261129` / `8a9495065eaa5e141faf9b7f8e4000d371465b6f`. Compare against main: 8 ahead / 0 behind. The exact diff is 10 files: coordination doc, responsive E2E spec, and eight locale dictionaries. No runtime UI component, API route, SQL, Auth, balance, payout logic, or Spot trading-page layout changed. PR #148 remains OPEN / Draft / unmerged; review submissions and inline review threads are both empty.

### Exact-head PR #148 GitHub Actions
For exact head `8a9495065eaa5e141faf9b7f8e4000d371465b6f`:
- Frontend CI run `46351813213`: PASS, job `141626852982`. Lint, locale validation, UI visual-standard check, exact-decimal check, production build, Chromium installation, production-bundle critical SPA route/responsive Playwright, and screenshot upload all completed successfully.
- Change Guard run `46351813258`: PASS, job `141626852928`.
- Backend CI run `46351813229`: FAIL, job `141626853015`. Backend test step failed; the backend/frontend integration tests, fail-closed deployment preflight, and unified-output checks were skipped.
- Backend job summary: 783 tests, 780 passed, 3 failed.
  1. `backend/tests/bank-withdrawal-manual-payout.test.js`: module fails because it calls global `test()` but imports only assert/fs/path and does not import `test` from `node:test`. Current main source blob: `0ee6638975a7f8f783dc39b1d241992282779431`. Core/Backend owner should add the missing test-runner import; do not alter payout behavior.
  2. `backend/tests/shared-rate-limit.test.js:31-40`: the test asserts exactly 21 `await rateCheckShared(` call sites, but current source count is 22 (`22 !== 21`). Test blob: `b24dc7348f202710c0d18e1ed5a597c2c3f9a536`. Core/Backend owner should reconcile the explicit inventory/count with the current protected routes while retaining every per-scope policy and fail-closed assertion; do not delete a limiter call to satisfy the count.
  3. `backend/tests/withdrawal-manual-payout.test.js:64`: source test expects one contiguous comment sentence. Current `Pages.tsx` source blob `47b51b9f5ea0d857225aff4c0d7ec144a306de5c` wraps that comment across lines; the assertion fails even though the successful-POST explanation remains in the comment. Test blob: `0f23fea89032ec48c3a3d76e8431b202d18eac7d`. Core/Backend owner should normalize whitespace or use a whitespace-tolerant assertion; do not change the customer withdrawal flow for a comment-format assertion.
- No PostgreSQL Schema CI run was returned for this exact PR head. Do not infer schema parity from Frontend/Backend CI.
- Frontend Playwright and screenshot upload are technical evidence only; no independent visual owner acceptance is recorded.

### Current main exact-head Actions
For main SHA `9bca99dc449b5adb62ff312b783c77442c40f853`, the previously recorded push/scheduled runs were rechecked by job lookup:
- Backend CI `46320790655`, job `141528201102`: FAIL.
- Change Guard `46320790593`, job `141528201284`: PASS.
- Scheduled mirror sync `46347640833`, job `141613595858`: PASS; this is not a product acceptance workflow.
- No Frontend CI or PostgreSQL Schema CI run is recorded for this exact main SHA. The commit-workflow query (which returns PR-triggered runs only) returned no runs for main; do not claim a full main CI pass.

### Cross-team contracts and release blockers carried forward
- Perpetual close-position route still reads mutable position and returns `NO_POSITION` before SQL replay; partial-fill retry can derive a changed quantity, and this route has no dedicated `rateCheckShared` close scope. SQL `0041` does lock by user/client_order_id and compares original payload including `reduce_only` / `close_position`, but does not fix API pre-read ordering. Core/API/DB owner: stable close-intent replay before mutable position read (or one atomic close-intent RPC), preserve original intent/hash, add fail-closed shared close limiter, and test full-close, partial-fill, and concurrent retries.
- Admin Perpetual market save remains permission-gated and hardcodes `paused`, but UI/API do not carry persisted `request_id`/canonical hash/exact replay; backend audit/save/flush precedes REST upsert rather than atomic audit+upsert. Admin UI/API/DB owners must define the shared contract; AI 2 must not add a frontend-only field.
- `perpetualEngineEnabled()` requires engine enabled, `FINANCIAL_PERPETUAL_WORKERS_READY=1`, and financial writes. `backend/.env.example` still lacks `FINANCIAL_PERPETUAL_WORKERS_READY=0`; Core/Backend owner should add the default-off example and preflight coverage.
- Hosted Supabase schema parity, real staging Email/Google auth and SMTP behavior, actual Worker deployment/monitoring, and independent visual owner sign-off remain NOT VERIFIED.
- Release state: NOT READY. Keep PR #148 Draft until the Core/Backend CI failures are fixed on a new exact main/PR head, required schema checks are green, all owner reviews and visual acceptance are complete, and the documented release gates are satisfied.
- No PR merge, production deployment, Vercel mutation, hosted Supabase DDL/DML/RLS/Auth/flag change, database reset, real financial operation, real user/session inspection, or locked Spot trading-page layout change was performed.

### Next actions
1. Core/Backend owner fixes the three exact failing backend tests above without weakening rate-limit or payout safety; rerun Backend CI on the resulting exact SHA.
2. AI 2 keeps PR #148 Draft and rechecks the branch against the next main head after the backend owner repair; do not merge.
3. Re-run/verify Frontend and Change Guard on the final exact PR head and obtain any required PostgreSQL Schema CI.
4. Obtain owner visual sign-off and keep hosted schema/auth/worker/live-financial claims marked NOT VERIFIED until independently evidenced.


## 2026-12-01 refreshed integration status — current main 13cf2d9645174b024c4172a299c6b32bef5e2907

### Authority and repository state
- Checked `chore/shared-ai-coordination` first; GitHub returned 404 because no commit exists for that ref. Read the latest available `docs/AI_COORDINATION.md` from `main` (blob `0ae2655558aaf361e15ace049645ffddb48d80ac`). Its ownership split remains AI 1 Core/backend, AI 2 Web App/Admin, AI 3 architecture/API contract/integration; route implementation remains outside AI 2.
- PR #67 is CLOSED / MERGED, exact head `c53fa948a599b560c1319726adfb57be6828b0fa`, merge commit `fbf301f88c5c19db94ea1546c590667a8818e842`. Exact-head Backend `42498936887`, PostgreSQL Schema `42498936856`, and Frontend `42498936859` are PASS. It cannot be returned to Draft.
- Requested branch `integration/btcbox-mainline-consolidation-20261108` is absent from branch search. Do not recreate it.
- Latest main HEAD at refresh: `13cf2d9645174b024c4172a299c6b32bef5e2907`. Compared with previous base `9bca99dc449b5adb62ff312b783c77442c40f853`, main is 5 commits ahead and changes only three backend test files. The current main commit-workflow query returned no PR-triggered runs; combined status contains only Vercel SUCCESS. This connector does not expose push-triggered Actions for main, so do not claim main GitHub Actions are green without a run tied to this SHA.

### Core/Backend test repairs now present on main (not changed by AI 2)
- `backend/tests/bank-withdrawal-manual-payout.test.js`: imports `test` from `node:test` (blob `c99d64d9c12f83c8250048772e436d549140689d`).
- `backend/tests/shared-rate-limit.test.js`: the old 21-call assertion is now 22 (blob `115f8cf4f2dc11397e359851912d35e2fa04c257`). This resolves the stale count failure, but the literal 22 remains a maintenance risk; Core/Backend should consider deriving expected route coverage from an explicit route inventory without weakening any policy or fail-closed assertions.
- `backend/tests/withdrawal-manual-payout.test.js`: the brittle assertion for a source-code comment was removed (blob `158ed955231e6ed4a90984e7f9987eb8d59fdfcc`). The remaining test still verifies stable request ID persistence/retry, excludes fund password and 2FA from stored intent, verifies those secrets are sent only with the request, and checks manual payout SQL authorization/idempotency. This is a test-maintenance change, not evidence of live payout execution.
- These are source-level fixes only. No Backend CI result for current main SHA `13cf2d9645174b024c4172a299c6b32bef5e2907` is available from the current Actions query; a fresh PR run is required to verify them.

### Previous PR #148 status and exact-head evidence
- PR #148 remains OPEN / Draft / unmerged at old head `9d877fb6eb40e3fc3e4149e7b85bd37402f96ac6`, based on `9bca99dc449b5adb62ff312b783c77442c40f853`. Compare against current main: 9 commits ahead / 5 behind; it must not be merged as-is.
- Exact-head Actions for `9d877fb6eb40e3fc3e4149e7b85bd37402f96ac6`: Frontend `46352821529` PASS (production-bundle route/responsive Playwright and screenshot upload completed); Change Guard `46352821419` PASS; Backend `46352821503` FAIL (780/783, with the three Core/Backend test issues now addressed on main). No PostgreSQL Schema CI run was returned. PR reviews and inline review threads are empty.
- The 44px Assets action hit-area test, 2-column below 400px / 4-column from 400px, label fit and grid-containment checks are retained. Eight locale files parse and share identical key sets; all ten bank-withdrawal UI strings and `Next funding` are present.

### Refreshed candidate on current main
- New integration branch: `integration/btcbox-assets-hit-area-20261201`, created directly from current main `13cf2d9645174b024c4172a299c6b32bef5e2907`.
- Carried forward only the existing AI 2-owned changes from PR #148: `frontend/e2e/responsive-visual-qa.spec.ts`, eight locale dictionaries, and this coordination document. No backend route/test, SQL, Auth, balances, payout implementation, or Spot trading-page layout was changed.
- Pre-commit structural checks: all eight locale JSON files parse; all eight key sets are identical; all eleven required UI source keys are present; the 44px hit-area assertion is present. These checks do not replace CI.
- Final commit SHA and PR number must be appended after the GitHub contents commits and Draft PR are created. Exact-head Backend, Frontend, Change Guard, and any required PostgreSQL Schema CI must then be checked.
- PR #148 is superseded by this refreshed candidate and remains Draft until the replacement PR is established; do not merge either candidate.

### Cross-team risks and release boundary
- Perpetual close-position API still reads mutable position and can return `NO_POSITION` before SQL replay; partial-fill retry can derive changed quantity; no dedicated shared close rate-limit scope is present. Core/API/DB owner: stable close-intent replay before mutable position read (or atomic close-intent RPC), preserve original intent/hash, dedicated fail-closed limiter, and full-close/partial-fill/concurrent retry tests.
- Admin Perpetual market save still lacks persisted request_id/canonical hash/exact replay and atomic audit+upsert. Admin UI/API/DB owners must define the shared contract; AI 2 must not add a frontend-only field.
- `perpetualEngineEnabled()` requires engine enabled, `FINANCIAL_PERPETUAL_WORKERS_READY=1`, and financial writes. `backend/.env.example` still needs explicit `FINANCIAL_PERPETUAL_WORKERS_READY=0`; Core/Backend owner action.
- Hosted Supabase schema parity, real staging Email/Google authentication, SMTP behavior, actual Worker deployment/monitoring, and independent visual owner acceptance remain NOT VERIFIED.
- Release state remains NOT READY. Keep the replacement PR Draft until exact-head CI, required schema checks, owner reviews, and visual acceptance are complete.
- No PR merge, production deployment, Vercel mutation, hosted Supabase DDL/DML/RLS/Auth/flag change, database reset, real financial operation, real user/session inspection, or locked Spot trading-page layout change was performed.


## 2026-12-01 Draft PR #150 created
- Draft PR: https://github.com/avali9308-code/btcboxcdt/pull/150, base `main`, head branch `integration/btcbox-assets-hit-area-20261201`, unmerged. It was opened at source head `f08e3c9144c89349cac212adf5fdba0f745034f9` after a clean refresh from main `13cf2d9645174b024c4172a299c6b32bef5e2907`; the PR contains exactly 10 changed files (coordination document, responsive E2E spec, eight locale dictionaries), 10 commits ahead / 0 behind at creation.
- PR #150 must remain Draft. Exact-head CI for the post-creation coordination-document commit must be queried after the branch head is finalized; the pre-creation structural validation is not a CI substitute.
- PR #148 remains an older Draft candidate at `9d877fb6eb40e3fc3e4149e7b85bd37402f96ac6`, 9 ahead / 5 behind current main, with historical Frontend/Change Guard PASS and Backend FAIL. Treat #148 as superseded; do not merge it. Keep the replacement PR #150 as the only current candidate for owner review.
- The current main source changes address the three previously reported backend unit-test failures, but no GitHub Actions results for main SHA `13cf2d9645174b024c4172a299c6b32bef5e2907` were exposed by the available commit-workflow query (which filters PR-triggered runs). The new PR's exact-head Backend run is required before concluding the fixes pass CI.
- No PostgreSQL Schema CI result, hosted Supabase parity, authenticated Email/Google staging verification, actual Worker deployment/monitoring, or independent visual owner sign-off is established by opening this PR.


## 2026-12-01 exact candidate CI and API/SQL contract review

### Exact candidate evidence
- Candidate branch head immediately before this evidence append: `338d7ffbbe262964c7f0864e673645a1a63ef040`; base main: `13cf2d9645174b024c4172a299c6b32bef5e2907`; compare: 11 ahead / 0 behind; 10 changed files.
- Draft PR #150 is OPEN / unmerged / Draft / mergeable=true. No submitted reviews or inline review threads. PR #148 remains OPEN / Draft but is superseded and 5 commits behind main; do not merge it.
- Exact-head Backend CI `46567202736`, job `142369040999`: PASS. Job log confirms 785 backend tests passed / 0 failed; backend/frontend integration test 1 passed / 0 failed; deployment preflight passed with CI-only dummy credentials and all financial cutover flags explicitly disabled. Preflight checks configuration shape only and does not connect to Supabase or verify schema/data.
- Exact-head Change Guard `46567202738`, job `142369041281`: PASS.
- Exact-head Frontend CI `46567202779`, job `142369041117`: IN PROGRESS at this evidence update. Lint, locale validation, visual-standard check, exact-decimal checks, production build, and Chromium installation passed; production-bundle critical SPA route/responsive Playwright remained in progress and screenshot upload was pending.
- No PostgreSQL Schema CI run was returned for this candidate. The evidence update itself creates a documentation-only descendant and will trigger a fresh exact-head PR check; re-query all workflows for the resulting SHA.

### Close-position API/SQL parity and test coverage
- Current main `backend/api-core.js` blob `8676140b32b5589a10f9eb2416b6f3591466b6b7`, close route around lines 3801-3824: authentication, frozen-account rejection, `perpetualEngineEnabled()`, symbol/client_order_id validation, and `user.uid` scoping are present. The route reads the mutable position and returns `NO_POSITION` before calling `perp_submit_order`; it derives the RPC quantity from the current position. Full-close retry can therefore be rejected before SQL replay; partial-fill retry can derive a different quantity.
- SQL `0041_perpetual_contract_v1.sql` blob `b54d6a03a8396896421b68be483e8f2931a69502`, lines 473-530: transaction advisory locks by user/client_order_id and symbol; duplicate lookup occurs before market/risk checks; payload equality includes symbol, type, side, leverage, quantity, reduce_only, close_position, and price; exact replay returns the stored order. SQL idempotency is stronger than the API call order.
- `backend/tests/perpetual-api-contract.test.js` blob `9ca55dac6277ab0afac7f0b4b4e83bbea41a184f` has a close-position test named “perpetual close-position is reduce-only market order and rejects when no position”; it asserts NO_POSITION, reduce_only/close_position flags, market type, and opposite-side selection, but does not assert replay-before-position-read, full-close/partial-fill retries, concurrency, or a dedicated shared limiter.
- `backend/tests/perpetual-sql-contract.test.js` blob `86784b6f88f8d46cc568fedb8097c45b75092a08` verifies SQL idempotency and both close/reduce flags at source level; it is not live PostgreSQL execution.
- Core/API/DB owner proposal: resolve stable client-order replay before mutable position pre-read (or use one atomic close-intent RPC), persist the original request quantity/hash, add a dedicated fail-closed shared close limiter, and add full-close, partial-fill, and concurrent retry tests. AI 2 does not edit the route or SQL.

### Admin and worker contracts
- Current Admin UI blob `3cc04948a182ea66fa49796b11a596023b869dd3` still gates `savePerpMarket` on `system_config.write`, hardcodes `status: "paused"`, and sends no request_id.
- Client API blob `4e1cabbf219dd35a959d3be933031cb182cbdd7b` types `saveAdminPerpMarket` without request_id/hash/replay. Backend route in `api-core.js` independently enforces `system_config.write` and paused status, but writes audit/save/flush before REST upsert; no atomic request-id/hash/exact-replay contract exists. Admin UI/API/DB owners must agree the contract before AI 2 adds a client field.
- `perpetualEngineEnabled()` still requires engine enabled, `FINANCIAL_PERPETUAL_WORKERS_READY=1`, and financial writes. Current `backend/.env.example` blob `18292ce49bb3a11e3e3e855b5744348ab9f082dd` documents `FINANCIAL_PERPETUAL_ENGINE_ENABLED=0` but omits `FINANCIAL_PERPETUAL_WORKERS_READY=0`; Core/Backend owner action.
- Hosted Supabase schema parity, real Email/Google staging authentication, actual Worker deployment/monitoring, and independent visual owner acceptance remain NOT VERIFIED. Release state remains NOT READY.


## 2026-12-01 current exact-head CI completion update for source head c383fd0e5d492626679fbf82c257e39631c7aa8f
- Backend CI `46567725545`, job `142370815898`: **PASS**. Job log confirms 785/785 backend tests passed, backend/frontend integration test 1/1 passed, and unified output checks passed. Deployment preflight passed using CI-only dummy credentials; all financial cutover flags were explicitly 0. The preflight is configuration-shape validation only and does not connect to Supabase or establish hosted schema/data parity.
- Change Guard `46567725586`, job `142370816083`: **PASS**.
- Frontend CI `46567725549`, job `142370815795`: still **IN PROGRESS** at this update. Lint, all locale dictionaries, UI visual-standard, exact-decimal checks, production build, and Chromium installation passed. Production-bundle SPA route/responsive Playwright is running; screenshot upload is pending.
- No PostgreSQL Schema CI run was returned for this candidate. The current code diff contains no SQL or backend implementation changes, but absence of a schema workflow is not hosted schema parity evidence.
- This documentation-only update creates a new PR head; verify Actions against that new exact SHA before claiming final CI completion. PR #150 remains Draft / unmerged. Release state remains NOT READY.


## 2026-12-02 exact-head verification and release handoff

### Authority and refs
- Checked `chore/shared-ai-coordination` first; GitHub returned 404 (`No commit found for the ref`). Read the current main coordination file (blob `0ae2655558aaf361e15ace049645ffddb48d80ac`) and the active candidate's coordination file (blob `858cd779ae9c6b4cdc7153ad50871e5888b34bdb`). Ownership remains AI 1 Core/backend, AI 2 Web App/Admin, AI 3 architecture/API contract/integration; route implementation remains outside AI 2.
- PR #67 is CLOSED / MERGED, not Draft: exact head `c53fa948a599b560c1319726adfb57be6828b0fa`, merge commit `fbf301f88c5c19db94ea1546c590667a8818e842`. Exact-head PR-triggered Actions: Backend `42498936887` PASS, PostgreSQL Schema `42498936856` PASS, Frontend `42498936859` PASS; raw Actions API confirmed all three runs' `head_sha` equals the PR #67 head.
- Requested branch `integration/btcbox-mainline-consolidation-20261108` is absent from branch search. PR #67 retains that historical head ref in its metadata, but it is merged and the branch is not present; do not recreate it or try to revert its Draft state.
- Latest main HEAD: `13cf2d9645174b024c4172a299c6b32bef5e2907`.
- Current AI 2 candidate: `integration/btcbox-assets-hit-area-20261201`, source HEAD `044dc41f279305444c7034fd18e62a385771b16c`, based on current main; compare is 13 ahead / 0 behind. PR #150 is OPEN / Draft / unmerged / mergeable=true, with no submitted reviews, no inline review threads, and no requested reviewers. PR #148 remains an older superseded Draft; do not merge either candidate.

### Exact candidate CI — source HEAD 044dc41f279305444c7034fd18e62a385771b16c
The raw GitHub Actions endpoint filtered by `head_sha=044dc41f279305444c7034fd18e62a385771b16c` returned exactly these three PR-triggered runs, each with that exact `head_sha` and completed success:
- Frontend CI `46568003891`, job `142371752014`: PASS. Steps include install, lint, all locale dictionaries, UI visual-standard check, exact-decimal checks, production build, Chromium install, production-bundle critical SPA route/responsive Playwright, and responsive screenshot upload; every step completed successfully.
- Change Guard `46568003864`, job `142371751952`: PASS.
- Backend CI `46568003872`, job `142371752193`: PASS. Steps include unified frontend/backend build, backend tests, backend/frontend integration tests, fail-closed deployment-configuration-shape preflight, and unified output/entrypoint checks; every step completed successfully.
- Combined commit status endpoint returned no legacy status entries; the three exact-head Actions runs above are the CI evidence. No PostgreSQL Schema CI run was returned for this candidate. Backend preflight uses CI-only configuration and does not connect to hosted Supabase or prove hosted schema/data parity.
- PR #150 changes exactly ten files: this coordination document, `frontend/e2e/responsive-visual-qa.spec.ts`, and eight locale dictionaries (de/en/es/it/ja/pt/vi/zh-CN). It contains no runtime UI component, API route, backend route/test, SQL, Auth, balance, payout implementation, or Spot trading-page layout change.

### Current-source contract review (main)
- Perpetual close route in `backend/api-core.js` (blob `8676140b32b5589a10f9eb2416b6f3591466b6b7`, close route around lines 3801-3824): requires authenticated user, rejects frozen accounts, checks `perpetualEngineEnabled()`, validates symbol/client_order_id, and scopes the position read/RPC to `user.uid`. It then reads mutable position before `perp_submit_order`; missing position returns `NO_POSITION` before SQL replay, and RPC quantity is derived from the current position. No dedicated `rateCheckShared` close-position scope is present.
- SQL `0041_perpetual_contract_v1.sql` (blob `b54d6a03a8396896421b68be483e8f2931a69502`) takes user/client_order_id and symbol advisory locks, checks an existing order before market/risk checks, compares the original payload including quantity, price, `reduce_only`, and `close_position`, and returns the stored order on exact replay. SQL idempotency is stronger than the API call order; it does not by itself fix the API pre-read race.
- `backend/tests/perpetual-api-contract.test.js` (blob `9ca55dac6277ab0afac7f0b4b4e83bbea41a184f`) checks close flags, market type, and no-position rejection, but not replay-before-position-read, full-close/partial-fill/concurrent retries, or a dedicated close limiter. Core/API/DB owner proposal remains: stable close-intent replay before mutable position read (or one atomic close-intent RPC), preserve original intent/hash, add a dedicated fail-closed shared limiter, and test full-close, partial-fill, and concurrent retries. AI 2 does not edit route or SQL implementation.
- Admin Perpetual UI (blob `3cc04948a182ea66fa49796b11a596023b869dd3`) checks `system_config.write` and sends status `paused`, but does not send a persisted request_id. Client API (blob `4e1cabbf219dd35a959d3be933031cb182cbdd7b`) has no Perpetual request_id/hash/exact-replay contract. Admin UI/API/DB owners must agree on request_id, canonical payload hash, exact replay, mismatch rejection, and atomic audit+upsert before AI 2 changes the client contract.
- `perpetualEngineEnabled()` in the same backend blob requires engine enabled, `FINANCIAL_PERPETUAL_WORKERS_READY=1`, and `financialWritesEnabled()`. `backend/.env.example` (blob `18292ce49bb3a11e3e3e855b5744348ab9f082dd`) only documents `FINANCIAL_PERPETUAL_ENGINE_ENABLED=0`; Core/Backend owner should add explicit `FINANCIAL_PERPETUAL_WORKERS_READY=0` and preflight coverage. No hosted flag was changed.

### Release state and next actions
- Technical CI for source HEAD `044dc41f279305444c7034fd18e62a385771b16c`: Backend PASS, Frontend PASS (including production-bundle route/responsive Playwright and screenshot upload), Change Guard PASS. No PostgreSQL Schema CI evidence for this candidate.
- Hosted Supabase schema parity, actual staging Email/Google authentication and SMTP behavior, Worker deployment/monitoring, and independent owner visual acceptance remain NOT VERIFIED. CI preflight is configuration-shape validation only. Release remains NOT READY.
- Keep PR #150 Draft / unmerged. Next: Core/API/DB owner resolves close-intent replay/rate-limit contract; Admin UI/API/DB owners agree the request-id/hash/atomic audit contract; Core/Backend owner documents the Worker-ready default-off variable; obtain required schema, staging-auth, worker, review, and visual sign-off evidence before any release decision.
- No PR merge, production deployment, Vercel mutation, hosted Supabase DDL/DML/RLS/Auth/flag change, database reset, real financial operation, real user/session inspection, or locked Spot trading-page layout change was performed.


### Follow-up verification — 2026-12-03

- PR #150 current branch head is still `9006c20629e16210a2dc565654315903b3caa6ef` (verified from PR metadata). It remains OPEN / Draft / unmerged; mergeable=true. Base main is `13cf2d9645174b024c4172a299c6b32bef5e2907`.
- Exact-head PR Actions query returned three completed successful runs, all filtered by this exact head SHA: Backend CI `46800924891` (PASS), Frontend CI `46800924916` (PASS), and Change Guard `46800924966` (PASS). This supersedes the 2026-12-02 in-progress note above. Frontend completion now confirms the production-bundle SPA route/responsive Playwright and screenshot-upload steps completed; this is automated technical evidence, not independent owner visual sign-off.
- No PostgreSQL Schema CI run is present for PR #150's exact head. Do not infer schema parity from Backend CI.
- The coordination source on main still names `integration/btcbox-acceptance-20261123` / PR #102. That branch is at `92a32c2d2c40ad8bfd1d53785411d4cdc67424ca`, PR #102 is CLOSED / MERGED at `f6d62d21e94a234044221320158eeab0d230e1f4`, and the branch is 0 ahead / 500 behind main `13cf2d9645174b024c4172a299c6b32bef5e2907`. Its exact PR-head Actions were Backend `45215510605` PASS, PostgreSQL Schema `45215510558` PASS, Change Guard `45215510283` PASS, but Frontend `45215510322` FAIL. The merge commit's Actions were Backend `45231863176` PASS, PostgreSQL Schema `45231863271` PASS, Change Guard `45231863170` PASS, Frontend `45231863285` FAIL. Frontend logs show the mobile production-bundle suite had 39 failures (127 passed); representative root causes include ambiguous duplicate accessible “Collapse chart” buttons in `frontend/e2e/redesign.spec.ts:191` and a Spot limit-price locator resolving to a zero-height/nonexistent element at line 227. Earlier PR-head run also had mobile route heading mismatches and 44 failures (131 passed). These are historical defects on the superseded PR #102 line, not evidence that PR #150's exact-head Frontend run failed.
- PR #67 is confirmed CLOSED / MERGED; its historical branch `integration/btcbox-mainline-consolidation-20261108` no longer exists. Do not recreate it or attempt to change PR #67's Draft state.
- The newer active candidate remains PR #150; do not modify the merged PR #102 line or merge PR #150. Outstanding release blockers remain hosted Supabase schema parity, real staging Email/Google auth, Worker deployment/monitoring, independent visual owner acceptance, PostgreSQL Schema CI for PR #150, and cross-team Perpetual/Admin contract work listed above.
- No runtime code or tests changed in this follow-up. Only this coordination evidence was added; the commit SHA for this documentation update is recorded by the resulting GitHub commit. Exact-head Actions will be rechecked after the documentation-only commit.


## 2026-12-03 exact-head integration checkpoint

- Authority check: attempted `chore/shared-ai-coordination` first; GitHub returned 404 (no commit for that ref). Read current `main/docs/AI_COORDINATION.md`, blob `0ae2655558aaf361e15ace049645ffddb48d80ac`. It defines AI 1 Core/backend, AI 2 Web App/Admin, AI 3 architecture/API integration; route implementation remains outside AI 2. It identifies the Nov-23 acceptance line / PR #102 as historical coordination context; PR #102 is now merged.
- PR #67 is CLOSED / MERGED, exact head `c53fa948a599b560c1319726adfb57be6828b0fa`, merge commit `fbf301f88c5c19db94ea1546c590667a8818e842`. Exact-head PR workflow runs: Backend `42498936887` PASS; PostgreSQL Schema `42498936856` PASS; Frontend `42498936859` PASS. It cannot be kept Draft after merge; do not attempt to reverse it.
- Requested historical branch `integration/btcbox-mainline-consolidation-20261108` is absent from branch search (no exact match). Nearby dated mainline branches exist, but are not substituted without an owner-directed scope change.
- Active Assets candidate PR #150 remains OPEN / Draft / unmerged, branch `integration/btcbox-assets-hit-area-20261201`, exact head at checkpoint `a454d3a255288ff7774ef7f9cc3e3a830460c3eb`; base `main` at `13cf2d9645174b024c4172a299c6b32bef5e2907`; compare 15 ahead / 0 behind; 10 changed files. PR reviews: none; inline review threads: none.
- Exact-head PR Actions for `a454d3a255288ff7774ef7f9cc3e3a830460c3eb`: Backend `47026526124` PASS (unified build, backend tests, backend/frontend integration tests, fail-closed configuration-shape preflight, output checks); Change Guard `47026526064` PASS; Frontend `47026526091` IN PROGRESS. Frontend job `143980688268`: install, lint, locale checks, visual standard, exact decimal checks, production build, Chromium install all PASS; production-bundle SPA route/responsive Playwright is still running; screenshot upload is pending. Combined commit status endpoint returned no legacy status entries; workflow-run results above are the authoritative check evidence. No PostgreSQL Schema CI run was returned for this candidate.
- The PR #150 diff remains limited to `docs/AI_COORDINATION.md`, `frontend/e2e/responsive-visual-qa.spec.ts`, and eight locale dictionaries (10 files total). No runtime component, API route, backend/SQL, Auth, balance, payout implementation, or locked Spot trading layout changes are present in the branch compare.
- SQL/API risks remain as previously recorded: Perpetual close-position full/partial retry ordering and dedicated shared limiter are Core/API/DB work; Admin Perpetual request_id/hash/exact replay and atomic audit/upsert are cross-owner work; Core/Backend must document `FINANCIAL_PERPETUAL_WORKERS_READY=0`. Do not modify route/SQL implementation under AI 2 ownership.
- Release blockers remain: finish exact-head production-preview Playwright and screenshot upload; obtain required schema verification; verify hosted Supabase parity and staging Email/Google authentication only through separately authorized read-only/staging procedures; verify Worker deployment/monitoring; obtain independent visual owner acceptance and required owner reviews. Backend preflight is CI-only and does not establish hosted state or live financial execution.
- No source/test changes in this checkpoint. No PR merge, production deployment, Vercel mutation, hosted Supabase DDL/DML/RLS/Auth/flag change, database reset, financial operation, real user/session inspection, or locked trading-page layout change was performed.
- Next: wait for and inspect Frontend run `47026526091` on this exact SHA; capture final route/responsive result and screenshot artifact; only then decide whether a narrow in-scope test/doc follow-up is needed. Keep PR #150 Draft.
