import 'dotenv/config';
import makeWASocket, { DisconnectReason, useMultiFileAuthState } from 'baileys';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { lookup } from 'node:dns/promises';
import net from 'node:net';
import tls from 'node:tls';

const PREFIX = process.env.BOT_PREFIX || '!';
const STARTED_AT = Date.now();
const AUTH_DIR = resolve(process.env.AUTH_DIR || './auth_info');
const DATA_FILE = resolve(process.env.DATA_FILE || './data.json');
const MENU_IMAGE = resolve('./assets/menu.jpg');
const GROUP_INVITE_LINK = process.env.GROUP_INVITE_LINK || 'https://chat.whatsapp.com/DirnvzqScj7HxZgUjpO9ho?s=cl&p=a&iam=2';
const CHANNEL_LINK = process.env.CHANNEL_LINK || 'https://whatsapp.com/channel/0029VbEe7BCA89MpK7MkBV1q';
const PAIRING_PHONE = (process.env.PAIRING_PHONE || '').replace(/\D/g, '');
const OWNERS = new Set((process.env.OWNER_NUMBERS || '')
  .split(',').map(x => x.trim()).filter(Boolean)
  .map(x => x.includes('@') ? normalizeJid(x) : `${x.replace(/\D/g, '')}@s.whatsapp.net`));
const logger = pino({ level: process.env.LOG_LEVEL || 'warn' });
const cooldowns = new Map();
const viewOnceNotified = new Set();
const joinAnnouncementsInFlight = new Set();
const rejectedCallIds = new Set();
let store = { rules: {}, warnings: {} };
let stopping = false;

function normalizeJid(jid = '') {
  // Baileys may identify a linked device using a device suffix (user:device@server).
  const [user, server = ''] = String(jid).split('@');
  return `${user.split(':')[0]}@${server}`;
}

function isOwner(jid) {
  return OWNERS.has(normalizeJid(jid));
}

function unwrapMessage(message) {
  let current = message;
  for (let i = 0; i < 5 && current; i++) {
    if (current.ephemeralMessage?.message) current = current.ephemeralMessage.message;
    else if (current.viewOnceMessage?.message) current = current.viewOnceMessage.message;
    else if (current.viewOnceMessageV2?.message) current = current.viewOnceMessageV2.message;
    else if (current.documentWithCaptionMessage?.message) current = current.documentWithCaptionMessage.message;
    else break;
  }
  return current || {};
}

function getText(message) {
  const m = unwrapMessage(message);
  return m.conversation
    || m.extendedTextMessage?.text
    || m.imageMessage?.caption
    || m.videoMessage?.caption
    || m.documentMessage?.caption
    || m.buttonsResponseMessage?.selectedButtonId
    || m.listResponseMessage?.singleSelectReply?.selectedRowId
    || '';
}

function isViewOnceMessage(msg) {
  if (msg?.key?.isViewOnce) return true;
  let current = msg?.message;
  for (let i = 0; i < 8 && current; i++) {
    if (current.viewOnceMessage || current.viewOnceMessageV2 || current.viewOnceMessageV2Extension) return true;
    if (Object.values(current).some(value => value && typeof value === 'object'
      && (value.viewOnce === true || value.viewOnceV2 === true))) return true;
    if (current.ephemeralMessage?.message) current = current.ephemeralMessage.message;
    else if (current.documentWithCaptionMessage?.message) current = current.documentWithCaptionMessage.message;
    else break;
  }
  return false;
}

async function loadStore() {
  try {
    store = { ...store, ...JSON.parse(await readFile(DATA_FILE, 'utf8')) };
    store.rules ||= {};
    store.warnings ||= {};
    store.autoVv ??= false;
    store.antiCall ??= false;
    store.announcedGroups ||= {};
  } catch (err) {
    if (err.code !== 'ENOENT') logger.warn({ err }, 'Could not load data file; using fresh data');
  }
}

async function saveStore() {
  await mkdir(dirname(DATA_FILE), { recursive: true });
  await writeFile(DATA_FILE, JSON.stringify(store, null, 2), { mode: 0o600 });
}

