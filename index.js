// index.js — Fully automatic multi-language Discord translation bot
// Powered by Claude Haiku (Anthropic)
//
// • Detects each user's language from their messages (background Haiku calls)
// • Tracks active languages per channel with 5-minute inactivity timers
// • Translates automatically when 2+ languages are in use
// • Quiet chat  → replies directly to the individual message
// • Busy chat   → groups all pending translations into one batch message
//                 Format: "Name: translated message" per line, grouped by language
// • Flag reactions → on-demand translation of any message, no second user needed
// • Commands: !help, !status, !setlang  (everything else is fully automatic)

const { Client, GatewayIntentBits, EmbedBuilder, Partials } = require('discord.js');
const Anthropic = require('@anthropic-ai/sdk');
const fs = require('fs');
require('dotenv').config();

// ============================================================
//  CONFIGURATION
// ============================================================
const DISCORD_TOKEN      = process.env.DISCORD_TOKEN;
const ANTHROPIC_API_KEY  = process.env.ANTHROPIC_API_KEY;

const DATA_DIR   = './data';
const LANGS_FILE = `${DATA_DIR}/user-langs.json`;

const INACTIVITY_MS       = 5 * 60 * 1000;  // 5 min before a user's lang falls off
const LOCK_IN_SCORE       = 0.80;            // confidence threshold for instant lang lock-in
const LOCK_IN_VOTES       = 3;              // low-confidence detections needed before lock-in
const MIN_DETECT_CHARS    = 4;              // skip detection for very short/emoji messages
const MIN_TRANSLATE_CHARS = 10;             // skip translation for very short messages
const FLUSH_DELAY_MS      = 1500;           // ms window to accumulate messages into a batch

// ============================================================
//  CLIENTS
// ============================================================
const anthropic   = new Anthropic({ apiKey: ANTHROPIC_API_KEY });
const HAIKU_MODEL = 'claude-haiku-4-5-20251001';

const client = new Client({
    intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent,
        GatewayIntentBits.GuildMessageReactions
    ],
    partials: [Partials.Message, Partials.Reaction]
});

// ============================================================
//  STATE
//
//  channelParticipants : channelId → Map<userId, ParticipantInfo>
//  channelBatches      : channelId → BatchState
//
//  ParticipantInfo {
//    lang      : string|null   — confirmed language code (null until detected)
//    detecting : boolean       — Haiku detection call is in flight
//    votes     : {}            — accumulator for low-confidence detection votes
//    timer     : Timeout|null  — inactivity timeout handle
//    lastSeen  : number        — Date.now() of last message
//    username  : string        — display name for !status
//  }
//
//  BatchState {
//    queue      : [{ msg, sourceLang, targets, authorName }]
//    flushTimer : Timeout|null
//  }
// ============================================================
const channelParticipants = new Map();
const channelBatches      = new Map();

// ============================================================
//  PERSISTENT LANGUAGE STORE
//  savedLangs: userId → langCode   (written to data/user-langs.json)
//  Survives bot restarts. Loaded on startup, saved on every change.
// ============================================================
const savedLangs = new Map();

// ============================================================
//  USAGE TRACKING  (resets on restart — in-memory only)
// ============================================================
const stats = {
    messagesTranslated: 0,
    inputTokens:        0,
    outputTokens:       0,
    sessionStart:       Date.now()
};

function trackUsage(usage) {
    if (!usage) return;
    stats.inputTokens  += usage.input_tokens  || 0;
    stats.outputTokens += usage.output_tokens || 0;
}

function calcCost() {
    return (stats.inputTokens / 1_000_000) * 0.80
         + (stats.outputTokens / 1_000_000) * 4.00;
}

function loadSavedLangs() {
    try {
        if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
        if (fs.existsSync(LANGS_FILE)) {
            const data = JSON.parse(fs.readFileSync(LANGS_FILE, 'utf8'));
            for (const [uid, lang] of Object.entries(data)) savedLangs.set(uid, lang);
            console.log(`Loaded ${savedLangs.size} saved user language(s).`);
        }
    } catch (err) {
        console.error('Failed to load saved languages:', err.message);
    }
}

