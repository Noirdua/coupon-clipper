#!/usr/bin/env node
import { Command } from "commander";
import { getSessionPath, resolveConfig } from "./config.js";
import { listSessionFiles, loadSession, saveSession } from "./auth/sessionStore.js";
import { clipAccount } from "./clipper/runner.js";
import { parseIntervalMs, startIntervalDaemon } from "./clipper/scheduler.js";
import { ClipperDatabase, type DealSortBy } from "./db/database.js";
import { seedDemoDatabase } from "./deals/demoData.js";
import { ALBERTSONS_BANNERS, resolveAdapterForBanner } from "./stores/index.js";
import { startWebServer } from "./web/server.js";

const program = new Command();

program
  .name("clipper")
  .description("Self-hosted auto-coupon clipper, best-deals ranker, and grocery price history tracker")
  .version("1.0.0")
  .option("--data-dir <path>", "Directory for SQLite DB and saved sessions (default: ./data)");

function getRuntime(cmd: Command) {
  const rootOpts = cmd.optsWithGlobals() as { dataDir?: string };
  const config = resolveConfig(rootOpts.dataDir ? { dataDir: rootOpts.dataDir } : undefined);
  const db = new ClipperDatabase(config.dbPath);
  return { config, db };
}

program
  .command("banners")
  .description("List supported store banners")
  .action(() => {
    console.log("Supported Safeway / Albertsons banners:\n");
    for (const b of ALBERTSONS_BANNERS) {
      const aliasText = b.aliases.length > 0 ? ` (aliases: ${b.aliases.join(", ")})` : "";
      console.log(`  ${b.id.padEnd(20)} ${b.displayName.padEnd(22)} ${b.origin}${aliasText}`);
    }
  });

program
  .command("login")
  .description("Open a visible Chromium window to sign in manually once and capture your session")
  .option("-b, --banner <banner>", "Store banner (e.g. safeway, albertsons, vons)", "safeway")
  .option("-a, --account <name>", "Local account label", "default")
  .option("--timeout <seconds>", "Sign-in timeout in seconds", "300")
  .action(async (opts: { banner: string; account: string; timeout: string }, cmd: Command) => {
    const { config, db } = getRuntime(cmd);
    try {
      const adapter = resolveAdapterForBanner(opts.banner);
      const bannerInfo = adapter.resolveBanner(opts.banner);
      const timeoutMs = Math.max(30, Number.parseInt(opts.timeout, 10) || 300) * 1000;

      const session = await adapter.login({
        account: opts.account,
        banner: bannerInfo.id,
        timeoutMs,
      });

      const sessionPath = getSessionPath(config, opts.account);
      saveSession(sessionPath, session);
      db.upsertAccount({
        name: opts.account,
        adapter: adapter.id,
        banner: bannerInfo.id,
        storeId: session.storeId,
        lastLoginAt: session.capturedAt,
      });

      console.log(`\nSession captured and saved to ${sessionPath}`);
      console.log(`  Banner:  ${bannerInfo.displayName} (${bannerInfo.origin})`);
      console.log(`  StoreID: ${session.storeId}`);
      console.log(`  Headers: ${Object.keys(session.capturedHeaders).length} gateway header(s) captured`);
      console.log(`\nNext step: run "npm run cli -- clip --account ${opts.account}"`);
    } finally {
      db.close();
    }
  });

program
  .command("status")
  .description("Show saved accounts, session health/age, and database summary")
  .option("--verify", "Check live session validity against the store API")
  .action(async (opts: { verify?: boolean }, cmd: Command) => {
    const { config, db } = getRuntime(cmd);
    try {
      const stats = db.getOverviewStats();
      const files = listSessionFiles(config.sessionsDir);

      console.log(`Data directory: ${config.dataDir}`);
      console.log(`Database:       ${config.dbPath}`);
      console.log(
        `Totals:         ${stats.activeOffers} active offers (${stats.clippedOffers} clipped), ${stats.trackedItems} tracked items, ${stats.totalSnapshots} price snapshots\n`,
      );

      if (files.length === 0) {
        console.log('No saved sessions yet. Run "npm run cli -- login --banner safeway" to sign in.');
      } else {
        console.log("Saved sessions:");
        for (const file of files) {
          const s = loadSession(file);
          if (!s) continue;
          const ageHours = Math.round(((Date.now() - Date.parse(s.capturedAt)) / 3_600_000) * 10) / 10;
          let health = "saved";
          if (opts.verify) {
            try {
              const adapter = resolveAdapterForBanner(s.banner);
              if (adapter.verifySession) {
                const verified = await adapter.verifySession(s);
                saveSession(file, verified.session);
                health = verified.valid ? "VALID" : "EXPIRED (re-run login)";
                if (verified.session.refreshToken) health += " auto-refresh=ready";
              } else {
                const valid = await adapter.isSessionValid(s);
                health = valid ? "VALID" : "EXPIRED (re-run login)";
              }
            } catch (err) {
              health = `ERROR: ${err instanceof Error ? err.message : String(err)}`;
            }
          }
          console.log(
            `  - ${s.account} [${s.banner}] store=${s.storeId} age=${ageHours}h status=${health}`,
          );
        }
      }

      if (stats.lastRun) {
        const r = stats.lastRun;
        console.log(
          `\nLast run: #${r.id} (${r.account_name}) status=${r.status} seen=${r.offers_seen} clipped=+${r.newly_clipped} at ${r.started_at}`,
        );
      }
    } finally {
      db.close();
    }
  });