function groupKey(jid) {
  return normalizeJid(jid);
}

function buildJoinAnnouncement() {
  return [
    'Welcome! Thanks for adding WISHBOT.',
    '',
    'Join the OTHUOMA BOT group:',
    GROUP_INVITE_LINK,
    '',
    'Follow the OTHUOMA BOT channel:',
    CHANNEL_LINK
  ].join('\n');
}

function isSelfParticipant(participant, sock) {
  const values = typeof participant === 'string'
    ? [participant]
    : [participant?.id, participant?.lid, participant?.phoneNumber].filter(Boolean);
  const selfIds = new Set([sock.user?.id, sock.user?.lid].filter(Boolean).map(normalizeJid));
  return values.some(value => selfIds.has(normalizeJid(value)));
}

function targetIsPrivate(ip) {
  if (net.isIPv4(ip)) {
    const a = ip.split('.').map(Number);
    return a[0] === 0 || a[0] === 10 || a[0] === 127 || a[0] >= 224
      || (a[0] === 100 && a[1] >= 64 && a[1] <= 127)
      || (a[0] === 169 && a[1] === 254)
      || (a[0] === 172 && a[1] >= 16 && a[1] <= 31)
      || (a[0] === 192 && (a[1] === 168 || (a[1] === 0 && a[2] === 0)))
      || (a[0] === 198 && (a[1] === 18 || a[1] === 19 || a[1] === 51))
      || (a[0] === 203 && a[1] === 0 && a[2] === 113);
  }
  if (net.isIPv6(ip)) {
    const s = ip.toLowerCase();
    if (s === '::' || s === '::1' || s.startsWith('fc') || s.startsWith('fd') || s.startsWith('fe8') || s.startsWith('fe9') || s.startsWith('fea') || s.startsWith('feb')) return true;
    if (s.startsWith('::ffff:')) return targetIsPrivate(s.slice(7));
    return false;
  }
  return true;
}

async function inspectAuthorizedDomain(input) {
  const candidate = input.includes('://') ? input : `https://${input}`;
  const url = new URL(candidate);
  if (url.protocol !== 'https:' || url.username || url.password || url.port && url.port !== '443') {
    throw new Error('Use a plain HTTPS domain on the standard port; credentials and custom ports are not accepted.');
  }
  if (!url.hostname || url.hostname === 'localhost' || !url.hostname.includes('.') || net.isIP(url.hostname)) {
    throw new Error('Enter a public DNS hostname, not an IP address or local hostname.');
  }
  const records = await lookup(url.hostname, { all: true, verbatim: true });
  if (!records.length || records.some(r => targetIsPrivate(r.address))) {
    throw new Error('The hostname resolves to a private or reserved address; check blocked.');
  }
  const address = records[0];
  const cert = await new Promise((resolvePromise, rejectPromise) => {
    const socket = tls.connect({
      host: url.hostname,
      port: 443,
      servername: url.hostname,
      rejectUnauthorized: true,
      timeout: 7000,
      lookup: (_hostname, _options, callback) => callback(null, address.address, address.family)
    });
    socket.once('secureConnect', () => {
      const peer = socket.getPeerCertificate();
      socket.end();
      resolvePromise(peer);
    });
    socket.once('timeout', () => socket.destroy(new Error('TLS check timed out.')));
    socket.once('error', rejectPromise);
  });
  return {
    host: url.hostname,
    addresses: records.map(r => r.address),
    tlsValid: true,
    certificateValidTo: cert.valid_to || 'unknown',
    note: 'Passive DNS and TLS certificate check only; no port scan, exploit, or content retrieval was performed.'
  };
}