let _saveTimer = null;
function persistLang(userId, lang) {
    if (lang) savedLangs.set(userId, lang);
    else savedLangs.delete(userId);
    // Debounce disk writes — flush after 1s of no changes
    if (_saveTimer) clearTimeout(_saveTimer);
    _saveTimer = setTimeout(() => {
        try {
            fs.writeFileSync(LANGS_FILE, JSON.stringify(Object.fromEntries(savedLangs), null, 2));
        } catch (err) {
            console.error('Failed to save languages:', err.message);
        }
    }, 1000);
}

// ============================================================
//  LANGUAGE DATA
// ============================================================
const LANGUAGES = {
    en: 'English',    es: 'Spanish',     fr: 'French',      de: 'German',
    it: 'Italian',    pt: 'Portuguese',  ru: 'Russian',     ja: 'Japanese',
    ko: 'Korean',     zh: 'Chinese',     ar: 'Arabic',      hi: 'Hindi',
    nl: 'Dutch',      sv: 'Swedish',     no: 'Norwegian',   da: 'Danish',
    fi: 'Finnish',    pl: 'Polish',      tr: 'Turkish',     uk: 'Ukrainian',
    vi: 'Vietnamese', th: 'Thai',        cs: 'Czech',       el: 'Greek',
    hu: 'Hungarian',  ro: 'Romanian',    bg: 'Bulgarian',   id: 'Indonesian'
};

const LANG_FLAGS = {
    en: '🇬🇧', es: '🇪🇸', fr: '🇫🇷', de: '🇩🇪', it: '🇮🇹',
    pt: '🇵🇹', ru: '🇷🇺', ja: '🇯🇵', ko: '🇰🇷', zh: '🇨🇳',
    ar: '🇸🇦', hi: '🇮🇳', nl: '🇳🇱', sv: '🇸🇪', no: '🇳🇴',
    da: '🇩🇰', fi: '🇫🇮', pl: '🇵🇱', tr: '🇹🇷', uk: '🇺🇦',
    vi: '🇻🇳', th: '🇹🇭', cs: '🇨🇿', el: '🇬🇷', hu: '🇭🇺',
    ro: '🇷🇴', bg: '🇧🇬', id: '🇮🇩'
};

const COUNTRY_TO_LANG = {
    US: 'en', GB: 'en', AU: 'en', NZ: 'en', IE: 'en',
    FR: 'fr', CA: 'fr', BE: 'fr',
    DE: 'de', AT: 'de', CH: 'de',
    ES: 'es', MX: 'es', AR: 'es', CO: 'es', CL: 'es',
    IT: 'it',
    PT: 'pt', BR: 'pt',
    RU: 'ru', JP: 'ja', KR: 'ko',
    CN: 'zh', TW: 'zh',
    SA: 'ar', AE: 'ar', EG: 'ar',
    IN: 'hi', NL: 'nl', SE: 'sv',
    NO: 'no', DK: 'da', FI: 'fi',
    PL: 'pl', TR: 'tr', UA: 'uk',
    VN: 'vi', TH: 'th', CZ: 'cs',
    GR: 'el', HU: 'hu', RO: 'ro',
    BG: 'bg', ID: 'id', IL: 'he'
};

const COLORS = {
    SUCCESS: 0x2ecc71,
    ERROR:   0xe74c3c,
    REACT:   0x9b59b6,
    INFO:    0x95a5a6
};

// ============================================================
//  ANTHROPIC API
// ============================================================

/**
 * Translate a single message to one or more target languages.
 * Returns { detected, translations: [{ to, text }] }
 */
async function translate(text, targetLangs) {
    const langs = Array.isArray(targetLangs) ? targetLangs : [targetLangs];

    const targetList = langs
        .map((l, i) => `  ${i + 1}. "${l}" (${LANGUAGES[l] || l})`)
        .join('\n');
    const template = langs
        .map(l => `    {"to": "${l}", "text": "<translation>"}`)
        .join(',\n');

    const prompt = `Translate the text below into each target language and detect the source language.

Target languages (provide ALL):
${targetList}

Respond with ONLY valid JSON — no markdown fences, no explanation:
{
  "detected": "<2-letter ISO 639-1 source language code>",
  "translations": [
${template}
  ]
}

Text:
${text}`;

    const response = await anthropic.messages.create({
        model: HAIKU_MODEL,
        max_tokens: 1024,
        messages: [{ role: 'user', content: prompt }]
    });

    trackUsage(response.usage);
    stats.messagesTranslated++;

    const raw = response.content[0].text.trim()
        .replace(/^```(?:json)?\n?/, '').replace(/\n?```$/, '').trim();
    const data = JSON.parse(raw);
    return { detected: data.detected || null, translations: data.translations };
}

