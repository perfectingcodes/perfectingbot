/**
 * Dashboard + JSON API over state/setups.jsonl.
 *
 * Deliberately independent of the scanner: the scanner needs an API key and dedicated
 * RPCs, the dashboard needs neither. On a host like Replit both run in one process
 * (see main.ts), but the dashboard still comes up and stays useful when the scanner
 * cannot start.
 */
import { createServer } from "node:http";
import { readFileSync, existsSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve, extname, basename } from "node:path";
import { loadRecent } from "./report.js";
import { traderStats, tokenStats, gateStats, summary } from "./analytics.js";
import { config } from "./config.js";
import { FomoClient } from "./fomo/client.js";
import { loadCallouts, loadSettings, saveSettings, calloutStats, createCallout, updateCallout, deleteCallout, } from "./callouts.js";
const here = dirname(fileURLToPath(import.meta.url));
// Works from src/ under strip-types and from dist/ after a build.
const publicDir = join(here, here.endsWith("dist") ? "../public" : "../public");
const adminDir = resolve(publicDir, "../web/admin");
/**
 * The landing page is an Artifact source file: it carries no doctype, <html>
 * or <head> of its own because the Artifact publisher supplies them. Serving
 * it here means adding the same skeleton, so a local visit renders the way the
 * published page does.
 *
 * Its trading journal keeps everything in the artifact's own database, which
 * only exists inside claude.ai. Served from here the journal still opens on
 * the code, but it comes up empty and read-only - the landing and the rewards
 * playbook are the parts that work standalone.
 */
const SKELETON = '<!doctype html><html><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">' +
    "<style>:root{color-scheme:light;padding-top:env(safe-area-inset-top,0px);" +
    "padding-bottom:env(safe-area-inset-bottom,0px)}body{margin:0;" +
    "font:14px system-ui,sans-serif}img{max-width:100%}" +
    "[hidden]{display:none!important}</style></head><body>";
function landingPage() {
    const file = join(adminDir, "admin.html");
    if (!existsSync(file))
        return null;
    return SKELETON + readFileSync(file, "utf8") + "</body></html>";
}
/**
 * The images the landing page asks for, by exact name. Two of them are
 * gitignored (they are payout screenshots and this repo is public), so a fresh
 * clone simply serves the landing without them.
 */
const LANDING_FILES = new Set(["avatar.jpg", "card.jpg", "payouts.jpg"]);
function serveLandingFile(res, pathname) {
    const name = pathname.slice(1);
    if (!LANDING_FILES.has(name))
        return false;
    const file = join(adminDir, name);
    if (!existsSync(file) || !statSync(file).isFile())
        return false;
    res.writeHead(200, { "content-type": "image/jpeg", "cache-control": "public, max-age=300" });
    res.end(readFileSync(file));
    return true;
}
function filtered(url) {
    let rows = loadRecent(Number(url.searchParams.get("limit") ?? 2000));
    const chain = url.searchParams.get("chain");
    const label = url.searchParams.get("label");
    const minScore = Number(url.searchParams.get("minScore") ?? 0);
    const q = (url.searchParams.get("q") ?? "").toLowerCase().trim();
    const sinceHours = Number(url.searchParams.get("sinceHours") ?? 0);
    if (chain && chain !== "all")
        rows = rows.filter((r) => r.setup.chain === chain);
    const source = url.searchParams.get("source");
    // Older records predate the source field; treat those as stream candidates.
    if (source && source !== "all")
        rows = rows.filter((r) => (r.setup.source ?? "stream") === source);
    if (label && label !== "all")
        rows = rows.filter((r) => r.assessment.label === label);
    if (minScore > 0)
        rows = rows.filter((r) => r.assessment.score >= minScore);
    if (sinceHours > 0) {
        const cut = Date.now() - sinceHours * 3_600_000;
        rows = rows.filter((r) => r.at >= cut);
    }
    if (q) {
        rows = rows.filter((r) => (r.setup.token.symbol ?? "").toLowerCase().includes(q) ||
            r.setup.token.address.toLowerCase().includes(q) ||
            r.setup.buyers.some((b) => (b.handle ?? "").toLowerCase().includes(q) || b.wallet.toLowerCase().includes(q)));
    }
    return rows;
}
const MIME = {
    ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
    ".webp": "image/webp", ".svg": "image/svg+xml", ".ico": "image/x-icon",
};
/**
 * Serves public/assets/* so you can drop an avatar.png or banner.png in and have the
 * dashboard pick it up. This binds to 0.0.0.0, so the path is flattened to a bare
 * filename and re-resolved under the assets root — a request can't climb out of it
 * with ../ or an absolute path, and only known image types are served at all.
 */
function serveAsset(res, pathname) {
    const name = basename(decodeURIComponent(pathname.slice("/assets/".length)));
    const ext = extname(name).toLowerCase();
    const type = MIME[ext];
    if (!name || !type)
        return false;
    const root = resolve(publicDir, "assets");
    const file = resolve(root, name);
    if (!file.startsWith(root + "/"))
        return false;
    if (!existsSync(file) || !statSync(file).isFile())
        return false;
    res.writeHead(200, { "content-type": type, "cache-control": "public, max-age=300" });
    res.end(readFileSync(file));
    return true;
}
/**
 * The callout log is the first thing here that accepts writes, and this server binds
 * 0.0.0.0 so it is reachable from the whole network (and from the internet on a Replit
 * deploy). Reads stay open; writes are loopback-only unless you opt out explicitly,
 * so exposing the dashboard never exposes an append to your own log.
 */
