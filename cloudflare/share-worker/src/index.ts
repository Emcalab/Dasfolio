import { handleAdminRequest } from "./admin";
import { ShareCoordinatorDO } from "./coordinator";
import { runScheduledGc } from "./gc";
import type { ShareWorkerEnv } from "./types";
import { handlePublicRequest } from "./viewer";

export { ShareCoordinatorDO };

export default {
  async fetch(request: Request, env: ShareWorkerEnv): Promise<Response> {
    const url = new URL(request.url);
    try {
      if (url.pathname.startsWith("/admin/v1/")) {
        return await handleAdminRequest(request, env, url);
      }
      return await handlePublicRequest(request, env, url);
    } catch (err) {
      // Never log raw URL (may contain share_id capability token) or secrets
      console.error(
        JSON.stringify({
          event: "unhandled_worker_error",
          route_group: url.pathname.startsWith("/admin/") ? "admin" : "public",
          error: err instanceof Error ? err.message : "unknown",
        })
      );
      return new Response(JSON.stringify({ error: "internal_error" }), {
        status: 500,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "private, no-store",
          "CDN-Cache-Control": "no-store",
          "Content-Security-Policy": "sandbox; default-src 'none'",
          "X-Content-Type-Options": "nosniff",
        },
      });
    }
  },

  async scheduled(_controller: ScheduledController, env: ShareWorkerEnv): Promise<void> {
    await runScheduledGc(env);
  },
} satisfies ExportedHandler<ShareWorkerEnv>;