program
  .command("accounts")
  .description("List all named accounts, session status, and per-account offer counts")
  .action((_opts: unknown, cmd: Command) => {
    const { config, db } = getRuntime(cmd);
    try {
      const stats = db.getAccountOfferStats();
      const statsByName = new Map(stats.map((row) => [row.name.toLowerCase(), row]));
      const names = new Map<string, { name: string; banner: string; storeId: string; hasSession: boolean }>();

      for (const acc of db.listAccounts()) {
        names.set(acc.name.toLowerCase(), {
          name: acc.name,
          banner: acc.banner,
          storeId: acc.store_id,
          hasSession: false,
        });
      }

      for (const file of listSessionFiles(config.sessionsDir)) {
        const s = loadSession(file);
        if (!s) continue;
        const key = s.account.toLowerCase();
        const prev = names.get(key);
        names.set(key, {
          name: s.account,
          banner: s.banner || prev?.banner || "",
          storeId: s.storeId || prev?.storeId || "",
          hasSession: true,
        });
      }

      if (names.size === 0) {
        console.log('No named accounts yet. Run "npm run cli -- login --banner safeway --account <name>".');
        return;
      }

      console.log("Named accounts:\n");
      for (const acc of [...names.values()].sort((a, b) => a.name.localeCompare(b.name))) {
        const row = statsByName.get(acc.name.toLowerCase());
        console.log(
          "  - " +
            acc.name +
            " [" +
            acc.banner +
            "] store=" +
            (acc.storeId || "-") +
            " session=" +
            (acc.hasSession ? "saved" : "none") +
            " active=" +
            (row?.active_offers ?? 0) +
            " clipped=" +
            (row?.clipped_offers ?? 0) +
            (row?.last_run_status ? " last_run=" + row.last_run_status : ""),
        );
      }
    } finally {
      db.close();
    }
  });

program
  .command("clip")
  .description("Fetch offers, record price snapshots, and auto-clip unclipped coupons")
  .option("-a, --account <name>", "Run only for this account (default: all saved sessions)")
  .option("--dry-run", "Fetch offers and record price history without clipping")
  .option("--limit <n>", "Maximum number of new coupons to clip in this run")
  .action(async (opts: { account?: string; dryRun?: boolean; limit?: string }, cmd: Command) => {
    const { config, db } = getRuntime(cmd);
    try {
      const accountNames = opts.account
        ? [opts.account]
        : listSessionFiles(config.sessionsDir)
            .map((f) => loadSession(f)?.account)
            .filter((n): n is string => Boolean(n));

      if (accountNames.length === 0) {
        console.error('No saved sessions found. Run "npm run cli -- login --banner safeway" first.');
        process.exitCode = 1;
        return;
      }

      const limit = opts.limit ? Number.parseInt(opts.limit, 10) : undefined;
      let hadError = false;

      for (const accountName of accountNames) {
        const res = await clipAccount(config, db, {
          accountName,
          dryRun: opts.dryRun,
          limit: Number.isFinite(limit) ? limit : undefined,
          onProgress: (ev) => {
            if (ev.phase === "fetching" || ev.phase === "done" || ev.phase === "error") {
              console.log(`[${accountName}] ${ev.message}`);
            }
          },
        });

        console.log(
          `[${accountName}] summary: status=${res.status}, seen=${res.offersSeen}, newly_clipped=${res.newlyClipped}, already_clipped=${res.alreadyClipped}, failed=${res.failed}, snapshots=+${res.snapshotsRecorded}`,
        );

        if (res.status === "expired" || res.status === "error") {
          hadError = true;
          if (res.errorMessage) console.error(`[${accountName}] ${res.errorMessage}`);
        }
      }

      if (hadError) process.exitCode = 1;
    } finally {
      db.close();
    }
  });