/**
 * Translate multiple messages in a single Haiku call (batch mode).
 * items = [{ authorName, content, sourceLang, targets: [lang…] }]
 * Returns [{ msgIndex (1-based), to, text }]
 */
async function translateBatch(items) {
    const messageList = items.map((item, i) => {
        const targetNames = item.targets
            .map(t => `${t} (${LANGUAGES[t] || t})`)
            .join(', ');
        return `Message ${i + 1} [author: "${item.authorName}", from ${item.sourceLang} (${LANGUAGES[item.sourceLang] || item.sourceLang}), translate to: ${targetNames}]:\n"${item.content}"`;
    }).join('\n\n');

    const template = items.flatMap((item, i) =>
        item.targets.map(t =>
            `    {"msgIndex": ${i + 1}, "to": "${t}", "text": "<translation>"}`
        )
    ).join(',\n');

    const prompt = `Translate each message into its specified target languages. Preserve tone and meaning.

${messageList}

Respond with ONLY valid JSON — no markdown fences, no explanation:
{
  "results": [
${template}
  ]
}`;

    const response = await anthropic.messages.create({
        model: HAIKU_MODEL,
        max_tokens: 2048,
        messages: [{ role: 'user', content: prompt }]
    });

    trackUsage(response.usage);
    stats.messagesTranslated += items.length;  // count each message in the batch

    const raw = response.content[0].text.trim()
        .replace(/^```(?:json)?\n?/, '').replace(/\n?```$/, '').trim();
    const data = JSON.parse(raw);
    return data.results;
}

/**
 * Detect the language of a piece of text.
 * Returns { language, score }
 */
async function detect(text) {
    const prompt = `Detect the language of the following text.

Respond with ONLY valid JSON — no markdown fences, no explanation:
{"language": "<2-letter ISO 639-1 code>", "score": <confidence 0.0–1.0>}

Text:
${text}`;

    const response = await anthropic.messages.create({
        model: HAIKU_MODEL,
        max_tokens: 64,
        messages: [{ role: 'user', content: prompt }]
    });

    trackUsage(response.usage);  // detection calls count toward token cost but not message count

    const raw = response.content[0].text.trim()
        .replace(/^```(?:json)?\n?/, '').replace(/\n?```$/, '').trim();
    const data = JSON.parse(raw);
    return { language: data.language, score: data.score };
}

// ============================================================
//  HELPERS
// ============================================================

function langDisplay(code) {
    return `${LANG_FLAGS[code] || ''}${LANGUAGES[code] || code}`.trim();
}

/** Compact list of all supported languages for display in help/error messages */
function langList() {
    return Object.entries(LANGUAGES)
        .map(([code, name]) => `${LANG_FLAGS[code] || ''}${name}`)
        .join(' · ');
}

/**
 * Match a language from user input — accepts codes ("es") or names ("Spanish", "span").
 * Returns the language code, or null if no match.
 */
function findLang(input) {
    const lower = input.toLowerCase();
    if (LANGUAGES[lower]) return lower;
    for (const [code, name] of Object.entries(LANGUAGES)) {
        if (name.toLowerCase().startsWith(lower)) return code;
    }
    for (const [code, name] of Object.entries(LANGUAGES)) {
        if (name.toLowerCase().includes(lower)) return code;
    }
    return null;
}

function flagToCountryCode(emoji) {
    const pts = Array.from(emoji).map(c => c.codePointAt(0));
    if (pts.length === 2 &&
        pts[0] >= 0x1F1E6 && pts[0] <= 0x1F1FF &&
        pts[1] >= 0x1F1E6 && pts[1] <= 0x1F1FF) {
        return String.fromCharCode(pts[0] - 0x1F1E6 + 65, pts[1] - 0x1F1E6 + 65);
    }
    return null;
}

/** True if text has enough real characters to run language detection on */
function isDetectable(text) {
    const letters = text.replace(
        /[^a-zA-Z\u00C0-\u024F\u0400-\u04FF\u4E00-\u9FFF\u3040-\u30FF\uAC00-\uD7AF]/g, ''
    );
    return letters.length >= MIN_DETECT_CHARS;
}

