# WISHBOT (from scratch)

A self-hosted Node.js WhatsApp assistant starter with explicit command triggers, owner allow-listing, basic group moderation, AI chat, and passive defensive DNS/TLS checks.

**Author:** Thomas Abong'o

## Important WhatsApp compatibility note

This starter uses **Baileys**, an unofficial WhatsApp Web client library. It is not affiliated with or endorsed by WhatsApp/Meta, and automated use may violate WhatsApp's terms or cause account restrictions. Use a test account, follow WhatsApp's terms, and do not use it for unsolicited or bulk messaging. The official WhatsApp Business Groups API is a different route and has eligibility and group-creation constraints; this Baileys project does not use it.

This bot does **not** monitor every message. It responds to commands beginning with the configured prefix (default `!`) and posts the configured group/channel links once when it is added to a group. It does not send unsolicited broadcasts.

## Requirements

- Node.js 20 or newer
- A WhatsApp account used at your own risk for the unofficial connection
- Optional: an OpenAI-compatible API key for `!ai`
- A machine/server that remains online while the bot is expected to work

## Setup

1. Copy `.env.example` to `.env`.
2. Set `OWNER_NUMBERS` to the owner's WhatsApp number(s) in international format, digits only, comma-separated (for example `15551234567`). Do not include spaces or `+`.
3. Optionally set `OPENAI_API_KEY`, `OPENAI_BASE_URL`, and `OPENAI_MODEL` for AI replies.
4. Install and start:

   ```bash
   npm install
   npm start
   ```

5. By default, scan the QR code from WhatsApp → **Linked devices** → **Link a device**. Alternatively, set `PAIRING_PHONE` to your phone number in digits-only international format (country code included, no `+`) to request an 8-digit pairing code; enter it on your phone under **Linked devices → Link a device → Link with phone number instead**. Keep the QR/code and `auth_info/` directory private.
6. Add the linked WhatsApp account to a test group. Promote it to group admin to enable `!kick`.

The bot creates its private local auth directory and a JSON data file. Back these up securely only if needed; never commit or send them.

When WISHBOT is added to a group, it posts a one-time welcome notice with the configured group invite and OTHUOMA BOT channel links. The group IDs it has announced in are recorded in the local `DATA_FILE` so reconnects do not repost the message.

For an always-on Ubuntu VPS installation with a systemd service, follow [`deploy/DEPLOY.md`](deploy/DEPLOY.md). The ready-to-copy unit file is [`deploy/wishbot.service`](deploy/wishbot.service).

## Commands

- `!help` — show commands
- `!menu` — send the Othuoma Bot menu image with the command list as its caption
- `!ping` — connectivity check
- `!time` — show the server's local date/time and timezone, plus a UTC timestamp
- `!ai <question>` — AI assistant (requires configured AI key)
- `!rules` — display group rules
- `!groupinfo` — show group name, ID, member/admin counts, and description
- `!admins` — list group admin IDs
- `!id` — show the current chat ID and sender ID
- `!uptime` — show the current WISHBOT process uptime
- `!open` / `!close` — allow all members to chat / restrict messages to admins; group admin or configured owner, and WISHBOT must be an admin
- `!promote @member` / `!demote @member` — change a member's group admin role; group admin or configured owner, WISHBOT must be an admin
- `!setdesc <text>` — update the group description; group admin or configured owner, WISHBOT must be an admin
- `!wall <message>` — announce text while mentioning group members; group admins/owner only, one message per group per 60 seconds
- `!setrules <text>` — owner-only: set rules for the current group
- `!warn @member [reason]` — group-admin/owner warning record
- `!warnings @member` — group-admin/owner warning history
- `!kick @member` — group-admin/owner request to remove a member; the bot must also be a group admin
- `!urlcheck <public-domain>` — owner-only passive DNS and HTTPS certificate check
- `!owner` — see whether the sender is on the configured owner allow-list
- `!iamowner` — confirm whether the sender's WhatsApp account is configured as an owner
- `!autovv on|off|status` — owner-only toggle for alerts when view-once media is detected in direct chats; sends a notice to configured owners, without opening, downloading, saving, or forwarding the media
- `!anticall on|off|status` — owner-only toggle to automatically reject incoming voice/video call offers
- `!avoidban` — show compliant-use reminders; it cannot guarantee against account restrictions
- `!status` — report basic status

For mention commands, use WhatsApp's actual mention picker. Commands that require group context do not work in DMs.
The menu image is stored at `assets/menu.jpg`; `!help` remains a text-only command list.

`!autovv` is an alert-only feature, not an auto-open feature. Its setting is persisted in the local `DATA_FILE` (default `data.json`). It only checks incoming direct-chat messages for a view-once marker and sends configured owners a text notice; it never accesses the media payload. WhatsApp/Baileys may deliver view-once messages as stubs or change their message format, so detection is best-effort and may not be available for every account or protocol version. Use `!autovv off` to disable alerts.

`!anticall` is off by default and its setting is persisted in `DATA_FILE`. When enabled, WISHBOT rejects incoming call offers using Baileys' `rejectCall` method; use `!anticall off` to stop automatic rejection.

## Security checks

`!urlcheck` is deliberately limited to public DNS resolution and a standard-port TLS certificate handshake for a public HTTPS hostname. It rejects private/reserved IP answers and does not retrieve page content, scan ports, exploit systems, brute-force credentials, or bypass access controls. Use it only for domains you own or are authorized to assess. It is not a full vulnerability scanner.

## Configuration

- `BOT_PREFIX`: command prefix (default `!`)
- `GROUP_INVITE_LINK`, `CHANNEL_LINK`: links included in the one-time group-join announcement
- `PAIRING_PHONE`: optional digits-only phone number to request a pairing code; blank uses QR
- `OWNER_NUMBERS`: comma-separated international phone numbers or full WhatsApp JIDs
- `OPENAI_API_KEY`, `OPENAI_BASE_URL`, `OPENAI_MODEL`: optional AI endpoint config
- `AUTH_DIR`, `DATA_FILE`: local session and moderation-data paths
- `AI_COOLDOWN_SECONDS`: per-sender AI request cooldown

The bot sends user prompts to the configured AI provider. Do not submit sensitive personal, financial, or confidential information unless you understand that provider's data-handling terms.

## Development checks

```bash
npm run check
```

The WhatsApp protocol may change; keep dependencies patched and review the upstream Baileys security advisories before upgrading. Do not expose the bot's QR, session folder, `.env`, or logs publicly.
