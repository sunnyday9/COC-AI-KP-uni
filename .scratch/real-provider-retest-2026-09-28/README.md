# Retest artifacts

See [the retest summary](reports/retest-summary.md) for the outcomes and outstanding issues, and [the machine-readable manifest](reports/retest-manifest.json) for exact counts and file references.

The complete live-model evaluation and its analysis are in [golden-eval.json](reports/golden-eval.json), [golden-eval-cases.json](reports/golden-eval-cases.json), and [evaluation-analysis.md](reports/evaluation-analysis.md). Initial and recovery request/response records are in `traces/golden-eval-initial-http.jsonl` and `traces/golden-eval-resume-http.jsonl`.

The real settings-page test is documented in [live-byok-playwright.json](reports/live-byok-playwright.json); its sanitized browser events and screenshot are under `traces/` and `screenshots/`. Standard tests, builds, mock browser journeys, provider checks, and each failed real-room attempt have separate logs under `logs/`.

The artifacts contain no API key. Authorization, password, session-token, and provider reasoning fields are redacted. Request and response bodies needed to inspect the test results are retained. The tested checkout was dirty; these files are local, untracked evidence and have not been committed or pushed.
