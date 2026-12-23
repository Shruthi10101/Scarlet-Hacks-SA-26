# Phase 3D development protocol

Fixed before fitting. Single logistic regression C=1 with weighted standardization and equal weight per contributing recording within each class, equal total class mass, summed weights equal contributing recording count. Keep Phase 3C preprocessing including training-only median substitution, 10 Hz, 1.6 s causal history, gates, smoothing, .70 threshold and confirmation/recovery. No threshold search.

Verify Phase 3B participants before windowing. Fit only subjects 1–6. Report 7–8 validation and previously used 9–10 as descriptive internal comparison. URFD is development only. Never read UP-Fall. On CAUCAFall use latest available frame index at each tick of the nominal 23 Hz grid, preserving holes. Assume visibility for present source coordinates because joint visibility is absent. Discard person confidence throughout.

Use sequence activity only for evaluation and identifying ADLs. Supervise eligible ADL windows ending on observed zero flags as negatives. For fall clips require a single observed adjacent 0→1 transition. Use only windows ending on a positive flag in the first 500 ms from that transition. Exclude all other windows in those clips from training. These are proxy labels with unknown annotation delay. No physical onset or latency claims.

Score all eligible windows without labels. Any confirmed event counts at sequence level, even if earlier than a flag. Report early events separately. Abstain if no window scored. Use the same recordings for both models. Report conditional metrics and unconditional fall detection coverage. No deployment decision or tuning on these results.
