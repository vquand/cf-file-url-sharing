import { Hono } from "hono";
import { requireOwnerAuth } from "./lib/auth";
import { runExpiryCron } from "./lib/expire";
import { htmlResponse, logError } from "./lib/headers";
import { renderNotFoundPage } from "./pages/notfound";
import { clipsRoutes } from "./routes/clips";
import { downloadsRoutes } from "./routes/downloads";
import { linksRoutes } from "./routes/links";
import { pairRoutes } from "./routes/pair";
import { publicRoutes } from "./routes/public";
import { scanAndUsageRoutes } from "./routes/scan";
import { videosRoutes } from "./routes/videos";

export { Downloader } from "./lib/downloader";

const app = new Hono<{ Bindings: Env }>();

app.onError((err, c) => {
  logError("unhandled_worker_error", err, { path: c.req.path, method: c.req.method });
  if (c.req.path.startsWith("/api/")) {
    return c.json({ error: "Internal server error" }, 500);
  }
  return new Response("Internal server error", { status: 500 });
});

// Auth middleware for all /api/* except public resolution and QR login pairing.
app.use("/api/*", async (c, next) => {
  if (
    c.req.path.startsWith("/api/resolve/") ||
    c.req.path === "/api/pair/start" ||
    c.req.path === "/api/pair/status" ||
    c.req.path === "/api/pair/cancel"
  ) {
    await next();
    return;
  }
  return requireOwnerAuth(c, next);
});

app.route("/api", linksRoutes);
app.route("/api", pairRoutes);
app.route("/api", videosRoutes);
app.route("/api", downloadsRoutes);
app.route("/api", clipsRoutes);
app.route("/api", scanAndUsageRoutes);
app.route("/", publicRoutes);

app.notFound((c) => {
  if (c.req.path.startsWith("/api/")) {
    return c.json({ error: "Not found" }, 404);
  }
  return htmlResponse(renderNotFoundPage(), 404);
});

export default {
  fetch: app.fetch,
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      runExpiryCron(env).catch((err) => {
        logError("cron_failed", err);
      }),
    );
  },
} satisfies ExportedHandler<Env>;
