# Run 4 port decision and verification

Base and origin/main: 51f8d03. Branch: fix/pt-key-stage2-run4.
This final scoped correction changes only the guest section of the browser test
and this note. The builder made no commits. The passing refine block is unchanged.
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
- The earlier run recorded HTTP 200 with the exact expected live app title.
  This final scoped correction did not repeat the public-site probe.

Second scoped browser correction: preserved the viewport meta tag, sized flex
parent and coarse-touch 390x844 context. The panel toggle now receives focus and
Enter, followed by a bounded visible-dialog wait before locating descendants.
There is no forced opening pointer click or DOM event dispatch. The busy-state
negative test alone uses send.click({ force: true }) to exercise the handler's
duplicate-submit guard despite aria-disabled. It still requires exactly one
action. Enabled controls use normal interaction. All other behavior assertions,
including retained text, retry, modal keyboard submit, explicit recompose,
source-size default and the visible 12px minimum, remain in the committed script.
No application source was changed.

The same script now opens the real App at the local root for guest checks at
390 and 1280. Before rendering, it replaces auth observation, anonymous-session
setup, resource loading and guest-credit loading with local mocks. It never
invokes a real anonymous sign-in. Each page aborts every request outside its
local Vite origin, covering HTTPS and external HTTP. It asserts absence of both
#105 banner strings before and after recovery, and checks for page errors.
At both widths, genuine downward and upward wheel gestures outside the toolbar
exercise scrolling. Home navigation returns to the top and recovers the controls.
Only containers that actually overflow must scroll horizontally. Every control
must then accept a trial click and keyboard focus, fit inside the viewport and
remain unclipped by horizontal overflow ancestors. A toolbar whose icons fit
is valid. This removes the invented requirement that 390px must overflow.
It writes the two refine screenshots and guest-toolbar-390.png and
guest-toolbar-1280.png under verify/run4 only after reaching their checks.

Final guest-scroll correction: the supplied checker evidence confirms the refine
block passes, including its preserved assertions, 390px screenshots and 12px
check. Its source is unchanged. Guest startup now waits for the real signed-out
studio heading, which renders only after auth resolution, then fonts and stable
toolbar/page geometry. Bounded readiness/layout failures use fixed diagnostics.
The fixture blurs startup focus, presses Home and waits for the top and stable
layout before scrolling. A geometry-based point prefers the header above the
toolbar and falls back to other outside bands. elementFromPoint must verify an
outside target immediately before each wheel gesture, or the test fails.
Normal 650-down and 1400-up wheel gestures exercise the existing handlers.
After wheel-down and layout settle, the script records the observed inert-control
count and whether the page scrolled. Neither collapse nor page movement is required
when the guest content fits or handlers keep the toolbar expanded. Recovery always
requires every control to be non-inert, including any controls that did collapse.
Home reaches physical scroll zero; a second Home requests recovery if the first
was consumed by scrolling. Geometry must settle again before the fit, horizontal
and vertical clipping, trial-click and focus assertions. Both forbidden-banner
checks, conditional horizontal-scroll checks and zero-page-error assertion remain.
No product handlers or state are bypassed. Run the actual script from the repository
cwd so Tailwind v4 scans the correct source tree and all screenshots are styled.
PIXTAFFY_TEST_ROOT alone does not correct Tailwind's process.cwd scan base.

Browser evidence: the latest supplied Sonnet result ran the actual script from
repository cwd with styled output. E13/E14 passed, including the 390 touch refine
flow, behavior assertions, screenshots and 12px check. E15 stopped at the old
mandatory inert-collapse wait. This correction removes that invented prerequisite
and records only observed collapse/scroll state with fixed labels and counts.
The builder did not repeat unavailable Chrome launches. The Sonnet checker must
run node e2e/refine-preservation.mjs FROM THE REPOSITORY CWD, inspect all four
screenshots, then MOVE the four untracked PNG outputs to its evidence directory
before the final fingerprint. Both banner checks, real wheel-down/up, Home recovery,
conditional horizontal scrolling, control reachability, zero page errors and both
guest screenshots remain mandatory. No new browser PASS is claimed here.

FOLLOWUPS: ActionButton is declared inside ImageDisplay and remounts on render.
The reported lost pointer activation belongs to a separate product followup.
This correction uses accessible keyboard activation and leaves that source
unchanged. If the dialog never appears, the committed browser test fails.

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

Local gates rerun for this correction all exited 0: npm test (427 root tests and
226 functions tests), npm run typecheck, npm run build (dummy process-only config,
including prebuild and postbuild), npm --prefix functions run build,
npm --prefix functions run lint, npm run check:no-native-selects,
node --check e2e/refine-preservation.mjs and git diff --check. Root has no lint
script. Logs passed through job redact before writing to
/private/tmp/pt-run4-recovery-tests.log, /private/tmp/pt-run4-recovery-types.log,
/private/tmp/pt-run4-recovery-build.log, /private/tmp/pt-run4-recovery-lint.log and
/private/tmp/pt-run4-recovery-checks.log. Safe-bin PATH and the spawn shim were used.
Browser execution is deferred to the browser-capable checker, with no repeat
builder launch. Only e2e/refine-preservation.mjs and this tracked verification note
changed. No configuration, dependency or application files changed. This note
stays in verify/run4 because writing .harness-runs is prohibited.
