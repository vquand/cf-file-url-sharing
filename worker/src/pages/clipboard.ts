import { cloudIcon } from "./icons";
import { UPLOAD_SCRIPT } from "./upload-script";

const WAVE_WIDTH = 96;
const WAVE_HEIGHT = 12;

/** One period of a water surface, as a tile that repeats without a seam. */
function wave(color: string, f: (x: number) => number): string {
  const points = Array.from({ length: WAVE_WIDTH / 4 + 1 }, (_, i) => {
    const x = i * 4;
    return `${x} ${(WAVE_HEIGHT / 2 - (WAVE_HEIGHT / 2 - 1) * f((x / WAVE_WIDTH) * 2 * Math.PI)).toFixed(2)}`;
  });
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${WAVE_WIDTH}" height="${WAVE_HEIGHT}"><path fill="${color}" d="M0 ${WAVE_HEIGHT}L${points.join("L")}V${WAVE_HEIGHT}z"/></svg>`;
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
}

/** The private clipboard view of the home page. */
export const CLIPBOARD_STYLE = `
#clip-tools{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-top:14px}
#clip-tools .btn{padding:6px 12px}
#clips{list-style:none;margin:16px 0 0;padding:0;display:grid;gap:12px;text-align:left}
.clip{position:relative;border-radius:14px;overflow:hidden}
.clip.swiping{background:var(--danger)}
.slide{position:relative;display:flex;align-items:center;background:var(--bg);border:1px solid var(--border);border-radius:14px;overflow:hidden;transition:background-color .3s,border-color .3s}
.entry{position:relative;flex:1;min-width:0;display:flex;align-items:center;gap:12px;padding:12px;border:0;background:none;color:var(--fg);font:inherit;text-align:left;cursor:pointer;-webkit-tap-highlight-color:transparent;-webkit-touch-callout:none;user-select:none;-webkit-user-select:none}
.entry img{width:52px;height:52px;object-fit:cover;border-radius:10px;flex:none}
.entry svg,.clip .remove{flex:none}
.entry span{min-width:0;flex:1}
.entry b{font-weight:500;font-size:.95rem;overflow-wrap:anywhere;white-space:pre-line;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}
.entry small{color:var(--muted)}
.clip .remove{position:relative;margin-right:10px;padding:10px;color:var(--danger)}
#clips:not(.editing) .remove{display:none}
#clips.editing .slide{touch-action:pan-y;user-select:none;-webkit-user-select:none}
#clips.editing .entry{cursor:grab}
.copied .slide{background:color-mix(in srgb,#2fbf71 30%,var(--bg));border-color:#2fbf71}
.failed .slide{background:color-mix(in srgb,var(--danger) 18%,var(--bg));border-color:var(--danger)}
/* A tank that fills with the download. --p goes from 0 to 1. */
.water{position:absolute;inset:0;overflow:hidden;opacity:0;transition:opacity .4s;pointer-events:none}
.filling .water{opacity:1}
.water i{position:absolute;left:0;right:0;bottom:0;height:calc(var(--p,0)*100%);background:#ff8a1f;opacity:.55;transition:height .5s ease-out}
.water i::before{content:"";position:absolute;left:0;right:-${WAVE_WIDTH}px;bottom:100%;height:${WAVE_HEIGHT}px;background:${wave("#ff8a1f", Math.sin)} repeat-x}
.water i:first-child{background:#ffb866;opacity:.5}
.water i:first-child::before{background:${wave("#ffb866", Math.cos)} repeat-x}
@media (prefers-reduced-motion:no-preference){
  .copied,.failed{animation:wiggle .45s ease-in-out}
  .filling .water i::before{animation:wave 1.4s linear infinite}
  .filling .water i:first-child::before{animation:wave 2.3s linear infinite reverse}
}
@keyframes wiggle{0%,100%{rotate:0deg}20%{rotate:-1.6deg}40%{rotate:1.6deg}60%{rotate:-1deg}80%{rotate:1deg}}
@keyframes wave{to{translate:-${WAVE_WIDTH}px 0}}
#clip-form{display:grid;gap:10px}
#clip-form textarea{width:100%;min-height:96px;padding:12px;border-radius:10px;border:1px solid var(--border);background:var(--bg);color:var(--fg);font:inherit;font-size:1rem;resize:vertical}
#clip-form .btn{margin:0}
#clip-form input[type=file]{position:absolute;opacity:0;width:1px;height:1px}
#clip-menu{display:none;gap:12px}
#clip-menu[open]{display:grid}
#clip-menu h2{margin:0;font-size:1rem;overflow-wrap:anywhere;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
#clip-menu .btn{margin:0;font-size:1rem}
#clip-menu .big{justify-content:flex-start;gap:14px;padding:12px 16px;min-height:68px;font-size:1.08rem;text-align:left}
#clip-menu .btn[hidden],#menu-result[hidden]{display:none}
#clip-menu p{margin:0}
#menu-result{display:grid;gap:10px}
#menu-result a{overflow-wrap:anywhere;color:var(--accent)}
#clip-form label:focus-within{outline:2px solid var(--accent)}
`;

