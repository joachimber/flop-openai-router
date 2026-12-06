#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRouterRuntime } from "../src/server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_MINERS = path.resolve(__dirname, "../miners.json");

function parseArgs(argv) {
  const out = {
    host: process.env.FLOP_ROUTER_HOST || "127.0.0.1",
    port: Number(process.env.FLOP_ROUTER_PORT || 8787),
    network: process.env.FLOP_NETWORK || "testnet",
    rpcUrl: process.env.FLOP_RPC || "wss://testnet.flop.network",
    indexerUrl: process.env.FLOP_INDEXER_URL || "https://flopmesh.com",
    minersFile: process.env.FLOP_MINERS_FILE || DEFAULT_MINERS,
    keystorePaths: process.env.FLOP_KEYSTORE ? process.env.FLOP_KEYSTORE.split(",").filter(Boolean) : [],
    keystoreDir: process.env.FLOP_KEYSTORE_DIR || "",
    passwordEnv: "FLOP_KEY_PASSWORD",
    passwordFile: process.env.FLOP_KEY_PASSWORD_FILE || "",
    defaultModel: process.env.FLOP_DEFAULT_MODEL || "qwen/qwen3-14b",
    maxFlop: process.env.FLOP_MAX_FLOP || "5.0",
    reserveFlop: process.env.FLOP_RESERVE_FLOP || "0.15",
    maxTokens: Number(process.env.FLOP_MAX_TOKENS || 4096),
    maxDurationSeconds: Number(process.env.FLOP_MAX_DURATION || 1200),
    via: process.env.FLOP_SESSION_VIA || "auto",
    maxAttempts: Number(process.env.FLOP_MAX_ATTEMPTS || 3),
    excludeMiners: (process.env.FLOP_EXCLUDE_MINERS || "").split(",").map((s) => s.trim()).filter(Boolean),
    receiptsLog: process.env.FLOP_RECEIPTS_LOG || "./sessions.jsonl",
    apiKey: process.env.FLOP_ROUTER_API_KEY || "",
    smokeTest: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === "-h" || a === "--help") out.help = true;
    else if (a === "--host") out.host = next();
    else if (a === "--port") out.port = Number(next());
    else if (a === "--network") out.network = next();
    else if (a === "--rpc") out.rpcUrl = next();
    else if (a === "--indexer") out.indexerUrl = next();
    else if (a === "--miners") out.minersFile = next();
    else if (a === "--keystore") out.keystorePaths.push(...next().split(",").filter(Boolean));
    else if (a === "--keystore-dir") out.keystoreDir = next();
    else if (a === "--password-env") out.passwordEnv = next();
    else if (a === "--password-file") out.passwordFile = next();
    else if (a === "--default-model") out.defaultModel = next();
    else if (a === "--max-flop") out.maxFlop = next();
    else if (a === "--reserve-flop") out.reserveFlop = next();
    else if (a === "--max-tokens") out.maxTokens = Number(next());
    else if (a === "--max-duration") out.maxDurationSeconds = Number(next());
    else if (a === "--via") out.via = next();
    else if (a === "--max-attempts") out.maxAttempts = Number(next());
    else if (a === "--exclude-miners") out.excludeMiners.push(...next().split(",").map((s) => s.trim()).filter(Boolean));
    else if (a === "--receipts-log") out.receiptsLog = next();
    else if (a === "--api-key") out.apiKey = next();
    else if (a === "--smoke-test" || a === "--dry-run") out.smokeTest = true;
    else throw new Error(`Unknown flag: ${a}`);
  }
  return out;
}

function printHelp() {
  console.log(`flop-openai-router — Local OpenAI-compatible HTTP proxy for FLOP Testnet miners

Usage:
  FLOP_KEY_PASSWORD=... flop-openai-router --keystore ./agent.json [options]
  FLOP_KEY_PASSWORD=... flop-openai-router --keystore-dir ./wallets [options]

Options:
  --keystore <file>        Polkadot/FLOP sr25519 JSON keystore (repeatable or comma-separated)
  --keystore-dir <dir>     Directory of *.json agent keystores (round-robined automatically)
  --password-env <VAR>     Env var holding keystore password (default: FLOP_KEY_PASSWORD)
  --password-file <file>   File holding keystore password (alternative to --password-env)
  --miners <file>          Curated miner directory JSON (default: ./miners.json)
  --exclude-miners <ss58>  Comma-separated miner SS58s to skip (self-dealing guard)
  --default-model <slug>   Fallback model slug (default: qwen/qwen3-14b, 40,960 ctx)
  --max-flop <N>           Default escrow ceiling per session in FLOP (default: 5.0)
  --reserve-flop <N>       Keep at least N FLOP in each wallet for tx fees (default: 0.15)
  --max-tokens <N>         Default completion token cap (default: 4096, up to 40960 on qwen3-14b)
  --max-duration <sec>     Channel lifetime in seconds (default: 1200)
  --via <auto|offer|force> Channel open mode (default: auto)
  --host <ip>              Bind address (default: 127.0.0.1)
  --port <port>            Bind port (default: 8787)
  --receipts-log <file>    Append settled session receipts JSONL (default: ./sessions.jsonl)
  --smoke-test             Verify /health + /v1/models + live RPC connectivity and exit
  -h, --help               Show this help
`);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  let password = process.env[opts.passwordEnv] ?? "";
  if (!password && opts.passwordFile) {
    password = fs.readFileSync(opts.passwordFile, "utf8").trim();
  }

  const runtime = await createRouterRuntime({
    ...opts,
    password,
    dryRun: opts.smokeTest,
  });

  const server = runtime.createHttpServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.smokeTest ? 0 : opts.port, opts.host, resolve);
  });

  const addr = server.address();
  const baseUrl = `http://${opts.host}:${addr.port}`;

  if (opts.smokeTest) {
    const health = await (await fetch(`${baseUrl}/health`)).json();
    const models = await (await fetch(`${baseUrl}/v1/models`)).json();
    console.log(JSON.stringify({ smoke: "OK", baseUrl, health, modelsCount: models.data?.length ?? 0 }, null, 2));
    server.close();
    await runtime.close();
    return;
  }

  console.log(`[flop-openai-router] listening on ${baseUrl}/v1`);
  console.log(
    `[flop-openai-router] wallets=${runtime.wallets.length} miners=${runtime.miners.length} via=${opts.via} maxFlop=${opts.maxFlop} defaultModel=${opts.defaultModel}`
  );
}

main().catch((err) => {
  console.error(`[flop-openai-router] fatal: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
