/**
 * Participant-adaptive uplink encode budget (P1.3,
 * docs/dev/loss-reordering.md §5.3).
 *
 * Chosen ONCE per encoder build from the call roster at that moment — never
 * retuned live: any encoder-config change rewrites the catalog
 * (codec/description) → re-announce → the SFU re-routes → every
 * participant's subscriptions AND publish streams abort and re-anchor
 * (loss-reordering §5: live retuning was attempted twice and reverted
 * twice — it churned all N clients exactly when N grew).
 *
 * Bounds *egress by design*: at the 10-participant call cap, every
 * receiver would otherwise aggregate all nine uplinks. Small calls keep
 * the tile-sized baseline (320×240@20, 0.5 Mbps camera, 0.8 Mbps screen);
 * large calls halve the frame rate and the bitrate (camera + screen
 * ≤ ~1 Mbps combined, audio aside).
 */

export interface VideoBudget {
  /** Camera frame rate — the frame source and the encoder config must
   *  agree (moq.ts::scaledVideoSource). */
  frameRate: number;
  /** Camera rendition maxBitrate (bps). */
  camera: number;
  /** Screen rendition maxBitrate (bps). */
  screen: number;
}

/** Roster size (us included) from which a call is "large". */
export const LARGE_CALL_AT = 6;

/** The uplink budget for a call of `participants` (us included). */
export function videoBudget(participants: number): VideoBudget {
  return participants < LARGE_CALL_AT
    ? { frameRate: 20, camera: 500_000, screen: 800_000 }
    : { frameRate: 15, camera: 400_000, screen: 400_000 };
}