export const CLIPBOARD_BODY = `<main class="card" id="view-clipboard" hidden>
  ${cloudIcon("clipboard", "pink", 96)}
  <p>Your private vault</p>
  <div id="clip-tools">
    <button class="btn btn-ghost" id="clip-add" type="button">${cloudIcon("add", "orange", 36)}Add</button>
    <button class="btn btn-ghost" id="clip-edit" type="button" aria-pressed="false">${cloudIcon("edit", "blue", 36)}Edit</button>
  </div>
  <ul id="clips"></ul>
  <p id="clip-note" role="status"></p>
  <dialog id="clip-dialog" aria-labelledby="clip-title">
    <h2 id="clip-title">Add to clipboard</h2>
    <form id="clip-form">
      <textarea id="clip-text" aria-label="Text, URL or picture" placeholder="Type text, or paste text, a URL or a picture"></textarea>
      <button class="btn btn-accent" id="clip-save">Save text</button>
      <button class="btn btn-ghost" id="clip-paste" type="button">Take latest clipboard entry</button>
      <label class="btn btn-ghost">Choose photos, videos or files<input id="clip-files" type="file" multiple></label>
      <p id="clip-status" role="status"></p>
      <button class="btn btn-ghost" id="clip-close" type="button">Close</button>
    </form>
  </dialog>
  <dialog id="clip-menu" aria-labelledby="menu-title">
    <h2 id="menu-title"></h2>
    <button class="btn btn-ghost big" id="menu-remove" type="button">${cloudIcon("trash", "red", 52)}Remove</button>
    <button class="btn btn-ghost big" id="menu-share" type="button">${cloudIcon("share", "green", 52)}Share</button>
    <button class="btn btn-ghost big" id="menu-link" type="button">${cloudIcon("link", "blue", 52)}Share with a short URL</button>
    <div id="menu-result" hidden><a id="menu-url"></a><button class="btn btn-accent" id="menu-copy" type="button">Copy URL</button></div>
    <p id="menu-note" role="status"></p>
    <button class="btn btn-ghost" id="menu-close" type="button">Close</button>
  </dialog>
  <template id="clip-icons">${(
    [
      ["text", "blue"],
      ["link", "green"],
      ["photo", "pink"],
      ["video", "orange"],
      ["file", "blue"],
    ] as const
  )
    .map(([kind, color]) => `<span data-kind="${kind}">${cloudIcon(kind, color)}</span>`)
    .join("")}</template>
</main>`;

