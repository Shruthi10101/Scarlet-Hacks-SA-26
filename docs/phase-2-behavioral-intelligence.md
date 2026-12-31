# Phase 2 behavioral intelligence

## Architecture

```text
Consented camera or local video
  → MediaPipe VIDEO on the browser main thread
  → Phase 1 extractPose (shoulders and hips)
    ├─ temporalDetector → possible_fall
    └─ windows.ts → engine.ts → personal deviations
                       ↓
           React monitoring page and review timeline
```

The JavaScript hook shares one inference between two independent detectors. The model receives a monotonic browser timestamp. Both rule engines use milliseconds from the media source. A new source creates a new session and clears the timeline. The page uses source.ts to allocate a fresh anonymous subject, baseline and session for every camera connection and file selection, including replays. A used MediaPipe tracker is recreated before playing another source. Consent withdrawal and explicit reset release the source, invalidate pending starts, close the analytics session and clear measurements and events. Late observations from a closed source are ignored. Ordinary stop retains the last results for review until the next start or reset.

After a tracked pose, a missing or invalid pose, media gap over 550 ms or detected stall clears the live tracking history, baseline and anomaly state. The chart restarts and the warm-up begins again. Pause remains in effect across tracking loss. Prior events remain reviewable within the same source. This conservative policy can prevent warm-up completion with intermittent tracking. A continuous feed cannot identify people or detect every subject switch. Monitor one person and stop before changing subjects. The lower-level profile API supports deliberate same-subject sessions for offline evaluation only in this workflow.

## Measurements

Each accepted pair contributes elapsed seconds to one-second bins anchored at the first sample. Intervals crossing boundaries split proportionally. Rolling 5 s and 30 s summaries update once per completed second. Partial summaries describe elapsed time only. The chart retains 60 short means and grays out low coverage. Memory depends on configured horizon and sample caps, independent of frame count. Large jumps skip expired bins.

- Speed is aspect-corrected torso-center displacement divided by mean projected torso length and elapsed seconds. Movement is its time-weighted mean in torso lengths/s. Variability is the time-weighted population standard deviation in the same units.
- Active time counts speeds at least 0.15 torso lengths/s. Inactive time counts slower valid intervals. Longest uninterrupted inactivity is clipped to each window, in seconds.
- Orientation seconds use the earlier pose's absolute angle from vertical. Upright is at most 35°, horizontal at least 65°, otherwise inclined. Switching between the two extremes counts once at the later observation, including through intermediate angles. Rate is changes per valid minute.
- Quality averages the lower endpoint visibility over valid time. Each pose uses the minimum of four landmark visibilities. Visibility below 0.65, torso below 0.035 image heights, invalid poses, failed inference or gaps over 550 ms break continuity. Coverage equals valid seconds divided by elapsed seconds. Remaining time is missing. A fully missing window has null feature values.
- Duplicate and older timestamps are ignored. Restart a session after seeking backward. A detected wall-clock stall over 600 ms marks tracking unavailable and interrupts evidence. A frozen media clock adds no duration. Missing durations refer to the retained media window only. Stopping a source ends observation.

These measurements cannot establish safety, sleep, pain, appetite, emotion or medical status. Limb motion without center displacement can be invisible. Camera motion, jitter, depth, occlusion, unstable body scale, multiple people and different sampling rates can all distort results.

## Personal reference and events

Use `createProfile(subjectId, options, savedJSON?)` and `profile.session(startHour)`. Only one session per profile is active. An optional fractional local hour at media time zero selects equal buckets of `bucketHours` dividing 24. The UI uses one all-day bucket because local files lack a reliable capture time. Windows spanning a bucket boundary are excluded. There is no timezone or daylight saving adjustment.

Only disjoint complete 30 s windows with at least 90% coverage and mean quality at least 0.75 qualify. The first six accepted windows per bucket build the reference. **Three minutes is a minimum experimental warm-up.** The maturity flag only unlocks comparisons against this short sample. It provides no validated behavioral history or evidence that the sample represents typical long-term behavior. No event can fire during training. Pause skips learning at decision time. Reset clears rows, expires the session and rotates the baseline version. Serialization stores schema 1, configuration, subject, pause flag, version and accepted feature rows. Restore checks compatibility and numeric bounds. Use only trusted state. The UI never writes this data to storage.

