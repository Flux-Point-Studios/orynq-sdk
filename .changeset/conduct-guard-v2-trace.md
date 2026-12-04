---
"@fluxpointstudios/orynq-sdk-conduct": patch
---

`toProcessTraceEvent` and `processTraceSink` copy a guard event once and derive its custom type, data and trace check from that copy.

For a v2 event, `processTraceSink` now checks the dedicated trace before appending. The trace must be empty, or end with the v2 guard event it recorded for the same mandate at the previous guard sequence; otherwise the event is rejected and the trace is unchanged. An event appended by anything else ends the run for v2 events, and a retry is refused too. Tests now pin the v2 denial shape: a v2 denial's reason and rule are checked, and a v2 action carrying either is refused.
