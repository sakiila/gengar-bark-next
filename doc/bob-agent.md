# Gengar mention investigation

Gengar listens for new human messages mentioning Bob, Gengar, or a Slack user group containing Bob in one private Slack channel. A PR review, CS ticket, or explicit investigation request can start work. FYI, CC, greetings, and messages asking for no action stay quiet. The local worker polls an authenticated endpoint, investigates with Codex and returns a draft. Gengar opens a DM to Bob and includes the original message link.

Gengar reacts with 👀 and posts one short answer with the appropriate actions when the job finishes. Top-level mentions start a new thread. Mentions already in a thread keep its parent. The full investigation and owner draft go to the owner's direct message.

The 转人工 button forwards the original mention, the visible AI answer, and the thread link to the configured owner. Members can click the button and see a private confirmation. Gengar keeps a delivery marker to prevent duplicate DMs. After the original snapshot expires, Gengar reads the original from the Slack thread. Gengar's Slack Interactivity Request URL uses the existing `/api/gengar/interactive` route.

For a request to review one accessible GitHub PR, the worker binds 直接 A to the commit before publishing the card. The configured Slack owner's click queues an Approve using the logged-in GitHub account. The worker checks the commit again and pins the review to that SHA. A repeat click returns private feedback and does not submit a second review. Generate a new card for legacy buttons or a changed PR. For an investigation with suitable evidence, 查看依据 shows it privately to the person who clicks. The Slack bot requires `reactions:write` and `chat:write`.

When `BOB_AGENT_FEEDBACK_PERCENT` is set, Gengar samples threads and invites the original requester to rate a completed answer in an ephemeral message. Redis keeps the first score, voter, timestamp, thread link, original request and the reply snapshot.

Set `BOB_AGENT_PILOT_EXTRAS=1` to enable structured thread follow-ups, the message shortcut `bob_agent_delegate_message`, the requester's 再查一次 button on completed results, optional reasons for low ratings, and collection of items for the owner's private App Home. The Home tab shows the configured owner their pilot to-dos and shows other users a one-line access notice. Configure Slack interactivity, add `app_home_opened` to bot events, and register the shortcut as an on-message shortcut. For exact-ticket public history search from Slack, configure `BOB_AGENT_CS_SEARCH_CHANNEL` and grant the bot `search:read.public`. The search requires the initiating Slack event's action token.

## Gengar configuration

Set `BOB_AGENT_SHADOW=1` and subscribe to `message.channels` and `message.groups` for private draft observation. Under **Subscribe to events on behalf of users**, add both events with the user scopes `channels:history` and `groups:history`. Verify the workspace installation and configure `SLACK_USER_TOKEN` for the exact owner and team. Slack delivers channel messages even without mentions. Only signed internal events authorized for the owner that directly mention the owner can start an owner-token read without bot membership. Gengar checks identity and thread access at claim and before DM delivery. Private follow-ups inherit the source from the bot-authored DM. Other direct mentions retain the bot and owner membership checks. Use `BOB_AGENT_BOT_USER_ID` for the installed bot's user ID. It sends Bob the proposed reply and source thread link by DM. Channel replies, reactions, and actions on previous pilot cards are paused while this mode is active.

With `BOB_AGENT_SHADOW=1`, enable `BOB_AGENT_CONFIRM=1` to offer owner-only Send and Skip buttons on new channel drafts in all eligible internal channels. Configure Slack Interactivity at `/api/gengar/interactive` and grant the owner token `chat:write`. Only the displayed requester reply is sent to the original thread. Evidence and private follow-ups remain in DM. The first decision wins for 24 hours. Check the source thread manually after an uncertain delivery. Unset Confirm to disable outstanding buttons and return to private previews.

1. Set `BOB_AGENT_TEAM_ID`, `BOB_AGENT_CHANNEL_ID`, `BOB_AGENT_USER_ID` and `BOB_AGENT_WORKER_TOKEN` in the Gengar server environment. Generate a random token of at least 32 characters and share it only with the worker. Leaving these settings blank disables the pilot.
2. Keep the installed Gengar app's existing HTTP Events API callback. For the non-shadow pilot, subscribe it to `message.groups`, verify `groups:history` and invite the bot into the configured private channel. The DM uses `im:write` and `chat:write`. Verify the live callback URL in Slack separately from the manifest.
3. Gengar uses the existing Slack signing secret, bot token and Upstash Redis connection. A successful Slack acknowledgment follows enqueue. Jobs expire after 24 hours and can be picked up after the Mac reconnects. A checkout held by another worker becomes eligible again after ten minutes.
4. Set `BOB_AGENT_BOT_USER_ID` to match Gengar in the private-channel message payload. Live user-group membership lookups require `usergroups:read` on the bot token. For a local pilot with no scope, set `BOB_AGENT_USERGROUP_IDS` to the IDs of groups whose membership you verified.

