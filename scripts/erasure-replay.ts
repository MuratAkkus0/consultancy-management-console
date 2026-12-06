// npm run erasure:replay [-- --apply]
//
// Development entry point of the post-restore erasure replay (AKK-542). The
// code is src/jobs/erasure-replay.ts; production runs its compiled form,
// dist/jobs/erasure-replay.js, as the backend's ExecStartPre (no tsx there).
// Without --apply it is a dry run that only prints counts.
import "../src/jobs/erasure-replay.js";