/** True if we should skip translation (code blocks, too short, URLs only, opt-out prefix) */
function shouldSkipTranslation(text) {
    if (text.startsWith('//')) return true;  // user opt-out: start message with // to suppress translation
    if (text.includes('```')) return true;   // code block — don't mangle it
    const withoutUrls = text.replace(/https?:\/\/\S+/g, '').trim();
    return withoutUrls.length < MIN_TRANSLATE_CHARS;
}

// ============================================================
//  PARTICIPANT MANAGEMENT
// ============================================================

function getParticipants(channelId) {
    if (!channelParticipants.has(channelId)) {
        channelParticipants.set(channelId, new Map());
    }
    return channelParticipants.get(channelId);
}

/** Returns a Set of confirmed language codes currently active in this channel */
function getActiveLangs(channelId) {
    const participants = channelParticipants.get(channelId);
    if (!participants) return new Set();
    const langs = new Set();
    for (const info of participants.values()) {
        if (info.lang) langs.add(info.lang);
    }
    return langs;
}

/**
 * Reset a user's 5-minute inactivity timer.
 * When it fires, the user is removed from participants.
 * If that drops active languages below 2, posts a channel notice.
 */
function refreshTimer(channelId, userId) {
    const participants = getParticipants(channelId);
    const info = participants.get(userId);
    if (!info) return;

    if (info.timer) clearTimeout(info.timer);
    info.lastSeen = Date.now();

    info.timer = setTimeout(async () => {
        const prevCount = getActiveLangs(channelId).size;
        participants.delete(userId);
        const newCount = getActiveLangs(channelId).size;

        console.log(`[${channelId}] ${info.username} (${info.lang || 'undetected'}) timed out. Active langs: ${newCount}`);

        if (prevCount >= 2 && newCount < 2) {
            try {
                const channel = await client.channels.fetch(channelId);
                if (channel?.isTextBased()) {
                    await channel.send('🌐 Auto-translation paused — only one language is now active.');
                }
            } catch (_) {}
        }
    }, INACTIVITY_MS);
}

// ============================================================
//  BACKGROUND LANGUAGE DETECTION
// ============================================================

/**
 * Called fire-and-forget when a user's language is unknown.
 * Detects language, locks it in (instantly if confident, or after LOCK_IN_VOTES
 * accumulated detections), then attempts to translate the triggering message.
 */
async function detectAndStore(msg, info, channelId) {
    try {
        const result = await detect(msg.content);
        if (!result.language) return;

        const lang  = result.language;
        const score = result.score || 0;

        // Snapshot active count BEFORE we potentially add this user's lang
        const prevActiveCount = getActiveLangs(channelId).size;

        if (score >= LOCK_IN_SCORE) {
            // High confidence — lock in immediately
            info.lang  = lang;
            info.votes = {};
            persistLang(msg.author.id, lang);
            console.log(`[${channelId}] ${info.username} → ${lang} (score ${score.toFixed(2)}, instant lock)`);
        } else {
            // Accumulate votes until we're sure
            info.votes[lang] = (info.votes[lang] || 0) + 1;
            const top = Math.max(...Object.values(info.votes));
            if (top >= LOCK_IN_VOTES) {
                info.lang  = Object.entries(info.votes).sort((a, b) => b[1] - a[1])[0][0];
                info.votes = {};
                persistLang(msg.author.id, info.lang);
                console.log(`[${channelId}] ${info.username} → ${info.lang} (vote lock after ${LOCK_IN_VOTES})`);
            } else {
                console.log(`[${channelId}] ${info.username} tentative ${lang} (score ${score.toFixed(2)}, vote ${info.votes[lang]}/${LOCK_IN_VOTES})`);
            }
        }

        if (info.lang) {
            const newActiveCount = getActiveLangs(channelId).size;

            // Notify channel when we cross the 2-language threshold
            if (prevActiveCount < 2 && newActiveCount >= 2) {
                const langs = [...getActiveLangs(channelId)].map(langDisplay).join(' + ');
                try {
                    await msg.channel.send(
                        `🌐 Auto-translation activated — ${langs} detected. Messages will be translated automatically.`
                    );
                } catch (_) {}
            }

            // Try to translate the message that just triggered detection
            await maybeEnqueue(msg, info.lang, channelId);
        }
    } catch (err) {
        console.error(`[${channelId}] Detection error for ${info.username}:`, err.message);
    } finally {
        info.detecting = false;
    }
}

// ============================================================
//  BATCH QUEUE  (1.5s flush window)
//
//  Every translatable message enters the queue.
//  When the flush timer fires:
//    1 message  → individual reply (threaded to the original)
//    2+ messages → grouped batch post (name: translated line per person, by language)
// ============================================================

