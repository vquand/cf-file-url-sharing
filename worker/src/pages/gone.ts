import type { ItemKind } from "../types";
import { renderLayout } from "./layout";
import { nimbusSvg } from "./nimbus";

export function renderGonePage(kind: ItemKind): string {
  const isVideo = kind === "video";
  const mascot = isVideo ? nimbusSvg("melted-reel") : nimbusSvg("sleepy-chain");
  const title = isVideo
    ? "This video expired"
    : kind === "text"
      ? "This note expired"
      : "This link took a nap forever";
  const desc = isVideo
    ? "The temporary video has been removed and is no longer available."
    : kind === "text"
      ? "The shared text has been cleared and is no longer available."
      : "This short link has expired and its destination was cleared.";

  return renderLayout({
    title,
    body: `<main class="card">
  ${mascot}
  <h1>${title}</h1>
  <p>${desc}</p>
</main>`,
  });
}
