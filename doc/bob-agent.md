# Gengar mention investigation

Gengar accepts new human messages mentioning the configured user in one private Slack channel. The local worker polls an authenticated endpoint, investigates with Codex and returns a draft. Gengar opens a DM to the configured user and includes the original message link.

Gengar reacts with 👀 and posts one card to the mention's thread. The card moves from queued to running, reports observed worker progress and elapsed time, then becomes the short AI answer. Top-level mentions start a new thread. Mentions already in a thread keep its parent. The full investigation and owner draft go to the owner's direct message.

The 转人工 button forwards the original mention, the visible AI answer, and the thread link to the configured owner. Members can click the button and see a private confirmation. Gengar keeps a delivery marker to prevent duplicate DMs. After the original snapshot expires, Gengar reads the original from the Slack thread. Gengar's Slack Interactivity Request URL uses the existing `/api/gengar/interactive` route.

For a request to review one accessible GitHub PR, the worker binds 直接 A to the commit before publishing the card. The configured Slack owner's click queues an Approve using the logged-in GitHub account. The worker checks the commit again and pins the review to that SHA. A repeat click returns private feedback and does not submit a second review. Generate a new card for legacy buttons or a changed PR. For an investigation, 怎么验证 privately shows concise checks. The Slack bot requires `reactions:write` and `chat:write`.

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
# Enable confirmed Approve using this specific GitHub CLI account.
BOB_AGENT_GITHUB_LOGIN=<github-login>
# Optional Jira issue lookup: JIRA_EMAIL and JIRA_API_TOKEN
```

Run `node --env-file=/path/to/worker.env scripts/bob-agent-worker.mjs` from the Gengar checkout, or append `--once` for one poll. The worker optionally reads referenced MoeGo GitHub PRs with the local `gh` login and Jira issues via GET. The Codex child receives neither these Jira variables nor Slack/queue credentials. It runs with the shell disabled, a read-only sandbox, and a code tool limited to the committed snapshot of the selected repository. Choose the checkout and source data that the approved Codex account can process.

To pause intake, remove one of the four server settings or disable the Slack subscription. Stop the Mac worker to pause processing. Check the Mac worker log for the final status of a test job and confirm the DM in Slack.
