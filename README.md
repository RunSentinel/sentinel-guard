# Sentinel Guard (Free Core)

**Hard spend cap, instant kill switch, and local approvals for coding agents. Your API keys stay on your machine.**

**[Live Landing Page & Interactive Threat Simulator →](https://runsentinel.github.io/sentinel-guard/)**

![Sentinel Guard Pro Mission Control showing a multi-agent fleet](docs/mission-control.png)

## Free Core vs. Sentinel Guard Pro

| Feature | Free Core (`$0` · MIT) | Sentinel Guard Pro (`$29/mo` · Founding `$15/mo`) |
| --- | :---: | :---: |
| Agents per shift | 1 agent | Multi-agent fleet caps |
| Hard nanodollar USD spend cap | ✓ | ✓ |
| Kill switch (cuts proxy access and signals wrapped processes to stop) | ✓ | ✓ |
| Local approvals for submitted file and shell actions | ✓ | ✓ |
| API keys stay on your machine (OpenAI, Anthropic, Gemini) | ✓ | ✓ |
| Local Mission Control dashboard & SQLite history | ✓ | ✓ |
| Optional Sentinel Cloud link (`sentinel cloud link`) | ✓ | ✓ |
| Auto-routing cost saver (downgrades heavy heartbeats) | — | ✓ |
| Savings Receipt (shows how much Sentinel saved you over the last 30 days) | — | ✓ |
| Stuck Agent Stopper (pauses agents that repeat failed fixes without making progress) | — | ✓ |
| Timed Permission Passes (approve an action for the next 5 runs or 30 minutes) | — | ✓ |
| Safe Tool Results (strips unexpected fields from MCP tool outputs) | — | ✓ |
| 14-pattern outbound DLP firewall | — | ✓ |
| MCP tool-change pinning & proxy | — | ✓ |
| Remote approvals (Cloud, Slack, Discord, Telegram, Email) | — | ✓ |
| Git worktree contracts, Ed25519 audit archive & morning reports | — | ✓ |

The first 10 founding members pay `$15/mo` for Pro. See [pricing and Cloud early access](https://runsentinel.github.io/sentinel-guard/#pricing).

## Quickstart

Requires **Node.js 22.13+**.

```powershell
git clone https://github.com/runsentinel/sentinel-guard.git
cd sentinel-guard
npm ci --ignore-scripts

# Open the Free Core demo with one mock agent and zero API keys
node sentinel.mjs demo
```

To wrap Claude Code, stop the demo with Ctrl+C. With Claude Code installed and your Anthropic API key configured, create a separate preset and start the agent.

```powershell
node sentinel.mjs init --preset claude --config claude.yaml
node sentinel.mjs wrap --config claude.yaml -- claude
```

## CLI Reference

```powershell
sentinel demo [--port 4317] [--db sentinel-demo.db] [--no-open] [--cloud]
sentinel wrap [--mock] [--cloud] [--config shift.yaml] [--db PATH] -- COMMAND [ARGS...]
sentinel init [--config shift.yaml] [--preset default|claude|codex|strict] [--force]
sentinel doctor [--config shift.yaml]
sentinel check [--config shift.yaml] [--json] (--shell CMD | --file PATH [--op read|write])
sentinel status [--db sentinel.db] [--json]
sentinel coverage [--db sentinel.db] [--json]
sentinel history [--db sentinel.db] [--limit 10] [--json]
sentinel cloud link --url <origin> --token - [--poll-seconds 15]
sentinel cloud status [--json]
sentinel cloud unlink
sentinel --test-notify [--config shift.yaml]
sentinel --verify-audit sentinel-audit.json --public-key shift.pem
```

`sentinel coverage` reports local proxy settings and the last recorded shift. For the demo, use `sentinel coverage --db sentinel-demo.db`. The cap applies to model calls through the proxy. File and shell checks require explicit submissions. Direct filesystem and network calls bypass Sentinel even under `sentinel wrap`.

When linking to Sentinel Cloud, pass `--token -` to paste your **connection key** privately without storing it in shell history.

## License

[MIT License](LICENSE)