async function askAI(prompt) {
  const key = process.env.OPENAI_API_KEY;
  if (!key) throw new Error('AI is not configured. Add OPENAI_API_KEY to your private .env file.');
  const base = (process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/$/, '');
  const response = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: process.env.OPENAI_MODEL || 'gpt-4.1-mini',
      messages: [
        { role: 'system', content: 'You are WishBot, a helpful WhatsApp assistant. Be concise, safe, and respectful. For cybersecurity, provide defensive guidance only for systems the user owns or is authorized to test.' },
        { role: 'user', content: prompt }
      ],
      max_tokens: 500,
      temperature: 0.6
    }),
    signal: AbortSignal.timeout(25000)
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error?.message || `AI provider returned HTTP ${response.status}.`);
  return payload.choices?.[0]?.message?.content?.trim() || 'I could not generate a response.';
}

async function send(sock, jid, text, quoted) {
  return sock.sendMessage(jid, { text }, quoted ? { quoted } : {});
}

async function groupContext(sock, jid, sender) {
  const metadata = await sock.groupMetadata(jid);
  const people = metadata.participants || [];
  const senderNorm = normalizeJid(sender);
  const selfNorm = normalizeJid(sock.user?.id || '');
  const find = id => people.find(p => normalizeJid(p.id || p.phoneNumber || '') === normalizeJid(id));
  const senderMember = find(senderNorm);
  const botMember = find(selfNorm);
  return {
    metadata,
    senderIsAdmin: Boolean(senderMember?.admin) || isOwner(sender),
    botIsAdmin: Boolean(botMember?.admin),
    senderIsMember: Boolean(senderMember)
  };
}

function parseMentioned(message) {
  const m = unwrapMessage(message);
  const context = m.extendedTextMessage?.contextInfo
    || m.imageMessage?.contextInfo
    || m.videoMessage?.contextInfo
    || {};
  return (context.mentionedJid || []).map(normalizeJid);
}

function checkCooldown(key, seconds) {
  const now = Date.now();
  const until = cooldowns.get(key) || 0;
  if (until > now) return Math.ceil((until - now) / 1000);
  cooldowns.set(key, now + seconds * 1000);
  return 0;
}

