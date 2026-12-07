// Stale-client notice (docs/arch/protocol.md `client_version`): a blocking
// full-page layer telling the user the server serves a different client
// version than the one the page has loaded, with a refresh button (the same
// full-page layer pattern as the About modal, `ui/about.ts`). No close
// button, no Escape/backdrop dismiss: a page whose protocol vintage is out
// of step with the server may be broken by construction, and reloading is
// the only fix.

import { iconNode } from "./pixicons";

/** Should the page show the update modal? Compares the page's own build
 *  version with the version the server serves (`hello.client_version`).
 *  A server that sends no version (older builds, an incomplete dev dist)
 *  cannot detect a mismatch: silently no-op. */
export function versionMismatch(current: string, served: string | undefined): boolean {
  return served !== undefined && served !== current;
}

/** Open the blocking refresh modal. Returns a closer for symmetry with the
 *  other modals (unused in production: the modal is deliberately
 *  undismissable). */
export function openUpdateModal(current: string, served: string): () => void {
  const layer = document.createElement("div");
  layer.className = "identity-layer update-layer";
  const card = document.createElement("div");
  card.className = "about-card update-card";
  card.setAttribute("role", "alertdialog");
  card.setAttribute("aria-modal", "true");
  card.setAttribute("aria-label", "A new version of Campfire is available");

  const head = document.createElement("div");
  head.className = "about-head";
  const flame = document.createElement("span");
  flame.className = "about-flame";
  flame.appendChild(iconNode("fire", 20));
  const title = document.createElement("span");
  title.textContent = "A new version is available";
  head.append(flame, title);
  card.appendChild(head);

  const body = document.createElement("div");
  body.className = "about-body";
  body.textContent = `This page is running Campfire v${current}, but the server serves v${served}. Refresh to load the matching client.`;
  card.appendChild(body);

  const btn = document.createElement("button");
  btn.className = "update-refresh";
  btn.appendChild(iconNode("refresh", 14));
  const label = document.createElement("span");
  label.textContent = "Refresh";
  btn.appendChild(label);
  btn.addEventListener("click", () => location.reload());
  card.appendChild(btn);

  layer.appendChild(card);
  document.body.appendChild(layer);
  btn.focus();
  return () => layer.remove();
}
