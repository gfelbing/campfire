import { readFileSync, writeFileSync } from "node:fs";
import { defineConfig, type Plugin } from "vite";

// The client is embedded into the server binary (docs/arch/overview.md): base "/" so all
// asset URLs are origin-relative.
//
// `CAMPFIRE_DEBUG=1` (the `build:e2e` script) keeps the e2e debug hooks
// (`window.__campfire_users`, `__campfire_moq*`, polled by tools/e2e) in
// the bundle; a default build strips them at build time (C14).
const debug = process.env.CAMPFIRE_DEBUG === "1";
// The app version, shown in the About menu (ui/about.ts). package.json is
// the client's copy of the release version (the release skill bumps all of
// them together).
const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")) as {
  version: string;
};

// `dist/version`: the served client's version, read by the server at startup
// and shipped in `hello` as `client_version` (docs/arch/protocol.md) so an
// outdated page can offer a refresh. Written after the bundle (emptyOutDir
// runs before it), so it lands at the root of `dist` next to index.html.
const versionFilePlugin: Plugin = {
  name: "campfire-version-file",
  writeBundle() {
    writeFileSync(new URL("./dist/version", import.meta.url), `${pkg.version}\n`);
  },
};

export default defineConfig({
  plugins: [versionFilePlugin],
  base: "/",
  define: {
    __CAMPFIRE_DEBUG__: JSON.stringify(debug),
    __CAMPFIRE_VERSION__: JSON.stringify(pkg.version),
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    target: "es2022",
    // The entry chunk carries the app + the @moq stack (Pixi is already
    // dynamic-imported); it is embedded whole into the server binary, so
    // the 500 kB hint does not apply. 1000 kB keeps the canary for real
    // bloat.
    chunkSizeWarningLimit: 1000,
    rollupOptions: {
      onwarn(warning, defaultHandler) {
        // zod (via @moq/*) writes `@__PURE__` annotations where Rollup
        // cannot parse them — the package targets esbuild, whose parser
        // accepts them. Rollup drops the comment and warns; the bundle
        // is correct, so keep the build log clean for our own sources.
        if (warning.code === "INVALID_ANNOTATION" && warning.id?.includes("node_modules/zod/")) {
          return;
        }
        defaultHandler(warning);
      },
    },
  },
  server: {
    port: 5173,
  },
});