async function handleMessage(sock, msg) {
  if ((!msg?.message && !msg?.key?.isViewOnce) || msg.key?.fromMe) return;
  const jid = msg.key.remoteJid;
  if (!jid || jid === 'status@broadcast') return;
  const text = getText(msg.message).trim();
  const isDirectChat = jid.endsWith('@s.whatsapp.net') || jid.endsWith('@lid');
  if (store.autoVv && isDirectChat && isViewOnceMessage(msg)) {
    const messageId = msg.key.id || `${jid}:${msg.messageTimestamp || Date.now()}`;
    if (!viewOnceNotified.has(messageId)) {
      viewOnceNotified.add(messageId);
      if (viewOnceNotified.size > 1000) viewOnceNotified.delete(viewOnceNotified.values().next().value);
      for (const ownerJid of OWNERS) {
        try {
          await sock.sendMessage(ownerJid, { text: `WISHBOT alert: a view-once item was detected in a direct chat from ${jid}. I did not open, download, save, or forward it.` });
        } catch (err) {
          logger.warn({ err, ownerJid }, 'Could not notify owner about view-once item');
        }
      }
    }
    return;
  }
  if (!text.startsWith(PREFIX)) return;

  const [rawCommand = '', ...args] = text.slice(PREFIX.length).trim().split(/\s+/);
  const command = rawCommand.toLowerCase();
  const body = args.join(' ').trim();
  if (!command) return;

  const sender = msg.key.participant || jid;
  const owner = isOwner(sender);
  const inGroup = jid.endsWith('@g.us');
  const reply = value => send(sock, jid, value, msg);

  try {
    if (command === 'help' || command === 'menu') {
      const menuText = [
        '*WISHBOT commands*',
        `Prefix: ${PREFIX}`,
        `${PREFIX}help — show this command list as text`,
        `${PREFIX}menu — show the image menu`,
        `${PREFIX}ai <question> — ask the AI`,
        `${PREFIX}rules — show group rules`,
        `${PREFIX}groupinfo — show basic group details`,
        `${PREFIX}admins — list group admins`,
        `${PREFIX}id — show this chat and your sender ID`,
        `${PREFIX}uptime — show bot process uptime`,
        `${PREFIX}open / ${PREFIX}close — allow/restrict member messages (group admins; bot admin required)`,
        `${PREFIX}promote / ${PREFIX}demote @member — change member admin role (group admins; bot admin required)`,
        `${PREFIX}setdesc <text> — update group description (group admins; bot admin required)`,
        `${PREFIX}wall <message> — announce a message and mention group members (admins/owner; 60s cooldown)`,
        `${PREFIX}warn @member [reason] — warn a member (group admins)`,
        `${PREFIX}warnings @member — view warnings (group admins)`,
        `${PREFIX}kick @member — remove a member (group admins; bot must be admin)`,
        `${PREFIX}setrules <text> — set rules (owner only)`,
        `${PREFIX}urlcheck <public-domain> — passive DNS/TLS check (owner only)`,
        `${PREFIX}owner — owner status`,
        `${PREFIX}iamowner — verify whether your account is a configured owner`,
        `${PREFIX}autovv on/off/status — owner-only view-once detection alerts (no media access)`,
        `${PREFIX}anticall on/off/status — owner-only automatic rejection of incoming calls`,
        `${PREFIX}avoidban — safe-use tips; cannot guarantee against restrictions`,
        `${PREFIX}time — server local time, timezone, and UTC`,
        `${PREFIX}ping — health check`,
        `${PREFIX}status — basic bot status`,
        'No unsolicited bulk messages. Security checks are limited to public DNS and TLS.'
      ].join('\n');
      if (command === 'menu') {
        try {
          const image = await readFile(MENU_IMAGE);
          return sock.sendMessage(jid, { image, caption: menuText }, { quoted: msg });
        } catch (err) {
          logger.warn({ err }, 'Menu image unavailable; sending text menu instead');
        }
      }
      return reply(menuText);
    }

    if (command === 'ping') return reply('Pong. WishBot is online.');
    if (command === 'id') return reply(`Chat ID: ${jid}\nYour ID: ${sender}`);
    if (command === 'uptime') {
      const totalSeconds = Math.floor((Date.now() - STARTED_AT) / 1000);
      const days = Math.floor(totalSeconds / 86400);
      const hours = Math.floor((totalSeconds % 86400) / 3600);
      const minutes = Math.floor((totalSeconds % 3600) / 60);
      const seconds = totalSeconds % 60;
      return reply(`WISHBOT process uptime: ${days}d ${hours}h ${minutes}m ${seconds}s`);
    }
    if (['groupinfo', 'admins'].includes(command)) {
      if (!inGroup) return reply('This command only works in a group.');
      const metadata = await sock.groupMetadata(jid);
      if (command === 'admins') {
        const admins = (metadata.participants || []).filter(person => person.admin);
        return reply(admins.length
          ? `Group admins (${admins.length}):\n${admins.map(person => `• ${person.id || person.phoneNumber || 'ID unavailable'}`).join('\n')}`
          : 'No group admins were returned.');
      }
      const admins = (metadata.participants || []).filter(person => person.admin).length;
      return reply(`Group: ${metadata.subject || '(unnamed)'}\nGroup ID: ${jid}\nMembers: ${(metadata.participants || []).length}\nAdmins: ${admins}\nDescription: ${metadata.desc || '(none)'}`);
    }
    if (command === 'owner') return reply(owner ? 'Owner access: verified.' : 'Owner-only command access is not enabled for this account.');
    if (command === 'iamowner') return reply(owner ? 'Yes — this WhatsApp account is configured as a WISHBOT owner.' : 'No — this WhatsApp account is not configured as a WISHBOT owner.');
    if (command === 'autovv') {
      if (!owner) return reply('Owner only.');
      const setting = (args[0] || 'status').toLowerCase();
      if (setting === 'on') {
        store.autoVv = true;
        await saveStore();
        return reply('Auto-VV alerts enabled for direct chats. WISHBOT will only notify configured owners; it will not open, download, save, or forward the media.');
      }
      if (setting === 'off') {
        store.autoVv = false;
        await saveStore();
        return reply('Auto-VV alerts disabled.');
      }
      if (setting === 'status') return reply(`Auto-VV alerts are ${store.autoVv ? 'ON' : 'OFF'}. This feature only detects and reports; it does not open or store media.`);
      return reply(`Usage: ${PREFIX}autovv on | off | status`);
    }
    if (command === 'anticall') {
      if (!owner) return reply('Owner only.');
      const setting = (args[0] || 'status').toLowerCase();
      if (setting === 'on') {
        store.antiCall = true;
        await saveStore();
        return reply('Anti-call enabled. Incoming call offers will be automatically rejected.');
      }
      if (setting === 'off') {
        store.antiCall = false;
        await saveStore();
        return reply('Anti-call disabled.');
      }
      if (setting === 'status') return reply(`Anti-call is ${store.antiCall ? 'ON' : 'OFF'}.`);
      return reply(`Usage: ${PREFIX}anticall on | off | status`);
    }
    if (command === 'time') {
      const now = new Date();
      const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'system local time';
      const localTime = new Intl.DateTimeFormat('en-GB', { dateStyle: 'full', timeStyle: 'long' }).format(now);
      return reply(`Server time: ${localTime}\nTimezone: ${timezone}\nUTC: ${now.toISOString()}`);
    }
    if (command === 'avoidban') {
      return reply([
        '*Safer-use reminders (not a ban guarantee):*',
        '• Use the bot only in chats and groups you manage or have permission to assist.',
        '• Do not send unsolicited bulk messages or repeated promotions.',
        '• Use !wall only for relevant group announcements and respect members’ preferences.',
        '• Follow WhatsApp’s terms and stop automation if you receive warnings or restrictions.',
        '• Baileys is unofficial; no command can bypass enforcement or guarantee an account will not be restricted.',
        '• For supported business automation, use the official WhatsApp Business Platform where its features fit.'
      ].join('\n'));
    }

    if (command === 'ai') {
      if (!body) return reply(`Usage: ${PREFIX}ai <question>`);
      const wait = checkCooldown(`ai:${normalizeJid(sender)}`, Number(process.env.AI_COOLDOWN_SECONDS || 8));
      if (wait) return reply(`Please wait ${wait}s before asking again.`);
      return reply(await askAI(body));
    }

    if (command === 'rules') {
      if (!inGroup) return reply('Rules are available in group chats.');
      return reply(store.rules[groupKey(jid)] || 'No rules have been set. An owner can configure them with !setrules <text>.');
    }

    if (command === 'setrules') {
      if (!owner) return reply('Owner only.');
      if (!inGroup) return reply('Use this command inside the group whose rules you want to set.');
      if (!body) return reply(`Usage: ${PREFIX}setrules <group rules>`);
      store.rules[groupKey(jid)] = body.slice(0, 2500);
      await saveStore();
      return reply('Group rules saved.');
    }

    if (command === 'wall') {
      if (!inGroup) return reply('This command only works in a group.');
      if (!body) return reply(`Usage: ${PREFIX}wall <announcement text>`);
      if (body.length > 1500) return reply('Keep the announcement under 1,500 characters.');
      const ctx = await groupContext(sock, jid, sender);
      if (!ctx.senderIsAdmin) return reply('Only group admins or the configured bot owner can use !wall.');
      const wait = checkCooldown(`wall:${groupKey(jid)}`, 60);
      if (wait) return reply(`A wall announcement was recently sent. Try again in ${wait}s.`);
      const botJid = normalizeJid(sock.user?.id || '');
      const mentions = [...new Set((ctx.metadata.participants || [])
        .map(person => person.id || person.phoneNumber)
        .filter(Boolean)
        .filter(personJid => normalizeJid(personJid) !== botJid))];
      if (!mentions.length) return reply('I could not find any group members to mention.');
      const mentionText = mentions.map(personJid => `@${String(personJid).split('@')[0].split(':')[0]}`).join(' ');
      return sock.sendMessage(jid, { text: `${mentionText}\n\n${body}`, mentions }, { quoted: msg });
    }

    if (['open', 'close', 'promote', 'demote', 'setdesc'].includes(command)) {
      if (!inGroup) return reply('This command only works in a group.');
      const ctx = await groupContext(sock, jid, sender);
      if (!ctx.senderIsAdmin) return reply('Only group admins or the configured bot owner can use this command.');
      if (!ctx.botIsAdmin) return reply('Promote WISHBOT to group admin before using this command.');
      if (command === 'open' || command === 'close') {
        await sock.groupSettingUpdate(jid, command === 'open' ? 'not_announcement' : 'announcement');
        return reply(command === 'open' ? 'Group opened: members can send messages.' : 'Group closed: only admins can send messages.');
      }
      if (command === 'setdesc') {
        if (!body) return reply(`Usage: ${PREFIX}setdesc <group description>`);
        await sock.groupUpdateDescription(jid, body.slice(0, 2048));
        return reply('Group description updated.');
      }
      const targets = parseMentioned(msg.message);
      if (!targets.length) return reply(`Mention a member. Usage: ${PREFIX}${command} @member`);
      const target = targets[0];
      if (normalizeJid(target) === normalizeJid(sender)) return reply('You cannot change your own admin role with this command.');
      await sock.groupParticipantsUpdate(jid, [target], command);
      return reply(command === 'promote' ? 'Promotion requested.' : 'Demotion requested.');
    }

    if (command === 'urlcheck') {
      if (!owner) return reply('Owner only.');
      if (!body) return reply(`Usage: ${PREFIX}urlcheck <your-authorized-public-domain>`);
      const wait = checkCooldown(`url:${normalizeJid(sender)}`, 15);
      if (wait) return reply(`Please wait ${wait}s before another check.`);
      const result = await inspectAuthorizedDomain(body);
      return reply([
        `Host: ${result.host}`,
        `Public DNS answers: ${result.addresses.join(', ')}`,
        `Trusted TLS certificate: ${result.tlsValid ? 'yes' : 'no'}`,
        `Certificate expires: ${result.certificateValidTo}`,
        result.note
      ].join('\n'));
    }

    if (['warn', 'warnings', 'kick'].includes(command)) {
      if (!inGroup) return reply('This command only works in a group.');
      const ctx = await groupContext(sock, jid, sender);
      if (!ctx.senderIsAdmin) return reply('Only group admins or the configured bot owner can use this command.');
      if (command === 'kick' && !ctx.botIsAdmin) return reply('Promote the bot to group admin before using !kick.');
      const targets = parseMentioned(msg.message);
      if (!targets.length) return reply(`Mention the member. Usage: ${PREFIX}${command} @member`);
      const target = targets[0];
      if (normalizeJid(target) === normalizeJid(sender)) return reply('You cannot target yourself.');
      const key = `${groupKey(jid)}:${target}`;
      store.warnings[key] ||= [];
      if (command === 'warn') {
        const reason = body.replace(/@\d+/g, '').trim() || 'No reason supplied';
        store.warnings[key].push({ by: normalizeJid(sender), reason: reason.slice(0, 300), at: new Date().toISOString() });
        await saveStore();
        return reply(`Warning recorded for @${target.split('@')[0]}. Total warnings: ${store.warnings[key].length}.`);
      }
      if (command === 'warnings') {
        const entries = store.warnings[key];
        if (!entries?.length) return reply('No warnings recorded for that member.');
        return reply(`Warnings (${entries.length}):\n${entries.slice(-10).map((w, i) => `${i + 1}. ${w.reason} — ${new Date(w.at).toLocaleDateString()}`).join('\n')}`);
      }
      await sock.groupParticipantsUpdate(jid, [target], 'remove');
      return reply('Member removal requested.');
    }

    if (command === 'status') {
      return reply(`WishBot running. Commands are prefix-triggered and no messages are auto-forwarded. Owner configured: ${OWNERS.size ? 'yes' : 'no'}.`);
    }
  } catch (err) {
    logger.warn({ err, command }, 'Command failed');
    return reply(`Command failed: ${(err.message || 'unexpected error').slice(0, 350)}`);
  }
}

