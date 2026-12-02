import { renderLayout } from "./layout";
import { nimbusSvg } from "./nimbus";

export function renderNotFoundPage(): string {
  return renderLayout({
    title: "Not found",
    body: `<main class="card">
  ${nimbusSvg("magnifier")}
  <h1>Nothing here</h1>
  <p>This short link doesn't exist or was removed long ago.</p>
</main>`,
  });
}
