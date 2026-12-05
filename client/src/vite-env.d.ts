// Module declarations for Vite's raw asset imports (the pixel icon SVG
// strings, see ui/pixicons.ts).
declare module "*.svg?raw" {
  const content: string;
  export default content;
}

/** Build-time app version (client/package.json, injected by Vite's
 *  `define` — see vite.config.ts), shown in the About menu (ui/about.ts). */
declare const __CAMPFIRE_VERSION__: string;

// Camera frames as a readable stream (Chrome's capture pipeline). Only the
// constructor form campfire uses is declared: `client/src/call/moq.ts`
// re-stamps the frames onto the wall-clock epoch that its `FrameSource`
// contract requires (a raw processor stamps capture time instead).
declare let MediaStreamTrackProcessor: {
  new (init: { track: MediaStreamTrack }): { readable: ReadableStream<VideoFrame> };
};
