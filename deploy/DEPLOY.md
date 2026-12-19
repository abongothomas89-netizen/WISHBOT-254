# 24/7 VPS deployment (Ubuntu)

This installs WISHBOT as a restart-on-failure systemd service under an unprivileged `wishbot` user. It does not open an inbound web port; the bot makes outbound connections to WhatsApp and the configured AI endpoint.

## Before starting

- Provision an Ubuntu VPS that remains online. A small instance (1 vCPU, 1 GB RAM or more) is a reasonable starting point; usage and pricing depend on your provider.
- Install Node.js 20+ and npm. Verify with `node --version` and `npm --version`.
- Configure SSH-key access and updates. Permit inbound SSH only as needed. WISHBOT itself requires no inbound HTTP/HTTPS firewall rule.
- Upload and extract the project ZIP on the server (example location `/tmp/wishbot`).

Provisioning a paid server can incur charges; approve that directly with your provider. Do not share your WhatsApp QR or authentication directory with anyone.

## Install files and dependencies

```bash
# Create a dedicated service account and project directory.
if ! id -u wishbot >/dev/null 2>&1; then
  sudo useradd --system --create-home --home-dir /opt/wishbot --shell /usr/sbin/nologin wishbot
fi
sudo install -d -o wishbot -g wishbot -m 0750 /opt/wishbot

# Copy the extracted project contents to the service directory.
sudo cp -a /tmp/wishbot/. /opt/wishbot/
sudo chown -R wishbot:wishbot /opt/wishbot

# Create the private environment file only if it does not already exist; this preserves secrets on redeploy.
if [ ! -f /opt/wishbot/.env ]; then
  sudo -u wishbot cp /opt/wishbot/.env.example /opt/wishbot/.env
fi
sudo -u wishbot nano /opt/wishbot/.env
sudo chmod 600 /opt/wishbot/.env

# Install exactly from package-lock.json.
sudo -u wishbot npm --prefix /opt/wishbot ci --omit=dev
```

Set `OWNER_NUMBERS` in `.env`. Set `OPENAI_API_KEY` only if you want the AI command. Leave `PAIRING_PHONE` empty for QR pairing, or set it to your phone number in digits-only international format to request a pairing code. Do not place secrets in source files or commit `.env`.

If Node is not at `/usr/bin/node`, edit `ExecStart` in `wishbot.service` to the path returned by `command -v node`.

## Pair WhatsApp (you must scan the QR)

Run the bot once interactively as the service user:

```bash
sudo -u wishbot /bin/bash -lc 'cd /opt/wishbot && npm start'
```

For QR mode, scan using **WhatsApp → Linked devices → Link a device**. For code mode, enter the displayed code on your phone under **Linked devices → Link a device → Link with phone number instead**. Keep the QR or code private. Once the terminal reports that the bot is connected, press `Ctrl+C`. The session is saved under `/opt/wishbot/auth_info`.

## Install and enable systemd

```bash
sudo cp /opt/wishbot/deploy/wishbot.service /etc/systemd/system/wishbot.service
sudo systemctl daemon-reload
sudo systemctl enable --now wishbot
sudo systemctl status wishbot --no-pager
```

Useful commands:

```bash
sudo journalctl -u wishbot -f       # live logs
sudo systemctl restart wishbot      # restart
sudo systemctl stop wishbot         # stop
sudo systemctl disable wishbot      # do not start automatically at boot
```

Logs may contain QR or pairing-code output if WhatsApp requires re-pairing. Treat access to the journal as sensitive. The session folder is equivalent to a login credential; protect it and keep any backup encrypted. If the account logs out, stop the service, pair again interactively, then start it.

## Important account limitation

The project uses Baileys, an unofficial WhatsApp Web client. Automated use may risk account restrictions and it is not an official Meta integration. Use only with an account you control, avoid unsolicited/bulk messaging, and comply with WhatsApp's terms. For a supported business integration, use Meta's official platform and review its group eligibility and feature limits; it is not a drop-in replacement for this bot's group-management behavior.
