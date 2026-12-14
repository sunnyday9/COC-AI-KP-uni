# Live real-provider room rerun

Date: 2026-09-28T16:41:54.975Z
Provider: Command Code (api.commandcode.ai)
Model: deepseek/deepseek-v4.1-flash
Story: test-agent/fixtures/black-campus.txt (6081 bytes)
Mode: live provider; MOCK_AI=0.
Harness: isolated server with REST and two real WebSocket clients. This validates the server room protocol; it is not a Playwright browser UI run.

## Results

- Overall: **PASSED**.
- Solo room: start gate HTTP 200, phase playing, live opening received, investigation action received a 594-character KP reply, and the reply was persisted.
- Multiplayer room: 2 members, start gate HTTP 200, second member received the opening, and the member action produced the same KP event for both clients; the response was persisted.
- Exact-model successful provider completions in this run: 12.
- Provider transport errors in this run: {"ECONNRESET":1}.
- Configured API key scan: no key value found in the artifact directory.

## Saved evidence

- reports/room-live-summary.json: machine-readable result and assertions.
- traces/combined-final-http.jsonl: HTTP/provider requests and responses for the passing run only; secret fields redacted.
- traces/combined-final-ws-frames.jsonl: room join/action/event frames for the passing run.
- logs/combined-console.log and logs/combined-server.log: run output and isolated server log.
- Earlier attempts are retained as combined-attempt-1-*, combined-attempt-2-*, and the original solo attempt as solo-*.

## HTTP transitions

- 1 x POST http://localhost:3111/api/dossier/black-campus.txt/generate -> 200
- 1 x POST http://localhost:3111/api/rooms/solo -> 200
- 2 x GET http://localhost:3111/api/rooms/room_53dbaa71 -> 200
- 1 x POST http://localhost:3111/api/rooms -> 200
- 1 x POST http://localhost:3111/api/rooms/join -> 200
- 2 x POST http://localhost:3111/api/rooms/room_cc05ae63/character -> 200
- 3 x GET http://localhost:3111/api/rooms/room_cc05ae63 -> 200
- 1 x POST http://localhost:3111/api/rooms/room_cc05ae63/start -> 200

