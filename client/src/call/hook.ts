//! Session debug-hook writer (C14: only the dev / e2e builds write to
//! window). One hook per MoQ session: `__campfire_moq` (the video
//! session, moq.ts) and `__campfire_moq_audio` (the audio session,
//! audio.ts — the audio/video connection split,
//! docs/dev/latency-optimization.md §11). Fields are merged into the
//! previous hook object, so the parts written at different times (url at
//! start, version at connect, stats at 1 Hz) accumulate. Gated on
//! `__CAMPFIRE_DEBUG__` like the rest of the hooks: the `build:e2e`
//! client is a production build (import.meta.env.DEV is false there).

import type { MoqDebugInfo } from "./types";

export function setSessionHook(
  kind: "video" | "audio",
  patch: Partial<MoqDebugInfo>,
): void {
  if (!__CAMPFIRE_DEBUG__) return;
  const key = kind === "audio" ? "__campfire_moq_audio" : "__campfire_moq";
  const w = window as unknown as Record<string, unknown>;
  w[key] = { ...(w[key] as Record<string, unknown> | undefined), ...patch };
}
