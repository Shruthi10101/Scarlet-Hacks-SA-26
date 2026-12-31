# Frozen UR camera-0 protocol, 2026-12-23

Fixed before processing any outcomes. No tuning, training, participant split or activity exclusions. Use all 40 ADLs and 30 falls by official sequence label. One equally weighted prediction per clip. Assign no participant identity. No onset timing from filenames, accelerometers or unaligned depth labels.

Use MediaPipe Tasks Vision 0.10.34, Pose Landmarker Lite float16, VIDEO, one pose, package defaults, fresh tracker per clip. Seek from 0 ms every 100 ms while below MP4 duration. Use requested media times. A failed detection is missing. Any event on valid samples makes a positive. At least one usable observation and no event makes a negative, including clips with insufficient transition history. Zero usable samples means abstain. Decode failures remain in the inventory. Show per-method and common eligible sets, frame availability, full-class positive fractions and Wilson 95% descriptive intervals (independence uncertain).

A uses the exact getBodyOrientation of 003b64a40c3bd935451e909a35e597a6f3244cec and its monitoring hook's lying equality. Signed mean hip minus shoulder Y below 0.075 means lying. No visibility gate. Do not call the unused detectFall helper.

B imports production createDetector and extractPose at 2cc7e9727b4b044c425312ccde9faaa6a5846556 without overrides. Minimum visibility 0.65, torso 0.035, maximum gap 550 ms, upright at most 35 degrees, horizontal at least 65, descent at least 0.6 prior torso lengths within 1300 ms, horizontal hold 750 ms, recovery 600 ms. Use temporalDetector.js directly, one instance per sequence.

SHA-256 of poseMath.js, usePoseMonitor.js and temporalDetector.js in order

    356ef960f82d3531fb713119f51e69dfdba061418de9d06e37085faf0fa99d65
    08a03a49647862539a97a553150d099cbea447ede3318f304655bd5a4332b0db
    7ad51a911980e294aa9058792b7720a3facb410736977e63d6ed3a66e5cd034d

Pre-scoring format correction: the first five preliminary ADL exports used an unexpected 640×240 composite. Those exports were excluded before applying either rule. A local pixel check showed a grayscale left panel and color right panel. For every sequence verify 640×240 and first-frame panel chroma (fraction with RGB range >6, left ≤10%, right ≥10%). Use only the right 320×240 RGB panel, without resizing. Never infer on the depth panel.

Layout validation amendment before scoring: all 70 loadeddata frames produced zero chroma in both panels, so validate after an explicit seek to 1 s. Seek back to 0 for sampling and retain missing frames.