program
  .command("daemon")
  .description("Run the auto-clipper on a recurring schedule")
  .option("-i, --interval <duration>", "Run interval (e.g. 6h, 12h, 1d)", "6h")
  .option("-a, --account <name>", "Run only for this account")
  .action(async (opts: { interval: string; account?: string }, cmd: Command) => {
    const { config, db } = getRuntime(cmd);
    const intervalMs = parseIntervalMs(opts.interval);
    console.log(`Starting coupon-clipper daemon (interval: ${opts.interval} / ${Math.round(intervalMs / 60000)}m)`);

    const controller = startIntervalDaemon(intervalMs, async () => {
      const accountNames = opts.account
        ? [opts.account]
        : listSessionFiles(config.sessionsDir)
            .map((f) => loadSession(f)?.account)
            .filter((n): n is string => Boolean(n));

      if (accountNames.length === 0) {
        console.log("[daemon] No saved sessions yet; waiting for next interval.");
        return;
      }

      for (const accountName of accountNames) {
        const res = await clipAccount(config, db, { accountName });
        console.log(
          `[daemon][${accountName}] status=${res.status} seen=${res.offersSeen} clipped=+${res.newlyClipped} snapshots=+${res.snapshotsRecorded}`,
        );
      }
    });

    const shutdown = () => {
      console.log("\nStopping daemon...");
      controller.stop();
      db.close();
      process.exit(0);
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
  });

program
  .command("web")
  .description("Start the local web dashboard and API server")
  .option("-p, --port <port>", "HTTP port", "3456")
  .option("--host <host>", "Bind host", "127.0.0.1")
  .option("--daemon", "Also run the scheduled auto-clipper in the background")
  .option("-i, --interval <duration>", "Daemon interval when --daemon is set", "6h")
  .action(
    async (
      opts: { port: string; host: string; daemon?: boolean; interval: string },
      cmd: Command,
    ) => {
      const { config, db } = getRuntime(cmd);
      const port = Number.parseInt(opts.port, 10) || 3456;
      const started = await startWebServer({ config, db, port, host: opts.host });
      console.log(`Coupon Clipper dashboard listening at ${started.url}`);

      let daemonCtrl: ReturnType<typeof startIntervalDaemon> | undefined;
      if (opts.daemon) {
        const intervalMs = parseIntervalMs(opts.interval);
        console.log(`Background auto-clipper enabled (interval: ${opts.interval})`);
        daemonCtrl = startIntervalDaemon(intervalMs, async () => {
          const accountNames = listSessionFiles(config.sessionsDir)
            .map((f) => loadSession(f)?.account)
            .filter((n): n is string => Boolean(n));
          for (const accountName of accountNames) {
            const res = await clipAccount(config, db, { accountName });
            console.log(`[daemon][${accountName}] status=${res.status} clipped=+${res.newlyClipped}`);
          }
        });
      }

      const shutdown = async () => {
        daemonCtrl?.stop();
        await started.close();
        db.close();
        process.exit(0);
      };
      process.on("SIGINT", () => void shutdown());
      process.on("SIGTERM", () => void shutdown());
    },
  );

program
  .command("deals")
  .description("Print top ranked deals in the terminal")
  .option("--sort <by>", "Sort by: deal_score, discount_percent, discount_amount, sale_price, expiring_soon", "deal_score")
  .option("--category <name>", "Filter by category")
  .option("--search <query>", "Search title/brand")
  .option("--limit <n>", "Max rows", "20")
  .action((opts: { sort: string; category?: string; search?: string; limit: string }, cmd: Command) => {
    const { db } = getRuntime(cmd);
    try {
      const deals = db.getBiggestDeals({
        sortBy: opts.sort as DealSortBy,
        category: opts.category,
        search: opts.search,
        limit: Number.parseInt(opts.limit, 10) || 20,
      });
      if (deals.length === 0) {
        console.log('No deals in database yet. Run "clip" or "seed-demo" first.');
        return;
      }
      for (const d of deals) {
        const price = d.sale_price !== null ? `$${d.sale_price.toFixed(2)}` : d.offer_price_text || "—";
        const pct = d.discount_percent !== null ? ` (${d.discount_percent.toFixed(0)}% off)` : "";
        const atl = d.is_all_time_low ? " [ALL-TIME LOW]" : "";
        const clipTag = d.clippedBool ? "[CLIPPED]" : "[UNCLIPPED]";
        console.log(`[${String(d.deal_score).padStart(2)}] ${price.padEnd(8)} ${d.title}${pct}${atl} ${clipTag}`);
      }
    } finally {
      db.close();
    }
  });

program
  .command("seed-demo")
  .description("Populate realistic sample Safeway deals and multi-week price history to preview the dashboard")
  .action((_opts: unknown, cmd: Command) => {
    const { db } = getRuntime(cmd);
    try {
      const res = seedDemoDatabase(db);
      console.log(
        `Seeded demo account "${res.accountName}": ${res.offersSeeded} deals and ${res.snapshotsSeeded} historical price snapshots.`,
      );
      console.log('Start the dashboard with: npm run cli -- web');
    } finally {
      db.close();
    }
  });

program.parseAsync(process.argv).catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