For each metric, compute median m and median absolute deviation MAD from m. Score is (latest − m) / max(1.4826 × MAD, floor). The experimental floors are 0.05 for movement and variability, 2 seconds for inactivity and 1 change/min for transitions. Optional ewmaAlpha in (0,1] enables a descriptive movement average seeded with the first accepted value, updated as mean + alpha × (value − mean). Default zero disables it. Scores use medians exclusively. Mature samples freeze to prevent contamination. This also prevents adaptation to gradual change. Initial training can still contain atypical activity.

Low movement uses negative score magnitude in the low direction, variability and inactivity use positive scores, and transitions use either direction. Two consecutive qualifying windows in the same direction at severity ≥3 emit once. Two consecutive windows at severity ≤1.5 rearm the rule. Invalid decisions break streaks without rearming. A session or bucket change starts fresh evidence. Defaults live in windows.ts and are experimental engineering choices. With uninterrupted data the earliest event from cold start is at 240 seconds. A short clip cannot demonstrate the whole lifecycle alone.

BehaviorEvent carries UUID, anonymous subject and session IDs, metric, evidence interval in media ms, latest value, median, signed score, minimum evidence coverage, baseline and rule versions, evidence text and review state. Scores are uncalibrated. Concurrent rules can each emit. The UI retains the latest 100 events including separate Phase 1 fall-like transitions. Review changes only the in-memory label. No imagery enters events. Derived observations are sensitive. Video stays local, although model and WASM downloads contact third parties.

## Reproduction and measured results

From the repository root with Node 25.9.0 and npm, run

```sh
cd my-react-app
npm ci
npm test
npm run typecheck
npx eslint src/cv/v2/useEdgeMonitor.js src/pages/EdgeMonitoringPage.jsx evaluation/*.js tests/*.test.js
npm run build
npm run benchmark
npm run dev
```

Open the printed localhost address at /monitoring. Confirm consent, use one subject, check coverage, pause and resume learning, then stop or revoke consent. Reset clears profile and events.

On December 23, 2026, 33 tests passed (12 Phase 1, 14 analytics and 7 source isolation). Strict TypeScript checks for the engine, targeted JS/JSX lint and Vite build passed. Main JS was 784.17 kB (238.85 kB gzip), above Vite's chunk warning threshold. Headless Chrome loaded the production route and model. A synthetic camera with no tracked person showed missing time and 0% coverage. Reconnecting ended the old track and began a distinct stream. Consent withdrawal and explicit reset each ended the active track, cleared the source and chart, and showed zero qualifying windows. Physical camera, real-person tracking, local-file playback and browser review interactions remain unverified.

Synthetic fixtures exercise ordinary motion and rest, gradual changes across sessions, low movement, variability, repeated events, contamination, outages and sampling. For the aligned piecewise linear trajectory, 5, 10 and 25 Hz agree within absolute 1e-8 on tested means and durations. Real motion between samples can be missed.

GitHub Actions runs npm ci, all regression tests, strict engine type checks and the production build on Node 24 for pull requests and pushes to main or `signalcare-v2/**`. Local measurements used Node 25.9.0.

### Analytics microbenchmark

One Apple M1 macOS arm64 run under Node v25.9.0 used 60,000 warm-up pushes, then a fresh profile and 864,000 timed updates after an initial pose. Synthetic 10 Hz data repeats five minutes moving and five minutes still for 24 simulated hours. Inputs and timing storage are preallocated. Per-push performance.now timings use nearest-rank percentiles. Throughput includes loop and timer overhead. Forced GC brackets the heapUsed comparison.

| Measurement | Result |
|---|---:|
| Timed loop | 1,643.997 ms |
| Updates/s | 525,548 |
| Median | 0.166 µs |
| P95 | 16.833 µs |
| Retained JS heap change | +58,176 bytes |
| Emitted rule events | 288 |
| Further threshold crossings while latched | 2,304 |

Most calls only accumulate partial bins. Timer resolution, JIT, GC and system load affect these figures. Heap delta excludes external buffers and cannot establish peak memory or absence of leaks. Counts refer to rule decisions, including two rules for a single still period. This excludes camera capture, landmarks, inference, rendering, network and end-to-end alert latency.

## Independent evaluation still required

Collect consented, labeled recordings across camera placements, activity patterns, mobility needs and tracking interruptions. Separate participants across development and held-out evaluation, reserve chronological personal calibration and prevent replay leakage. Predefine event matching, compare simple rules against temporal and personalized variants, and report per-participant coverage, missed events, false events per observed hour, detection delay and uncertainty. Measure device latency and long-running browser memory separately. Synthetic results provide regression evidence only.
