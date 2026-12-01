import crypto from "node:crypto";
import dns from "node:dns";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { Keyring } from "@polkadot/keyring";
import { cryptoWaitReady } from "@polkadot/util-crypto";
import {
  connectFlopApi,
  flopToRaw,
  formatFlop,
  getDirectSessionDiagnostics,
  getFlopNetworkProfile,
  runDirectSession,
} from "@flop-labs/sdk";

dns.setDefaultResultOrder("ipv4first");

const PROOF_CHALLENGE = "55".repeat(32);
const PROOF_TTL_MS = 45_000;
const EXTRA_CHAT_FIELDS = [
  "temperature",
  "top_p",
  "seed",
  "stop",
  "presence_penalty",
  "frequency_penalty",
  "logit_bias",
  "tools",
  "tool_choice",
  "parallel_tool_calls",
  "response_format",
  "reasoning_effort",
];

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  });
  res.end(body);
}

function openAiError(res, status, message, type = "invalid_request_error", code = null, details = undefined) {
  sendJson(res, status, {
    error: {
      message,
      type,
      param: null,
      code,
      ...(details ? { details } : {}),
    },
  });
}

async function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      throw new Error("Request body exceeds 2 MB limit");
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  return raw ? JSON.parse(raw) : {};
}

export function loadKeystores({ keystorePaths = [], keystoreDir = "", password = "" }) {
  const files = [...keystorePaths];
  if (keystoreDir) {
    const entries = fs.readdirSync(keystoreDir, { withFileTypes: true });
    for (const ent of entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))) {
      if (!ent.isFile() || !ent.name.endsWith(".json")) continue;
      if (ent.name === "miners.json" || ent.name === "package.json" || ent.name === "package-lock.json") continue;
      files.push(path.join(keystoreDir, ent.name));
    }
  }
  const uniqueFiles = [...new Set(files.map((f) => path.resolve(f)))];
  const keyring = new Keyring({ type: "sr25519", ss58Format: 42 });
  const wallets = [];

  for (const file of uniqueFiles) {
    const json = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!json || typeof json.address !== "string" || !json.encoded) continue;
    const pair = keyring.addFromJson(json);
    pair.decodePkcs8(password);
    wallets.push({
      address: pair.address,
      file: path.basename(file),
      pair,
      inFlight: false,
    });
  }
  return wallets;
}

export function loadMiners(minersFile, excludeSet = new Set()) {
  const raw = JSON.parse(fs.readFileSync(minersFile, "utf8"));
  const list = Array.isArray(raw) ? raw : raw.miners || [];
  return list
    .map((m) => ({
      miner: String(m.miner || m.miner_ss58 || "").trim(),
      endpoint: String(m.endpoint || "").trim().replace(/\/+$/, ""),
      model: String(m.model || m.model_slug || "").trim().toLowerCase(),
      precision: String(m.precision || "BF16").trim(),
    }))
    .filter((m) => m.miner && m.endpoint && m.model && !excludeSet.has(m.miner));
}

