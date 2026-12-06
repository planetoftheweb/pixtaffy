# Run 4 port decision and verification

Base and origin/main: 51f8d03. Branch: fix/pt-key-stage2-run4. No commits were made.
Captured patch SHA-256 prefix e484629fa335d0d1 matches the run prompt.

Ported the reviewed fixed-message OpenAI mapper verbatim, localized refine guidance,
empty-refine validation before key resolution, wording and layout preservation,
explicit aspect-ratio recomposition and optional canvas-fill guidance. Non-refine
prompt behavior remains unchanged. Warnings contain only safe metadata.

Client submits require text and an idle state, retain the text for retries, and
never resize implicitly. The initial target is the source ratio. Existing
aria-disabled, sibling Tip and screen-reader reason patterns remain in place.
No native title or disabled attribute was added to refine buttons.

Dropped authService changes: current hydratePreferences already maps folder
presets through normalizePreset, preserving legacy model normalization. The old
second assignment would overwrite that result. Folder-store hydration already
handles useFolderPresets and serialization already preserves it. Dropped the
patch's auth-only tests. Dropped redundant .env.example placeholders already
present from #65 (called #63 in the task). Ignored mcp/package-lock.json.

Main's normalization, GA model IDs, OpenAI complexity and quality guards, Gemini
key fallback, authentication and feature gates, encryption, migration and admin
listing are preserved. A source comparison verified unchanged regions. No rules,
collection access patterns, flags, credentials or production data were changed.

Tests: 427 root tests and 226 functions tests passed via npm test. The focused new
userKeyGeneration suite runs 21 tests, including all 12 status/code cases,
non-JSON and transport failures, success, localized prompts, empty refine,
explicit recompose, forceFillCanvas, legacy normalization and the negative leak
test. Failure assertions in the new security test do not echo private fixtures.
The existing design-67-70 test needed one selector update because the modal now
uses applyRefinementDisabled; this is the one extra focused test file allowed by
the task. UI source-evaluation bindings were updated for the same shared state.

Commands and results:
- npm test: PASS, 427 root and 226 functions tests.
- npm run typecheck: PASS, exit 0.
- npm run build: PASS, exit 0, including prebuild tests, hosting env guard,
  whats-new check and postbuild secret scan. Dummy VITE_FIREBASE_* values were
  supplied in the process only. No deployment was run.
- npm --prefix functions run build: PASS.
- npm --prefix functions run lint: PASS.
- Root has no lint script. npm run check:no-native-selects: PASS.
- node --check e2e/refine-preservation.mjs: PASS.
- git diff --check: PASS.
- Public HTTPS GET of the live root: HTTP 200 with the exact expected app title.

Local browser limitation: node e2e/refine-preservation.mjs was attempted with
system Chrome and the installed Playwright headless shell. Both exited before
opening a page with SIGABRT or SIGTRAP; cleanup reported EPERM. No screenshots
could be captured. The 390px refine flow, rendered font sizes, and guest toolbar
and #105 banner checks at 390px and 1280px remain UNVERIFIED. The adapted script
uses current source accessible names, aria-disabled checks, synthetic process
configuration, and aborts all external HTTPS. A browser-capable checker must run
it to produce refine-390-dark.png and refine-390-light.png. The guest toolbar
screenshots also remain outstanding. No successful visual check is claimed.

SIGNIN, KEYFLOW and STRANGER live checks are N/A under the guest-only owner rule.
The emulator auth flow was not run because there is no test-account opt-in.
The server unit tests use only mocked Firestore, flags, fetch and dummy fixtures.
There were no Auth API actions, production backend probes, production writes,
Command Center writes, deployments, flag flips, migrations or live generations.
The public-site HTTP/title probe was read-only.

The initial test run encountered an inherited malformed Git configuration.
GIT_CONFIG_COUNT=0 fixed command execution for this process without changing
repository configuration. Safe-bin PATH, the Node spawn shim and output redaction
were used for verification child commands. No credential files were inspected
for credentials and no environment contents were dumped.

Harness gates, the independent checker and the single full origin/main...HEAD
report-only review remain harness responsibilities. No duplicate review was
started. HEAD remains at the base, so the harness must commit the working diff
before reviewing that revision range. This note is placed in verify/run4 for
collection by the harness because writing .harness-runs is expressly prohibited.
