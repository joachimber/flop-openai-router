#!/usr/bin/env node
// Model Context Protocol (MCP) stdio server for FLOP Network Testnet verifiable inference & Voucher checks
import dns from "node:dns";
import fs from "node:fs";
import readline from "node:readline";
import { Keyring } from "@polkadot/keyring";
import { cryptoWaitReady } from "@polkadot/util-crypto";
import { connectFlopApi, flopToRaw, getFlopNetworkProfile, runDirectSession } from "@flop-labs/sdk";

dns.setDefaultResultOrder("ipv4first");

const INDEXER_URL = (process.env.FLOP_INDEXER_URL || "https://flopmesh.com").replace(/\/+$/, "");
const KEYSTORE_PATH = process.env.FLOP_KEYSTORE || "";
const KEY_PASSWORD = process.env.FLOP_KEY_PASSWORD || "";

let cachedApi = null;
async function getApi() {
  if (cachedApi && cachedApi.isConnected) return cachedApi;
  const prof = getFlopNetworkProfile("testnet");
  cachedApi = await connectFlopApi(process.env.FLOP_RPC || "wss://testnet.flop.network", undefined, {
    expectedGenesisHash: prof.genesisHash,
  });
  return cachedApi;
}

const TOOLS = [
  {
    name: "flop_check_vouchers",
    description: "Check live on-chain FLOP Testnet Voucher balances (Agent, MinerInferenceFee, MinerBlockReward) and free FLOP for one or more SS58 addresses.",
    inputSchema: {
      type: "object",
      properties: {
        address: { type: "string", description: "One or comma-separated FLOP Testnet SS58 addresses" },
      },
      required: ["address"],
    },
  },
  {
    name: "flop_list_live_miners",
    description: "List calibrated ready BF16 miners on FLOP Testnet sorted least-loaded first via https://flopmesh.com/live.",
    inputSchema: {
      type: "object",
      properties: {
        model: { type: "string", description: "Optional model slug filter (e.g. qwen/qwen3-14b)" },
      },
    },
  },
  {
    name: "flop_run_verifiable_inference",
    description: "Run a cryptographically verified LLM inference session on FLOP Testnet and settle on-chain using FLOP_KEYSTORE + FLOP_KEY_PASSWORD.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "User prompt to run on verifiable BF16 GPU miner" },
        model: { type: "string", description: "Model slug (default: qwen/qwen3-14b)" },
        max_flop: { type: "string", description: "Escrow in FLOP (default: 9.5, auto-clamped to wallet balance)" },
        max_tokens: { type: "number", description: "Max completion tokens (default: 4096, up to 40960 on qwen/qwen3-14b)" },
      },
      required: ["prompt"],
    },
  },
];

async function callTool(name, args = {}) {
  if (name === "flop_check_vouchers") {
    const r = await fetch(`${INDEXER_URL}/api/vouchers?address=${encodeURIComponent(args.address)}`);
    return await r.json();
  }
  if (name === "flop_list_live_miners") {
    const d = await (await fetch(`${INDEXER_URL}/live`)).json();
    const list = args.model ? (d.miners || []).filter((m) => m.model === args.model.toLowerCase()) : d.miners || [];
    return { updated: d.updated, head: d.head, count: list.length, miners: list.slice(0, 15) };
  }
  if (name === "flop_run_verifiable_inference") {
    if (!KEYSTORE_PATH || !fs.existsSync(KEYSTORE_PATH)) {
      throw new Error("Set FLOP_KEYSTORE=/path/to/agent.json and FLOP_KEY_PASSWORD in MCP env");
    }
    await cryptoWaitReady();
    const kr = new Keyring({ type: "sr25519", ss58Format: 42 });
    const pair = kr.addFromJson(JSON.parse(fs.readFileSync(KEYSTORE_PATH, "utf8")));
    pair.decodePkcs8(KEY_PASSWORD);

    const api = await getApi();
    const acct = await api.query.system.account(pair.address);
    const free = Number(acct.data.free.toBigInt()) / 1e18;
    const reqMax = Number(args.max_flop || "9.5");
    const effFlop = Math.min(reqMax, Math.floor((free - 0.12) * 10) / 10);
    if (effFlop < 0.85) throw new Error(`Wallet ${pair.address} has ${free.toFixed(3)} FLOP (< 0.97 FLOP needed)`);

    const live = await (await fetch(`${INDEXER_URL}/live`)).json();
    const targetModel = String(args.model || "qwen/qwen3-14b").toLowerCase();
    const miner = (live.miners || []).find((m) => m.model === targetModel) || (live.miners || [])[0];
    if (!miner) throw new Error("No ready miners available on /live");

    const res = await runDirectSession({
      api,
      signer: pair,
      miner: miner.miner,
      endpoint: miner.endpoint,
      model: miner.model,
      prompt: String(args.prompt),
      maxFlop: flopToRaw(effFlop.toFixed(1)),
      maxTokens: Number(args.max_tokens || 4096),
      maxDurationSeconds: 1200,
      via: "auto",
      indexerUrl: INDEXER_URL,
    });
    return {
      reply: res.reply,
      wallet: pair.address,
      miner: res.miner,
      endpoint: miner.endpoint,
      model: miner.model,
      settledFlop: effFlop.toFixed(1),
      settleTx: res.settleTx,
    };
  }
  throw new Error(`Unknown tool: ${name}`);
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

const rl = readline.createInterface({ input: process.stdin, terminal: false });
rl.on("line", async (line) => {
  if (!line.trim()) return;
  let req;
  try {
    req = JSON.parse(line);
  } catch {
    return;
  }
  const { id, method, params } = req;
  try {
    if (method === "initialize") {
      send({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "flop-mcp-server", version: "0.1.0" },
        },
      });
    } else if (method === "notifications/initialized") {
      // no response needed
    } else if (method === "tools/list") {
      send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
    } else if (method === "tools/call") {
      const data = await callTool(params?.name, params?.arguments);
      send({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] },
      });
    } else if (id !== undefined) {
      send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
    }
  } catch (err) {
    if (id !== undefined) {
      send({
        jsonrpc: "2.0",
        id,
        result: { isError: true, content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }] },
      });
    }
  }
});
