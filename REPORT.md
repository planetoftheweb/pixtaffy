# F3 Brand Lock Builder report

Branch: feat/nb3-features-20261208. Existing HEAD: 4813b54 (harness round 1). Builder: Codex. No other agent or external review was launched. Harness checker remains pending.

## Changes

Brand Lock is owned by App and appears in the actual ControlPanel toolbar for Nano Banana 3, including its OpenRouter route. The EditPanel has the same control, an effective input capacity, automatic local palette status and Fix colors through the existing recolor and new-version result path. Whole-image Brand Lock edits use the same creative backend and normal credit or saved-key route. Lock-off paths retain their previous payload shape.

Generation carries optional validated reference bytes through normal funded OpenRouter or saved-key Gemini/OpenRouter requests. Funded requests retain OPENROUTER_API_KEY and google/gemini-nano-banana-3. Lock-on Gemini generation does not substitute another model. Reference sets participate in funded retry identity, while creative fingerprints already include every reference. OpenAI references, invalid MIME/base64 and oversize counts fail before provider access or reservation.

References are resolved from owned local history/cache, durable uploaded assets or newest folder/deck versions. Uploaded blobs use owner-scoped reserved IndexedDB keys and survive history pruning and page reloads. Writes are read back before an id is accepted. Every reference has a maximum 2048-pixel edge and 400,000 base64 characters, using progressive JPEG compression/downscaling or explicit rejection when needed. Large transparent assets are flattened onto white for JPEG encoding. Complete inputs including source and mask are capped at 9,000,000 base64 characters, and serialized requests at 9,500,000 UTF-8 bytes, below the 10 MB callable ceiling. Client entry points and server validation refuse oversized complete requests before spend. No reference is truncated or silently dropped. Presets persist normalized flags and ids without bytes, including folder presets. Missing ids are visible and block use until resolved or removed.

Active palette colors, optional structured active style fonts and explicitly labeled active guideline/custom-instruction fonts flow through the real App JSX to ControlPanel and ImageDisplay/EditPanel. Original generation metadata is unchanged. The palette check uses 64-pixel sampling, 16-step RGB buckets, a 3 percent coverage threshold and CIELAB Delta E 76 tolerance 18. Transparent pixels and neutral RGB backgrounds with spread at most 16 are ignored. It calls no model or network API.

The preceding F3 round added the saved-key adapter payload and preset sanitation/comparison wiring. This corrective round changes no tooling or unrelated test mocks. Its only extra implementation file is services/userApiKeyService.ts, with a two-line addition because it is the actual saved-key callable entry point; the client must count its source image as well as references before sending. The new root test is imported by an existing root test so package.json and tooling remain untouched.

## Tests and commands

All Node work used the supervisor safe-bin PATH and safe-spawn NODE_OPTIONS. Stored command output passed through redact. Test workers were capped at 2.

- npm test: PASS, 504 root tests and 324 functions tests, zero failures. Log: /Users/otis/supervisors/pt-nb3-features/f3-round2-root-tests.log.
- npm --prefix functions test, independent full pass: PASS, 324 tests, zero failures. This includes functions build. Log: /Users/otis/supervisors/pt-nb3-features/f3-round2-functions-tests.log.
- npm run typecheck: PASS. Log: /Users/otis/supervisors/pt-nb3-features/f3-round2-typecheck.log.
- npm --prefix functions run build: PASS. Log: /Users/otis/supervisors/pt-nb3-features/f3-round2-functions-build.log.
- npm --prefix functions run lint: PASS. Log: /Users/otis/supervisors/pt-nb3-features/f3-round2-functions-lint.log.
- npm run check:no-native-selects: PASS.
- npm run lint: unavailable because package.json has no lint script. No tooling/configuration change was made to work around it. Current attempt is in /Users/otis/supervisors/pt-nb3-features/f3-round2-root-lint.log.
- node /Users/otis/supervisors/pt-nb3-features/firebase-config-exec.mjs pixtaffy-staging npm run build -- --mode pixtaffy-staging: PASS, including full 504/324 tests, Vite build and postbuild secret scan. Only the existing bundle-size advisory remains. Log: /Users/otis/supervisors/pt-nb3-features/f3-round2-staging-build.log.
- Guest-only capture with Auth, user-data, provider and telemetry traffic blocked before navigation: PASS at 390, 768 and 1280. There were zero page errors. Measured no horizontal scroll, all measured control targets at least 44px, text at least 12px and zero native title attributes. Both new icon tips rendered within the viewport. The actual version strip shows two versions, and the synthetic source is unchanged. An uploaded synthetic PNG survives a real browser reload by id at all three widths. Both rich icon tips have measured bounds within the viewport. Evidence: /Users/otis/supervisors/pt-nb3-features/brand-lock-dom-checks.json.
- Public live URL check: HTTP 200. Title: PixTaffy | AI Brand Design Studio. The request fetched only public HTML and did not run Auth or user-data calls.
- git diff --check: PASS. Constants, DEFAULT_MODEL_ID, Ray's GPT Image 2 Medium preset, history/cache ordering, rules, billing prices, secret bindings and F1 transport/lease implementation were not modified. Their existing regressions remain green.