function writable(req) {
    if (process.env.CALLOUTS_ALLOW_REMOTE_WRITE === "1")
        return true;
    const a = req.socket.remoteAddress ?? "";
    return a === "127.0.0.1" || a === "::1" || a === "::ffff:127.0.0.1";
}
/** Capped so a malformed or hostile request can't buffer the process out of memory. */
async function readBody(req) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
        size += chunk.length;
        if (size > 256_000)
            throw new Error("request body too large");
        chunks.push(chunk);
    }
    if (!chunks.length)
        return {};
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
        throw new Error("body must be a JSON object");
    return parsed;
}
const json = (res, body, status = 200) => {
    res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    res.end(JSON.stringify(body));
};
export function createDashboardServer() {
    return createServer(async (req, res) => {
        const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
        try {
            switch (url.pathname) {
                case "/api/assets": {
                    // One probe instead of a HEAD per file, so a fresh install doesn't spray
                    // 404s into the console before the images are added.
                    const root = resolve(publicDir, "assets");
                    const has = (n) => existsSync(join(root, n));
                    return json(res, { avatar: has("avatar.png"), banner: has("banner.png") });
                }
                case "/api/health": {
                    // `root` says which page / is actually serving, so a deploy that is
                    // still on old code, or one missing web/admin, can be told apart
                    // without guessing.
                    const hasLanding = existsSync(join(adminDir, "admin.html"));
                    return json(res, {
                        ok: true,
                        scanner: Boolean(config.fomoKey),
                        mode: config.mode,
                        evaluations: loadRecent(5000).length,
                        root: hasLanding ? "landing" : "dashboard",
                        landing: hasLanding,
                        landingDir: adminDir,
                    });
                }
                case "/api/summary":
                    return json(res, { ...summary(filtered(url)), thresholds: { signal: config.signal, gates: config.gates, risk: config.risk } });
                case "/api/setups":
                    return json(res, filtered(url));
                case "/api/traders":
                    return json(res, traderStats(filtered(url)));
                case "/api/tokens":
                    return json(res, tokenStats(filtered(url)));
                case "/api/gates":
                    return json(res, gateStats(filtered(url)));
                case "/api/leaderboard": {
                    // The external view: who FOMO ranks. Distinct from /api/traders, which is
                    // who has actually produced setups that cleared our own gates.
                    if (!config.fomoKey)
                        return json(res, { available: false, reason: "FOMO_API_KEY not set" });
                    try {
                        const fomo = new FomoClient();
                        const window = (url.searchParams.get("window") ?? "7d");
                        const { traders } = await fomo.leaderboard(window);
                        return json(res, { available: true, window, traders: traders ?? [] });
                    }
                    catch (err) {
                        return json(res, { available: false, reason: String(err).slice(0, 200) });
                    }
                }
                case "/api/callouts": {
                    const settings = loadSettings();
                    if (req.method === "GET") {
                        const rows = loadCallouts();
                        return json(res, { rows, stats: calloutStats(rows, settings), settings });
                    }
                    if (!writable(req))
                        return json(res, { error: "writes are loopback-only — set CALLOUTS_ALLOW_REMOTE_WRITE=1 to override" }, 403);
                    if (req.method === "POST")
                        return json(res, { row: createCallout(await readBody(req)) }, 201);
                    if (req.method === "PATCH") {
                        const row = updateCallout(await readBody(req));
                        return row ? json(res, { row }) : json(res, { error: "unknown callout id" }, 404);
                    }
                    if (req.method === "DELETE") {
                        const ok = deleteCallout(url.searchParams.get("id") ?? "");
                        return json(res, { ok }, ok ? 200 : 404);
                    }
                    return json(res, { error: "method not allowed" }, 405);
                }
                case "/api/callouts/settings": {
                    if (req.method === "GET")
                        return json(res, loadSettings());
                    if (!writable(req))
                        return json(res, { error: "writes are loopback-only — set CALLOUTS_ALLOW_REMOTE_WRITE=1 to override" }, 403);
                    if (req.method === "PUT")
                        return json(res, saveSettings(await readBody(req)));
                    return json(res, { error: "method not allowed" }, 405);
                }
                case "/":
                case "/index.html": {
                    // The front door is the landing page; the scanner dashboard moved to
                    // /scanner. If the landing is missing, fall through to the dashboard
                    // rather than leaving the root dead.
                    const landing = landingPage();
                    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
                    return res.end(landing ?? readFileSync(join(publicDir, "index.html"), "utf8"));
                }
                case "/scanner":
                case "/scanner.html": {
                    const html = readFileSync(join(publicDir, "index.html"), "utf8");
                    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
                    return res.end(html);
                }
                default:
                    if (serveLandingFile(res, url.pathname))
                        return;
                    if (url.pathname.startsWith("/assets/") && serveAsset(res, url.pathname))
                        return;
                    res.writeHead(404, { "content-type": "text/plain" });
                    return res.end("not found");
            }
        }
        catch (err) {
            return json(res, { error: String(err).slice(0, 500) }, 500);
        }
    });
}
export function startDashboard(port = Number(process.env.PORT ?? 5173)) {
    const server = createDashboardServer();
    // 0.0.0.0 so it is reachable inside a container / on Replit, not just localhost.
    server.listen(port, "0.0.0.0", () => {
        const n = loadRecent(5000).length;
        console.log(`[serve] home on http://localhost:${port}`);
        console.log(`[serve] scanner dashboard on http://localhost:${port}/scanner (${n} evaluation${n === 1 ? "" : "s"})`);
        if (n === 0)
            console.log(`[serve] no evaluations yet — run \`npm run replay\` to populate it`);
    });
    return server;
}
// Standalone entry: `npm run serve`.
if (process.argv[1] && /serve\.(ts|js)$/.test(process.argv[1]))
    startDashboard();
//# sourceMappingURL=serve.js.map