function getBatchState(channelId) {
    if (!channelBatches.has(channelId)) {
        channelBatches.set(channelId, { queue: [], flushTimer: null });
    }
    return channelBatches.get(channelId);
}

/** Route a message into the batch queue if translation is warranted */
async function maybeEnqueue(msg, sourceLang, channelId) {
    const targets = [...getActiveLangs(channelId)].filter(l => l !== sourceLang);
    if (targets.length === 0) {
        // No one to translate for — show a one-time helpful notice if this user has a confirmed language
        const info = channelParticipants.get(channelId)?.get(msg.author.id);
        if (info && info.lang && !info.notified && !shouldSkipTranslation(msg.content)) {
            info.notified = true;
            await msg.reply({ embeds: [
                new EmbedBuilder()
                    .setColor(COLORS.INFO)
                    .setTitle('🌐 Only one language active')
                    .setDescription(
                        `I've got you registered as speaking **${langDisplay(sourceLang)}**, but auto-translation needs at least two people speaking different languages.\n\n` +
                        `Bring a friend who speaks another language into the conversation and I'll start translating automatically!\n\n` +
                        `**Tip:** You can also react to any message with a country flag — ${LANG_FLAGS['fr']} ${LANG_FLAGS['de']} ${LANG_FLAGS['ja']} ${LANG_FLAGS['es']} — to get an instant on-demand translation, no second person needed.`
                    )
            ]});
        }
        return;
    }
    if (shouldSkipTranslation(msg.content)) return;

    const authorName = msg.member?.displayName || msg.author.username;
    const state = getBatchState(channelId);
    state.queue.push({ msg, sourceLang, targets, authorName });

    if (!state.flushTimer) {
        state.flushTimer = setTimeout(() => flushBatch(channelId), FLUSH_DELAY_MS);
    }
}

async function flushBatch(channelId) {
    const state = channelBatches.get(channelId);
    if (!state) return;
    state.flushTimer = null;

    const batch = state.queue.splice(0);
    if (batch.length === 0) return;

    if (batch.length === 1) {
        await flushIndividual(batch[0]);
    } else {
        await flushGrouped(batch);
    }
}

// ── Individual mode: reply threaded to the original message ──
async function flushIndividual({ msg, targets }) {
    try {
        await msg.channel.sendTyping();
        const result = await translate(msg.content, targets);
        const lines = result.translations
            .filter(t => t.text?.trim())
            .map(t => `${LANG_FLAGS[t.to] || ''} **${LANGUAGES[t.to] || t.to}:** ${t.text}`);

        if (lines.length > 0) {
            await msg.reply(lines.join('\n').slice(0, 2000));
        }
    } catch (err) {
        console.error(`[${msg.channel.id}] Individual translate error:`, err.message);
    }
}

// ── Batch mode: one grouped message, lines are "Name: translated text" ──
async function flushGrouped(batch) {
    const channel = batch[0].msg.channel;
    try {
        await channel.sendTyping();

        const items = batch.map(entry => ({
            authorName: entry.authorName,
            content:    entry.msg.content,
            sourceLang: entry.sourceLang,
            targets:    entry.targets
        }));

        const results = await translateBatch(items);

        // Group results by target language, preserving message order within each group
        const byLang = {}; // lang → [{ authorName, text }]
        for (const result of results) {
            const item = items[result.msgIndex - 1];
            if (!item || !result.text?.trim()) continue;
            if (!byLang[result.to]) byLang[result.to] = [];
            byLang[result.to].push({ authorName: item.authorName, text: result.text });
        }

        if (Object.keys(byLang).length === 0) return;

        // Build the output — header + one section per target language
        let output = `🌐 **${batch.length} messages**\n`;
        for (const [lang, entries] of Object.entries(byLang)) {
            output += `\n${LANG_FLAGS[lang] || ''} **${LANGUAGES[lang] || lang}:**\n`;
            for (const { authorName, text } of entries) {
                output += `${authorName}: ${text}\n`;
            }
        }

        await channel.send(output.trim().slice(0, 2000));
    } catch (err) {
        console.error(`[${channel.id}] Batch translate error:`, err.message);
    }
}

// ============================================================
//  EVENTS
// ============================================================

client.on('clientReady', () => {
    loadSavedLangs();
    console.log(`Bot online as ${client.user.tag}`);
});

