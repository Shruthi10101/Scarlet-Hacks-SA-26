# SignalCare

**SignalCare observes movement patterns through a camera, on the device, for people who may not be
able to say when something has changed.** It learns what is typical within a session and shows
caregivers what looks different. Video is processed in the browser, not uploaded.

> Experimental software for consenting adults. It is not a medical device, does not send
> emergency alerts, and must not be relied on for safety.

## What it does

- **Local monitoring:** pose tracking with MediaPipe in the browser, five-second movement
  summaries, a per-session baseline and a review timeline. No account or server needed.
- **Connected care:** accounts, consent records, device enrollment, and live updates to
  caregivers. Only derived observations are shared, and only after consent.
- **Fall-detection research:** a small logistic regression model exported to ONNX. It is opt-in,
  needs local model files that are not in this repository, and never triggers alerts.

## How it fits together

```text
camera → MediaPipe pose (browser) → movement summaries → session baseline → timeline
                                          │ only with consent
                                          ▼
                     Fastify API → PostgreSQL → WebSocket updates → caregivers
```

| Part | Built with |
| --- | --- |
| `my-react-app/` | React, Vite, MediaPipe Tasks Vision |
| `server/` | Node 24, TypeScript, Fastify, Prisma, PostgreSQL, WebSockets |
| `my-react-app/evaluation/` | JavaScript, Python, scikit-learn, ONNX Runtime |

## Measured results, including the weak spots

| What was measured | Result |
| --- | --- |
| Staged falls, 2 held-out people, complete pre-cut clips | [9 of 10 detected, 0 of 10 false positives](docs/phase-3b-supervised-evaluation.md) |
| Same model, streaming, on a different public dataset (URFD) | [15 of 30 detected, 4 of 40 false positives](docs/phase-3d-streaming-improvement.md) |
| Ingestion, one laptop | [3,711 observations/s](docs/phase-4-backend.md) |
| 1,000 simulated device sessions | [16,000 of 16,000 requests succeeded; ingest P95 956 ms](docs/phase-4-backend.md) |
| WebSocket updates, 50 subscribers | [20,000 of 20,000 delivered](docs/phase-4-backend.md) |

The first fall result is a very small test, and the second shows the model does not yet
generalize. That is why it stays out of the alerts. The load tests predate the Phase 4b security
changes and have not been repeated.

## Run it

Local monitoring only (Node 24 and a current version of Chrome):

```sh
cd my-react-app
npm ci
npm run dev
```

For connected care, start the database and API first. See the
[full-stack guide](docs/phase-5b-fullstack-integration.md).

## Tests

```sh
cd my-react-app && npm test
cd server && npm run db:generate && npm test
```

## Deploy the demo

`render.yaml` publishes local monitoring as a static site. In Render, choose **New > Blueprint**
and select this repository. Connected care is hidden there because it needs the server.

## More detail

[Roadmap](docs/V2-ROADMAP.md) · [Backend](docs/phase-4-backend.md) ·
[Security hardening](docs/phase-4b-security-hardening.md) ·
[Integration contract](docs/integration-contract.md) · [API specification](docs/openapi.json)