## Mac worker

Use Node 20 or later and a signed-in Codex CLI. Set these variables in a dedicated local env file with owner-only permissions.

```dotenv
BOB_AGENT_URL=https://<gengar-host>/api/gengar/bob-agent
BOB_AGENT_WORKER_TOKEN=<same-random-token>
BOB_AGENT_REPO=<absolute-path-to-the-approved-code-checkout>
# Optional local writing style file. Keep personal samples out of the repository.
BOB_AGENT_REPLY_STYLE_FILE=<absolute-path-to-reply-style.md>
# Enable confirmed Approve using this specific GitHub CLI account.
BOB_AGENT_GITHUB_LOGIN=<github-login>
# Optional Jira issue lookup: JIRA_EMAIL and JIRA_API_TOKEN
# Optional fallback for recent CS discussions: BOB_AGENT_CS_SLACK_CHANNEL and SLACK_BOT_TOKEN
```

Run `node --env-file=/path/to/worker.env scripts/bob-agent-worker.mjs` from the Gengar checkout, or append `--once` for one poll. The worker optionally reads referenced MoeGo GitHub PRs with the local `gh` login and Jira issues via GET. The Codex child receives neither these Jira variables nor Slack/queue credentials. It runs with the shell disabled, a read-only sandbox, and a code tool limited to the committed snapshot of the selected repository. Choose the checkout and source data that the approved Codex account can process.

To pause intake, remove one of the four server settings or disable the Slack subscription. Stop the Mac worker to pause processing. Check the Mac worker log for the final status of a test job and confirm the DM in Slack.

To enable private Draft PR creation, set `BOB_AGENT_REPAIR_REPO=owner/private-repo` on both the shadow-mode server and its worker, and set `BOB_AGENT_GITHUB_LOGIN` on the worker. From the configured owner's one-on-one Gengar DM, send `帮我开个 PR owner/private-repo：<specific change>`. The worker proposes edits from the default-branch snapshot, checks the staged diff, pushes a task-specific branch and opens a draft. Gengar returns a link in the same DM thread. A repeated delivery of the same Slack message uses the same task and branch.

## Owner-only engineering delegation

In a non-shared internal channel where the bot and owner are members, reply to a task with
`@Gengar 帮我处理一下`. The event must contain a real Slack mention of the configured bot.
The bridge matches engineering terms in the source thread or command. If ambiguous, specify
`@Gengar 帮我处理一下：研发，排查接口超时并补回归测试`. An edit does not start work.
A new message is a new request. Delivery retries for a given Slack timestamp share one job.

The deployed service needs the existing pilot settings, Slack event signing secret, bot
membership and chat/history permissions, Redis, and a dedicated random GENGAR_BD_KEY
(GitHub Actions secret, at least 32 characters). To link status cards set the optional
GENGAR_BD_ISSUES_URL Actions variable to the HTTPS workspace issues URL ending in /bd/issues.
For conversations.replies in channels, configure SLACK_USER_TOKEN with the owner's history
permissions. The service checks the token owner and team. The command, IDs, permalink and up to 1800 characters from the owner’s previous messages
are passed to Multica. Other participants’ text stays out of the handoff. If only they
described the problem, the coordinator needs access to the thread or a brief from the owner.

Run scripts/bd-worker.py with a private JSON config outside the checkout. Fields are url
(HTTPS /api/gengar/bd), key (same secret), owner and bot (Slack user IDs), slack_host,
cli (absolute path to the local Multica profile wrapper), workspace, member, coordinator
and dev (Multica UUIDs). Run with --check to verify identities without claiming jobs.
Without flags the process polls every 30 seconds and updates the original thread on changes.
Keep the adjacent SQLite file across restarts. If creation times out, the worker searches for
the unique tag before reporting an uncertain outcome. Check Multica before requesting a retry.

The Mac must be awake for pickup and status tracking. Pending jobs expire after seven days.
Remove the server secret and redeploy to disable intake. Stopping the worker pauses handling
but does not cancel already assigned work.

### Cross-repository CI

For Gengar development tasks, link every delivery PR to the Multica parent or a direct
child. The coordinator must wait for the current head's checks, record evidence and
use a bounded Multica wakeup when checks are pending. The worker also queries GitHub
before reporting completion, including PRs linked in the result summary. It needs
authenticated gh access (PATH, /opt/homebrew/bin/gh or an absolute gh config value).
For moego-api-v3 and workflows invoking API integration tests, the external
API Integration Test commit status must explicitly succeed. Missing or unreadable
checks keep the task under review. Failures block delivery. Both states are polled
again. No-PR investigations remain eligible for normal reporting.
