// Bill of materials for the web client: the third-party components
// shipped in the bundle (the About menu, `ui/about.ts`). Keep in sync
// with `client/package.json`'s runtime `dependencies` and the asset
// credits (`client/public/metrocity/CREDITS.md`): a dependency change is
// a BOM change.
//
// Licenses: pixi.js and pixelarticons are MIT; the @moq/* packages are
// dual-licensed (MIT OR Apache-2.0); the MetroCity pack is CC0. The two
// MoQ media packages are patched at install time (postinstall, see
// `third_party/moq-watch/PATCH.md` and `third_party/moq-publish/PATCH.md`)
// — same upstream code, two documented behavior fixes.

export interface BomEntry {
  /** Component name (linked to its homepage for the asset packs). */
  name: string;
  /** The license it ships under. */
  license: string;
  /** What it does in campfire (one muted line). */
  note: string;
  /** Attribution/source link (asset packs). */
  url?: string;
}

export const BOM: BomEntry[] = [
  {
    name: "PixiJS 8",
    license: "MIT",
    note: "2D tile map, avatars and camera rendering",
    url: "https://github.com/pixijs/pixijs",
  },
  {
    name: "MoQ stack (@moq/net, @moq/publish, @moq/signals, @moq/watch)",
    license: "MIT OR Apache-2.0",
    note: "the video-call media pipeline over QUIC (publish and watch carry campfire's documented patches)",
    url: "https://github.com/moq-dev/moq",
  },
  {
    name: "pixelarticons (halfmage)",
    license: "MIT",
    note: "the pixel icons in the UI",
    url: "https://github.com/halfmage/pixelarticons",
  },
  {
    name: "MetroCity free top-down character pack (JIK-A-4)",
    license: "CC0",
    note: "the modular avatar art",
    url: "https://jik-a-4.itch.io/metrocity-free-topdown-character-pack",
  },
];
