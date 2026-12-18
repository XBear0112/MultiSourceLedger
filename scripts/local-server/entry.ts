import { existsSync } from "node:fs";
import { join } from "node:path";
import { parseLocalServerConfig, startLocalServer } from "./server.ts";

async function main(): Promise<void> {
  const config = parseLocalServerConfig(process.env);
  const handle = await startLocalServer(config);

  const staticReady = existsSync(join(config.staticDir, "index.html"));
  console.info(
    JSON.stringify({
      event: "local_server_started",
      url: handle.url,
      sqlitePath: config.sqlitePath,
      staticDir: config.staticDir,
      staticReady,
      environment: config.env.ENVIRONMENT ?? "local",
      webAdminPasswordConfigured: Boolean(config.env.WEB_ADMIN_PASSWORD),
      apiTokenConfigured: Boolean(config.env.API_TOKEN),
      llmConfigured: Boolean(
        config.env.LLM_API_URL && config.env.LLM_API_KEY && config.env.LLM_MODEL,
      ),
    }),
  );

  if (!staticReady) {
    console.warn(
      JSON.stringify({
        event: "local_server_static_missing",
        message: "Frontend dist/index.html not found; run `npm run build` to serve Web PWA UI.",
        staticDir: config.staticDir,
      }),
    );
  }
  if (!config.env.WEB_ADMIN_PASSWORD) {
    console.warn(
      JSON.stringify({
        event: "local_server_auth_warning",
        message: "WEB_ADMIN_PASSWORD is not set; /api/auth/login will return 503 until configured.",
      }),
    );
  }

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    console.info(JSON.stringify({ event: "local_server_stopping", signal }));
    void handle
      .close()
      .then(() => {
        console.info(JSON.stringify({ event: "local_server_stopped", signal }));
        process.exit(0);
      })
      .catch((err) => {
        console.error(
          JSON.stringify({
            event: "local_server_stop_error",
            signal,
            error: err instanceof Error ? err.message : String(err),
          }),
        );
        process.exit(1);
      });
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error(
    JSON.stringify({
      event: "local_server_boot_failed",
      error: err instanceof Error ? err.message : String(err),
    }),
  );
  process.exit(1);
});
