# Gengar mention investigation

Gengar accepts new human messages mentioning the configured user in one private Slack channel. The local worker polls an authenticated endpoint, investigates with Codex and returns a draft. Gengar opens a DM to the configured user and includes the original message link.

Gengar also shows the AI reply to the requester as an ephemeral reply. For mentions posted in an existing thread, the reply appears in that thread. For top-level mentions, it appears in the channel with a link to the mention. Slack only shows ephemeral messages while the requester is active. The owner's direct message remains available for follow-up.

The 转人工 button forwards the captured original message, the requester-facing answer, and a thread link to the configured owner. Repeated clicks for the same reply return the current delivery state. The forwarding record lasts for 24 hours. Gengar's Slack Interactivity Request URL uses the existing `/api/gengar/interactive` route.

## Gengar configuration

1. Set `BOB_AGENT_TEAM_ID`, `BOB_AGENT_CHANNEL_ID`, `BOB_AGENT_USER_ID` and `BOB_AGENT_WORKER_TOKEN` in the Gengar server environment. Generate a random token of at least 32 characters and share it only with the worker. Leaving these settings blank disables the pilot.
2. Keep the installed Gengar app's existing HTTP Events API callback. Subscribe it to `message.groups`, verify `groups:history` and invite the bot into the configured private channel. The DM uses `im:write` and `chat:write`. Verify the live callback URL in Slack separately from the manifest.
3. Gengar uses the existing Slack signing secret, bot token and Upstash Redis connection. A successful Slack acknowledgment follows enqueue. Jobs expire after 24 hours and can be picked up after the Mac reconnects. A checkout held by another worker becomes eligible again after ten minutes.

## Mac worker

Use Node 20 or later and a signed-in Codex CLI. Set these variables in a dedicated local env file with owner-only permissions.

```dotenv
BOB_AGENT_URL=https://<gengar-host>/api/gengar/bob-agent
BOB_AGENT_WORKER_TOKEN=<same-random-token>
BOB_AGENT_REPO=<absolute-path-to-the-approved-code-checkout>
# Optional Jira issue lookup: JIRA_EMAIL and JIRA_API_TOKEN
```

Run `node --env-file=/path/to/worker.env scripts/bob-agent-worker.mjs` from the Gengar checkout, or append `--once` for one poll. The worker optionally reads referenced MoeGo GitHub PRs with the local `gh` login and Jira issues via GET. The Codex child receives neither these Jira variables nor Slack/queue credentials. It runs with the shell disabled, a read-only sandbox, and a code tool limited to the committed snapshot of the selected repository. Choose the checkout and source data that the approved Codex account can process.

To pause intake, remove one of the four server settings or disable the Slack subscription. Stop the Mac worker to pause processing. Check the Mac worker log for the final status of a test job and confirm the DM in Slack.