async function connect() {
  await mkdir(AUTH_DIR, { recursive: true, mode: 0o700 });
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  let pairingRequested = false;
  const sock = makeWASocket({
    auth: state,
    logger,
    printQRInTerminal: false,
    markOnlineOnConnect: false,
    syncFullHistory: false,
    shouldSyncHistoryMessage: () => false,
    getMessage: async () => undefined
  });

  sock.ev.on('creds.update', saveCreds);
  sock.ev.on('group-participants.update', async ({ id, participants = [], action }) => {
    if (action !== 'add' || !id?.endsWith('@g.us')) return;
    if (!participants.some(participant => isSelfParticipant(participant, sock))) return;
    const key = groupKey(id);
    if (store.announcedGroups?.[key] || joinAnnouncementsInFlight.has(key)) return;
    joinAnnouncementsInFlight.add(key);
    try {
      await sock.sendMessage(id, { text: buildJoinAnnouncement() });
      store.announcedGroups ||= {};
      store.announcedGroups[key] = new Date().toISOString();
      await saveStore();
      logger.info({ group: key }, 'Sent one-time group-join announcement');
    } catch (err) {
      logger.warn({ err, group: key }, 'Could not send or record group-join announcement');
    } finally {
      joinAnnouncementsInFlight.delete(key);
    }
  });
  sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
    if (qr) {
      if (PAIRING_PHONE && !state.creds.registered && !pairingRequested) {
        pairingRequested = true;
        try {
          const code = await sock.requestPairingCode(PAIRING_PHONE);
          console.log('\nWhatsApp pairing code (keep private):', code);
          console.log('On your phone: WhatsApp → Linked devices → Link a device → Link with phone number instead.\n');
        } catch (err) {
          logger.error({ err }, 'Pairing-code request failed');
          console.error('Could not request a pairing code. Falling back to QR pairing.');
          qrcode.generate(qr, { small: true });
        }
      } else if (!PAIRING_PHONE) {
        console.log('\nScan this QR in WhatsApp → Linked devices → Link a device. Keep it private.\n');
        qrcode.generate(qr, { small: true });
      }
    }
    if (connection === 'open') console.log(`WISHBOT connected as ${sock.user?.id || 'WhatsApp account'}`);
    if (connection === 'close' && !stopping) {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      if (statusCode === DisconnectReason.loggedOut) {
        console.error('WhatsApp session logged out. Remove the local auth folder and pair again.');
        process.exitCode = 1;
      } else {
        console.log('Connection closed; reconnecting shortly…');
        setTimeout(() => connect().catch(err => logger.error({ err }, 'Reconnect failed')), 2500);
      }
    }
  });

  sock.ev.on('messages.upsert', ({ messages, type }) => {
    if (type !== 'notify') return;
    for (const msg of messages) handleMessage(sock, msg).catch(err => logger.error({ err }, 'Message handler failed'));
  });
  sock.ev.on('call', async (calls = []) => {
    if (!store.antiCall) return;
    for (const call of calls) {
      if (call.status !== 'offer' || !call.id || !call.from || rejectedCallIds.has(call.id)) continue;
      rejectedCallIds.add(call.id);
      if (rejectedCallIds.size > 500) rejectedCallIds.delete(rejectedCallIds.values().next().value);
      try {
        await sock.rejectCall(call.id, call.from);
        logger.info({ callId: call.id }, 'Rejected incoming call while anti-call is enabled');
      } catch (err) {
        rejectedCallIds.delete(call.id);
        logger.warn({ err, callId: call.id }, 'Could not reject incoming call');
      }
    }
  });
}

async function shutdown() {
  stopping = true;
  console.log('\nShutting down. WhatsApp credentials remain in the local auth folder.');
  process.exit(0);
}

if (OWNERS.size === 0) console.warn('WARNING: OWNER_NUMBERS is empty. Owner-only features will not be available.');
await loadStore();
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
await connect();
