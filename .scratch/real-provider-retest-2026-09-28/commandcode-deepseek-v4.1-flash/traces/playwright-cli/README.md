# Sanitized Playwright CLI trace

This bundle preserves the browser event timeline and captured network records for the Command Code BYOK settings flow. Credential-bearing values were redacted, including configured API keys, authorization headers, JWTs, and temporary test login credentials. Referenced network body resources are copied under `resources/` with the same relative names.

- Trace events retained: 155
- Network snapshots retained: 4
- Referenced JSON resources retained: 6
- Screencast frames omitted: 2454; the final UI screenshot is saved separately at `../../screenshots/byok-connection.png`.