New coverage includes exact palette/fonts, changing production JSX prop wiring, 0/1/13/14 generation references, 15-image rejection, source and mask boundaries, lock-off golden bodies, OpenAI refusal, provider selection, retry identity, oversize downscale, id-only preset save/update/reload including durable upload resolution, aggregate byte boundaries with source/mask and UTF-8 overhead, progressive re-encoding for fourteen references, installed-SDK mask/reference serialization, local palette matching with zero calls and F2 recolor/new-version preservation.

## Assumptions and limitations

Uploads persist by durable id in the existing device-local IndexedDB cache. A preset retains only the id, not image bytes. Another device or cleared/evicted cache needs the asset restored or its unavailable id removed before spending. Cross-device synchronization is a future enhancement; the session-only persistence cut is removed. A folder is also a deck. Structured style fonts and explicit Fonts: lines in active style/custom instructions serve as the current design-document source, without introducing a new document schema.

The official binary-mask guide explicitly allows extra object/style references when BASE_IMAGE is tagged. The existing Gemini request satisfies this contract: source plus mask plus 12 references is accepted, and 15 total is rejected. New tests verify the real runCreativeAction builder and capture the installed SDK HTTP request, preserving all fourteen image parts and base_image/mask annotations without a network request. Funded masks remain refused before spend under the existing OpenRouter model-specific capability contract. Native layers, cutouts and upscales retain their existing behavior and do not apply Brand Lock; the palette-status tip explains this and Edit cutouts require lock off. No new provider capability cut was introduced.

SIGNIN, KEYFLOW and STRANGER: not applicable by owner instruction (guest only). No account was created or used. No production/staging data was read directly. No cloud writes, paid calls, secret changes, auth/user/session/provider/feature-flag changes, commit, push, PR, merge or deployment occurred. The supervisor retains responsibility for staging paid smokes and the harness owns checker review. The existing preview on port 5187 was reused and left running. Command Center search for open PixTaffy items returned no match. No completion update was needed.

## Screenshots

These use the production ControlPanel and ImageDisplay/EditPanel with synthetic data and mocked execution, rather than replacement controls. Capture script: /Users/otis/supervisors/pt-nb3-features/capture-brand-lock.mjs.

- /Users/otis/supervisors/pt-nb3-features/screens/brand-lock-toolbar-390.png
- /Users/otis/supervisors/pt-nb3-features/screens/brand-lock-lock-tip-390.png
- /Users/otis/supervisors/pt-nb3-features/screens/brand-lock-settings-390.png
- /Users/otis/supervisors/pt-nb3-features/screens/brand-lock-references-tip-390.png
- /Users/otis/supervisors/pt-nb3-features/screens/brand-lock-picker-14-390.png
- /Users/otis/supervisors/pt-nb3-features/screens/brand-lock-local-check-390.png
- /Users/otis/supervisors/pt-nb3-features/screens/brand-lock-fixed-390.png
- /Users/otis/supervisors/pt-nb3-features/screens/brand-lock-versions-390.png
- /Users/otis/supervisors/pt-nb3-features/screens/brand-lock-toolbar-768.png
- /Users/otis/supervisors/pt-nb3-features/screens/brand-lock-lock-tip-768.png
- /Users/otis/supervisors/pt-nb3-features/screens/brand-lock-settings-768.png
- /Users/otis/supervisors/pt-nb3-features/screens/brand-lock-references-tip-768.png
- /Users/otis/supervisors/pt-nb3-features/screens/brand-lock-picker-14-768.png
- /Users/otis/supervisors/pt-nb3-features/screens/brand-lock-local-check-768.png
- /Users/otis/supervisors/pt-nb3-features/screens/brand-lock-fixed-768.png
- /Users/otis/supervisors/pt-nb3-features/screens/brand-lock-versions-768.png
- /Users/otis/supervisors/pt-nb3-features/screens/brand-lock-toolbar-1280.png
- /Users/otis/supervisors/pt-nb3-features/screens/brand-lock-lock-tip-1280.png
- /Users/otis/supervisors/pt-nb3-features/screens/brand-lock-settings-1280.png
- /Users/otis/supervisors/pt-nb3-features/screens/brand-lock-references-tip-1280.png
- /Users/otis/supervisors/pt-nb3-features/screens/brand-lock-picker-14-1280.png
- /Users/otis/supervisors/pt-nb3-features/screens/brand-lock-local-check-1280.png
- /Users/otis/supervisors/pt-nb3-features/screens/brand-lock-fixed-1280.png
- /Users/otis/supervisors/pt-nb3-features/screens/brand-lock-versions-1280.png

Checker focus: uploaded ids use device-local cache persistence, not cloud asset synchronization. Verify the aggregate thresholds and actual source/mask inclusion on each request path. Root lint remains unavailable because the repository has no lint script. The harness owns independent checking; no review was launched by this Builder.

- /Users/otis/supervisors/pt-nb3-features/screens/brand-lock-upload-reloaded-390.png

- /Users/otis/supervisors/pt-nb3-features/screens/brand-lock-upload-reloaded-768.png

- /Users/otis/supervisors/pt-nb3-features/screens/brand-lock-upload-reloaded-1280.png
