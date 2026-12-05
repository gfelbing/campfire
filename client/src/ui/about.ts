// About dialog (README: client feedback): a modal (the same full-page
// layer pattern as the profile, `ui/profile.ts`) naming the app version,
// its license, the third-party components it ships (BOM) and a link to
// the source repo. Built from static knowledge — the version is the
// build-time `__CAMPFIRE_VERSION__` (package.json, injected by Vite's
// `define`), and the BOM is the client's runtime dependencies plus the
// two art/asset credits (see `client/public/metrocity/CREDITS.md` and the
// `pixelarticons` import in `ui/pixicons.ts`).
//
// The BOM entries are kept by hand in `client/src/about-bom.ts` next to
// `package.json` so a dependency change is one obvious place to update.

import { iconNode } from "./pixicons";
import { BOM, type BomEntry } from "./about-bom";

/** External links open in a new tab (the app is the tab you're in).
 *  `rel=noreferrer` keeps the referrer and tab-handling off. */
function extLink(url: string, text: string): HTMLAnchorElement {
  const a = document.createElement("a");
  a.href = url;
  a.target = "_blank";
  a.rel = "noreferrer noopener";
  a.textContent = text;
  return a;
}

/** One BOM row: component name (+ attribution link for the asset packs),
 *  its license, and a muted one-line note on what it does. */
function bomRow(e: BomEntry): HTMLElement {
  const row = document.createElement("div");
  row.className = "about-bom";
  const name = document.createElement("span");
  name.className = "about-bom-name";
  if (e.url) {
    name.appendChild(extLink(e.url, e.name));
  } else {
    name.textContent = e.name;
  }
  const lic = document.createElement("span");
  lic.className = "about-bom-lic";
  lic.textContent = e.license;
  row.append(name, lic);
  if (e.note) {
    const n = document.createElement("span");
    n.className = "about-bom-note";
    n.textContent = e.note;
    row.appendChild(n);
  }
  return row;
}

/** Build the About dialog's card content. */
function buildAboutCard(): HTMLElement {
  const card = document.createElement("div");
  card.className = "about-card";
  const menu = document.createElement("div");
  menu.className = "about-inner";

  // Header: flame + name + version.
  const head = document.createElement("div");
  head.className = "about-head";
  const flame = document.createElement("span");
  flame.className = "about-flame";
  flame.appendChild(iconNode("fire", 20));
  const name = document.createElement("span");
  name.className = "about-name";
  name.textContent = "Campfire";
  const ver = document.createElement("span");
  ver.className = "about-version";
  ver.textContent = `v${__CAMPFIRE_VERSION__}`;
  head.append(flame, name, ver);
  menu.appendChild(head);

  const blurb = document.createElement("div");
  blurb.className = "about-blurb";
  blurb.textContent = "A virtual office: your team as avatars on a 2D map, with proximity video, meeting rooms and chat.";
  menu.appendChild(blurb);

  // Source repo.
  const repo = document.createElement("div");
  repo.className = "about-section";
  const repoHead = document.createElement("div");
  repoHead.className = "about-label";
  repoHead.textContent = "Source";
  const repoLink = extLink("https://github.com/gfelbing/campfire", "github.com/gfelbing/campfire");
  repoLink.className = "about-repo";
  repo.append(repoHead, repoLink);
  menu.appendChild(repo);

  // License.
  const lic = document.createElement("div");
  lic.className = "about-section";
  const licHead = document.createElement("div");
  licHead.className = "about-label";
  licHead.textContent = "License";
  const licBody = document.createElement("div");
  licBody.className = "about-body";
  licBody.textContent =
    "AGPL-3.0 + Commons Clause — free to use, host and modify; selling the software (as a product or service) is not.";
  lic.append(licHead, licBody);
  menu.appendChild(lic);

  // Bill of materials: the third-party components shipped with the client.
  const bom = document.createElement("div");
  bom.className = "about-section";
  const bomHead = document.createElement("div");
  bomHead.className = "about-label";
  bomHead.textContent = "Components";
  bom.appendChild(bomHead);
  const bomList = document.createElement("div");
  bomList.className = "about-bom-list";
  for (const e of BOM) bomList.appendChild(bomRow(e));
  bom.appendChild(bomList);
  menu.appendChild(bom);

  card.appendChild(menu);
  return card;
}

/** Open the About modal over the app (`root` = `document.body`, like the
 *  profile layer). Escape or a backdrop click closes it. Returns the
 *  closer so the opener can chain its own bookkeeping (e.g. re-focus the
 *  trigger button). */
export function openAboutModal(root: HTMLElement): () => void {
  const layer = document.createElement("div");
  layer.className = "identity-layer";
  layer.appendChild(buildAboutCard());

  function close(): void {
    document.removeEventListener("keydown", onKey);
    layer.remove();
  }
  function onKey(e: KeyboardEvent): void {
    if (e.key === "Escape") close();
  }
  // A click on the backdrop (not the card) dismisses.
  layer.addEventListener("mousedown", (e) => {
    if (e.target === layer) close();
  });
  document.addEventListener("keydown", onKey);
  root.appendChild(layer);
  return close;
}
