# Sentinel launch kit

**Sentinel Guard v1.0.0-rc.1** · [Repository](https://github.com/runsentinel/sentinel-guard) · [45-second demo](https://runsentinel.github.io/sentinel-guard/#demo) · [Interactive simulator](https://runsentinel.github.io/sentinel-guard/#try)

## Before posting

- From a fresh Free Core checkout with Git and Node.js 22.13 or later, run `npm ci --ignore-scripts` and then `node sentinel.mjs demo`. Check that Mission Control opens locally with one mock agent (`coder`) and zero API keys. The multi-agent fleet in the recording is part of Sentinel Guard Pro.
- Publish the three assets below with GitHub Pages. Check playback, the poster, and the GIF on the deployed site before sharing the recording. Keep `docs/mission-control.png` as the static preview.
- Until the private endpoint is live, leave the waitlist metadata empty. Check that the waitlist section links to the Free Core quickstart, GitHub repository, and releases. The form stays hidden and collects no email addresses.

| Asset | Use |
| --- | --- |
| `docs/demo/sentinel-demo-45s.mp4` | Landing page player and native uploads to Reddit and X |
| `docs/demo/sentinel-demo-45s.gif` | Animated fallback for browsers without video support |
| `docs/demo/sentinel-demo-poster.png` | Still frame before playback |

### Enable the private waitlist

1. On `sentinel-cloud`, set `WAITLIST_ALLOWED_ORIGINS=https://runsentinel.github.io`. Use the origin only, without the repository path. Verify that the JSON preflight and `POST /api/waitlist` work from that origin.
2. In `docs/index.html`, replace the empty tag with the following markup, substituting the production hostname for `<cloud-host>`.

   ```html
   <meta name="sentinel-waitlist-endpoint" content="https://<cloud-host>/api/waitlist">
   ```

3. Redeploy Pages and check that the form replaces the three fallback links. Submit a test address you control. Check that the request goes directly to the HTTPS endpoint without a redirect. The address belongs only in the JSON body, for example `{"email":"tester@example.com","source":"sentinel-landing"}`. Never put it in a URL or a public GitHub issue.
4. Verify that a 2xx response with `{"ok":true,"status":"registered"}` confirms receipt without promising an email. A 429 asks the visitor to retry later. Other failures and the eight-second timeout leave the address available for a retry.

The meta value takes precedence over the `WAITLIST_ENDPOINT` fallback in `docs/site.js`. Whitespace anywhere in the URL disables signup. Keep both empty to disable signup. For local testing, HTTP is accepted only on `127.0.0.1` or `localhost`.

## Recording guide

Use Sentinel Guard Pro for this 45-second fleet walkthrough. The public Free Core demo runs one agent locally.

| Time | Show in Mission Control |
| --- | --- |
| 0:00–0:08 | Show the Pro mock fleet with the planner, coder, and reviewer sharing a shift budget. |
| 0:08–0:15 | Open **Connect agent**. Highlight the local base URL and temporary token. Keep real credentials off screen. |
| 0:15–0:24 | Run **Heavy heartbeat auto-route**. Point to the model change and estimated savings. |
| 0:24–0:32 | Simulate the `.env` prompt injection and an MCP schema change. Show the two block reasons. |
| 0:32–0:40 | Trigger the approval gate. Show the simulated `git push origin main` request waiting for review. |
| 0:40–0:45 | Use **Kill switch**. Show the cancelled approval and export the signed audit. |

## Claims to use

**Local mock run on 2026-12-28**

| Workload | Median | p95 |
| --- | ---: | ---: |
| Sequential local mock loopback | 0.954 ms | 1.270 ms |
| Pro fleet with three concurrent agents and SQLite persistence | 12.294 ms | 19.253 ms |

The **5.865 ms** kill sequence covered killing the shift, cancelling a pending approval, and rejecting a subsequent request. Stopping OS programs the agents already started takes longer. These are end-to-end local mock measurements. No direct-provider baseline was subtracted.

**Scope and credentials.** Sentinel Guard Pro applies 14-pattern outbound DLP to traffic it handles. Agents get short-lived tokens. Sentinel Guard sends real model API keys directly to providers and never gives them to agents or Sentinel Cloud. When linked, Cloud receives telemetry, commands, file paths, MCP tool descriptions and schemas, signed audits, and held-action previews that can include file contents. Keep the agent sandbox enabled.

## Show HN draft

**Title**

Show HN: Sentinel Guard – A spend cap and kill switch for coding agents

**First comment**

Hi HN, I built Sentinel Guard because I wanted a hard cap and instant kill switch for overnight coding agents. If two agents make requests at the same time, how do you keep them from spending the same remaining dollar?

Sentinel Guard reserves the estimated cost before forwarding each request in integer nanodollars. Free Core covers one agent with a hard USD cap, kill switch, and local approvals. Sentinel Guard Pro ($29/mo, $15/mo for the first 10 founding members) adds multi-agent fleet caps, auto-routing cost savings, 14-pattern outbound DLP, MCP tool-change pinning, remote approvals, and signed audit archives.

The kill switch cuts off model access through Sentinel Guard and cancels pending approvals. On 2026-12-28, a local mock run measured 0.954 ms median and 1.270 ms p95 for sequential loopback calls. With three concurrent agents and SQLite, Pro measured 12.294 ms median and 19.253 ms p95. The kill sequence took 5.865 ms. No direct-provider baseline was subtracted. Stopping programs already running on the OS takes longer.

Sentinel Guard sends API keys directly to model providers. Agents get temporary tokens. Optional Cloud receives commands, paths, MCP schemas, signed audits and action previews that may include file text. It never gets the model keys. Keep your OS sandbox enabled for actions outside Sentinel Guard.

Free Core is MIT-licensed. From a checkout, run npm ci --ignore-scripts and then node sentinel.mjs demo. The local demo runs one mock agent and needs no API keys.

https://github.com/runsentinel/sentinel-guard

How would you handle a provider disconnect after dispatch, when the final charge is still unknown?

## Reddit draft

**Title**

I built a local proxy so three coding agents can share one overnight budget

**Body**

If an agent gets stuck retrying at 2 a.m., I want to limit how much it can spend without cutting off the other two. I built Sentinel to put a cap on each agent and a second cap on the whole shift.

The 45-second clip shows a mock fleet in Sentinel Guard Pro. A heartbeat moves to a cheaper model, a changed MCP tool schema gets blocked, and a shell command waits for approval. Hit the kill switch while it’s waiting and you can see what happens to the pending request.

Sentinel Guard Pro checks routed traffic against 14 DLP patterns. I still use an OS sandbox because Sentinel Guard only controls actions routed through it. The kill switch cuts off model access first. Stopping programs the agents already started takes longer.

Sentinel Guard sends real API keys directly to providers. Agents get temporary tokens. Optional Sentinel Cloud never gets the keys, but it does receive commands, file paths, MCP schemas, audits and action previews that may contain file text.

Free Core (1 agent, spend cap, kill switch, local approvals) is MIT-licensed. Pro is $29/mo (first 10 founding spots $15/mo) for multi-agent fleets, auto-routing, DLP, MCP pinning, remote approvals, and signed audit archives. Try the Pro simulator in a browser or run `node sentinel.mjs demo` after `npm ci --ignore-scripts` in the Free Core checkout. The local demo runs one mock agent and needs no API keys.

[Try the simulator](https://runsentinel.github.io/sentinel-guard/#try) · [Source and setup](https://github.com/runsentinel/sentinel-guard)

Which actions would you let an agent run overnight, and which would you hold for review?

## X / Twitter thread draft

Attach the MP4 to the first post. Each block below is one post.

> 1/4 What happens when three coding agents try to spend the last dollar of the same budget? I built Sentinel Guard to reserve the estimated cost before each request goes out. Here’s a 45-second Pro mock shift.

> 2/4 Watch the shell command pause for approval. Hit the kill switch and Sentinel Guard cancels the hold and cuts off model access immediately. Stopping programs the agents already started takes longer.

> 3/4 Sentinel Guard sends model keys directly to providers. Agents get temporary tokens. Optional Cloud never gets the keys. It does receive commands, paths, MCP schemas, audits and action previews that can include file text.

> 4/4 Try the simulator without provider keys. Which actions would you let an agent run overnight, and which would you hold for review?
>
> https://runsentinel.github.io/sentinel-guard/#try
>
> https://github.com/runsentinel/sentinel-guard

## Launch targets

- Recruit 8–10 overnight agent users to test `sentinel cloud link` and `sentinel demo --cloud`.
- Aim for 10 founding members at $15/month ($150 monthly recurring revenue) before increasing the $100 launch budget.
- Free Core is $0 (1 agent, spend cap, kill switch, local approvals). Sentinel Guard Pro is $15/month for the first 10 founding members, then $29/month ($290/year). Team is $99/month ($990/year) and Enterprise starts at $399/month.
