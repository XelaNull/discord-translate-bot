# Discord Auto-Translate Bot

A fully automatic multi-language translation bot for Discord, powered by **Claude Haiku** (Anthropic). No manual setup or commands required — it watches the conversation, detects each person's language, and silently translates when multiple languages are active.

---

## How It Works

1. **Detection** — As users chat, the bot identifies their language in the background using Claude Haiku. No commands needed.
2. **Activation** — Once two or more languages are active in a channel, translation begins automatically.
3. **Translation modes:**
   - **Quiet chat** — Each message gets its own threaded reply with the translation.
   - **Busy chat** — When multiple messages arrive within 1.5 seconds, they're batched into a single grouped post (`Name: translated text` per line, grouped by target language).
4. **Deactivation** — After 5 minutes of silence from a user, their language falls off the active list. Translation pauses automatically when only one language remains.

---

## Features

- Zero-configuration auto-detection — just talk
- Per-user language memory that **survives bot restarts**
- Flag emoji reactions 🇫🇷 🇩🇪 🇯🇵 for instant on-demand translation of any message
- Smart batching for busy channels to reduce message spam
- Skip translation for a message by starting it with `//`
- Code blocks (` ``` `) are never translated
- Session cost tracking (messages, tokens, estimated API cost)
- 28 supported languages

---

## Commands

| Command | Description |
|---|---|
| `!help` | Show help, supported languages, and session stats |
| `!status` | Show who is active and what language each person is speaking |
| `!setlang es` | Manually set your language (accepts full name, partial, or 2-letter code) |
| `!setlang auto` | Clear your manual setting and return to auto-detection |
| `!setlang` | Show your current language setting |

Start any message with `//` to suppress translation for that message.

---

## Supported Languages

English · Spanish · French · German · Italian · Portuguese · Russian · Japanese · Korean · Chinese · Arabic · Hindi · Dutch · Swedish · Norwegian · Danish · Finnish · Polish · Turkish · Ukrainian · Vietnamese · Thai · Czech · Greek · Hungarian · Romanian · Bulgarian · Indonesian

---

## Setup

### Prerequisites

- [Node.js](https://nodejs.org/) v18+
- A Discord bot token ([Discord Developer Portal](https://discord.com/developers/applications))
- An Anthropic API key ([console.anthropic.com](https://console.anthropic.com))

### Installation

```bash
git clone https://github.com/XelaNull/discord-translate-bot.git
cd discord-translate-bot
npm install
cp .env.example .env
```

Edit `.env` and fill in your keys:

```env
DISCORD_TOKEN=your_discord_bot_token_here
ANTHROPIC_API_KEY=your_anthropic_api_key_here
```

### Running

```bash
npm start
```

### Running with PM2 (recommended for always-on servers)

```bash
npm install -g pm2
pm2 start index.js --name translate-bot
pm2 save
pm2 startup   # auto-start on reboot
```

---

## Discord Bot Permissions

When inviting the bot to your server, it needs the following permissions:

- **Read Messages / View Channels**
- **Send Messages**
- **Read Message History**
- **Add Reactions**
- **Use External Emojis**

Required gateway intents (enable in the Developer Portal under your bot's settings):

- **Message Content Intent**

---

## Project Structure

```
discord-translate-bot/
├── index.js          # Main bot
├── package.json
├── .env              # Your secrets (never committed)
├── .env.example      # Template
├── .gitignore
└── data/
    └── user-langs.json   # Persisted user language preferences (auto-created)
```

---

## Cost

Claude Haiku is priced at **$0.80 / million input tokens** and **$4.00 / million output tokens**. For typical Discord usage (short messages, moderate traffic) costs are very low — use `!help` to see a live running cost for the current session.

---

## License

MIT