export async function createRouterRuntime(config) {
  await cryptoWaitReady();
  const profile = getFlopNetworkProfile(config.network);
  const rpcUrl = config.rpcUrl || profile.rpcUrl || "wss://testnet.flop.network";
  const indexerUrl = config.indexerUrl || "https://flopmesh.com";
  const excludeSet = new Set(config.excludeMiners || []);
  const miners = loadMiners(config.minersFile, excludeSet);
  const wallets = config.dryRun
    ? []
    : loadKeystores({
        keystorePaths: config.keystorePaths,
        keystoreDir: config.keystoreDir,
        password: config.password,
      });

  if (!config.dryRun && wallets.length === 0) {
    throw new Error(
      "No agent keystores loaded. Pass --keystore <agent.json> or --keystore-dir <dir> and set FLOP_KEY_PASSWORD."
    );
  }

  let api = null;
  let connectingPromise = null;
  let walletCursor = 0;
  const minerCursorByModel = new Map();
  const proofCache = new Map();
  let liveFeedCache = { ts: 0, miners: [] };

  async function getLiveFeedMiners() {
    const now = Date.now();
    if (now - liveFeedCache.ts < 20_000 && liveFeedCache.miners.length > 0) {
      return liveFeedCache.miners;
    }
    try {
      const r = await fetch(`${indexerUrl.replace(/\/+$/, "")}/live`, { signal: AbortSignal.timeout(4000) });
      if (r.ok) {
        const d = await r.json();
        const rows = (d?.miners || [])
          .map((m) => ({
            miner: String(m.miner || "").trim(),
            endpoint: String(m.endpoint || "").trim().replace(/\/+$/, ""),
            model: String(m.model || "").trim().toLowerCase(),
            precision: "BF16",
          }))
          .filter((m) => m.miner && m.endpoint && m.model && !excludeSet.has(m.miner));
        if (rows.length > 0) {
          liveFeedCache = { ts: now, miners: rows };
          return rows;
        }
      }
    } catch {}
    return [];
  }

  async function getApi() {
    if (api && api.isConnected) return api;
    if (connectingPromise) return connectingPromise;
    connectingPromise = (async () => {
      try {
        if (api) {
          try {
            await api.disconnect();
          } catch {}
        }
        api = await connectFlopApi(rpcUrl, undefined, {
          expectedGenesisHash: profile.genesisHash,
          timeoutMs: 25_000,
        });
        return api;
      } finally {
        connectingPromise = null;
      }
    })();
    return connectingPromise;
  }

  async function probeMinerReady(entry) {
    const now = Date.now();
    const cached = proofCache.get(entry.endpoint);
    if (cached && now - cached.checkedAt < PROOF_TTL_MS) {
      return cached;
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 7_500);
    try {
      const resp = await fetch(`${entry.endpoint}/session/info-proof`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ challenge: PROOF_CHALLENGE, version: 2 }),
        signal: ctrl.signal,
      });
      if (!resp.ok) {
        const st = { ready: false, model: entry.model, checkedAt: now };
        proofCache.set(entry.endpoint, st);
        return st;
      }
      const data = await resp.json();
      const liveSlug = String(data?.model_identity?.requested_slug || entry.model).toLowerCase();
      const st = { ready: Boolean(data?.ready), model: liveSlug, checkedAt: now };
      proofCache.set(entry.endpoint, st);
      return st;
    } catch {
      const st = { ready: false, model: entry.model, checkedAt: now };
      proofCache.set(entry.endpoint, st);
      return st;
    } finally {
      clearTimeout(timer);
    }
  }

  function resolveRequestedModel(rawModel) {
    const knownModels = [...new Set(miners.map((m) => m.model))];
    const req = String(rawModel || "").trim().toLowerCase();
    if (knownModels.includes(req)) return req;
    const fallback = String(config.defaultModel || "qwen/qwen3-14b").toLowerCase();
    if (knownModels.includes(fallback)) return fallback;
    return knownModels[0] || "qwen/qwen3-8b";
  }

  async function selectCandidateMiners(targetModel, maxCandidates = 4) {
    const liveMiners = await getLiveFeedMiners();
    const liveMatches = liveMiners.filter((m) => m.model === targetModel);
    if (liveMatches.length > 0) {
      return liveMatches.slice(0, maxCandidates);
    }

    const pool = miners.filter((m) => m.model === targetModel);
    if (pool.length === 0) return [];
    const start = (minerCursorByModel.get(targetModel) || 0) % pool.length;
    minerCursorByModel.set(targetModel, (start + 1) % pool.length);

    const ordered = [];
    for (let i = 0; i < pool.length; i += 1) {
      ordered.push(pool[(start + i) % pool.length]);
    }

    const ready = [];
    const batchSize = 6;
    for (let i = 0; i < ordered.length && ready.length < maxCandidates; i += batchSize) {
      const slice = ordered.slice(i, i + batchSize);
      const checks = await Promise.all(slice.map(async (m) => ({ m, st: await probeMinerReady(m) })));
      for (const { m, st } of checks) {
        if (st.ready && st.model === targetModel) {
          ready.push(m);
          if (ready.length >= maxCandidates) break;
        }
      }
    }
    return ready;
  }

  async function acquireWallet(requiredRaw) {
    const chainApi = await getApi();
    const total = wallets.length;
    for (let offset = 0; offset < total; offset += 1) {
      const idx = (walletCursor + offset) % total;
      const w = wallets[idx];
      if (w.inFlight) continue;
      const acct = await chainApi.query.system.account(w.address);
      const free = acct.data.free.toBigInt();
      w.lastFreeRaw = free;
      if (free >= requiredRaw) {
        w.inFlight = true;
        walletCursor = (idx + 1) % total;
        return w;
      }
    }
    return null;
  }

  function appendReceiptLog(record) {
    if (!config.receiptsLog) return;
    try {
      fs.appendFileSync(config.receiptsLog, JSON.stringify(record) + "\n", { mode: 0o600 });
    } catch {}
  }

  function createHttpServer() {
    return http.createServer(async (req, res) => {
      try {
        if (req.method === "OPTIONS") {
          res.writeHead(204, {
            "Access-Control-Allow-Origin": "*",
            "Access-Control-Allow-Headers": "Authorization, Content-Type",
            "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          });
          res.end();
          return;
        }

        if (config.apiKey) {
          const auth = String(req.headers.authorization || "");
          if (auth !== `Bearer ${config.apiKey}`) {
            openAiError(res, 401, "Invalid or missing Bearer token", "authentication_error", "unauthorized");
            return;
          }
        }

        const url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);

        if (req.method === "GET" && url.pathname === "/health") {
          let specVersion = null;
          try {
            const chainApi = await getApi();
            specVersion = chainApi.runtimeVersion?.specVersion?.toNumber?.() ?? null;
          } catch {}
          sendJson(res, 200, {
            ok: true,
            network: config.network,
            rpcUrl,
            indexerUrl,
            specVersion,
            walletsLoaded: wallets.length,
            minersConfigured: miners.length,
            models: [...new Set(miners.map((m) => m.model))],
          });
          return;
        }

        if (req.method === "GET" && (url.pathname === "/v1/models" || url.pathname === "/models")) {
          const counts = new Map();
          for (const m of miners) {
            counts.set(m.model, (counts.get(m.model) || 0) + 1);
          }
          const data = [...counts.entries()].map(([id, minerCount]) => ({
            id,
            object: "model",
            created: 1795996800,
            owned_by: "flop-testnet",
            x_flop: { configured_miners: minerCount },
          }));
          sendJson(res, 200, { object: "list", data });
          return;
        }

        if (req.method === "POST" && (url.pathname === "/v1/chat/completions" || url.pathname === "/chat/completions")) {
          const body = await readJsonBody(req);
          const messages = Array.isArray(body.messages) ? body.messages : [];
          if (messages.length === 0) {
            openAiError(res, 400, "`messages` must be a non-empty array");
            return;
          }

          const targetModel = resolveRequestedModel(body.model);
          const maxTokens = Number(body.max_completion_tokens ?? body.max_tokens ?? config.maxTokens ?? 4096);
          const maxFlopStr = String(body.x_flop_max_flop ?? config.maxFlop ?? "9.5");
          const maxFlopRaw = flopToRaw(maxFlopStr);
          const minViableEscrowRaw = flopToRaw("0.25");
          const reserveRaw = flopToRaw(String(config.reserveFlop ?? "0.15"));
          const maxDurationSeconds = Number(body.x_flop_max_duration ?? config.maxDurationSeconds ?? 1200);
          const via = String(body.x_flop_via ?? config.via ?? "auto");

          if (config.dryRun) {
            openAiError(res, 503, "Router started in --smoke-test / --dry-run mode without keystores", "service_unavailable", "dry_run");
            return;
          }

          const candidates = await selectCandidateMiners(targetModel, config.maxAttempts || 3);
          if (candidates.length === 0) {
            openAiError(
              res,
              503,
              `No calibrated ready miners answered /session/info-proof for model '${targetModel}'`,
              "service_unavailable",
              "no_ready_miner"
            );
            return;
          }

          let wallet = await acquireWallet(maxFlopRaw + reserveRaw);
          if (!wallet) {
            wallet = await acquireWallet(minViableEscrowRaw + reserveRaw);
          }
          if (!wallet) {
            openAiError(
              res,
              402,
              `No loaded agent wallet has >= ${formatFlop(minViableEscrowRaw + reserveRaw)} FLOP free`,
              "insufficient_quota",
              "insufficient_flop_balance"
            );
            return;
          }
          const availEscrowRaw = wallet.lastFreeRaw - reserveRaw;
          const sessionMaxFlopRaw = availEscrowRaw < maxFlopRaw ? availEscrowRaw : maxFlopRaw;

          const hasExtraFields = EXTRA_CHAT_FIELDS.some((k) => body[k] !== undefined);
          const chatEnvelope = hasExtraFields
            ? {
                version: "flop.chat-turn.v2",
                model: targetModel,
                messages,
                max_tokens: maxTokens,
                ...Object.fromEntries(EXTRA_CHAT_FIELDS.filter((k) => body[k] !== undefined).map((k) => [k, body[k]])),
              }
            : undefined;

          let lastErr = null;
          let sessionResult = null;
          let chosenMiner = null;

          try {
            const chainApi = await getApi();
            for (const cand of candidates) {
              try {
                chosenMiner = cand;
                sessionResult = await runDirectSession({
                  api: chainApi,
                  signer: wallet.pair,
                  miner: cand.miner,
                  endpoint: cand.endpoint,
                  model: targetModel,
                  ...(chatEnvelope ? { chat: chatEnvelope } : { messages }),
                  maxTokens,
                  maxDurationSeconds,
                  maxFlop: sessionMaxFlopRaw,
                  via,
                  indexerUrl,
                });
                break;
              } catch (err) {
                lastErr = err;
                proofCache.delete(cand.endpoint);
                // Do not auto-retry if a channel was already opened on-chain (prevents duplicate escrow spend).
                if (err && typeof err === "object" && "channelId" in err && err.channelId) {
                  break;
                }
              }
            }
          } finally {
            wallet.inFlight = false;
          }

          if (!sessionResult) {
            const diag = getDirectSessionDiagnostics(lastErr);
            openAiError(
              res,
              502,
              lastErr instanceof Error ? lastErr.message : String(lastErr || "Session failed"),
              "upstream_error",
              "flop_session_failed",
              diag
            );
            return;
          }

          const channelHex = `0x${Buffer.from(sessionResult.channelId).toString("hex")}`;
          const receipt0 = sessionResult.receipts?.[0];
          const completionTokens = Number(receipt0?.completionTokens ?? 0);
          const finishReason = receipt0?.finishReason || "stop";
          const cooperative = Boolean(
            sessionResult.settlement && "cooperative" in sessionResult.settlement && sessionResult.settlement.cooperative
          );
          const created = Math.floor(Date.now() / 1000);
          const completionId = `chatcmpl-flop-${channelHex.slice(2, 18)}-${crypto.randomBytes(3).toString("hex")}`;

          const xFlop = {
            miner: sessionResult.miner,
            endpoint: chosenMiner?.endpoint,
            model: targetModel,
            wallet: wallet.address,
            channel: channelHex,
            settle_tx: sessionResult.settleTx,
            cooperative,
            verified_turns: sessionResult.receipts?.length ?? 1,
          };

          appendReceiptLog({ ts: new Date().toISOString(), ...xFlop, completion_tokens: completionTokens });

          if (body.stream === true) {
            res.writeHead(200, {
              "Content-Type": "text/event-stream; charset=utf-8",
              "Cache-Control": "no-cache, no-transform",
              Connection: "keep-alive",
              "Access-Control-Allow-Origin": "*",
            });
            const chunk1 = {
              id: completionId,
              object: "chat.completion.chunk",
              created,
              model: targetModel,
              choices: [{ index: 0, delta: { role: "assistant", content: sessionResult.reply }, finish_reason: null }],
              x_flop: xFlop,
            };
            const chunk2 = {
              id: completionId,
              object: "chat.completion.chunk",
              created,
              model: targetModel,
              choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
              usage: { prompt_tokens: 0, completion_tokens: completionTokens, total_tokens: completionTokens },
            };
            res.write(`data: ${JSON.stringify(chunk1)}\n\n`);
            res.write(`data: ${JSON.stringify(chunk2)}\n\n`);
            res.write("data: [DONE]\n\n");
            res.end();
            return;
          }

          sendJson(res, 200, {
            id: completionId,
            object: "chat.completion",
            created,
            model: targetModel,
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: sessionResult.reply },
                finish_reason: finishReason,
              },
            ],
            usage: {
              prompt_tokens: 0,
              completion_tokens: completionTokens,
              total_tokens: completionTokens,
            },
            x_flop: xFlop,
          });
          return;
        }

        openAiError(res, 404, `Route not found: ${req.method} ${url.pathname}`, "invalid_request_error", "not_found");
      } catch (err) {
        openAiError(res, 500, err instanceof Error ? err.message : String(err), "server_error", "internal_error");
      }
    });
  }

  return {
    createHttpServer,
    getApi,
    miners,
    wallets,
    close: async () => {
      if (api) {
        try {
          await api.disconnect();
        } catch {}
      }
    },
  };
}
