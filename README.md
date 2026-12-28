# Sentinel Guard (Free Core)

**Hard spend cap, instant kill switch, and local approvals for coding agents. Your API keys stay on your machine.**

**[Live Landing Page & Interactive Threat Simulator →](https://runsentinel.github.io/sentinel-guard/)**

![Sentinel Guard Mission Control](docs/mission-control.png)

## Free Core vs. Sentinel Guard Pro

| Feature | Free Core (`$0` · MIT) | Sentinel Guard Pro (`$29/mo` · Founding `$15/mo`) |
| --- | :---: | :---: |
| Agents per shift | 1 agent | Multi-agent fleet caps |
| Hard nanodollar USD spend cap | ✓ | ✓ |
| Instant kill switch (cuts model access + process tree) | ✓ | ✓ |
| Local file & shell approval gate (`sentinel wrap`) | ✓ | ✓ |
| API keys stay on your machine (OpenAI, Anthropic, Gemini) | ✓ | ✓ |
| Local Mission Control dashboard & SQLite history | ✓ | ✓ |
| Optional Sentinel Cloud link (`sentinel cloud link`) | ✓ | ✓ |
| Auto-routing cost saver (downgrades heavy heartbeats) | — | ✓ |
| 14-pattern outbound DLP firewall | — | ✓ |
| MCP tool-change pinning & proxy | — | ✓ |
| Remote approvals (Cloud, Slack, Discord, Telegram, Email) | — | ✓ |
| Git worktree contracts, Ed25519 audit archive & morning reports | — | ✓ |

See [pricing and early access](https://runsentinel.github.io/sentinel-guard/#pricing) to lock in a Founding `$15/mo` spot (first 10 members).

## Quickstart

Requires **Node.js 22.13+**.

```powershell
git clone https://github.com/runsentinel/sentinel-guard.git
cd sentinel-guard
npm ci --ignore-scripts

# Boot Mission Control with zero API keys needed
node sentinel.mjs demo

# Generate a single-agent preset and wrap your coding agent
node sentinel.mjs init --preset claude
node sentinel.mjs wrap -- claude
```

## CLI Reference

```powershell
sentinel demo [--port 4317] [--db sentinel-demo.db] [--no-open] [--cloud]
sentinel wrap [--mock] [--cloud] [--config shift.yaml] [--db PATH] -- COMMAND [ARGS...]
sentinel init [--config shift.yaml] [--preset default|claude|codex|strict] [--force]
sentinel doctor [--config shift.yaml]
sentinel check [--config shift.yaml] [--json] (--shell CMD | --file PATH [--op read|write])
sentinel status [--db sentinel.db] [--json]
sentinel history [--db sentinel.db] [--limit 10] [--json]
sentinel cloud link --url <origin> --token - [--poll-seconds 15]
sentinel cloud status [--json]
sentinel cloud unlink
sentinel --test-notify [--config shift.yaml]
sentinel --verify-audit sentinel-audit.json --public-key shift.pem
```

When linking to Sentinel Cloud, pass `--token -` to paste your **connection key** privately without storing it in shell history.

## License

[MIT License](LICENSE)
