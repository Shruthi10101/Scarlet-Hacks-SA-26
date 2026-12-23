// Pure mapping for POST /v1/device/ingest. Never start transport or infer sharing consent.
const schema = 'signalcare.window.v1'
export function deviceBatch({ serverSessionId, mediaZeroUtcMs, batchId, summary, behavior, research }) {
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      serverSessionId,
    ) ||
    !Number.isSafeInteger(mediaZeroUtcMs) ||
    !batchId ||
    !/^[A-Za-z0-9._:/-]{1,128}$/.test(batchId) ||
    (!summary && !behavior && !research)
  )
    throw Error('Require server session, media clock anchor, batch ID and derived records')
  function interval({ startMs, endMs, coverage }) {
    if (
      ![startMs, endMs, coverage].every(Number.isFinite) ||
      startMs < 0 ||
      endMs < startMs ||
      endMs - startMs > 3600000 ||
      coverage < 0 ||
      coverage > 1
    )
      throw Error('Invalid observation interval')
    return {
      startedAt: new Date(mediaZeroUtcMs + startMs).toISOString(),
      endedAt: new Date(mediaZeroUtcMs + endMs).toISOString(),
      mediaStartMs: startMs,
      mediaEndMs: endMs,
      coverage,
    }
  }
  const observations = [],
    events = [],
    predictions = []
  if (summary) {
    const { active, inactive, missing, orientationSeconds: o, values: v } = summary
    observations.push({
      ...interval(summary),
      observationId: 'window:' + summary.startMs + ':' + summary.endMs,
      featureSchemaVersion: schema,
      trackingQuality: summary.quality,
      features: {
        windowSeconds: (summary.endMs - summary.startMs) / 1000,
        activeSeconds: active,
        inactiveSeconds: inactive,
        missingSeconds: missing,
        orientationSeconds: o
          ? { upright: o.upright, inclined: o.inclined, horizontal: o.horizontal }
          : null,
        movement: v?.movement ?? null,
        variability: v?.variability ?? null,
        stillSeconds: v?.stillSeconds ?? null,
        transitions: v?.transitions ?? null,
      },
    })
  }
  if (behavior) {
    if (
      behavior.ruleVersion !== 'behavior-1' ||
      !['movement', 'variability', 'stillSeconds', 'transitions'].includes(behavior.type) ||
      !Number.isFinite(behavior.score)
    )
      throw Error('Unexpected behavior event')
    events.push({
      ...interval(behavior),
      eventId: behavior.id,
      eventType: 'behavior.' + behavior.type,
      detector: { kind: 'rule', id: 'behavior', version: behavior.ruleVersion },
      baselineVersion: behavior.baselineVersion,
      featureSchemaVersion: schema,
      observedValue: behavior.observed,
      referenceValue: behavior.reference,
      score: behavior.score,
      scoreKind: 'robust_deviation',
    })
  }
  // Research outputs are predictions only. Never turn these into alert-producing events.
  if (research) {
    if (
      research.schemaVersion !== 'experimental-observation/1' ||
      research.experimental !== true ||
      research.type !== 'fall_like_transition' ||
      research.scoreSemantics !== 'smoothed_uncalibrated_positive_class_score' ||
      !Number.isFinite(research.score)
    )
      throw Error('Unexpected research prediction')
    predictions.push({
      ...interval(research),
      predictionId: research.id,
      modelId: 'sc-logistic',
      modelVersion: research.modelVersion,
      featureSchemaVersion: research.featureSchemaVersion,
      label: research.type,
      score: research.score,
      scoreKind: 'uncalibrated_score',
    })
  }
  return {
    contractVersion: '1.0',
    batchId,
    sessionId: serverSessionId,
    observations,
    events,
    predictions,
  }
}