// ────────────────────────────────────────────────────────────
//  MESSAGE HANDLER
// ────────────────────────────────────────────────────────────
client.on('messageCreate', async (msg) => {
    if (msg.author.bot) return;
    const content = msg.content.trim();
    if (!content) return;

    // ── !status ──
    if (content === '!status') {
        const participants = channelParticipants.get(msg.channel.id);
        if (!participants || participants.size === 0) {
            return msg.reply({ embeds: [
                new EmbedBuilder()
                    .setColor(COLORS.INFO)
                    .setDescription('No active participants detected yet.')
            ]});
        }

        const byLang = {};
        for (const [uid, info] of participants) {
            const key = info.lang || '*(detecting…)*';
            if (!byLang[key]) byLang[key] = [];
            byLang[key].push(`<@${uid}>`);
        }

        const activeLangs = getActiveLangs(msg.channel.id);
        const isTranslating = activeLangs.size >= 2;

        const lines = Object.entries(byLang).map(([lang, users]) => {
            const display = lang.startsWith('*') ? lang : `**${langDisplay(lang)}**`;
            return `${display}: ${users.join(', ')}`;
        });

        return msg.reply({ embeds: [
            new EmbedBuilder()
                .setColor(isTranslating ? COLORS.SUCCESS : COLORS.INFO)
                .setTitle('Active Participants')
                .setDescription(lines.join('\n'))
                .setFooter({ text: isTranslating
                    ? `Auto-translation ACTIVE (${activeLangs.size} languages) · 5 min inactivity timeout`
                    : 'Monitoring — translation activates when 2+ languages are detected'
                })
        ]});
    }

    // ── !help ──
    if (content === '!help') {
        const totalTokens = stats.inputTokens + stats.outputTokens;
        const cost = calcCost();
        const uptimeMs = Date.now() - stats.sessionStart;
        const uptimeH = Math.floor(uptimeMs / 3_600_000);
        const uptimeM = Math.floor((uptimeMs % 3_600_000) / 60_000);

        return msg.reply({ embeds: [
            new EmbedBuilder()
                .setColor(COLORS.INFO)
                .setTitle('Auto-Translation Bot')
                .setDescription(
                    'Automatically detects everyone\'s language and translates when multiple languages are active. No commands or setup needed.\n\n' +
                    '**How it works:**\n' +
                    '• Your language is identified from your messages automatically\n' +
                    '• Translation activates when 2 or more languages are detected\n' +
                    '• **Quiet chat** — each message gets its own threaded translation reply\n' +
                    '• **Busy chat** — translations are grouped into a single summary message\n' +
                    '• After **5 minutes of silence**, your language falls off the active list\n' +
                    '• React to any message with a country flag 🇫🇷 🇩🇪 🇯🇵 to translate it on demand\n' +
                    '• Start a message with `//` to skip translation for that message\n\n' +
                    '`!setlang es` — manually set your language (also accepts full names like `Spanish`)\n' +
                    '`!setlang auto` — go back to auto-detection\n' +
                    '`!setlang` — show your current language setting\n' +
                    '`!status` — see who is speaking what language in this channel'
                )
                .addFields({
                    name: '🗣️ Supported Languages',
                    value: 'Use `!setlang` with a full name, partial, or 2-letter code — e.g. `Spanish`, `span`, or `es`:\n' + langList()
                })
                .addFields({
                    name: '📊 Session Stats',
                    value:
                        `**Messages translated:** ${stats.messagesTranslated.toLocaleString()}\n` +
                        `**Tokens used:** ${totalTokens.toLocaleString()} (${stats.inputTokens.toLocaleString()} in / ${stats.outputTokens.toLocaleString()} out)\n` +
                        `**Estimated cost:** $${cost.toFixed(4)}\n` +
                        `**Uptime:** ${uptimeH}h ${uptimeM}m`
                })
                .setFooter({ text: 'Powered by Claude Haiku (Anthropic) · Costs reset on restart' })
        ]});
    }

    // ── !setlang [code|name|auto] ──
    if (content === '!setlang' || content.startsWith('!setlang ')) {
        const arg = content.slice(8).trim().toLowerCase();

        // No arg → show current preference
        if (!arg) {
            const saved = savedLangs.get(msg.author.id);
            if (saved) {
                return msg.reply({ embeds: [new EmbedBuilder()
                    .setColor(COLORS.INFO)
                    .setDescription(
                        `Your language is set to **${langDisplay(saved)}**.\n` +
                        `Use \`!setlang <language>\` to change it, or \`!setlang auto\` to go back to auto-detection.`
                    )
                ]});
            }
            return msg.reply({ embeds: [new EmbedBuilder()
                .setColor(COLORS.INFO)
                .setDescription(
                    'Your language is currently **auto-detected** from your messages.\n' +
                    'Use `!setlang <language>` to set it manually — e.g. `!setlang es` or `!setlang Spanish`.'
                )
            ]});
        }

        // !setlang auto|clear|reset → remove saved preference
        if (arg === 'auto' || arg === 'clear' || arg === 'reset') {
            persistLang(msg.author.id, null);
            // Clear in-memory state so detection runs fresh
            for (const participants of channelParticipants.values()) {
                const info = participants.get(msg.author.id);
                if (info) { info.lang = null; info.votes = {}; }
            }
            return msg.reply({ embeds: [new EmbedBuilder()
                .setColor(COLORS.SUCCESS)
                .setDescription('Language preference cleared. Your language will be auto-detected from your messages again.')
            ]});
        }

        // !setlang <language> → set manually
        const code = findLang(arg);
        if (!code) {
            return msg.reply({ embeds: [new EmbedBuilder()
                .setColor(COLORS.ERROR)
                .setTitle(`Unknown language: \`${arg}\``)
                .setDescription(
                    'You can use a full name, partial name, or 2-letter code — e.g. `Spanish`, `span`, or `es`.\n\n' +
                    '**Supported languages:**\n' + langList()
                )
            ]});
        }

        persistLang(msg.author.id, code);
        // Update in-memory state in every channel this user is currently active in
        for (const participants of channelParticipants.values()) {
            const info = participants.get(msg.author.id);
            if (info) { info.lang = code; info.votes = {}; }
        }
        return msg.reply({ embeds: [new EmbedBuilder()
            .setColor(COLORS.SUCCESS)
            .setDescription(
                `Language set to **${langDisplay(code)}**. This is saved and will persist across restarts.\n` +
                'Use `!setlang auto` to go back to auto-detection.'
            )
        ]});
    }

    // Skip other !commands
    if (content.startsWith('!')) return;

    // ── Auto-detect + auto-translate ──
    const channelId = msg.channel.id;
    const userId    = msg.author.id;
    const participants = getParticipants(channelId);

    let info = participants.get(userId);
    if (!info) {
        info = {
            lang:      savedLangs.get(userId) || null,  // restore persisted lang immediately
            detecting: false,
            votes:     {},
            timer:     null,
            lastSeen:  Date.now(),
            username:  msg.author.username,
            notified:  false  // tracks whether we've shown the "bring a friend" notice this session
        };
        participants.set(userId, info);
    }

    refreshTimer(channelId, userId);

    if (info.lang) {
        // Language known — enqueue for translation
        await maybeEnqueue(msg, info.lang, channelId);
    } else if (!info.detecting && isDetectable(content)) {
        // Unknown — kick off background detection (fire-and-forget)
        info.detecting = true;
        detectAndStore(msg, info, channelId);
    }
});

// ────────────────────────────────────────────────────────────
//  REACTION HANDLER — flag emoji → on-demand translate
// ────────────────────────────────────────────────────────────
client.on('messageReactionAdd', async (reaction, user) => {
    if (user.bot) return;
    try {
        if (reaction.partial) await reaction.fetch();
        if (reaction.message.partial) await reaction.message.fetch();
    } catch (_) { return; }

    const emoji = reaction.emoji.name;
    if (!emoji) return;
    const countryCode = flagToCountryCode(emoji);
    if (!countryCode) return;
    const langCode = COUNTRY_TO_LANG[countryCode];
    if (!langCode) return;
    const text = reaction.message.content;
    if (!text) return;

    try {
        await reaction.message.channel.sendTyping();
        const result = await translate(text, langCode);
        const t = result.translations[0];
        await reaction.message.reply({ embeds: [
            new EmbedBuilder()
                .setColor(COLORS.REACT)
                .setDescription(t.text)
                .setFooter({ text: `${langDisplay(result.detected || '?')} → ${langDisplay(t.to)}` })
        ]});
    } catch (err) {
        console.error('React translate error:', err.message);
    }
});

client.login(DISCORD_TOKEN);
