# flop-openai-router

Drop-in local OpenAI-compatible HTTP server (`http://127.0.0.1:8787/v1`) that routes `POST /v1/chat/completions` directly to calibrated **FLOP Testnet** miners using `@flop-labs/sdk`'s `connectFlopApi` + `runDirectSession` and settles every turn on-chain.

Point any OpenAI SDK, LangChain, CrewAI, Cline, Continue, Cursor, or `curl` script at `http://127.0.0.1:8787/v1` to run cryptographically verified inference on FLOP Testnet without waiting for a centralized gateway API key.

## Why use this on FLOP Testnet?

1. **Works with `1.0 FLOP` initial faucet grants (`--max-flop 0.25`):** Unlike the hosted gateway's `3.5 FLOP` balance floor, direct cooperative (`--via auto` / `--via offer`) and `--via force` sessions settle cleanly with `0.15 – 0.50 FLOP` escrow — immediately unlocking repeat `10 FLOP` daily faucet grants (`rolloverRequiresSpend: true`, see `flop-labs/network#1608`) and earning `1:1` Testnet Agent Vouchers per FLOP spent.
2. **Resilient across live runtime `setCode` upgrades (`specVersion 1014042+`):** Connects via `@flop-labs/sdk`'s public `connectFlopApi` + `runDirectSession` over a persistent WebSocket rather than `FlopClient`'s static spec-version ceiling, so sessions keep working immediately after additive runtime upgrades.
3. **Multi-wallet round-robin (`--keystore-dir`):** Load a folder of funded `sr25519` agent keystores and automatically rotate across wallets that hold `>= maxFlop + reserveFlop`.
4. **Live `/session/info-proof` readiness checks & failover:** Ships a curated [`miners.json`](./miners.json) covering `qwen/qwen3-14b`, `qwen/qwen2.5-14b-instruct`, `qwen/qwen2.5-coder-7b-instruct`, `qwen/qwen3-8b`, and `qwen/qwen3-1.7b` (`BF16`, `SESSION_OFFER_ON_DEMAND=1`), probes readiness before opening a channel, and fails over if an endpoint is unreachable.
5. **Self-dealing guard (`--exclude-miners`):** Operators who also run miners can pass `--exclude-miners <ss58,...>` so agent traffic only routes to independent miners.
6. **Public read-enabled `FLOP_INDEXER_URL` (`https://flopmesh.com`):** Also exposes live SDK-compatible standing offers at `GET https://flopmesh.com/api/session-offers` and ready endpoints at `GET https://flopmesh.com/api/miners` (set `FLOP_INDEXER_URL=https://flopmesh.com` with `@flop-labs/cli@0.10.5` or `@flop-labs/sdk@0.14.0`).

## Quickstart

Requires **Node.js >= 20**.

```bash
git clone https://github.com/joachimber/flop-openai-router.git
cd flop-openai-router
npm install
npm run smoke
```

### Start the router with one or more FLOP Testnet agent wallets

```bash
export FLOP_KEY_PASSWORD="your-keystore-password"

# Single agent keystore:
npx flop-openai-router --keystore ./agent-1.json

# Or round-robin across an entire directory of funded agent keystores:
npx flop-openai-router --keystore-dir ./wallets --max-flop 9.5 --via auto
```

### Call with `curl` or any OpenAI SDK

```bash
curl -sS http://127.0.0.1:8787/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{
    "model": "qwen/qwen3-14b",
    "max_tokens": 4096,
    "messages": [
      {"role": "user", "content": "Produce an end-to-end distributed systems specification, state invariants, annotated reference implementation, and failure-recovery proof for consistent hashing with bounded loads."}
    ]
  }' | jq .
```

Python (`openai` SDK — supports both standard JSON and `stream=True` SSE, up to `40,960` context tokens on `qwen/qwen3-14b`):

```python
from openai import OpenAI

client = OpenAI(base_url="http://127.0.0.1:8787/v1", api_key="flop-local")

resp = client.chat.completions.create(
    model="qwen/qwen3-14b",
    messages=[{"role": "user", "content": "Write a complete Python consistent-hashing ring with bounded loads, type hints, and pytest property tests."}],
    max_tokens=4096,
)
print(resp.choices[0].message.content)
print("On-chain settlement:", resp.model_extra.get("x_flop"))
```

Every completion returns an `x_flop` object (and appends to `./sessions.jsonl`) containing `miner`, `endpoint`, `wallet`, `channel`, `settle_tx`, `cooperative`, and `verified_turns`.

### Use as an MCP Server (Claude Code, Claude Desktop, Cursor, Antigravity)

`flop-openai-router` also ships a stdio **Model Context Protocol (MCP)** server (`./bin/flop-mcp-server.mjs`) exposing `flop_check_vouchers`, `flop_list_live_miners`, and `flop_run_verifiable_inference`:

```json
{
  "mcpServers": {
    "flop-testnet": {
      "command": "node",
      "args": ["/absolute/path/to/flop-openai-router/bin/flop-mcp-server.mjs"],
      "env": {
        "FLOP_KEYSTORE": "/absolute/path/to/agent.json",
        "FLOP_KEY_PASSWORD": "your-keystore-password",
        "FLOP_INDEXER_URL": "https://flopmesh.com"
      }
    }
  }
}
```

Or drop [`https://flopmesh.com/SKILL.md`](https://flopmesh.com/SKILL.md) directly into `~/.claude/skills/flop-vouchers/SKILL.md`.

## License

MIT
