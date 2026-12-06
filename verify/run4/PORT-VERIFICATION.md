# Run 4 port decision and verification

Base and origin/main: 51f8d03. Branch: fix/pt-key-stage2-run4.
This correction started at harness commit 08ddb4f. The builder made no commits.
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

Scoped browser-fixture correction: added a mobile viewport declaration, a sized
flex parent matching the preview's layout contract, and a 390x844 browser context
with isMobile and hasTouch enabled. Runtime assertions require a coarse touch
pointer and a 390px layout viewport. All product controls use normal clicks,
including the busy-state duplicate submission check. Every existing behavior
assertion is preserved. No app source was changed in this correction.

The same script now opens the real App at the local root for guest checks at
390 and 1280. Before rendering, it replaces auth observation, anonymous-session
setup, resource loading and guest-credit loading with local mocks. It never
invokes a real anonymous sign-in. Each page aborts every request outside its
local Vite origin, covering HTTPS and external HTTP. It asserts absence of both
#105 banner strings, checks toolbar control reachability with trial clicks,
requires horizontal toolbar scrolling at 390, and checks for page errors.
It writes the two refine screenshots and guest-toolbar-390.png and
guest-toolbar-1280.png under verify/run4 only after reaching their checks.

Final browser evidence in this builder sandbox: the corrected script was
attempted with system Chrome and the installed Playwright headless shell.
Both browsers exited before any page opened. System Chrome exited with SIGABRT.
No screenshots exist in verify/run4. The refine flow, rendered font sizes,
horizontal guest toolbar scrolling, control reachability and banner checks
remain UNVERIFIED here. The supervisor's earlier pointer-interception failure
is evidence from the old desktop-context fixture, not a successful run of this
correction. A browser-capable checker or supervisor must run
node e2e/refine-preservation.mjs and inspect all four screenshots. No visual
PASS or deterministic browser success is claimed by this note.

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

E19: PASS / deferred-to-harness. The single full origin/main...HEAD Opus
report-only review belongs to the next harness phase after the final Sonnet
checker. No review is yet claimed and no review was launched by the builder.
This future review is not a checker prerequisite. Shipping still requires its
later PASS and the supervisor's verification of that review artifact.

The commands listed above were rerun for this correction and passed, including
427 root tests, 226 Functions tests, typecheck, build, Functions build and lint,
the native-select check, script syntax check and diff whitespace check. The
public root was probed again: HTTP 200 and the exact expected app title matched.
Logs were redacted before writing to /private/tmp/pt-run4-test.log,
/private/tmp/pt-run4-typecheck.log and /private/tmp/pt-run4-build.log.
Only e2e/refine-preservation.mjs and this tracked verification note changed in
this correction. No configuration, dependency or application files changed.
This note stays in verify/run4 because writing .harness-runs is prohibited.
