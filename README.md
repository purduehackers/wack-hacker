# Wack Hacker

Wack Hacker is the **Discord-native multiplayer AI agent** we built to run [Purdue Hackers](https://www.purduehackers.com). Tell it a workshop changed rooms and it can update our website, fix the Discord event and edit the Instagram post we scheduled in Buffer, all from one thread.

![Wack Hacker opens a pull request for a blog bug and pings Ray when the preview is ready. Ray reacts with 👍 and Wack Hacker adds ✅.](docs/assets/discord-thread.png)

[Multiplayer](docs/README.md#what-is-a-multiplayer-agent) means you can ask Wack Hacker to act on a teammate’s report, add a screenshot to their investigation or start your own task in the same thread. Everyone can follow the work in Discord. Each request runs with the permissions of the person who made it.

## MCP integrations

<table>
  <tr>
    <td align="center" colspan="4"><img src="docs/assets/integrations/discord.png" alt="" width="32" height="32"><br>Discord</td>
  </tr>
  <tr>
    <td align="center" width="220"><img src="docs/assets/integrations/github.png" alt="" width="32" height="32"><br>GitHub</td>
    <td align="center" width="220"><img src="docs/assets/integrations/linear.png" alt="" width="32" height="32"><br>Linear</td>
    <td align="center" width="220"><img src="docs/assets/integrations/notion.png" alt="" width="32" height="32"><br>Notion</td>
    <td align="center" width="220"><img src="docs/assets/integrations/figma.png" alt="" width="32" height="32"><br>Figma</td>
  </tr>
  <tr>
    <td align="center" width="220"><img src="docs/assets/integrations/vercel.png" alt="" width="32" height="32"><br>Vercel</td>
    <td align="center" width="220"><img src="docs/assets/integrations/cloudflare.png" alt="" width="32" height="32"><br>Cloudflare</td>
    <td align="center" width="220"><img src="docs/assets/integrations/sentry.png" alt="" width="32" height="32"><br>Sentry</td>
    <td align="center" width="220"><img src="docs/assets/integrations/cms.png" alt="" width="32" height="32"><br>Payload CMS</td>
  </tr>
  <tr>
    <td align="center" width="220"><img src="docs/assets/integrations/buffer.png" alt="" width="32" height="32"><br>Buffer</td>
    <td align="center" width="220"><img src="docs/assets/integrations/resend.png" alt="" width="32" height="32"><br>Resend</td>
    <td align="center" width="220"><img src="docs/assets/integrations/hunter.png" alt="" width="32" height="32"><br>Hunter</td>
    <td align="center" width="220"><img src="docs/assets/integrations/exa.png" alt="" width="32" height="32"><br>Exa</td>
  </tr>
</table>

## Run locally

Install Bun 1.5.0 and Node.js 24.

```sh
git clone https://github.com/purduehackers/wack-hacker.git
cd wack-hacker
bun install --frozen-lockfile
bun run dev
```

The [Eve development server](http://127.0.0.1:2000) runs on port `2000`. Both Discord clients stay offline until you configure a bot.

### Test in Discord

Purdue Hackers maintainers can [test a branch with Wack Devver on staging](docs/operations/deployment.md#environments). Local development and branch previews have no Discord credentials by default.

Wack Hacker uses [Purdue Hackers’ server, channel and role IDs](packages/discord/constants.ts). Use a separate development bot installed in that server. **Startup syncs the bot’s slash commands across the server**, even when you limit it to a test channel.

1. In the [Discord Developer Portal](https://discord.com/developers/applications), open your development application. Copy the application ID from **General Information**. Under **Bot**, enable **Message Content Intent** and get the bot token.
2. Give the bot permission to view the test channel, read its history, send messages, create public threads and send messages in threads. In Discord, enable Developer Mode and right-click the channel to copy its ID.
3. Start Redis locally with `redis-server --bind 127.0.0.1` in a separate terminal.
4. Create `.env` in the repository root. Replace the placeholders below with your settings. Generate the shared secret with `openssl rand -hex 32`.

```dotenv
DISCORD_BOT_CLIENT_ID=<application ID>
DISCORD_BOT_TOKEN=<bot token>
DISCORD_CHANNEL_IDS=<test channel ID>
REDIS_URL=redis://127.0.0.1:6379
EVE_SERVICE_URL=http://127.0.0.1:2000
AGENT_INGRESS_SECRET=<generated secret>
AI_GATEWAY_API_KEY=<Vercel AI Gateway key>
```

Stop the previous process with Ctrl+C and restart with the shared environment file.

```sh
bun --env-file=.env run dev
```

Mention the development bot in your test channel and ask what it can do. Add [credentials for individual services](docs/integrations/providers.md) as you need them.

## Contributing

To report a bug, [open an issue](https://github.com/purduehackers/wack-hacker/issues) with steps to reproduce it, what you expected and what happened.

To contribute code, fork the repository and create a branch for your change.

1. Add a test for the behavior you’re changing. Run the relevant tests by name. For example, `bun test relationships` checks how Wack Hacker follows replies.
2. Run `bun run lint`, `bunx oxfmt --check .` and `bun run typecheck`. The [full test suite](docs/operations/development.md#run-the-suite-without-provider-credentials) also needs FFmpeg and a disposable Redis instance.
3. Open a pull request explaining what changed and how you tested it.
