/** Browser code that cleans a photo and uploads a file; used by the Add page and the clipboard. */
export const UPLOAD_SCRIPT = `
  // Draws a photo or video frame again, which also drops the location and other metadata.
  async function redraw(source, width, height, maxSide, type) {
    const scale = Math.min(1, maxSide / Math.max(width, height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const ctx = canvas.getContext("2d");
    if (type === "image/jpeg") {
      // JPEG has no transparency, and see-through areas would turn black.
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }
    ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((ok) => canvas.toBlob(ok, type, 0.9));
    if (!blob) throw new Error("This photo could not be read");
    return blob;
  }
  // Some phones give no type, or a wrong one, so the name counts too.
  const isPhoto = (file, exts = "jpe?g|png|webp|gif") =>
    new RegExp("[.](" + exts + ")$", "i").test(file.name) || new RegExp("^image/(" + exts + ")$").test(file.type);
  async function preparePhoto(file) {
    const img = new Image();
    img.src = URL.createObjectURL(file);
    try {
      await img.decode();
    } catch {
      throw new Error("This photo could not be read");
    }
    try {
      const size = [img.naturalWidth, img.naturalHeight];
      const thumb = await redraw(img, ...size, 640, "image/jpeg");
      // Drawing a GIF again would stop its animation.
      if (isPhoto(file, "gif")) return { blob: file, name: file.name, thumb };
      const type = isPhoto(file, "png") ? "image/png" : "image/jpeg";
      // iPhones cannot draw more than about 16 megapixels at once.
      const blob = await redraw(img, ...size, 4096, type);
      const name = file.name.replace(/\\.[^.]*$/, "") + (type === "image/png" ? ".png" : ".jpg");
      return { blob, name, thumb, stripped: true };
    } finally {
      URL.revokeObjectURL(img.src);
    }
  }
  async function prepareVideo(file) {
    const v = document.createElement("video");
    const event = (name) => new Promise((ok, bad) => {
      v.addEventListener(name, ok, { once: true });
      v.addEventListener("error", bad, { once: true });
      setTimeout(bad, 8000);
    });
    const out = { blob: file, name: file.name };
    v.muted = v.playsInline = true;
    v.preload = "auto";
    try {
      const loaded = event("loadedmetadata");
      v.src = URL.createObjectURL(file);
      await loaded;
      out.duration = v.duration;
      const seeked = event("seeked");
      v.currentTime = Math.min(1, v.duration / 2);
      await seeked;
      out.thumb = await redraw(v, v.videoWidth, v.videoHeight, 640, "image/jpeg");
    } catch {
      // The browser cannot play it, so it is shared without a thumbnail.
    } finally {
      URL.revokeObjectURL(v.src);
    }
    return out;
  }
  function put(path, blob, token, onProgress) {
    return new Promise((ok, bad) => {
      // fetch() cannot report upload progress.
      const xhr = new XMLHttpRequest();
      xhr.open("PUT", "/api" + path);
      xhr.setRequestHeader("Authorization", "Bearer " + token);
      xhr.responseType = "json";
      xhr.upload.onprogress = (e) => onProgress(e.loaded);
      xhr.onload = () => xhr.status === 200 ? ok(xhr.response) : bad(new Error("Upload failed (" + xhr.status + ")"));
      xhr.onerror = () => bad(new Error("The connection was lost. Try again."));
      xhr.send(blob);
    });
  }
  const isImage = (file) => (file.type.startsWith("image/") && file.type !== "image/svg+xml") || isPhoto(file);
  async function uploadFile(file, { api, token, status, fields }) {
    status("Preparing…", "fetching");
    // A sleeping phone stops the upload.
    const lock = await navigator.wakeLock?.request("screen").catch(() => {});
    let id;
    try {
      const media = await (isImage(file) ? preparePhoto(file) : fields.private ? { blob: file, name: file.name } : prepareVideo(file));
      const { blob } = media;
      const job = await api("/videos", {
        method: "POST",
        body: JSON.stringify({ filename: media.name, size: blob.size, mime: blob.type, duration_s: media.duration, ...fields }),
      });
      id = job.id;
      const parts = [];
      for (let sent = 0; sent < blob.size; sent += job.part_size) {
        const n = parts.length + 1;
        const progress = (loaded) => status(
          "Uploading " + Math.min(100, Math.floor((sent + loaded) / blob.size * 100)) + "%. Keep this page open.",
          "downloading",
        );
        progress(0);
        for (let attempt = 1; ; attempt++) {
          try {
            const part = await put("/videos/" + id + "/parts/" + n, blob.slice(sent, sent + job.part_size), token, progress);
            parts.push({ partNumber: n, etag: part.etag });
            break;
          } catch (err) {
            if (attempt === 3) throw err;
            await new Promise((r) => setTimeout(r, 2000 * attempt));
          }
        }
      }
      // Sharing works without a thumbnail. Thumbnails are public, so private files get none.
      if (media.thumb && !fields.private) {
        await put("/videos/" + id + "/thumb", new Blob([media.thumb], { type: "image/jpeg" }), token, () => {}).catch(() => {});
      }
      const done = await api("/videos/" + id + "/complete", { method: "POST", body: JSON.stringify({ parts, stripped: media.stripped }) });
      return { id, done };
    } catch (err) {
      if (id) api("/videos/" + id + "/upload", { method: "DELETE" }).catch(() => {});
      throw err;
    } finally {
      lock?.release();
    }
  }
`;