/** Runs inside the home page script, which provides token(), api(), REJECTED and the trash icon. */
export const CLIPBOARD_SCRIPT = `
  ${UPLOAD_SCRIPT}
  const $ = (id) => document.getElementById(id);
  const clips = $("clips");
  const clipNote = $("clip-note");
  const clipStatus = $("clip-status");
  const files = new Map();
  let bigFile = null;
  let editing = false;

  async function clipApi(path, init) {
    const res = await api(path, init);
    if (res.ok) return res.json();
    const { error } = await res.json().catch(() => ({}));
    const text = res.status === 401 ? REJECTED : error || "It did not work. Try again.";
    throw Object.assign(new Error(text), { fatal: res.status < 500 });
  }
  function flash(li, state, text) {
    clearTimeout(li.timer);
    li.classList.remove("copied", "failed");
    void li.offsetWidth; // restarts the wiggle
    li.classList.add(state);
    li.querySelector("small").textContent = text;
    li.timer = setTimeout(() => {
      li.classList.remove(state);
      li.querySelector("small").textContent = li.info;
    }, 1600);
  }
  function kindOf(clip) {
    if (clip.text !== null) return /^https?:\\/\\/\\S+$/i.test(clip.text.trim()) ? "link" : "text";
    if (/^image\\/(png|jpeg|webp)$/.test(clip.mime)) return "photo";
    return clip.mime.startsWith("video/") ? "video" : "file";
  }
  // Keeps the file, so that the second tap or a second copy is instant.
  function getFile(clip, li) {
    if (!files.has(clip.id)) {
      if (clip.size > 5e7) {
        // iPhones stop a page that holds too much, so only the newest big file is kept.
        files.delete(bigFile);
        bigFile = clip.id;
      }
      const load = (async () => {
        const res = await api("/clips/" + clip.id + "/file");
        if (!res.ok) throw new Error("Could not load it");
        const reader = res.body.getReader();
        const chunks = [];
        let got = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
          got += value.length;
          li.style.setProperty("--p", Math.min(1, got / clip.size));
        }
        return new Blob(chunks, { type: clip.mime });
      })();
      files.set(clip.id, load);
      load.catch(() => files.delete(clip.id));
    }
    return files.get(clip.id);
  }
  async function toPng(blob) {
    if (blob.type === "image/png") return blob;
    const bitmap = await createImageBitmap(blob);
    // iPhones cannot draw more than about 16 megapixels at once.
    return redraw(bitmap, bitmap.width, bitmap.height, 4096, "image/png");
  }
  const shareFiles = (clip, blob) => ({ files: [new File([blob], clip.filename, { type: clip.mime })] });
  async function openShare(data) {
    try {
      await navigator.share(data);
      return "Shared";
    } catch (err) {
      if (err.name === "AbortError") return null;
      // The download took longer than the phone allows between a tap and the share menu.
      if (err.name === "NotAllowedError") return "Ready. Tap again to share";
      throw err;
    }
  }
  async function use(clip, li) {
    const kind = kindOf(clip);
    if (kind === "text" || kind === "link") {
      await navigator.clipboard.writeText(clip.text);
      return "Copied";
    }
    // Only show the water when there is something to wait for.
    const wait = setTimeout(() => li.classList.add("filling"), 150);
    try {
      const file = getFile(clip, li);
      if (kind === "photo") {
        // iPhones allow the copy only when it starts during the tap, so the image follows as a promise.
        await navigator.clipboard.write([new ClipboardItem({ "image/png": file.then(toPng) })]);
        return "Copied";
      }
      const blob = await file;
      const data = shareFiles(clip, blob);
      if (matchMedia("(pointer: coarse)").matches && navigator.canShare?.(data)) return await openShare(data);
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = clip.filename;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 60000);
      return "Downloaded";
    } finally {
      clearTimeout(wait);
      li.classList.remove("filling");
    }
  }
  function removeClip(clip, li) {
    li.remove();
    files.delete(clip.id);
    if (!clips.children.length) clipNote.textContent = "Nothing here yet";
    clipApi("/items/" + clip.id, { method: "DELETE" }).catch(async () => {
      await loadClips();
      clipNote.textContent = "Could not remove it. Try again.";
    });
  }
  // Swipe left or right in edit mode, with a finger or the mouse.
  function swipe(slide, onRemove) {
    let from = null;
    let dx = 0;
    slide.addEventListener("pointerdown", (e) => {
      if (editing && e.isPrimary) from = e.clientX;
    });
    slide.addEventListener("pointermove", (e) => {
      if (from === null) return;
      dx = e.clientX - from;
      if (Math.abs(dx) < 8) return;
      if (!slide.hasPointerCapture(e.pointerId)) slide.setPointerCapture(e.pointerId);
      slide.style.transition = "none";
      slide.parentElement.classList.add("swiping");
      slide.style.translate = dx + "px";
    });
    const end = (e) => {
      if (from === null) return;
      from = null;
      slide.style.transition = "translate .2s ease-out";
      if (e.type === "pointerup" && Math.abs(dx) > Math.min(120, slide.offsetWidth / 3)) {
        slide.style.translate = Math.sign(dx) * 110 + "%";
        setTimeout(onRemove, 200);
      } else {
        slide.style.translate = "";
        setTimeout(() => slide.parentElement?.classList.remove("swiping"), 200);
      }
      dx = 0;
    };
    slide.addEventListener("pointerup", end);
    slide.addEventListener("pointercancel", end);
  }
  // Hold a card, or right-click it, to open its menu.
  let held = null;
  // iPads call themselves Macs, but no Mac has a touch screen.
  const isAppleMobile = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  function openMenu(clip, li) {
    if (editing || $("clip-menu").open) return;
    held = { clip, li };
    $("menu-title").textContent = (clip.text ?? clip.filename).slice(0, 200);
    $("menu-share").hidden = !(isAppleMobile && navigator.share);
    $("menu-link").hidden = false;
    $("menu-result").hidden = true;
    $("menu-note").textContent = "";
    $("clip-menu").showModal();
  }
  function holdable(entry, open) {
    let timer;
    let start;
    const cancel = () => clearTimeout(timer);
    entry.addEventListener("pointerdown", (e) => {
      entry.held = false;
      start = [e.clientX, e.clientY];
      cancel();
      if (e.isPrimary && e.button === 0) timer = setTimeout(() => { entry.held = true; open(); }, 500);
    });
    entry.addEventListener("pointermove", (e) => {
      if (start && Math.hypot(e.clientX - start[0], e.clientY - start[1]) > 10) cancel();
    });
    for (const name of ["pointerup", "pointercancel", "pointerleave"]) entry.addEventListener(name, cancel);
    entry.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      cancel();
      open();
    });
  }
  async function menuAction(button, work) {
    const { clip, li } = held;
    const note = (text) => { if (held?.clip === clip) $("menu-note").textContent = text; };
    button.disabled = true;
    note("Working…");
    try {
      note((await work(clip, li)) ?? "");
    } catch (err) {
      note(err.message || "It did not work. Try again.");
    } finally {
      button.disabled = false;
    }
  }
  $("menu-close").addEventListener("click", () => $("clip-menu").close());
  $("menu-remove").addEventListener("click", () => {
    $("clip-menu").close();
    removeClip(held.clip, held.li);
  });
  $("menu-share").addEventListener("click", (e) => menuAction(e.currentTarget, async (clip, li) => {
    const kind = kindOf(clip);
    if (kind === "link") return openShare({ url: clip.text.trim() });
    if (kind === "text") return openShare({ text: clip.text });
    return openShare(shareFiles(clip, await getFile(clip, li)));
  }));
  // Makes a separate item in the Share list. The clipboard entry stays private.
  $("menu-link").addEventListener("click", (e) => menuAction(e.currentTarget, async (clip, li) => {
    const kind = kindOf(clip);
    const post = (path, body) => clipApi(path, { method: "POST", body: JSON.stringify(body) });
    const shared = kind === "link" ? await post("/links", { url: clip.text.trim(), ttl_hours: 24 })
      : kind === "text" ? await post("/texts", { text: clip.text, ttl_hours: 24 })
      : await post("/clips/" + clip.id + "/share", {});
    if (kind === "photo") {
      // Chat previews need a small picture. Sharing works without it.
      try {
        const bitmap = await createImageBitmap(await getFile(clip, li));
        await put("/videos/" + shared.id + "/thumb", await redraw(bitmap, bitmap.width, bitmap.height, 640, "image/jpeg"), token(), () => {});
      } catch {}
    }
    if (held.clip === clip) {
      $("menu-link").hidden = true;
      $("menu-url").textContent = $("menu-url").href = shared.short_url;
      $("menu-result").hidden = false;
    }
    return "Added to your Share list for 24 hours.";
  }));
  $("menu-copy").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText($("menu-url").href);
      $("menu-note").textContent = "Copied";
    } catch {
      $("menu-note").textContent = "Press and hold the link to copy it.";
    }
  });
  function timeLeft(clip) {
    const minutes = Math.max(1, Math.round((clip.expires_at - Date.now()) / 60000));
    return minutes < 60 ? minutes + " min left" : Math.round(minutes / 60) + " h left";
  }
  function clipCard(clip) {
    const kind = kindOf(clip);
    const name = clip.text ?? clip.filename;
    const li = document.createElement("li");
    li.className = "clip";
    li.info = (clip.text === null ? size(clip.size) + " · " : "") + timeLeft(clip);
    const slide = document.createElement("div");
    slide.className = "slide";
    const water = document.createElement("div");
    water.className = "water";
    water.append(document.createElement("i"), document.createElement("i"));
    const entry = document.createElement("button");
    entry.type = "button";
    entry.className = "entry";
    entry.append($("clip-icons").content.querySelector('[data-kind="' + kind + '"]').firstElementChild.cloneNode(true));
    const label = document.createElement("span");
    const title = document.createElement("b");
    title.textContent = name.slice(0, 300);
    const info = document.createElement("small");
    info.textContent = li.info;
    label.append(title, info);
    entry.append(label);
    entry.addEventListener("click", async () => {
      // The tap that ends a hold must not copy.
      if (editing || entry.held || li.classList.contains("filling")) return;
      try {
        const text = await use(clip, li);
        if (text) {
          flash(li, "copied", text);
          clipNote.textContent = "";
        }
      } catch (err) {
        flash(li, "failed", files.has(clip.id) || clip.text !== null ? "Could not copy it" : "Could not load it. Tap to try again");
      }
    });
    holdable(entry, () => openMenu(clip, li));
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "btn btn-ghost remove";
    remove.setAttribute("aria-label", "Remove " + name.slice(0, 60));
    remove.append($("trash").content.cloneNode(true));
    remove.addEventListener("click", () => removeClip(clip, li));
    slide.append(water, entry, remove);
    swipe(slide, () => removeClip(clip, li));
    li.append(slide);
    // Small photos load now: they are their own preview, and copying is then instant.
    if (kind === "photo" && clip.size < 5e6) {
      getFile(clip, li).then((blob) => {
        const img = document.createElement("img");
        img.alt = "";
        img.src = URL.createObjectURL(blob);
        img.onload = () => URL.revokeObjectURL(img.src);
        entry.firstElementChild.replaceWith(img);
      }).catch(() => {});
    }
    return li;
  }
  async function loadClips() {
    if (!token()) {
      clipNote.textContent = "Save your API token first, with the key button at the bottom of the page.";
      return;
    }
    try {
      const data = await clipApi("/clips");
      clips.replaceChildren(...data.clips.map(clipCard));
      for (const id of files.keys()) if (!data.clips.some((c) => c.id === id)) files.delete(id);
      clipNote.textContent = data.clips.length ? "" : "Nothing here yet";
    } catch (err) {
      if (err.message === REJECTED) clips.replaceChildren();
      clipNote.textContent = err.message === REJECTED ? REJECTED : "Could not load the clipboard";
    }
  }

  function setEditing(on) {
    editing = on;
    clips.classList.toggle("editing", on);
    const button = $("clip-edit");
    button.setAttribute("aria-pressed", on);
    button.innerHTML = on ? DONE_LABEL : EDIT_LABEL;
    if (on) clipNote.textContent = "Swipe an entry to remove it.";
    else clipNote.textContent = clips.children.length ? "" : "Nothing here yet";
  }
  $("clip-edit").addEventListener("click", () => setEditing(!editing));

  let adding = false;
  async function addToClipboard(items) {
    if (adding) {
      clipNote.textContent = "Still adding the last one. Try again when it is done.";
      return;
    }
    adding = true;
    const failed = [];
    for (const el of $("clip-form").querySelectorAll(".btn:not(#clip-close),input")) el.disabled = true;
    for (const item of items) {
      try {
        if (typeof item === "string") {
          clipStatus.textContent = "Saving…";
          await clipApi("/clips", { method: "POST", body: JSON.stringify({ text: item }) });
          continue;
        }
        const { id, done } = await uploadFile(item, {
          api: clipApi,
          token: token(),
          status: (text) => { clipStatus.textContent = text; },
          fields: { private: true },
        });
        if (!done.processing) continue;
        clipStatus.textContent = "Removing location and camera details…";
        for (;;) {
          // A lost connection does not stop the job on Cloudflare.
          const job = await clipApi("/downloads/" + id).catch((err) => {
            if (err.fatal) throw err;
            return { state: "working" };
          });
          if (job.state === "error") throw new Error(job.error);
          if (job.state === "done") break;
          await new Promise((r) => setTimeout(r, 1000));
        }
      } catch (err) {
        // One bad file must not stop the others.
        failed.push(typeof item === "string" ? err.message : item.name + ": " + err.message);
      }
    }
    adding = false;
    for (const el of $("clip-form").querySelectorAll(".btn,input")) el.disabled = false;
    clipStatus.textContent = failed.length ? "Not added: " + failed.join(" · ") : "";
    if (!failed.length) {
      // Text that was typed but not saved stays.
      if (items.includes($("clip-text").value)) $("clip-text").value = "";
      $("clip-dialog").close();
    } else if (!$("clip-dialog").open) $("clip-dialog").showModal();
    loadClips();
  }
  $("clip-add").addEventListener("click", () => {
    if (editing) setEditing(false);
    if (!adding) clipStatus.textContent = "";
    $("clip-dialog").showModal();
  });
  $("clip-close").addEventListener("click", () => $("clip-dialog").close());
  $("clip-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const text = $("clip-text").value;
    if (text.trim()) addToClipboard([text]);
    else clipStatus.textContent = "Type or paste something first.";
  });
  $("clip-files").addEventListener("change", (e) => {
    const chosen = [...e.target.files];
    e.target.value = "";
    if (chosen.length) addToClipboard(chosen);
  });
  // Excel and Word add a picture of the copied text. A picture copied from a page has no plain text.
  const isRichText = (types) => types.includes("text/html") && types.includes("text/plain");
  $("clip-paste").addEventListener("click", async () => {
    try {
      const found = [];
      for (const item of await navigator.clipboard.read()) {
        const text = ["text/plain", "text/uri-list"];
        const images = ["image/png", "image/jpeg"];
        const type = (isRichText(item.types) ? text : [...images, ...text]).find((t) => item.types.includes(t));
        if (!type) continue;
        const blob = await item.getType(type);
        if (type.startsWith("image/")) found.push(new File([blob], "Pasted image." + type.slice(6), { type }));
        else found.push(await blob.text());
      }
      if (found.length) addToClipboard(found);
      else clipStatus.textContent = "The clipboard is empty, or holds something this browser cannot read.";
    } catch {
      clipStatus.textContent = "Reading the clipboard was not allowed. Paste into the text box instead.";
    }
  });
  // Ctrl+V works anywhere in this view, and pictures also work inside the text box.
  document.addEventListener("paste", (e) => {
    if ($("view-clipboard").hidden || $("token-dialog").open || $("clip-menu").open) return;
    const pasted = isRichText(e.clipboardData.types) ? [] : [...e.clipboardData.files];
    const text = e.clipboardData.getData("text/plain");
    if (!pasted.length && (e.target === $("clip-text") || !text.trim())) return;
    e.preventDefault();
    addToClipboard(pasted.length ? pasted : [text]);
  });

  function showView(name) {
    for (const button of document.querySelectorAll("#views button")) {
      const on = button.dataset.view === name;
      button.setAttribute("aria-pressed", on);
      $("view-" + button.dataset.view).hidden = !on;
    }
    // Keeps the view after a reload.
    history.replaceState(null, "", name === "clipboard" ? "#clipboard" : location.pathname);
    if (editing) setEditing(false);
    reload();
  }
  const reload = () => $("view-clipboard").hidden ? load() : loadClips();
  for (const button of document.querySelectorAll("#views button")) {
    button.addEventListener("click", () => showView(button.dataset.view));
  }
  // The installed app comes back from the background without loading the page again.
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && !$("view-clipboard").hidden && !$("clip-menu").open && !editing && !adding && !clips.querySelector(".filling")) loadClips();
  });
  const EDIT_LABEL = $("clip-edit").innerHTML;
  const DONE_LABEL = ${JSON.stringify(`${cloudIcon("done", "green", 36)}Done`)};
`;
